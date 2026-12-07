# Portal v4 Today (Home) — design

- **Date:** 2026-12-07
- **Status:** draft. This writes up the design David approved in the 2026-12-06/07 sessions, for review.
- **Lane:** Specced. Depth: `standard` for both PRs (no migration, no `api/` change, no control file).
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
3. No test, fixture or screenshot run writes to production. Each of the three write paths (§4.4) has a
   test that drives it against injected fakes.
4. `npm test`, `npm run lint:ratchet`, `npm run build` and the no-hex guard pass.

## 2. Decisions (David, 2026-12-06 and 2026-12-07)

- **D-1 Scope.** This spec is v4 `/` only. Places and `/map` get their own specs, in that order.
- **D-2 Extras dropped.** The ACI "Soundscape activity" list, `EcologicalPipeline` and `EcologicalCommons`
  are not on v4 Home. Soundscape health later goes to the Place page's Steward tab; Pipeline and Commons
  to About. Those moves are not in this spec.
- **D-3 Feed kept.** The v4 Home keeps all four feed sources (node detections, mobile Listens, Listen
  sessions, queued Listens) and the Global/Following tabs, rendered as v4 cards **below** the mockup's
  content. The "Live feed" door scrolls to it.
- **D-4 Insights generate on click,** as now. Stored insights are shared and written once; generation is
  not personalised (the request carries the detection, species, confidence, dawn-chorus flag and location
  only).
- **D-5 Voice cards** use the newest detection per node, with its stored insight as the voice line, and a
  plain fallback when there is none. No geolocation; the mockup's "Near you today" becomes "Heard today".
- **D-6 Shared data hook.** `MapPage`'s data layer moves into `src/lib/useTodayFeed.js`, used by both
  pages (approach A; copying it into v4 was rejected because it would drift from ongoing `MapPage` work).
- **D-7 "See the map" is hidden** until v4 `/map` exists. The Map spec adds it.
- **D-8 The `today` read is paginated** (§4.3), which also fixes the current page's species count on days
  over 1,000 detections.
- **D-9 Two PRs** (§7).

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
rules, as Epilogue is. The v4 token block gains `--font-voice` (Newsreader Italic) and `--font-mono`
(DM Mono). The `:root` block does not: the test "v4 sets every :root colour token" requires only that
v4 covers `:root`, and these names are read only from v4 rules. `--font-voice` is used only for a stored insight's line (§4.3); nothing else is set in it.

### 4.3 Data: `src/lib/useTodayFeed.js`

The hook is a thin React wrapper. Its testable parts are plain functions beside it: `todayQueries(supabase,
todayStart)` builds the section queries, `readTodaySpecies(supabase, todayStart)` does the paginated read,
and `mergeSections(prev, settled)` applies one poll's results, keeping a failed section's previous data.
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
  after the first page `id > lastId`. It stops at a page shorter than 1,000. It is capped at 20 pages;
  past the cap it throws, and the section shows its error state rather than a short count. This replaces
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
- `speciesTodayGloss(today)`: "N species heard across the network today", from the unique species count.

### 4.4 Write paths

Exactly the three that exist now, all reached only by a click on a feed card's insight button:

| Card | Request | Write |
|---|---|---|
| Node detection | `POST /api/insight` (`nodeInsightRequest`) | `rpc('set_node_detection_insight', { detection_id, insight_text })` |
| Mobile detection | `POST /api/insight` (`useEcosystemInsight`) | `rpc('set_detection_insight', { detection_id, insight_text })` |
| Listen session | `POST /api/insight` (`useSessionInsight`) | `rpc('set_session_insight', { session_id, insight_text })` |

Each RPC writes only when the stored value is null. **Testing without production writes:** `npm test` is
plain `node:test` with no React renderer, so the request-and-write logic moves out of the hooks into plain
async functions in `src/lib/insightWrites.js`: `nodeInsight(d, node, clients)`, `mobileInsight(m,
clients)` and `sessionInsight(s, clients)`. Each takes `clients = { fetch, supabase }`, posts to
`/api/insight`, throws on a non-OK response, fires its RPC, and returns the text. The request bodies are
byte-for-byte what the hooks send today. `MapPage`'s `requestInsight`, `useEcosystemInsight` and
`useSessionInsight` become thin wrappers that hold the loading/text/error state and pass the real
clients; their other caller, `JournalPage`, is unchanged. Tests call the plain functions with fakes that
record calls and never touch the network. The screenshot harness already fails any request its fixtures do not cover (foundation
Review Focus 1), so a capture cannot reach `/api` or Supabase.

### 4.5 States

- **Loading:** hero and doors render at once; the now strip, Heard today and feed show quiet placeholders.
- **Quiet day** (`heardToday` empty): the now strip is hidden; Heard today shows one card: "Quiet so far
  today. Go outside. We'll tell you if something sings."
- **A failed poll:** each section keeps its last good data, as now; the existing error banner shows only
  when all three feed reads fail.
- **A failed insight:** the card's existing retry state.

### 4.6 Accessibility

- `Banner`'s `≡` bars are `aria-hidden`; the heading is a real `h1` (hero) or `h2` (sections).
- Each door is one link whose accessible name is its label plus gloss; its image has `alt=""`.
- `LiveDot` carries visually hidden text "live".
- The feed tabs keep `role="tablist"` / `role="tab"` / `aria-selected`.
- Contrast: cream on olive (hero text), the door glosses, and the mono labels meet WCAG AA, checked by
  axe on the v4 capture of `/`; a keyboard pass reaches every door, card, tab and insight button in order.

## 5. Out of scope

The v4 nav's Map and Places links; places; `/map`; "See the map"; the mockup's mini spectrogram and
"this hour" count; geolocation; recolouring the poster rasters and the Listen badge (Noah's masters); the
ACI list, Pipeline and Commons; any server-side generation of voice lines.

## 6. Testing

- **Unit** (`*.test.mjs`, run by `npm test`):
  - `insightWrites` with fake `fetch` and `supabase`: each function in §4.4 sends the expected request
    body, then calls the named RPC with the expected arguments; a non-OK `/api/insight` response throws
    and calls no RPC.
  - `shouldGenerate`: false for stored text (with and without a state), for loading, and for generated
    text; true only for no stored text and no state, or an error state (retry). The v4 click handler is
    tested as `onInsightClick(item, state, request)`, a plain function: with stored text it calls the fake
    `request` zero times; without, once.
  - `readTodaySpecies` against a fake client: every page carries the same filters and `id > lastId` from
    the previous page, and no page uses an offset; a row deleted from the fake between pages does not
    cause a later row to be skipped; it stops at a short page; passing the cap throws.
  - `mergeSections`: a failed section keeps its previous data; a settled one replaces it.
  - `todaySelectors`: newest per node, today only, at most three; a node whose newest row is hidden shows
    its newest visible row, and a node with only hidden rows is skipped; `voiceLine` both branches;
    `speciesTodayGloss`.
- **Screenshots** (foundation harness): current brand 32/32 `ok` against the merge base after the hook
  extraction. v4 captures of `/` at 1280 and 390 px against the fixtures, plus a new named state
  `today-empty` (no detections today). A by-eye check of the 1280 capture against the export's
  `screenshots/portal/01-home.png` is recorded in the PR.
- **Accessibility:** axe on the v4 capture of `/` reports no serious or critical violation; the keyboard
  pass in §4.6.

## 7. PRs

1. **`useTodayFeed` and `insightWrites` extraction, and `today` pagination.** `MapPage`,
   `useEcosystemInsight` and `useSessionInsight` consume them; no visual change (32/32). Tests for the
   plain functions and write paths. `standard`, `specced`.
2. **v4 Today.** Fonts and tokens (§4.2), the v4 components, `todaySelectors`, `TodayV4`, the `/` route
   wiring, the `today-empty` state. `standard`, `specced`.

Both link this spec and the plan.
