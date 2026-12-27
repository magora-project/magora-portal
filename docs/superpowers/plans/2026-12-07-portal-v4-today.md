# Portal v4 Today Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the v4 brand its Home at `/` (the mockup's door page plus the full live feed), with the current `/` unchanged.

**Architecture:** PR 1 moves `MapPage`'s data loading, feed derivation and insight request into plain, tested modules and one hook, with no visual change. PR 2 adds the v4 fonts and tokens, the poster and card components, the Today selectors and `TodayV4`, routed through the existing `BrandPage`. PR 3 (amended 2026-12-26) fixes the two Lighthouse audits the §4.6 audit failed on `main` 7fe6e6c.

**Tech Stack:** React 19 + Vite, react-router, supabase-js, `node:test` (no React renderer), the foundation's Playwright screenshot harness (`scripts/visual/compare.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-07-portal-v4-today-design.md`. Parent: `docs/superpowers/specs/2026-11-21-portal-v4-foundation-design.md`. Executors read both.

## Global Constraints

- With no opt-in, every route renders unchanged: `current-brand check <name>` gives 32 `ok` (9 routes + 7 states, × 375 and 1280) (spec §1 criterion 2).
- `current-brand check <name>` is: `node scripts/visual/compare.mjs build --here --out .visual/<name>`, then `capture --dist .visual/<name>/dist --out .visual/<name>/shots --brand current`, then `diff .visual/base/shots-a .visual/<name>/shots`. Expected: one `ok` per file, exit 0.
- The screenshot base is the PR's merge base with `origin/main`. Each PR's first task recaptures it: `git fetch origin`, `build --rev "$(git merge-base HEAD origin/main)" --out .visual/base`, `capture` twice into `.visual/base/shots-a` and `shots-b` (`--brand current`), and `diff` them: 32 `ok`. Redo it after any rebase.
- No six-digit hex literal in `src/**/*.{js,jsx,css}` outside `src/styles/tokens.css`. Colours in CSS and inline styles are `var(--…)`; `token()` only for non-CSS sinks, at render time.
- No current page or component imports from `src/pages/v4/` or `src/components/v4/`.
- Plain modules never import `src/lib/supabase.js` (it reads `import.meta.env` at import and cannot load under `node:test`). They take clients and `minConfidence` as arguments.
- No test, capture or manual check writes to production. Never run `vite dev` or `vite preview`; use the harness's `capture` and `serve`.
- No new dependency; `package.json` is not changed (control file).
- The browser makes no insight write and calls no `set_*_insight` RPC (spec D-10). The three insight requests are exactly `POST /api/insight` with `nodeInsightRequest(d, node)`, `mobileInsightBody(m)` or `sessionInsightBody(s)` (the lockdown's client change), each reached only by a click (spec §4.4).
- **Lockdown prerequisite.** Tasks 1 and 4 need an `origin/main` that contains the insight write lockdown's client change: `src/lib/insightRequests.js` exports `mobileInsightBody` and `sessionInsightBody`, `nodeInsightRequest` returns `kind: 'node_detection'` and `id`, and no `src/` file calls a `set_*_insight` RPC. Until it has merged, Tasks 2 and 3 may run first (they touch no insight code), then rebase onto `origin/main` and recapture the base. If the merged interfaces differ from these names, stop and amend the spec. The branch is pushed only after the lockdown PR has merged.
- Nothing generates an insight on page load (spec §4.3 `voiceLine`).

## Review Focus

1. **A request body drifts during extraction.** `/api/insight` bodies must stay byte-for-byte the lockdown builders' output, including `kind`, `id` and `tz_offset`. Pinned in Task 1 by exact-body assertions against each builder.
2. **A client insight write comes back.** The extraction must not reintroduce a `set_*_insight` RPC call or pass a Supabase client to the request path. Pinned by `postInsight` taking only `{ fetch }`, and by the lockdown's source-scan test over every `src/` file, which `npm test` runs.
3. **The stale-result rule breaks.** Moving `fetchData` into the hook must keep one `createMapSectionLoader` per mounted page (created once, not per render), or overlapping polls can apply an older result. Pinned in Task 4 by the `useState(() => createMapSectionLoader(...))` pattern and the existing `mapSections.test.mjs`.
4. **Keyset pagination loops or skips.** An empty first page, a page of exactly 1,000, and a row deleted between pages. Pinned in Task 2.
5. **A hidden label reaches the poster.** Human vocal or Gunshot as the newest row of a node must not become the now strip. Pinned in Task 6.

---

## PR 1: extraction and `today` pagination

### Task 1: `postInsight`

**Files:**
- existing: `src/lib/mapSections.js`
- existing: `src/lib/insightRequests.js`
- create: `src/lib/insightClient.js`
- create: `src/lib/insightClient.test.mjs`
- modify: `src/lib/useEcosystemInsight.js`
- modify: `src/pages/MapPage.jsx`
- command: `node src/lib/insightClient.test.mjs`

**Interfaces:**
- Consumes: `nodeInsightRequest(d, node)` from `mapSections.js`; `mobileInsightBody(m)` and `sessionInsightBody(s)` from `insightRequests.js` (the lockdown's client change; see Global Constraints).
- Produces: `postInsight(body, { fetch }) -> Promise<string>`. It posts `JSON.stringify(body)` to `/api/insight` with method `POST` and header `Content-Type: application/json`, throws on `!res.ok`, and resolves to `data.insight`. It imports nothing from `supabase.js` and takes no Supabase client.

- [ ] **Step 0: Check the prerequisite and recapture the base** (Global Constraints). Expected: the lockdown's client change is on `origin/main`; 32 `ok`.
- [ ] **Step 1: Write the failing tests** in `insightClient.test.mjs`, with a fake `fetch` that records `(url, init)` and returns `{ ok, json }`:
  - `postInsight posts the body it is given`: for each of `nodeInsightRequest(d, node)`, `mobileInsightBody(m)` and `sessionInsightBody(s)` (fixture rows with `id`, species and `tz_offset` set): URL `'/api/insight'`, method `POST`, header `Content-Type: application/json`, `init.body` strictly equals `JSON.stringify(body)`; resolves `'T'`.
  - `a non-OK response throws`: `{ ok: false }` rejects, and `json` is not read.
  - `postInsight takes no Supabase client`: `postInsight.length` is 2, and the module source does not match `/supabase/`.
- [ ] **Step 2: Run** `node src/lib/insightClient.test.mjs`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `postInsight`. Then make `MapPage.requestInsight`, `useEcosystemInsight` and `useSessionInsight` keep their loading/text/error state and call `postInsight(<builder>(…), { fetch: window.fetch.bind(window) })` with the builder each uses after the lockdown, at click time.
- [ ] **Step 4: Run** the test, `npm test` (it includes the lockdown's `no client calls a set_*_insight RPC` scan), `npm run lint:ratchet`. Expected: PASS. Then `current-brand check t1`. Expected: 32 `ok`.
- [ ] **Step 5: Commit** (`refactor(insight): one postInsight for the three insight requests`).

### Task 2: `readTodaySpecies` and `todayQueries`

**Files:**
- modify: `src/lib/mapSections.js`
- modify: `src/lib/mapSections.test.mjs`
- modify: `src/pages/MapPage.jsx` (`fetchData` calls `todayQueries`)
- command: `node src/lib/mapSections.test.mjs`

**Interfaces:**
- Consumes: `MAP_SECTIONS`.
- Produces:
  - `TODAY_PAGE_SIZE = 1000`, `TODAY_MAX_PAGES = 20`
  - `readTodaySpecies(supabase, todayStart, minConfidence) -> Promise<{ data: Array<{ species_name, raw_label }>, error }>`. Never rejects: a query error or passing the cap resolves `{ data: null, error }`.
  - `todayQueries(supabase, todayStart, minConfidence) -> { [section in MAP_SECTIONS]: () => thenable }`, the exact queries `MapPage.fetchData` builds today (same tables, selects, filters, orders and limits), with `today: () => readTodaySpecies(supabase, todayStart, minConfidence)`.

- [ ] **Step 1: Write the failing tests** with a fake query builder that records each chained call (`from`, `select`, `gte`, `or`, `gt`, `order`, `limit`, `range`) and answers pages from an in-memory row list sorted by `id`:
  - `readTodaySpecies pages by id with no offset`: 2,500 rows: three queries; each has `order('id', { ascending: true })` and `limit(1000)`, none calls `range`; the second and third carry `gt('id', <last id of the previous page>)`; every query carries `gte('detected_at', todayStart.toISOString())`, `gte('confidence', 0.3)` and `or('range_status.is.null,range_status.neq.quarantined')`; `data.length` is 2,500.
  - `an exact multiple of the page size ends on an empty page`: 2,000 rows: three queries, 2,000 rows.
  - `an empty day is one query`: 0 rows: one query, `data` `[]`.
  - `a row deleted between pages does not skip a later row`: delete a first-page row after page 1; the result holds every row that was present throughout.
  - `past the cap resolves an error`: 20 full pages and more: resolves `{ data: null, error }` with `error.message` naming the cap; the 21st query is a probe with the same filters, `gt('id', <last id of page 20>)` and `limit(1)`, and no 22nd query is sent.
  - `exactly the cap is a complete read`: exactly 20 full pages: the probe finds no row, so it resolves all 20,000 rows with `error` null.
  - `a failed probe resolves its error`: the probe's query error resolves `{ data: null, error }`.
  - `a query error resolves { data: null, error }`.
  - `todayQueries builds every section`: `Object.keys` equals `MAP_SECTIONS` in order; calling `today` runs `readTodaySpecies` (its first recorded query is on `detections` with `order('id'…)`).
- [ ] **Step 2: Run** `node src/lib/mapSections.test.mjs`. Expected: the new tests FAIL; the existing ones PASS.
- [ ] **Step 3: Implement** both in `mapSections.js` (no `supabase.js` import). Move the inline query map out of `MapPage.fetchData` into `todayQueries` and call it there with `MIN_CONFIDENCE`.
- [ ] **Step 4: Run** the test, `npm test`, `npm run lint:ratchet`. Expected: PASS. `current-brand check t2`. Expected: 32 `ok` (the fixtures hold fewer than 1,000 rows, so the count does not change; the fixture handler supports `gt`, `order` and `limit`). The `today` request URL changes, and the harness releases fixture responses in request-key order, so if only the map shots differ, check the release order (foundation Review Focus 2) before calling it a visual change.
- [ ] **Step 5: Commit** (`fix(map): page the today species read by id (no silent 1,000-row cap)`).

### Task 3: `buildFeedItems`

**Files:**
- create: `src/lib/feedItems.js`
- create: `src/lib/feedItems.test.mjs`
- modify: `src/pages/MapPage.jsx`
- command: `node src/lib/feedItems.test.mjs`

**Interfaces:**
- Consumes: `speciesKey`, `isHiddenSpecies`.
- Produces: `buildFeedItems({ detections, mobile, sessions, queued, tab, followedNodeIds, followedHandles, minConfidence }) -> { items, mobileFeed, sessionFeed }`. `tab` is `'global' | 'following'` (the active tab, after `showFeedTabs`). `items` are `{ type: 'queued'|'node'|'mobile'|'session', ts, key, item|d|m|s }`, keys `q-`/`n-`/`m-`/`s-` + id, newest first, exactly as `MapPage` builds them now. `mobileFeed` and `sessionFeed` are the confident non-hidden lists `MapPage` also uses for its amber markers.

- [ ] **Step 1: Write the failing tests:**
  - `global shows all four sources newest first`.
  - `following keeps followed nodes, followed handles and queued items only`.
  - `a hidden species and a repeated species key are dropped` (first occurrence kept).
  - `a Listen or session with no confident non-hidden species is dropped`.
  - `items carry the current key and ts fields` (`ts` is `started_at` for sessions, `queued_at || detected_at` for queued).
- [ ] **Step 2: Run** it. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** by moving `MapPage`'s render-time derivation (`baseDetections` through the sorted feed) into the function unchanged; `MapPage` calls it.
- [ ] **Step 4: Run** the test, `npm test`, `npm run lint:ratchet`. Expected: PASS. `current-brand check t3`. Expected: 32 `ok`.
- [ ] **Step 5: Commit** (`refactor(feed): buildFeedItems from MapPage`).

### Task 4: `useTodayFeed`

**Files:**
- create: `src/lib/useTodayFeed.js`
- modify: `src/pages/MapPage.jsx`
- command: `npm test`
- command: `npm run lint:ratchet`
- command: `npm run build`

**Interfaces:**
- Consumes: Tasks 1–3; `createMapSectionLoader`, `nextNodes`, `nodeCountForTabs`, `showFeedTabs`; `subscribeQueuedListens`; `useAuth`.
- Produces: `useTodayFeed({ withAci = false } = {}) -> { nodes, nodeById, detections, mobileDetections, sessions, aciLogs, todaySpecies, wikiData, loading, error, partialFeedError, showTabs, tab, activeTab, setTab, feed: { items, mobileFeed, sessionFeed }, nodeInsights, requestNodeInsight, mobileInsight, sessionInsight, retry }`. `mobileDetections` and `sessions` are the raw rows, which change only when a load applies; `MapPage`'s `mapPoints` memo depends on them, because `feed`'s arrays are rebuilt every render and would refit the map. `activeTab` is `tab`, or `'global'` while the tabs are hidden. `retry()` does what `MapPage`'s "Try again" button does today: `setLoading(true)`, then one immediate fetch. The button calls `retry`. `aciLogs` stays `[]` and the `aci` query is not sent unless `withAci`; `MapPage` passes `true`. `mobileInsight` and `sessionInsight` are the `{ insights, requestInsight }` objects from the Task 1 hooks.

- [ ] **Step 1: Move** `MapPage`'s state, effects (follows, listener follows, queued Listens, Wikipedia), loader, `fetchData` and 30-second interval into the hook. The loader is created once with `useState(() => createMapSectionLoader(...))`, as now. With `withAci` false, the queries map gives `aci` a function resolving `{ data: [], error: null }`, so `MAP_SECTIONS` stays complete for the loader.
- [ ] **Step 2: Make `MapPage` call** `useTodayFeed({ withAci: true })` and keep only its render (and `mapPoints`, `mappableNodes`, `activeNodes`, `isRecentNode`, `latestAci`).
- [ ] **Step 3: Run** `npm test`, `npm run lint:ratchet`, `npm run build`. Expected: all exit 0. `current-brand check t4`. Expected: 32 `ok`.
- [ ] **Step 4: Commit** (`refactor(map): useTodayFeed hook shared by the v4 Today page`).
- [ ] **Step 5: PR 1 comparison on the committed head:** `build --rev HEAD --out .visual/pr1`, `capture --dist .visual/pr1/dist --out .visual/pr1/shots --brand current`, `diff .visual/base/shots-a .visual/pr1/shots`. Expected: 32 `ok`, exit 0. Record the commands, head SHA and exit statuses in the conformance record.

## PR 2: v4 Today

### Task 5: v4 fonts and tokens

**Files:**
- create: `public/fonts/v4/newsreader-latin-italic.woff2`
- create: `public/fonts/v4/dm-mono-latin-400.woff2`
- modify: `public/fonts/v4/SOURCES.md`
- modify: `src/styles/fonts-v4.css`
- modify: `src/styles/tokens.css`
- modify: `src/lib/tokens.test.mjs`
- command: `node src/lib/tokens.test.mjs`

**Interfaces:**
- Produces: tokens `--font-voice`, `--font-mono`, `--c-poster-ground`, `--c-poster-ray`, `--c-poster-ink`, `--c-poster-edge`, `--c-live-dot`, in both blocks, with the values in spec §4.2.

- [ ] **Step 0: Recapture the base** (Global Constraints), on PR 2's merge base.
- [ ] **Step 1: Update the tests:** `the font tokens hold the current families` expects `['font-body', 'font-display', 'font-label', 'font-mono', 'font-voice']` and asserts `:root` `font-voice` `'DM Sans', sans-serif` and `font-mono` `monospace`; `v4 colour values come from the v4 palette` also asserts v4 `font-voice` `'Newsreader', serif`, `font-mono` `'DM Mono', monospace`, and `c-poster-ground` `#494E3A`, `c-poster-ray` `#D1D1A7`, `c-poster-ink` `#F3EFE4`, `c-poster-edge` `#000000`, `c-live-dot` `#E0502A`.
- [ ] **Step 2: Run** `node src/lib/tokens.test.mjs`. Expected: FAIL on the new assertions.
- [ ] **Step 3: Add** the tokens to both blocks. Fetch the latin subsets from Google Fonts (`Newsreader:ital,opsz,wght@1,6..72,400`, `DM+Mono:wght@400`), unmodified, and record each in `SOURCES.md` as the existing entries are: source URL, OFL 1.1 licence link, sha256. Add one `@font-face` per file in `fonts-v4.css` (`font-style: italic` for Newsreader), with the same `font-display` and `unicode-range` as Epilogue.
- [ ] **Step 4: Run** `node src/lib/tokens.test.mjs`, `npm test`, `npm run build`. Expected: PASS. `current-brand check t5`. Expected: 32 `ok`, and no `/fonts/v4/` request under the current brand.
- [ ] **Step 5: Commit** (`feat(brand): v4 voice and mono fonts, poster tokens`).

### Task 6: Today selectors

**Files:**
- create: `src/lib/todaySelectors.js`
- create: `src/lib/todaySelectors.test.mjs`
- command: `node src/lib/todaySelectors.test.mjs`

**Interfaces:**
- Consumes: `speciesKey`, `isHiddenSpecies`.
- Produces:
  - `heardToday(detections, nodesById, now = new Date()) -> Array<{ d, node }>` (at most 3, newest first, local-midnight cutoff from `now`)
  - `voiceLine(d, timeLabel) -> { text, voice }` (`timeLabel` is the formatted time; the caller formats with `toMountainTime`, as the current cards do)
  - `speciesTodayGloss(todaySpecies) -> string | null`
  - `todayView(heard) -> { strip, cards, quiet }`
  - `shouldGenerate(storedText, state) -> boolean`
  - `onInsightClick(storedText, state, request) -> void` (calls `request()` only when `shouldGenerate`)

- [ ] **Step 1: Write the failing tests:**
  - `heardToday takes the newest row per node, today only, at most three`: four nodes heard today plus one yesterday: three items, newest first, none from yesterday.
  - `a hidden newest row falls back to the newest visible row`: node A newest `Human vocal`, then `American Robin`: A's item is the robin.
  - `a node with only hidden rows is skipped`.
  - `voiceLine uses the first sentence of a stored insight`: `insight: 'The jay is back. It came early.'` gives `{ text: 'The jay is back.', voice: true }`.
  - `voiceLine without an insight is plain`: gives `{ text: 'American Robin · 6:12 am', voice: false }` for `timeLabel` `'6:12 am'`.
  - `speciesTodayGloss`: `{ unique: 19 }` gives `'19 species heard across the network today'`; `{ unique: 1 }` gives `'1 species heard across the network today'`; `null` gives `null`.
  - `todayView`: `[]` gives `{ strip: null, cards: [], quiet: true }`; `[a, b]` gives `{ strip: a, cards: [a, b], quiet: false }`.
  - `shouldGenerate`: false for `('T', undefined)`, `('T', { error: true })`, `(null, { loading: true })`, `(null, { text: 'T' })`; true for `(null, undefined)` and `(null, { error: true })`.
  - `onInsightClick calls request only when shouldGenerate`: with stored text, a fake `request` is called 0 times; without, once.
- [ ] **Step 2: Run** it. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** in `todaySelectors.js`.
- [ ] **Step 4: Run** it and `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** (`feat(today): v4 Today selectors`).

### Task 7: Contrast test

**Files:**
- existing: `src/styles/tokens.css`
- create: `src/lib/contrast.test.mjs`
- command: `node src/lib/contrast.test.mjs`

**Interfaces:**
- Consumes: the Task 5 tokens.
- Produces: nothing later tasks use.

- [ ] **Step 1: Write the test**, reading the `:root[data-brand="v4"]` values from `tokens.css` with a local name-to-value parser like `tokens.test.mjs`'s `blockValues` (`definedTokens` returns names only), and computing the WCAG 2.x ratio:
  - `poster ink on poster ground is at least 4.5`: `c-poster-ink` on `c-poster-ground`.
  - `text on the reading ground is at least 4.5`: `c-forest-text` and `c-forest-text-sub` on `c-forest-bg`.
  - `text on cards is at least 4.5`: `c-forest-text` and `c-forest-text-sub` on `c-forest-card`.
  - `a link on cream is at least 4.5`: `c-forest-accent-light` on `c-forest-bg`.
  - `the ratio helper matches known values`: black on white is 21, a colour on itself is 1.
- [ ] **Step 2: Run** it. Expected: PASS on the current v4 values. If a pair fails, stop and report it: a token value is a design decision, not the implementer's.
- [ ] **Step 3: Commit** (`test(brand): WCAG contrast for the v4 Today text pairs`).

### Task 8: v4 poster and card components

**Files:**
- create: `src/components/v4/PosterBand.jsx`
- create: `src/components/v4/Banner.jsx`
- create: `src/components/v4/DoorCard.jsx`
- create: `src/components/v4/LiveDot.jsx`
- create: `src/components/v4/VoiceCard.jsx`
- create: `src/components/v4/FeedCardV4.jsx`
- modify: `src/components/v4/v4.css`
- existing: `src/components/DetectionCard.jsx`
- existing: `src/components/MobileDetectionCard.jsx`
- command: `npm test`
- command: `npm run lint:ratchet`

**Interfaces:**
- Consumes: `voiceLine`, `onInsightClick` (Task 6); tokens (Task 5).
- Produces:
  - `PosterBand({ horizon = 'desert', children })`: olive ground, sand rays, grain, the horizon silhouette from the export's `reference/icons.svg` (desert), inlined as an SVG using `currentColor` or `var()` fills.
  - `Banner({ as = 'h2', children })`: `≡` bars `aria-hidden`, Prodiga uppercase heading.
  - `DoorCard({ to, onClick, image, label, gloss })`: one link; image `alt=""`; accessible name is label plus gloss.
  - `LiveDot()`: the `c-live-dot` dot with visually hidden text `live`.
  - `VoiceCard({ d, node, wiki, timeLabel, to })`: photo, `NODE · TIME` mono label with `LiveDot`, and `voiceLine`; a `voice: true` line in `--font-voice` italic with the credit `FROM TODAY'S DATA`, otherwise body face with no credit.
  - `FeedCardV4({ item, nodeById, wikiData, todaySpecies, nodeInsights, requestNodeInsight, mobileInsight, sessionInsight })`: one room card per feed item type, with the data the current cards show (species, node or listener, time, count, confidence, photo, fact) and the insight button routed through `onInsightClick` with the row's stored `insight`.
- [ ] **Step 1: Implement** the six components and their `v4.css` rules (only `var(--…)`; measurements from the export's `reference/components.css`).
- [ ] **Step 2: Run** `npm test` (the no-hex guard and `every referenced token is defined in :root` cover the new files) and `npm run lint:ratchet`. Expected: PASS.
- [ ] **Step 3: Commit** (`feat(v4): poster, door, voice and feed card components`).

### Task 9: `TodayV4` and the route

**Files:**
- create: `src/pages/v4/TodayV4.jsx`
- modify: `src/App.jsx`
- command: `npm test`
- command: `npm run lint:ratchet`
- command: `npm run build`

**Interfaces:**
- Consumes: `useTodayFeed()` (Task 4, `withAci` false); `heardToday`, `todayView`, `speciesTodayGloss` (Task 6); Task 8 components; `useAuth().user`, `openSignIn`.

- [ ] **Step 1: Implement** `TodayV4` per spec §4.2, top to bottom: `PosterBand` with `Banner as="h1"` `EVERY PLACE IS SPEAKING`, the subline copy from spec §4.2, and the now strip from `todayView(...).strip` (hidden when `null`); the five `DoorCard`s from the spec §4.2 table (Live feed scrolls to `#feed`; Journal calls `openSignIn` when signed out, as `NavbarV4`'s gated links do; Live feed's gloss is `speciesTodayGloss`, omitted when `null`); `Heard today`: while `loading` (from `useTodayFeed`) the now strip and Heard today render quiet placeholders and `todayView` is not consulted, so a first load never shows the quiet-day card (spec §4.5); once loaded, `VoiceCard`s, or when `quiet` the single card `Quiet so far today. Go outside. We'll tell you if something sings.`; then `<section id="feed">` with the Global/Following tabs (`role="tablist"`, `role="tab"`, `aria-selected`, shown when `showTabs`), the existing error banner, and a `FeedCardV4` per item. In `App.jsx`, the `/` route becomes `<BrandPage current={MapPage} v4={TodayV4} />`.
- [ ] **Step 2: Run** `npm test`, `npm run lint:ratchet`, `npm run build`. Expected: all exit 0. `current-brand check t9`. Expected: 32 `ok`.
- [ ] **Step 3: v4 capture:** `node scripts/visual/compare.mjs capture --dist .visual/t9/dist --out .visual/t9/shots-v4 --brand v4 --only map`. Expected: exit 0, no blocked request, and no `/api/insight` request on load. Compare `map-1280.png` by eye with the export's `screenshots/portal/01-home.png` and record the differences in the PR (expected ones: no mini spectrogram, "Heard today", no "See the map", fixture data).
- [ ] **Step 4: Manual audit:** `node scripts/visual/compare.mjs serve --dist .visual/t9/dist --brand v4`; in Chrome, run Lighthouse's accessibility audit on `/` (no failing audit), then a keyboard pass that reaches every door, voice card, tab and insight button in order; click one insight button on a card without a stored insight and confirm `/api/insight` is answered by the harness's fixture (`fixtures/api.mjs`), never production, and that the click sends no `rpc/` request. Record the results in the PR.
- [ ] **Step 5: Commit** (`feat(v4): Today page at / under ?brand=v4`).
- [ ] **Step 6: PR 2 comparison on the committed head**, as Task 4 Step 5 with `.visual/pr2`. Expected: 32 `ok`, exit 0. Record it in the conformance record.

## PR 3: accessibility fixes

Added 2026-12-26 (spec §4.6 and §7, amended). Starts from `main` 7fe6e6c, where PRs 1 and 2 have merged.

### Task 10: lockup name and Listen-card link size

**Files:**
- modify: `src/components/v4/Lockup.jsx`
- modify: `src/components/v4/v4.css`
- existing: `src/components/v4/NavbarV4.jsx` (its `aria-label="Magora Project home"` stays)
- existing: `src/components/v4/FeedCardV4.jsx` (`ListenRow` markup stays)
- command: `npm test`
- command: `npm run lint:ratchet`
- command: `npm run build`

**Interfaces:**
- Consumes: nothing new. The Task 9 Step 4 audit, with the page clock at `NOW` from `scripts/visual/fixtures/supabase.mjs` and `timezoneId: 'UTC'` (spec §4.6).
- Produces: no new names. `Lockup`'s text content is `Magora Project` (a space before the `<small>`); `.v4-fc-listen .v4-fc-link` is at least 24 px tall.

- [ ] **Step 1: Recapture the base** per Global Constraints (32 `ok` between `shots-a` and `shots-b`). Also capture the v4 base: `capture --dist .visual/base/dist --out .visual/base/shots-v4 --brand v4`. Expected: exit 0.
- [ ] **Step 2: Failing audit on the base.** Run the §4.6 audit on `.visual/base/dist`. Expected: Lighthouse accessibility fails exactly `label-content-name-mismatch` (1 node, `.v4-nav-lockup`) and `target-size` (only `.v4-fc-link` anchors inside the two `.v4-fc-listen` cards), at desktop and mobile.
- [ ] **Step 3: Implement.**
  - `Lockup.jsx`: a `{' '}` between `Magora` and the `<small>`. No style change; the lockup stays 130 × 36 px in the nav.
  - `v4.css`: `.v4-fc-listen .v4-fc-link { display: inline-block; min-height: 24px; line-height: 24px; }` and `.v4-fc-listen .v4-fc-species { gap: 0; }`. No hex literal; node cards' rules unchanged.
- [ ] **Step 4: Run** `npm test`, `npm run lint:ratchet`, `npm run build`. Expected: all exit 0. `current-brand check t10`. Expected: 32 `ok`.
- [ ] **Step 5: v4 comparison:** with the `.visual/t10/dist` that Step 4's check built, `capture --dist .visual/t10/dist --out .visual/t10/shots-v4 --brand v4`, then `diff .visual/base/shots-v4 .visual/t10/shots-v4`. Expected: only `map-375.png` and `map-1280.png` differ (the Listen cards are taller; at 1280 px each grows 27 px on the fixtures). Any other differing shot, including one where only the nav lockup moved, is a finding: stop and report it.
- [ ] **Step 6: Audit on the head:** the §4.6 audit on `.visual/t10/dist`. Expected: Lighthouse accessibility has no failing audit at desktop and mobile; the keyboard pass reaches every door (5), voice card (2), tab (2, signed in with one follow) and insight button (5) in order; one insight click on a card with no stored insight sends only `POST /api/insight`, answered by `fixtures/api.mjs`, and no `rpc/` request; no blocked or unanswered fixture request. Record the results, the instrument (headless or `serve`), and the v4 diff from Step 5 in the PR.
- [ ] **Step 7: Commit** (`fix(v4): lockup name matches its text; Listen-card links 24 px`).
