# Portal v4 Today (Home) — design

- **Date:** 2026-12-07
- **Status:** draft. This writes up the design David approved in the 2026-12-06/07 sessions, for review.
  Amended 2026-12-07 during planning, against `origin/main` 02ec7af: the shared section loader in
  `mapSections.js` is reused instead of a new merge function, and its real failure behaviour is stated
  (§4.5); the feed derivation moves into `buildFeedItems`; plain modules take `minConfidence` as an
  argument; screenshot widths are the harness's 375 and 1280; the quiet day is tested through `todayView`
  instead of a new harness state; new tokens are defined in both blocks (§4.2); and accessibility is a contrast unit test plus a manual Lighthouse
  audit, instead of axe.
  Amended 2026-12-21 (D-10): the browser makes no insight write. Insight requests use the insight write
  lockdown's request bodies, and `/api/insight` is the only writer (§4.4).
  Amended 2026-12-26: the §4.6 audit, run on `main` 7fe6e6c after PR 2 merged, failed two Lighthouse
  audits (`label-content-name-mismatch` on the v4 nav lockup, `target-size` on the Listen cards' links).
  §4.6 now states both requirements, the audit's clock, and PR 3 (§7) fixes them.
- **Depends on:** `docs/superpowers/specs/2026-11-23-insight-write-lockdown-design.md` (§3.1, and the
  plan's client task). PR 1's insight work needs a `main` that contains the lockdown's client change, and
  this spec's branch is pushed only after the lockdown PR has merged.
- **Lane:** Specced. Depth: `standard` for every PR (no migration, no `api/` change, no control file).
- **Parent:** `docs/superpowers/specs/2026-11-21-portal-v4-foundation-design.md` (§7 page specs). This is
  the first page spec. The foundation's switch, `BrandPage`, `token()`, no-hex guard and screenshot harness
  are used as they are.
- **Design source:** the "Magora Mockups" artifact (hi-fi v3, v4 tokens, 20 Nov 2026),
  https://claude.ai/artifact/3DETVQXnHNokvDXitVDrqj, portal frame "Home" (`magora.app`). Its export
  (`magora-redesign-export.zip`: `SCREENS.md` § Portal, `screenshots/portal/01-home.png`) is outside the repo.
- **Successors:** (2) a places data model spec, then (3) a v4 Map spec built on places. This spec does not
  depend on either.

This document specifies; it implements nothing.

## 1. Why

The foundation put v4 behind `?brand=v4` with only the navbar redrawn. `/` still renders the current
`MapPage`. This spec gives v4 its Home: the mockup's door page, plus the live feed the current page
carries, so that flipping the default (foundation §8) loses nothing a visitor uses today.

**Success criteria (this spec is done when all hold):**

1. Under `?brand=v4`, `/` renders `TodayV4`: the poster hero with its now strip, the five poster doors,
   "Heard today", and the full feed with Global/Following tabs and on-click insights.
2. Under the current brand, every route renders unchanged: the screenshot comparison passes 32/32 `ok`
   after the data layer moves out of `MapPage`.
3. No test, fixture or screenshot run writes to production, and the browser makes no insight write
   (D-10). The insight request (§4.4) has a test that drives it against an injected fake `fetch`.
4. `npm test`, `npm run lint:ratchet`, `npm run build` and the no-hex guard pass.

## 2. Decisions (David, 2026-12-06 and 2026-12-07)

- **D-1 Scope.** This spec is v4 `/` only. Places and `/map` get their own specs, in that order.
- **D-2 Extras dropped.** The ACI "Soundscape activity" list, `EcologicalPipeline` and `EcologicalCommons`
  are not on v4 Home. Soundscape health later goes to the Place page's Steward tab; Pipeline and Commons
  to About. Those moves are not in this spec.
- **D-3 Feed kept.** The v4 Home keeps all four feed sources (node detections, mobile Listens, Listen
  sessions, queued Listens) and the Global/Following tabs, rendered as v4 cards **below** the mockup's
  content. The "Live feed" door scrolls to it.
- **D-4 Insights generate on click,** as now. Stored insights are shared and written once, by
  `/api/insight` alone (D-10); generation is not personalised (the request carries the detection, species, confidence, dawn-chorus flag and location
  only).
- **D-5 Voice cards** use the newest detection per node, with its stored insight as the voice line, and a
  plain fallback when there is none. No geolocation; the mockup's "Near you today" becomes "Heard today".
- **D-6 Shared data hook.** `MapPage`'s data layer moves into `src/lib/useTodayFeed.js`, used by both
  pages (approach A; copying it into v4 was rejected because it would drift from ongoing `MapPage` work).
- **D-7 "See the map" is hidden** until v4 `/map` exists. The Map spec adds it.
- **D-8 The `today` read is paginated** (§4.3), which also fixes the current page's species count on days
  over 1,000 detections.
- **D-9 Two PRs** (§7).
- **D-10 Match the insight write lockdown** (David, 2026-12-21). The v4 pages and the extraction make
  no client insight write and call no `set_*_insight` RPC. They send the lockdown's `{ kind, id }`
  bodies (`mobileInsightBody`, `sessionInsightBody`, and `nodeInsightRequest` with `kind` and `id`) to
  `POST /api/insight`, which returns a stored insight or generates and stores one. This replaces the
  client write-back this spec first carried over from the current pages.

## 3. Constraints

- Foundation rules hold: v4 code lives in `src/pages/v4/` and `src/components/v4/`; no current page or
  component imports from `v4/`; colours come from `var(--…)` or, for non-CSS sinks, `token()` at render
  time; no six-digit hex outside `src/styles/tokens.css`.
- `vite dev` proxies `/api` to production and previews use production Supabase. Visual checks use the
  harness's fixture server, never `vite dev`.
- Fonts under `public/fonts/v4/` are already excluded from the precache (foundation §4.4).

## 4. Design

### 4.1 Routing

In `src/App.jsx`, the `/` route becomes `<BrandPage current={MapPage} v4={TodayV4} />`. No other route
changes. The v4 nav (`NavbarV4`) is unchanged; its Map and Places links belong to their specs.

### 4.2 Page: `src/pages/v4/TodayV4.jsx`

A **door** (README "The one rule"): one poster moment, at the top. Top to bottom:

1. **Poster hero** (`PosterBand`). Olive ground, sand rays, grain, the desert horizon. Heading
   `Banner` "EVERY PLACE IS SPEAKING". Subline: "A network of listening posts, and people with phones,
   hearing the same places. Pick one and listen in."
2. **Now strip**, on the hero's right (stacked below the heading under 720 px). It shows the first item
   from `heardToday` (§4.3): live dot, `NODE NAME · TIME` in mono, then the voice line. The mockup's mini
   spectrogram is left out: no per-detection spectrogram exists. Hidden when `heardToday` is empty.
3. **Five doors** (`DoorCard`), using the existing `public/icons/*.webp`:

   | Door | Image | Target | Gloss |
   |---|---|---|---|
   | Live feed | `live_feed.webp` | scrolls to `#feed` | "N species heard across the network today" (§4.3) |
   | Journal | `journal.webp` | `/journal/me`; signed out, opens sign-in (as `NavbarV4`'s gated links) | "Your notes, and the places you follow" |
   | Add node | `add_node.webp` | `/add-node` | "Put a listening post on your land" |
   | About | `about.webp` | `/about` | "Who we are, and why places come first" |
   | Donate | `donate.webp` | `/donate` | "Keep the posts listening" |

   Door buttons carry no colour near the poster (README). The images are Noah's rasters in the old inks;
   recolouring is out of scope (§5).
4. **Heard today**: up to three `VoiceCard`s from `heardToday`, each showing the species photo (Wikipedia
   thumbnail, as now), `NODE NAME · TIME`, and the voice line. Each card links to `/node/:id`.
5. **Feed** (`id="feed"`): Global/Following tabs and all four sources, in the current order and grouping,
   each item rendered by `FeedCardV4`, a room card that takes the same props as the current
   `DetectionCard` / `MobileDetectionCard` / session card and keeps their insight button behaviour.

**New components** in `src/components/v4/`: `PosterBand` (rays, grain, horizon; horizon variant
`desert`), `Banner` (the `≡ … ≡` heading), `DoorCard`, `LiveDot`, `VoiceCard`, `FeedCardV4`. Their CSS goes
in `v4.css`, using only `var(--…)`. Measurements come from the export's `reference/components.css`; that
file is a reference, not copied code.

**Fonts and tokens.** Newsreader Italic and DM Mono (both OFL, Google Fonts) are self-hosted as `woff2`
under `public/fonts/v4/` and recorded in its `SOURCES.md`, loaded by `@font-face` referenced only from v4
rules, as Epilogue is.

New tokens go in **both** blocks, because `src/lib/tokens.test.mjs` requires every referenced token to be
defined in `:root`, and v4 to set every `:root` colour token:

- `--font-voice`: v4 `'Newsreader', serif` (italic face); `:root` `'DM Sans', sans-serif` (the current
  body family).
- `--font-mono`: v4 `'DM Mono', monospace`; `:root` `monospace`.
- Poster colours, named by role: `--c-poster-ground` (v4 olive `#494E3A`), `--c-poster-ray` (v4 sand
  `#D1D1A7`), `--c-poster-ink` (v4 cream `#F3EFE4`), `--c-poster-edge` (v4 black `#000000`), and
  `--c-live-dot` (v4 vermilion `#E0502A`). All are in the test's v4 palette. Their `:root` values reuse
  current values of the same role (`--c-forest-bg`, `--c-forest-border`, `--c-forest-text`, black, and
  `--c-forest-accent`'s value). No current page references them.

The test "the font tokens hold the current families" changes from three names to these five, and asserts
both new `:root` values; the v4 test asserts both v4 values. `--font-voice` is used only for a stored
insight's line (§4.3); nothing else is set in it.

### 4.3 Data: `src/lib/useTodayFeed.js`

The hook is a thin React wrapper. Its testable parts are plain functions:

- It reuses the existing section loader in `src/lib/mapSections.js` unchanged (`createMapSectionLoader`,
  `nextNodes`, `nodeCountForTabs`, `showFeedTabs`), so the per-section settling and the
  stale-result rule (#59, #64) stay exactly as they are.
- `todayQueries(supabase, todayStart)` (new, in `mapSections.js`) builds the section query map that
  `MapPage`'s `fetchData` builds inline today, with `today` replaced by `readTodaySpecies`.
- `readTodaySpecies(supabase, todayStart, minConfidence)` (new, in `mapSections.js`) does the paginated
  read below and resolves to `{ data, error }`, as every section query does.
- `buildFeedItems({ detections, mobile, sessions, queued, tab, followedNodeIds, followedHandles,
  minConfidence })` (new, `src/lib/feedItems.js`, pure) moves `MapPage`'s render-time feed derivation out
  unchanged: the following filter, the per-species dedupe with `isHiddenSpecies`, the confident non-hidden
  Listen and session filters, the queued items, and the newest-first sort. It returns the same `{ type,
  ts, key, d | m | s | item }` items. Both pages render from it.

Plain modules take `minConfidence` (and clients) as arguments rather than importing `src/lib/supabase.js`,
because that module creates the client from `import.meta.env` at import time and cannot load under
`node:test`. The hook passes `MIN_CONFIDENCE`.

The hook returns what `MapPage` reads today: nodes, detections, today's species, mobile detections, sessions, queued Listens, follows (signed
in), Wikipedia summaries, per-section loading and error, the insight map, and `requestInsight` for node
detections plus the session and mobile insight handlers. It keeps `MapPage`'s queries, per-section
settling (#64) and 30-second polling exactly. The ACI read stays in `MapPage`, the only user of it.

**Reads** (no new queries):

- `nodes` with the `detections!inner` existence join; `detections` (top 50, confidence ≥
  `MIN_CONFIDENCE`, not quarantined); `today` (species since local midnight); `public_mobile_detections`
  (50); `public_listen_sessions` (50); signed in: `journal_follows`, `listener_follows`,
  `listeners.handle`; queued Listens via `subscribeQueuedListens`; Wikipedia summaries.
- **`today` pagination.** The `today` read now uses keyset pagination, not offsets. Every page has the
  same filters (`detected_at >= todayStart`, confidence, range gate), ordered by `id`, `.limit(1000)`, and
  after the first page `id > lastId`. It stops at a page shorter than 1,000. It is capped at 20 pages.
  After 20 full pages, one more query (same filters, `.limit(1)`) checks for a further row: none means
  the read was complete; a row means the cap was passed, and the read resolves `{ data: null, error }`
  (it never throws), so the section shows its error state rather than a short count. This replaces
  a read that PostgREST silently caps at 1,000 rows.
- **The count is live, not a snapshot.** A row present for the whole read is counted exactly once: no
  page depends on an offset, so a deletion cannot shift a row across a page boundary. A row inserted or
  deleted during the read may or may not be counted (`detected_at` is node-supplied, so no time bound
  can exclude late uploads, and the browser's clock is not the server's). The next poll, 30 seconds
  later, includes it. The gloss and the cards' per-species counts are labelled as today's counts, not
  promised as exact at one instant.

**Selectors** (`src/lib/todaySelectors.js`, pure):

- `heardToday(detections, nodesById)`: the newest detection per node among the 50, today only (local
  midnight), newest first, at most three. Before choosing, it drops every detection the current feed drops:
  `isHiddenSpecies(speciesKey(d))` (`src/lib/hiddenSpecies.js`; Human vocal, Gunshot and the rest), as
  `MapPage`'s `dedupedDetections` does. So a hidden label never becomes the now strip or a `VoiceCard`; a
  node whose newest rows are all hidden shows its newest visible one, or is skipped. Fewer nodes heard
  means fewer items.
- `shouldGenerate(stored, state)`: false when the row already has stored insight text, or `state` is
  loading or already holds text; true otherwise. Every v4 card's insight button goes through it, so a
  click on a card with a stored insight shows that text and never calls `/api/insight`. The current
  cards' own checks (`DetectionCard`'s `insight` prop, `MobileDetectionCard`'s `d.insight ||
  insight?.text`) are unchanged.
- `voiceLine(item)`: when `item.insight` is set, its first sentence, with `voice: true`; otherwise
  `"<Common name> · <time>"` with `voice: false`. A `voice: true` line renders in `--font-voice` italic
  with the credit "FROM TODAY'S DATA"; a `voice: false` line renders in the body face with no credit.
  Nothing generates an insight on load.
- `speciesTodayGloss(today)`: "N species heard across the network today", from the unique species count;
  `null` when `today` is `null` (the read failed), and the door then shows no gloss line.
- `todayView(heard)`: `{ strip, cards, quiet }`. `strip` is `heard[0]` or `null`; `cards` is `heard`;
  `quiet` is true when `heard` is empty. `TodayV4` renders only from it, so the quiet-day state (§4.5) is
  decided by a tested function rather than a screenshot.

### 4.4 Insight requests

The browser writes nothing. Each of the three insight requests is reached only by a click on a feed
card's insight button, and `/api/insight` decides whether to store the text (lockdown §3.2):

| Card | Request body (from the lockdown's client change) |
|---|---|
| Node detection | `nodeInsightRequest(d, node)`, carrying `kind: 'node_detection'` and `id` |
| Mobile detection | `mobileInsightBody(m)` (`kind: 'mobile_detection'`) |
| Listen session | `sessionInsightBody(s)` (`kind: 'listen_session'`) |

**Testing without the network:** `npm test` is plain `node:test` with no React renderer, so the request
moves out of the three callers into one plain function, `postInsight(body, { fetch })` in
`src/lib/insightClient.js`. It posts `body` as JSON to `/api/insight`, throws on a non-OK response, and
resolves to the response's `insight` text. It takes no Supabase client, so it cannot write. `MapPage`'s
`requestInsight`, `useEcosystemInsight` and `useSessionInsight` keep their loading/text/error state and
call `postInsight` with the body builder's output, unchanged; their other caller, `JournalPage`, is
unchanged. Tests call `postInsight` with a fake `fetch` that records calls and never touches the network.
The lockdown's own test, that no `src/` file calls a `set_*_insight` RPC, keeps covering the new files.
The screenshot harness already fails any request its fixtures do not cover (foundation Review Focus 1),
so a capture cannot reach `/api` or Supabase.

### 4.5 States

- **Loading:** hero and doors render at once; the now strip, Heard today and feed show quiet placeholders.
- **Quiet day** (`heardToday` empty): the now strip is hidden; Heard today shows one card: "Quiet so far
  today. Go outside. We'll tell you if something sings."
- **A failed poll:** exactly as now, through the shared loader. A failed `nodes` read keeps the last node
  list and tab count (#59). A failed feed section (`detections`, `mobile`, `sessions`) applies as empty;
  the error banner shows when all three fail, and a partial failure is logged and flagged as now. A
  failed `today` read sets the count to `null`.
- **A failed insight:** the card's existing retry state.

### 4.6 Accessibility

- `Banner`'s `≡` bars are `aria-hidden`; the heading is a real `h1` (hero) or `h2` (sections).
- Each door is one link whose accessible name is its label plus gloss; its image has `alt=""`.
- `LiveDot` carries visually hidden text "live".
- The feed tabs keep `role="tablist"` / `role="tab"` / `aria-selected`.
- Contrast: the text/ground pairs this page uses meet WCAG AA (4.5:1 for body text, 3:1 for text 24 px
  and up), pinned by a unit test that reads the v4 values from `src/styles/tokens.css`. The pairs are
  named in the plan from the tokens `v4.css` uses: hero text on the poster ground, door glosses and mono
  labels on cream, voice and body text on the card ground.
- The v4 nav's home link keeps its accessible name "Magora Project home", and that name contains the
  lockup's visible text (WCAG 2.5.3): `Lockup` renders a space between "Magora" and "Project", so the
  visible text reads "Magora Project", not "MagoraProject". The lockup's rendered size does not change.
- Every link in a Listen card (`.v4-fc-listen`: the "Listened by" link and each species link) is at least
  24 px tall (WCAG 2.5.8): `display: inline-block`, `min-height: 24px`, `line-height: 24px`, and the
  species list's gap is 0 inside Listen cards, so each row is 24 px instead of 21 px. Node cards are
  unchanged.
- A manual audit is recorded in the PR: Chrome's Lighthouse accessibility audit on the v4 `/` served by
  the harness's `serve` (fixtures, no production), with no failing audit, and a keyboard pass reaching
  every door, card, tab and insight button in order. The audit runs with the page clock at the fixtures'
  `NOW` (`fixtures/supabase.mjs`) and `timezoneId: 'UTC'`, as `capture` does: on the real clock `serve`
  shows the quiet-day card and no voice cards, so the pass could not reach them. It may run headless
  (Playwright's Chromium, Lighthouse over CDP, routed through the harness's own fixtures) if the PR says
  so. No axe dependency is added: it would change `package.json`, a control file.

## 5. Out of scope

The v4 nav's Map and Places links; places; `/map`; "See the map"; the mockup's mini spectrogram and
"this hour" count; geolocation; recolouring the poster rasters and the Listen badge (Noah's masters); the
ACI list, Pipeline and Commons; any server-side generation of voice lines.

## 6. Testing

- **Unit** (`*.test.mjs`, run by `npm test`):
  - `postInsight` with a fake `fetch`: it posts exactly the body it is given (each of the three builders'
    output in §4.4) to `/api/insight` and resolves the response's `insight`; a non-OK response throws.
  - `shouldGenerate`: false for stored text (with and without a state), for loading, and for generated
    text; true only for no stored text and no state, or an error state (retry). The v4 click handler is
    tested as `onInsightClick(item, state, request)`, a plain function: with stored text it calls the fake
    `request` zero times; without, once.
  - `readTodaySpecies` against a fake client: every page carries the same filters and `id > lastId` from
    the previous page, and no page uses an offset; a row deleted from the fake between pages does not
    cause a later row to be skipped; it stops at a short page; exactly 20 full pages is a complete read; passing the cap resolves
    `{ data: null, error }`.
  - `todayQueries`: builds every `MAP_SECTIONS` name, and `today` calls `readTodaySpecies`.
  - `buildFeedItems`: on Global, all four sources newest first; on Following, only followed nodes and
    handles plus queued items; a hidden species and a duplicate species key are dropped; a Listen or
    session with no confident non-hidden ID is dropped.
  - `todaySelectors`: newest per node, today only, at most three; a node whose newest row is hidden shows
    its newest visible row, and a node with only hidden rows is skipped; `voiceLine` both branches;
    `speciesTodayGloss` including `null`; `todayView` for empty and non-empty input.
  - Contrast (§4.6).
- **Screenshots** (foundation harness): current brand 32/32 `ok` against the merge base after the
  extraction (PR 1), and again in PR 2. v4 captures of `/` at the harness widths (375 and 1280 px) on
  the fixtures, with no blocked request. A by-eye check of the 1280 capture against the export's
  `screenshots/portal/01-home.png` is recorded in the PR. No new harness state is added: the quiet day is
  covered by `todayView`'s test.
- **Accessibility:** the manual audit in §4.6.

## 7. PRs

1. **Extraction and `today` pagination:** `postInsight`, `todayQueries`, `readTodaySpecies`,
   `buildFeedItems` and `useTodayFeed`. `MapPage`, `useEcosystemInsight` and `useSessionInsight` consume
   them; no visual change (32/32). Tests for the plain functions. `standard`, `specced`. Built on a
   `main` that contains the lockdown's client change, and pushed only after the lockdown PR merges.
2. **v4 Today.** Fonts and tokens (§4.2), the v4 components, `todaySelectors`, the contrast test,
   `TodayV4`, and the `/` route wiring. `standard`, `specced`.
3. **Accessibility fixes** (added 2026-12-26): the lockup space and the Listen-card link size (§4.6),
   then the §4.6 audit again on the PR head. Current brand stays 32/32 `ok`; the v4 `/` captures change
   (Listen cards 27 px taller at 1280 px) and the PR records it. `standard`, `specced`.

All three link this spec and the plan.
