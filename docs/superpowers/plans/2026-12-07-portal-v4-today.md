# Portal v4 Today Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the v4 brand its Home at `/` (the mockup's door page plus the full live feed), with the current `/` unchanged.

**Architecture:** PR 1 moves `MapPage`'s data loading, feed derivation and insight writes into plain, tested modules and one hook, with no visual change. PR 2 adds the v4 fonts and tokens, the poster and card components, the Today selectors and `TodayV4`, routed through the existing `BrandPage`.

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
- The three write paths are exactly `set_node_detection_insight`, `set_detection_insight` and `set_session_insight`, each after `POST /api/insight`, each reached only by a click (spec §4.4).
- Nothing generates an insight on page load (spec §4.3 `voiceLine`).

## Review Focus

1. **A request body drifts during extraction.** `/api/insight` bodies must stay byte-for-byte what the hooks send today, including `tz_offset` (the row's for a mobile Listen, the viewer's for a session) and the confident, non-hidden species filter. Pinned in Task 1 by exact-body assertions.
2. **The fire-and-forget RPC becomes awaited or throws.** Today the RPC is not awaited and a failure only warns; an awaited or throwing RPC would turn a stored-insight failure into a card error. Pinned in Task 1 (an RPC that resolves `{ error }` still returns the text).
3. **The stale-result rule breaks.** Moving `fetchData` into the hook must keep one `createMapSectionLoader` per mounted page (created once, not per render), or overlapping polls can apply an older result. Pinned in Task 4 by the `useState(() => createMapSectionLoader(...))` pattern and the existing `mapSections.test.mjs`.
4. **Keyset pagination loops or skips.** An empty first page, a page of exactly 1,000, and a row deleted between pages. Pinned in Task 2.
5. **A hidden label reaches the poster.** Human vocal or Gunshot as the newest row of a node must not become the now strip. Pinned in Task 6.

---

## PR 1: extraction and `today` pagination

### Task 1: `insightWrites`

**Files:**
- existing: `src/lib/mapSections.js`
- existing: `src/lib/hiddenSpecies.js`
- create: `src/lib/insightWrites.js`
- create: `src/lib/insightWrites.test.mjs`
- modify: `src/lib/useEcosystemInsight.js`
- modify: `src/pages/MapPage.jsx`
- command: `node src/lib/insightWrites.test.mjs`

**Interfaces:**
- Consumes: `nodeInsightRequest(d, node)` from `mapSections.js`; `isHiddenSpecies(name)`.
- Produces:
  - `nodeInsight(d, node, { fetch, supabase }) -> Promise<string>`
  - `mobileInsight(m, { fetch, supabase, minConfidence, viewerTzOffset }) -> Promise<string>`
  - `sessionInsight(s, { fetch, supabase, minConfidence, viewerTzOffset }) -> Promise<string>`

  Each posts JSON to `/api/insight`, throws on `!res.ok`, then calls its RPC **without awaiting it** (a resolved `{ error }` is `console.warn`ed with the current message text), and resolves to `data.insight`.

- [ ] **Step 0: Recapture the base** (Global Constraints). Expected: 32 `ok`.
- [ ] **Step 1: Write the failing tests** in `insightWrites.test.mjs`, with a fake `fetch` that records `(url, init)` and returns `{ ok, json }`, and a fake `supabase.rpc` that records `(name, args)` and returns a thenable of `{ error: null }`:
  - `nodeInsight posts nodeInsightRequest and writes set_node_detection_insight`: URL `'/api/insight'`, method `POST`, header `Content-Type: application/json`, `JSON.parse(body)` deep-equals `nodeInsightRequest(d, node)`; rpc `['set_node_detection_insight', { detection_id: d.id, insight_text: 'T' }]`; resolves `'T'`.
  - `mobileInsight sends the row tz_offset and only confident non-hidden species`: `m.species` = one 0.9 `Steller's Jay`, one 0.1 `Blue Jay`, one 0.9 `Human vocal`; with `minConfidence: 0.3`, body `species` holds only the jay; `tz_offset` is `m.tz_offset` when set, `viewerTzOffset` when `m.tz_offset` is null; body keys exactly `mobile, detection_id, species, lat, lon, detected_at, tz_offset, habitat_type, canopy_cover, water_present, disturbance_level`; rpc `set_detection_insight` with `{ detection_id, insight_text }`.
  - `sessionInsight uses started_at and the viewer tz_offset`: `detected_at` is `s.started_at`, `tz_offset` is `viewerTzOffset` even when `s.tz_offset` is set; rpc `set_session_insight` with `{ session_id: s.id, insight_text }`.
  - `a non-OK response throws and writes nothing` (each of the three): rejects, rpc call count 0.
  - `an RPC error still resolves the text` (each of the three): rpc resolves `{ error: new Error('x') }`; resolves `'T'`.
  - `a pending RPC does not hold the text` (each of the three): rpc returns a thenable that never settles; the function still resolves `'T'` (race it against a 50 ms timer that fails the test), so an awaited RPC fails this test.
- [ ] **Step 2: Run** `node src/lib/insightWrites.test.mjs`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** the three functions. Then make `MapPage.requestInsight`, `useEcosystemInsight` and `useSessionInsight` keep their loading/text/error state and call them with `{ fetch: window.fetch.bind(window), supabase, minConfidence: MIN_CONFIDENCE, viewerTzOffset: new Date().getTimezoneOffset() }` (the offset read at click time, as now).
- [ ] **Step 4: Run** the test, `npm test`, `npm run lint:ratchet`. Expected: PASS. Then `current-brand check t1`. Expected: 32 `ok`.
- [ ] **Step 5: Commit** (`refactor(insight): plain insight write functions with injected clients`).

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
  - `past the cap resolves an error`: 20 full pages and more: resolves `{ data: null, error }` with `error.message` naming the cap; no 21st query.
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
- Produces: `useTodayFeed({ withAci = false } = {}) -> { nodes, nodeById, detections, aciLogs, todaySpecies, wikiData, loading, error, partialFeedError, showTabs, tab, setTab, feed: { items, mobileFeed, sessionFeed }, nodeInsights, requestNodeInsight, mobileInsight, sessionInsight, retry }`. `retry()` does what `MapPage`'s "Try again" button does today: `setLoading(true)`, then one immediate fetch. The button calls `retry`. `aciLogs` stays `[]` and the `aci` query is not sent unless `withAci`; `MapPage` passes `true`. `mobileInsight` and `sessionInsight` are the `{ insights, requestInsight }` objects from the Task 1 hooks.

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
- modify: `scripts/visual/fixtures/supabase.mjs` (`RPCS` gains `set_node_detection_insight`, `set_detection_insight` and `set_session_insight`, each `null`, as the real void RPCs answer, so the Step 4 click is answered and not recorded as unknown)
- command: `npm test`
- command: `npm run lint:ratchet`
- command: `npm run build`

**Interfaces:**
- Consumes: `useTodayFeed()` (Task 4, `withAci` false); `heardToday`, `todayView`, `speciesTodayGloss` (Task 6); Task 8 components; `useAuth().user`, `openSignIn`.

- [ ] **Step 1: Implement** `TodayV4` per spec §4.2, top to bottom: `PosterBand` with `Banner as="h1"` `EVERY PLACE IS SPEAKING`, the subline copy from spec §4.2, and the now strip from `todayView(...).strip` (hidden when `null`); the five `DoorCard`s from the spec §4.2 table (Live feed scrolls to `#feed`; Journal calls `openSignIn` when signed out, as `NavbarV4`'s gated links do; Live feed's gloss is `speciesTodayGloss`, omitted when `null`); `Heard today`: while `loading` (from `useTodayFeed`) the now strip and Heard today render quiet placeholders and `todayView` is not consulted, so a first load never shows the quiet-day card (spec §4.5); once loaded, `VoiceCard`s, or when `quiet` the single card `Quiet so far today. Go outside. We'll tell you if something sings.`; then `<section id="feed">` with the Global/Following tabs (`role="tablist"`, `role="tab"`, `aria-selected`, shown when `showTabs`), the existing error banner, and a `FeedCardV4` per item. In `App.jsx`, the `/` route becomes `<BrandPage current={MapPage} v4={TodayV4} />`.
- [ ] **Step 2: Run** `npm test`, `npm run lint:ratchet`, `npm run build`. Expected: all exit 0. `current-brand check t9`. Expected: 32 `ok`.
- [ ] **Step 3: v4 capture:** `node scripts/visual/compare.mjs capture --dist .visual/t9/dist --out .visual/t9/shots-v4 --brand v4 --only map`. Expected: exit 0, no blocked request, and no `/api/insight` request on load. Compare `map-1280.png` by eye with the export's `screenshots/portal/01-home.png` and record the differences in the PR (expected ones: no mini spectrogram, "Heard today", no "See the map", fixture data).
- [ ] **Step 4: Manual audit:** `node scripts/visual/compare.mjs serve --dist .visual/t9/dist --brand v4`; in Chrome, run Lighthouse's accessibility audit on `/` (no failing audit), then a keyboard pass that reaches every door, voice card, tab and insight button in order; click one insight button on a card without a stored insight and confirm `/api/insight` is answered by the harness's fixture (`fixtures/api.mjs`) and the RPC by the fixture Supabase host, never production. Record the results in the PR.
- [ ] **Step 5: Commit** (`feat(v4): Today page at / under ?brand=v4`).
- [ ] **Step 6: PR 2 comparison on the committed head**, as Task 4 Step 5 with `.visual/pr2`. Expected: 32 `ok`, exit 0. Record it in the conformance record.
