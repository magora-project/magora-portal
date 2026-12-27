# On-demand endpoint bounds Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bound what the public pulse, narrative, report, insight and regional-species endpoints can write or spend, and stop partial reports from being published as final.

**Architecture:** Request checks live in one small module, `api/_lib/params.js`, and the session check moves from `register-node` to `api/_lib/caller.js`. Pulse, report and insight each enforce their own bound in the shared function their handlers call. The client sends the user's token only on the insight requests that can need it. No migration, no new environment variable.

**Tech Stack:** Node ESM, `node:test` (including `mock.timers` for `Date`), Vercel functions, React.

**Spec:** `docs/superpowers/specs/2026-12-26-ondemand-endpoint-bounds-design.md`

## Global Constraints

- Depth `subtle-correctness`. One PR covers Tasks 1-6. No control file changes.
- Tests stub `globalThis.fetch`; a request to a host the test did not name fails the test. No test reaches the network.
- Every rejection (400, 401, 404, 503) happens before any paid call: no Anthropic, eBird, Nominatim or iNaturalist request.
- Error bodies are `{ error: <string> }`, as today.
- A body `window` on pulse or narrative is ignored, not refused.
- Partial report reuse: 6 hours (`REPORT_PARTIAL_TTL_MS`). Save margin before a period's end: 5 minutes (`REPORT_SAVE_MARGIN_MS`). Notes cap: 1,000 characters.
- Each changed behaviour is seen failing on the old code first; keep that output for the PR.
- Never send a test request to production from a task; Task 7 owns those.

## Review Focus

- A request that crosses midnight UTC between the cache read and the store: one window is resolved once per request and used for both. Pinned in Task 1 (`one window per request`).
- A signed-in user whose Listen is public but not yet readable (the read fails once): gets an unsaved insight, not an error. Pinned in Task 4 (`a failed view read with a valid token generates and saves nothing`).
- A Listen with no recognised birds: a signed-in preview must still work from the server-fetched nearby species. Pinned in Task 4 (`no species, nearby found`).
- An expired session in the browser: the insight request goes out without a header and the card shows its error state; nothing throws. Pinned in Task 5 (`accessToken` returns null when `getSession` rejects).
- Coordinates typed as `1e2`, `0x10` or an empty string: refused, not read as 100, 16 or 0. Pinned in Task 6.

---

### Task 1: Request checks, and pulse and narrative bounds

**Files:**
- create: `api/_lib/params.js`
- create: `api/_lib/params.test.mjs`
- create: `api/pulse-ondemand.test.mjs`
- modify: `api/_pulse/core.js`
- modify: `api/pulse-ondemand.js`
- modify: `api/narrative-ondemand.js`
- existing: `api/_pulse/sources.js`
- existing: `api/_pulse/payload.js`
- command: `node api/_lib/params.test.mjs`
- command: `node api/pulse-ondemand.test.mjs`

**Interfaces:**
- Consumes: `nodeCoords(nodeId) -> { node, lat, lon }` from `api/_pulse/sources.js`; `SURFACES` from `api/_pulse/payload.js`.
- Produces, in `api/_lib/params.js`:
  - `isUuid(value) -> boolean`: true only for a string matching the `UUID` regex now in `api/insight.js`.
  - `isReportDate(cadence, value) -> boolean`: spec §3.2 "Dates". `undefined` is true.
  - `parseCoord(value, limit) -> number | null`: spec §3.4. A string matching `/^[+-]?\d+(\.\d+)?$/` whose absolute value is at most `limit`; anything else is null.
- Produces: `pulseOnDemand(nodeId, surface = DEFAULT_SURFACE)`. `resolveWindow` and `pulseBatch` keep their signatures.

- [ ] **Step 1: Write the failing test** `api/_lib/params.test.mjs`:
  - `isUuid`: true for `'3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5b'` and its upper-case form; false for `''`, `undefined`, `null`, `[uuid]`, `uuid + '&x=1'`, `'n1'`.
  - `isReportDate`: for every cadence, true for `undefined` and `'2026-12-26'`, false for `'2026-02-30'`, `'2026-13-01'`, `'+002026-12-26'`, `'2026-1-5'`, `''`, `null`, `20261226`, `['2026-12-26']`. `'2026-winter'` is true only for `seasonal`; `'2026'` only for `annual`; `'2026-monsoon'` is false for all.
  - `parseCoord`: `('0', 90) === 0`, `('-105.27', 180) === -105.27`, `('90', 90) === 90`; null for `'90.01'` with 90, `''`, `' 1'`, `'1e2'`, `'0x10'`, `'NaN'`, `'1&key=x'`, `['1','2']`, `undefined`, `1`.
- [ ] **Step 2: Run it.** Expected: FAIL, the module does not exist.
- [ ] **Step 3: Implement** `api/_lib/params.js`. A calendar date is real when `new Date(value + 'T00:00:00.000Z').toISOString().slice(0, 10) === value`, with an invalid date handled as false.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Write the failing test** `api/pulse-ondemand.test.mjs`, driving both handlers with `mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T12:00:00Z') })`. The fetch stub answers Supabase paths from a route table (as `withFetch` in `api/insight.test.mjs`), echoes `rpc/upsert_pulse` arguments back as a row with an `id`, and records every call. Route data for "active node": a `nodes` row with `is_active: true` and one unseen species in `detections`, so generation stores at least one pulse. Cases:
  - `body window is ignored`: body `window: { start: '2020-01-01T00:00:00Z', end: '2020-01-02T00:00:00Z', cadence: 'x' }`; every `pulses?` read and every `upsert_pulse` body uses `2026-12-26T00:00:00.000Z`, `2026-12-27T00:00:00.000Z` and `on_demand`.
  - `one window per request`: the stub moves the clock to `2026-12-27T00:00:01Z` while answering the `pulses?` read; every `upsert_pulse` body still has the `2026-12-26` window.
  - `bad node_id is 400 with no fetch`: `undefined`, `'n1'`, `[ID]`, `ID + '&select=*'`, on both handlers.
  - `narrative refuses an unknown surface`: `surface: 'nope'` returns 400 with no fetch.
  - `a node that is not active generates nothing`: for `is_active: false`, `is_active: null`, no row, and a 500 on the `nodes?` read. Pulse returns 200 with `pulse: null`, `selected: null`; narrative returns 200 with `pulse: null, narrative: null`; no `rpc/` call, no Anthropic call.
  - `a fresh cached pulse is served for an inactive node`: a `pulses` row generated an hour ago is returned, with no `rpc/` call.
  - `pulseBatch keeps its window`: called directly with a 2026-12-25 window and `suppressAlert: true`; `upsert_pulse` bodies carry that window.
- [ ] **Step 6: Run it.** Expected: FAIL on the window, node_id, narrative surface and not-active cases. `one window per request` and the last two may pass already; they guard existing behaviour.
- [ ] **Step 7: Implement.** Drop `window` from `pulseOnDemand`; on a cache miss, check `node?.is_active` before `runCore` and return the existing quiet shape. Both handlers check `isUuid`; narrative checks `SURFACES`. Update the header comments in all three files that describe `window` and "no cron secret" to state the new contract.
- [ ] **Step 8: Run both tests.** Expected: PASS.
- [ ] **Step 9: Commit** (`fix(api): on-demand pulses use the current day and active nodes only`).

### Task 2: Reports: partial periods refresh, final periods are rebuilt

**Files:**
- create: `api/report-ondemand.test.mjs`
- modify: `api/_report/payload.js`
- modify: `api/_report/generate.js`
- modify: `api/report-ondemand.js`
- existing: `api/_lib/params.js`
- existing: `api/_report/report-v11.test.mjs`
- command: `node api/report-ondemand.test.mjs`
- command: `node api/_report/report-v11.test.mjs`

**Interfaces:**
- Consumes: `isUuid`, `isReportDate` from Task 1.
- Produces, in `api/_report/payload.js`: `resolveReportWindow(cadence, dateOrKey, lat) -> { start, end, cadence, period_key }`, dispatching to the three existing resolvers; `resolvePeriodKey` returns its `period_key`.
- Produces, in the same file: `buildReport(nodeId, cadence, dateOrKey, window)`, passing `window` to `buildDailyReport(nodeId, date, window)`, `buildSeasonalReport(nodeId, dateOrKey, window)` and `buildAnnualReport(nodeId, dateOrKey, window)`. A builder given a `window` uses it and resolves nothing, so the payload always covers the period whose end decides freshness and saving. Without one it resolves as today.
- Produces, in `api/_report/generate.js`:
  - `REPORT_PARTIAL_TTL_MS = 6 * 60 * 60 * 1000`, `REPORT_SAVE_MARGIN_MS = 5 * 60 * 1000`.
  - `isReportCurrent(row, windowEnd, now) -> boolean`: the first two freshness rules of spec §3.2, plus the existing narrative and `narrated_at >= generated_at` conditions. `windowEnd` is an ISO string, `now` is milliseconds.
  - `maySaveReport(startedAt, windowEnd, now) -> boolean`: true when `startedAt >= end`, or when `end - now > REPORT_SAVE_MARGIN_MS`.
  - `generateReportForNode` keeps its signature and return shape.

- [ ] **Step 1: Write the failing test** `api/report-ondemand.test.mjs`. Pure cases, with `end = '2026-12-27T00:00:00.000Z'`:
  - `isReportCurrent`: generated 5h59m ago, before the end: true. Exactly 6h ago, before the end: true. 6h and 1 ms ago: false. Generated 23:59:59 with `now` 00:01 after the end: false. Generated exactly at the end, `now` ten days later: true. No narrative, or `narrated_at` older than `generated_at`: false.
  - `maySaveReport`: started and finishing with 5 min + 1 ms left: true; exactly 5 min left: false; started before the end and finished after: false; started exactly at the end: true.
  - `resolveReportWindow`: daily `2026-12-26` ends `2026-12-27T00:00:00.000Z`; seasonal `2027-winter` at lat 40 ends `2027-03-01T00:00:00.000Z`; seasonal `2027-winter` at lat -40 ends `2027-09-01T00:00:00.000Z`; annual `2026` ends `2027-01-01T00:00:00.000Z`.
- [ ] **Step 2: Add the handler cases,** with `Date` mocked and a stub serving an active node, one detection in the window, a configurable `node_reports` row and an Anthropic reply. For each cadence (`daily` `2026-12-26`, `seasonal` `2027-winter`, `annual` `2026`):
  - `a partial row under 6 hours is served`: no Anthropic call, `cached: true`.
  - `a partial row over 6 hours is rebuilt`: one Anthropic call, one `rpc/set_node_report`.
  - `a partial row is rebuilt after the period ends`: clock 1 hour after the end, row generated 30 minutes before the end; one Anthropic call, one save.

  And once each, daily:
  - `an inactive node's partial row is still served`: past the end, `is_active: false`; the row is returned, no Anthropic call.
  - `an unknown or unreadable node authors nothing`: no row, `nodes?` answering `[]` and then 500; `report: null`, no Anthropic call.
  - `a build that crosses the end is returned but not saved`: clock 23:50 at the start, moved to 00:01 by the Anthropic stub; 200 with the text, no `rpc/` call.
  - `one window per report` (seasonal, not daily): a node at latitude -40, `date: '2027-winter'`, clock 2027-07-01, no cached row; the first `nodes?` read succeeds and every later one answers 500. The report is generated, because the `is_active` check reuses the first read. The saved `p_payload.window` runs from `2027-06-01T00:00:00.000Z` to `2027-09-01T00:00:00.000Z`, and `p_period_key` is `2027-winter`.
  - `a failed rebuild leaves the row alone`: an old partial row and an Anthropic 500; 502, no `rpc/` call.
  - `bad input is 400 with no fetch`: `node_id: 'n1'`; `date` of `'2026-02-30'`, `'+002026-12-26'`, `20261226`, `['2026-12-26']`; `date: '2026-winter'` with `cadence: 'daily'`.
- [ ] **Step 3: Run it.** Expected: FAIL. The pure cases fail on missing exports; import with a namespace import so the handler cases still run, and record which of them fail on the old code.
- [ ] **Step 4: Implement** the exports above, then `generateReportForNode`: resolve the window once; serve the row if `isReportCurrent`; otherwise read the node (reusing the seasonal read), and when `!node?.is_active` serve the row if it has a fresh narrative by the old test, else return `report: null`; note `startedAt` before `buildReport`, and pass it the resolved window; call `sbRpcService` only when `maySaveReport`. Validate in the handler. Update the comments above the cache check and the `is_active` check, and the file header's definition of "fresh", to match.
- [ ] **Step 5: Run both commands.** Expected: PASS.
- [ ] **Step 6: Commit** (`fix(report): rebuild partial reports instead of freezing them`).

### Task 3: One shared session check

**Files:**
- create: `api/_lib/caller.js`
- create: `api/register-node.test.mjs`
- modify: `api/register-node.js`
- command: `node api/register-node.test.mjs`

**Interfaces:**
- Produces: `verifyCaller(url, anonKey, req, signInMessage) -> Promise<{ userId: string } | { error: string, status: 401 | 503 }>`. No bearer token: `signInMessage`, 401, no fetch. Rejected token or no user id: `'Invalid or expired session'`, 401. The auth request throws: `'Could not check your session, try again'`, 503.

- [ ] **Step 1: Write the test** `api/register-node.test.mjs` against the handler, with the env vars it needs set and restored:
  - `no token is 401`: error `'Sign in to register a node'`, no fetch.
  - `no headers object is 401`, no fetch.
  - `a rejected token is 401`: auth stub answers 403; `provision-node` is not called.
  - `an unreachable auth service is 503`: auth stub throws; `provision-node` is not called.
  - `owner_id comes from the token`: body `owner_id: 'someone-else'`, auth answers `{ id: 'u1' }`; the `provision-node` body has `owner_id: 'u1'`.
- [ ] **Step 2: Run it.** Expected: FAIL on `no headers object` and `unreachable` (both throw today); the rest PASS.
- [ ] **Step 3: Implement.** Move `verifyCaller` with its comment into `api/_lib/caller.js`, reading `req.headers?.authorization`; `register-node` imports it and passes `'Sign in to register a node'`.
- [ ] **Step 4: Run it.** Expected: PASS, 5 tests.
- [ ] **Step 5: Commit** (`refactor(api): share the session check`).

### Task 4: Insight: caller-supplied text needs a signed-in user

**Files:**
- modify: `api/insight.js`
- modify: `api/insight.test.mjs`
- existing: `api/_lib/caller.js`
- existing: `api/_lib/params.js`
- existing: `api/_insight/vocabulary.mjs`
- existing: `api/_insight/nearby.mjs`
- command: `node api/insight.test.mjs`
- command: `node api/insight-batch.test.mjs`

**Interfaces:**
- Consumes: `verifyCaller` (Task 3), `isUuid` (Task 1), `sanitizeListenRow`, `fetchSpeciesCounts`, `nearbyPromptBlock`.
- Produces: `insightForKind(body, req = {}) -> Promise<{ status, body }>`; `insightFromCaller(body, req) -> Promise<{ status, body }>`, used by `mobile: true` and by the Listen fall-through; `NOTES_MAX = 1000`. `buildMobileInsightPrompt`, `buildNodeInsightPrompt`, `generateInsight`, `INSIGHT_MODEL` and `KINDS` are unchanged: `scripts/eval-insight-models.mjs` and `api/insight-batch.js` import some of them.

- [ ] **Step 1: Extend `withFetch`** in `api/insight.test.mjs`: `opts.auth` answers `https://sb.test/auth/v1/user` with `{ status, body }` or throws when it is `'throw'`; with no `opts.auth`, an auth request is an unexpected fetch and fails the test, which proves public rows make no auth call.
- [ ] **Step 2: Write the failing tests.** `SIGNED_IN = { headers: { authorization: 'Bearer t' } }`; the valid auth reply is `{ status: 200, body: { id: 'u1' } }`; `PREVIEW` is a valid `mobile: true` body with `detected_at`, coordinates and one `American Robin`.
  - `caller text without a token is 401 and pays for nothing`: for `PREVIEW`, for each Listen kind with an empty view, for a view answering 500, and for a row with `detected_at: 'yesterday'`. No Anthropic, eBird, Nominatim or iNaturalist call. Set `EBIRD_API_KEY` in this test.
  - `a rejected token is 401; an unreachable check is 503`: same assertions on calls.
  - `a signed-in preview generates and saves nothing`: 200, one Claude call, no `rpc/`.
  - `a failed view read with a valid token generates and saves nothing`.
  - `the signed-in prompt is bounded`: species `Injected Bird`, `habitat_type: 'spam'`, `nearby: { total_species: 9, groups: [], top: [{ name: 'InjectedTaxon', iconic: 'Plantae' }] }`, and `observer_notes` of 1,000 `n` characters followed by `TAIL`. The prompt matches none of `Injected Bird`, `spam`, `InjectedTaxon`, `TAIL`, and contains the 1,000 `n`s. `observer_notes: { a: 1 }` is dropped without throwing.
  - `no species, nearby found`: `species: []` with `opts.inat = ONE_PLANT`; 200 and the prompt contains `Gambel Oak`.
  - `a signed-in body with no timestamp is 400` with no Claude call.
  - `an unreadable node detection is 404, signed in or not`: no Claude call and no auth call.
  - `a body with neither kind nor mobile is 400`: `{ species_name: 'American Robin', location: 'x' }` and `{ detection_id: 'd1' }`; no fetch at all.
- [ ] **Step 3: Update the tests this replaces:** `a row not in the view…`, the two `view read generates…` cases, `a row the sanitizer refuses…` and `a request with no kind takes the legacy path…` now pass `SIGNED_IN`, a valid `opts.auth` and a `detected_at`; the sanitizer case uses a known label and checks the prompt came from the body.
- [ ] **Step 4: Run it.** Expected: FAIL on the new cases except `a signed-in preview generates…`; record the output.
- [ ] **Step 5: Implement** spec §3.3. `insightFromCaller` checks the token first (`'Sign in to generate an insight for this Listen'`), then `sanitizeListenRow(body, 'detected_at')` (400 on failure), then fetches nearby exactly as the public-row path does; extract that shared step rather than copying it. Replace the local `UUID` with `isUuid`. Rewrite the comments above `insightForKind` that say an unreadable row is generated from the client's fields.
- [ ] **Step 6: Run both commands.** Expected: PASS.
- [ ] **Step 7: Commit** (`fix(api): insights on caller text need a signed-in user`).

### Task 5: Client sends the token on insight requests

**Files:**
- create: `src/lib/accessToken.js`
- create: `src/lib/accessToken.test.mjs`
- modify: `src/lib/insightClient.js`
- modify: `src/lib/insightClient.test.mjs`
- modify: `src/lib/useEcosystemInsight.js`
- modify: `src/lib/listenSession.js`
- modify: `src/components/ListenModal.jsx`
- command: `node src/lib/accessToken.test.mjs`
- command: `node src/lib/insightClient.test.mjs`
- command: `node src/lib/insightRequests.test.mjs`
- command: `npm run lint:ratchet`
- command: `npm run build`

**Interfaces:**
- Produces: `accessToken(client) -> Promise<string | null>` in `src/lib/accessToken.js`, from `client.auth.getSession()`; null when there is no session or the call rejects. It imports nothing, so Node can test it.
- Produces: `postInsight(body, { fetch, accessToken = null })`. With a token it adds `Authorization: Bearer <token>`; without one the headers are exactly today's.

- [ ] **Step 1: Write the failing tests.** `accessToken`: returns the token; null for `{ data: { session: null } }`; null when `getSession` rejects. `postInsight`: with `accessToken: 't'` the headers equal `{ 'Content-Type': 'application/json', Authorization: 'Bearer t' }`; with `null` they equal `{ 'Content-Type': 'application/json' }`. A source check in `src/lib/insightClient.test.mjs`, in the style of its last test: `useEcosystemInsight.js` passes `accessToken` in both `postInsight` calls; `ListenModal.jsx` calls `postInsight(` with `accessToken`, contains no `fetch('/api/insight'`, and its notes `<textarea` has `maxLength={1000}`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Both hooks and the `ListenModal` preview call `postInsight` with `await accessToken(supabase)`. `buildSessionInsightPayload` drops its `nearby` parameter and field, which the server now ignores, along with the import that leaves unused; `ListenModal` keeps its own `nearby` state for display. `useTodayFeed` node cards, `NodePage` and `storeSessionInsight` are unchanged.
- [ ] **Step 4: Run every command.** Expected: PASS, exit 0.
- [ ] **Step 5: Commit** (`feat(listen): send the session with insight previews`).

### Task 6: Regional species: checked coordinates and an edge cache

**Files:**
- create: `api/regional-species.test.mjs`
- modify: `api/regional-species.js`
- modify: `src/pages/RegisterNode.jsx`
- existing: `api/_lib/params.js`
- command: `node api/regional-species.test.mjs`
- command: `npm test`

**Interfaces:**
- Consumes: `parseCoord(value, limit)` from Task 1.
- Produces: `GET /api/regional-species?lat&lon`, with the response body unchanged.

- [ ] **Step 1: Write the failing test,** with a `res` stub that records `setHeader`:
  - `0,0 is accepted`: one eBird request.
  - `coordinates are rounded upstream`: `lat=40.12678&lon=-105.27456` requests `lat=40.13&lng=-105.27`.
  - `bad coordinates are 400 with no fetch`: `91,0`; `0,181`; `x,0`; `1e2,0`; `0x10,0`; `,0`; `1&key=x,0`; `['1','2'],0`; a missing `lon`.
  - `a found list is cached for a day`: `Cache-Control` is `public, s-maxage=86400`.
  - `errors and empty lists are not cached`: 400, an eBird 500 (502 to the caller), a rejected fetch (500) and `[]` each carry `no-store`.
- [ ] **Step 2: Run it.** Expected: FAIL on zero, rounding, bad coordinates and cache headers.
- [ ] **Step 3: Implement** with `parseCoord(lat, 90)` and `parseCoord(lon, 180)`, then `Number(x.toFixed(2))`. In `RegisterNode.jsx` the request uses `lat.toFixed(2)` and `lon.toFixed(2)`; the coordinates sent to `/api/register-node` are not rounded.
- [ ] **Step 4: Run both commands.** Expected: PASS; `npm test` covers the whole branch.
- [ ] **Step 5: Commit** (`fix(api): check and cache regional species lookups`).

### Task 7 (operator): Post-deploy checks and the firewall rule

- [ ] **Step 1:** Before merging, check PR #69. If it merged first, rebase and combine its cache condition with `isReportCurrent` (spec §6), then re-run the reviews the new diff needs.
- [ ] **Step 2:** After the Production deploy is Ready, send the spec §5 "After deploy" requests and record each status on the PR. Expected: 400 from the three node endpoints for `node_id: "x"`, 401 for `{"mobile": true}`, 400 for `lat=x&lon=y`.
- [ ] **Step 3:** Load a node page and a public Listen card, and one signed-in Listen preview. Expected: each shows its text or its quiet state, not an error.
- [ ] **Step 4:** Read the next daily `[report ops]` digest. Expected: 0 errors, and any report generated early the day before is counted as generated, not cached.
- [ ] **Step 5:** David or Noah adds the firewall rule in the Vercel dashboard exactly as in spec §3.5, in log mode. After 3 days, read the log, raise the limit if a real visitor would have been blocked, and enforce.
- [ ] **Step 6:** Field-app handoff (spec §6). The field-app session was told of the change on 2026-12-26. When this PR merges, send it the merge commit, so that it updates `docs/api-contract.md` §6 in `magora-field-app` in that repo's own PR: the `Authorization` header for unposted Listens, the 401, 404 and 503 responses, the 400 for a missing timestamp, the ignored `nearby`, and the 1,000-character notes cap. Owner: the field-app session, with David's approval there. Done when that PR's link is recorded on this one.
- [ ] **Step 7:** David updates advisory entries P9, P10, P11, P13 and P14.
