# On-demand endpoint bounds — design

- **Date:** 2026-12-26
- **Status:** draft. David approved the approach (limit what each endpoint can do, plus a Vercel
  firewall rate limit) in the 2026-12-26 session; this is the write-up for review.
- **Lane / depth:** `specced`, `subtle-correctness` (`api/` paths, sign-in, paid API spend).
- **Source:** published advisory GHSA-g63r-w4q6-7qhm, entries P9, P10, P11, P13 and P14. P15 (node
  registration) gets its own spec, because it turns on a product decision about approving nodes.
- **Read from:** `origin/main` 4048c1e. Nothing was sent to production, and no production data was read.

This document specifies; it implements nothing.

## 1. Why

| Entry | Endpoint | What an anonymous caller can do today |
|---|---|---|
| P9 | `api/pulse-ondemand.js` | Choose any `window`. Each new one misses the cache and inserts rows into `pulses`. `node_id` is not validated and goes into PostgREST query strings unencoded. |
| P10 | `api/narrative-ondemand.js` | The same, plus one Haiku call for each new pulse. |
| P11 | `api/report-ondemand.js` | Save a report for a period that has not ended. `generateReportForNode` treats any narrated row as fresh, so `report-cron` later finds it and never regenerates: the published report stays frozen at the first click. Other spellings of one date make extra rows and extra Sonnet calls. |
| P13 | `api/insight.js` | Get a paid Haiku reply to text of their choosing, through three routes (§3.3). |
| P14 | `api/regional-species.js` | Spend our eBird key on every request, with unvalidated coordinates in the URL. |

Since the insight write lockdown (`c6faecf`), a request for a public row by `kind` and `id` builds
its prompt only from the database and stores the result, so repeats are normally free. That route
stays open.

## 2. Callers

- **Pulse:** `src/lib/nodeHero.js` sends `{ node_id, surface }`. **Narrative:** `src/lib/narrative.js`
  sends `{ node_id, voice }`. **Report:** `src/lib/report.js` sends `{ node_id, cadence }`.
  None sends `window` or `date`.
- **Insight, with `kind`:** `src/lib/insightClient.js` (feed and Journal cards),
  `src/lib/insightRequests.js` `storeSessionInsight`, and `src/pages/NodePage.jsx`.
- **Insight, with `mobile: true`:** only the preview in `src/components/ListenModal.jsx`, which
  already needs a signed-in user to record.
- **Insight, with neither:** no caller in `src/`. `scripts/eval-insight-models.mjs` and
  `api/insight-batch.js` import the prompt builders directly and do not use the handler.
- **Regional species:** `src/pages/RegisterNode.jsx`.
- **`magora-field-app`:** `docs/api-contract.md` §6 documents `/api/insight` with no auth header,
  including previews of unposted Listens. Its `src/` and `app/` do not call it yet.
- `generateReportForNode` is also called by `api/report-cron.js`, always for a completed period.

## 3. Design

### 3.1 Pulse and narrative (P9, P10)

1. `pulseOnDemand(nodeId, surface)` loses its `window` parameter and always resolves the current day
   with cadence `on_demand`. Both handlers ignore `window` in the body, so an old client still works.
   `pulseBatch` keeps its window; only cron code calls it.
2. Both handlers return 400 unless `node_id` is a string holding a UUID, before any read.
3. `narrative-ondemand` rejects a `surface` outside `SURFACES` with 400, as `pulse-ondemand` does.
4. On a cache miss, `pulseOnDemand` reads the node (`nodeCoords`) and generates only if
   `node.is_active` is truthy, the test `report-cron` uses. Otherwise it returns today's quiet result
   (`pulse: null`, `selected: null`, empty selection). An unknown node, an inactive node and a failed
   read all take this path. A fresh cached pulse is still served without the check.

The result: for one node and one 6-hour TTL, pulses are generated once, and there is at most one
narrative per (selected pulse, voice), apart from the residuals in §4.

### 3.2 Report (P11)

**Freshness.** In `generateReportForNode`, a cached row with a narrative and
`narrated_at >= generated_at` is served as is only when one of these holds:

- it was generated at or after the period's end (`generated_at >= window.end`);
- the period has not ended (`now < window.end`) and the row is at most 6 hours old;
- the node is not active, so it cannot be rebuilt. Its retained report stays readable.

Otherwise the report is rebuilt. `set_node_report` upserts on `(node_id, cadence, period_key)` and
sets `generated_at` to now, so no migration is needed. The cron then replaces a partial report the
first time it runs after the period ends.

**A build that crosses the end is not saved.** `generated_at` is the time of the save, not of the
reads, so a build that read its data before `window.end` and saved after it would look complete while
missing the last detections. The generator therefore notes the time before its first data read. If
that time is before `window.end`, it saves only when, just before the save, more than 5 minutes remain
until `window.end`. Otherwise it returns the report unsaved. The 5 minutes covers a slow save and a
clock difference between Vercel and the database. A build that starts at or after the end always saves.

- `window.end` comes from the same resolvers that produce `period_key`
  (`resolveDailyWindow`, `resolveSeasonalWindow`, `resolveAnnualWindow`), never a second calculation.
- The 6 hours is a named constant beside the report code. It equals the pulse TTL today but is not
  imported from it: they are separate choices.
- The active test becomes `!node?.is_active`, so an unknown node or a failed node read authors nothing.
  Today a null node goes on to build.
- If a rebuild fails or finds nothing to say, the response is what it is today (502, or
  `report: null`) and the stored row is left alone.

**Dates.** `report-ondemand` validates before calling the generator, and returns 400 otherwise:

- `node_id` is a UUID, as in §3.1.
- `date` is absent, or a string that is one of: a real `YYYY-MM-DD` calendar date (it must round-trip,
  so `2026-02-30` fails) for any cadence; `YYYY-<winter|spring|summer|autumn>` for `seasonal`; `YYYY`
  for `annual`.

Reports already frozen before this ships are not backfilled. One heals when it is next requested
through the endpoint, by the rule above. Permalink pages read the table directly, so they do not
trigger it.

### 3.3 Insight (P13)

Three routes build a prompt from the caller's fields today: `mobile: true`; a `kind` whose row the
server cannot read, or whose row fails the vocabulary check; and a body with neither.

1. **Neither `kind` nor `mobile: true`:** 400. Nothing calls it.
2. **`kind: 'node_detection'` with an unreadable row:** 404, never generated from the caller's fields.
   Node detections are public, so an unreadable one is quarantined, unknown, or a failed read.
3. **`mobile: true`, or a Listen `kind` that falls through:** requires a signed-in user. Without a
   valid token, 401 and no paid call.
4. **A readable public row:** unchanged, no sign-in.

**Order.** For a Listen `kind` the row is read first and the token is checked only on fall-through,
so public requests gain no extra call.

**Bounding the signed-in route.** The caller's fields go through `sanitizeListenRow(body, 'detected_at')`,
the reduction public rows already get: species from the label list, chips from the known vocabulary,
numeric coordinates. `nearby` from the client is ignored; the server fetches it from the coordinates
(`fetchSpeciesCounts`, `nearbyPromptBlock`), as it does for public rows. `observer_notes` is the only
free text left: a non-string is dropped, and it is cut to 1,000 characters. A body that fails the
sanitizer gets 400. The result is never stored, as today. The notes textarea in `ListenModal` gets
`maxLength={1000}`, so nobody types text that is silently dropped.

**Token check.** `verifyCaller` moves unchanged in behaviour from `api/register-node.js` to
`api/_lib/caller.js`, with one addition: if the auth request itself throws, it returns status 503.
`register-node` imports it. The 401 text is a parameter, because "Sign in to register a node" is wrong
here.

**Client.** `postInsight` and the `ListenModal` preview send `Authorization: Bearer <access_token>`
when there is a session, and no header otherwise. `storeSessionInsight` and `NodePage` ask only about
public rows and stay as they are.

### 3.4 Regional species (P14)

- `lat` and `lon` must each be a single string that parses to a finite number, within ±90 and ±180;
  otherwise 400. `0` is valid.
- Both are rounded to 2 decimals (about 1 km, against a 50 km search radius) before the eBird URL is
  built from the numbers.
- A 200 with at least one species carries `Cache-Control: public, s-maxage=86400`. Errors and empty
  results carry `no-store`.
- `RegisterNode` sends the rounded values, so nearby requests share a cache entry. The coordinates it
  registers are not rounded.

### 3.5 Vercel firewall rule

One rule, set in the Vercel dashboard by David or Noah. Hobby allows one rate-limit rule per project
and Pro 40, both with a window of 10 seconds to 10 minutes
([Vercel docs](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting)); which plan this
project is on was not checked, and one rule fits either.

- **Match:** path equals `/api/insight`, `/api/pulse-ondemand`, `/api/narrative-ondemand`,
  `/api/report-ondemand` or `/api/regional-species`. Exact paths, so `/api/insight-batch` and the
  other crons are not matched.
- **Limit:** 100 requests per 10 minutes per IP address, answered with 429.
- **Rollout:** log only for 3 days, then read the log and enforce. Raise the limit first if a real
  visitor would have been blocked. A shared address, such as a school, counts as one caller.

The code changes do not depend on the rule and ship first. The pages already show their error state
for any non-200, so a 429 needs no client change.

## 4. What stays open

- Simultaneous misses on one key can each pay for a call.
- Results that are never stored are paid for again on each request: a model error, an empty reply, a
  failed save, or a report built in the last minutes of its period (§3.2). A quiet pulse window is regenerated each time, using only free sources.
- Past reports can be requested one by one. Each is stored, so the total is bounded by nodes and by
  periods that have detections.
- Someone with many free accounts can generate insights on their own notes. Only the per-address
  limit slows that.
- Varying the coordinates avoids the edge cache; the firewall rule is the bound there.

Per-user quotas in the database would close most of these. They were offered as an alternative and
not chosen (David, 2026-12-26); they add a migration and a write per request.

## 5. Testing

Each test must fail on the current code where the behaviour changes; the PR records that run.
Network calls are stubbed, and an unexpected host fails the test, as in `api/insight.test.mjs`.

- **Pulse and narrative:** a body `window` does not change the window read or stored; a non-UUID or
  non-string `node_id` returns 400 with no fetch; an unknown `surface` on narrative returns 400;
  inactive, unknown and failed-read nodes give the quiet result with no RPC and no model call; a fresh
  cached pulse is served for an inactive node; `pulseBatch` still honours its window.
- **Report freshness,** with a fixed clock, for daily, seasonal and annual: partial row under 6 hours
  is served; partial row over 6 hours is rebuilt; partial row after the period's end is rebuilt even
  when under 6 hours old; a row generated exactly at the end is served; an inactive node's partial row
  is served; an unknown node with no row makes no model call. For the save rule, with the clock moved
  during the model call: started before the end and finishing after it, or within 5 minutes of it,
  returns the report and calls no RPC; started before the end with more than 5 minutes left saves;
  started exactly at the end saves.
- **Report dates:** `2026-02-30`, the 6-digit-year form, `2026-1-5`, a number and an array return 400
  with no fetch; each valid form passes for its cadence, and a season key fails for `daily`.
- **Insight:** each of the three routes makes no Anthropic, eBird, Nominatim or iNaturalist call
  without a valid token; a missing, a rejected and an unreachable token check return 401, 401 and 503;
  a valid token generates and never saves; a public row needs no token and makes no auth call; an
  unreadable node detection returns 404 even with a token; the prompt contains neither an
  off-vocabulary species, a client `nearby` string, nor notes past 1,000 characters.
- **Caller helper:** `register-node` keeps its 401 responses and still ignores a body `owner_id`.
- **Regional species:** `0,0` is accepted; out-of-range, non-numeric, repeated and `1&key=x`-style
  values return 400 with no fetch; the upstream URL carries rounded numbers; cache headers match §3.4.
- **Client:** `postInsight` sends the header with a session and omits it without one.

**After deploy,** requests that cannot generate anything: a non-UUID `node_id` to each of the three
node endpoints (400), `{"mobile": true}` to `/api/insight` with no token (401), and
`/api/regional-species?lat=x&lon=y` (400). The next daily cron digest is read for errors.

## 6. Rollout

- One PR, no migration, no new environment variable. Rollback is a revert.
- **Field app:** its contract §6 must gain the auth header for unposted Listens, the 401, 404 and 503
  responses, and the ignored `nearby`. It does not call the endpoint yet, so nothing breaks at merge.
  That session is told when this spec is approved.
- **PR #69** changes `resolveWindow`, `generateReportForNode` and `api/insight.js`. Whichever merges
  second rebases. The two agree in intent: #69 moves period ends to node-local time, and §3.2 takes
  its end from the resolvers, so it follows. #69's own cache condition must be combined with §3.2's,
  not chosen over it.
- The advisory is updated for these five entries after the post-deploy checks, by David.

## 7. Out of scope

- P15 and signup controls (next spec); per-user quotas (§4).
- Backfilling frozen reports (§3.2).
- `api/inat-nearby.js` and `api/xeno-canto.js`: free sources, already cached.
- Free text that node owners control in node prompts (species and label names, #142; node names and
  habitat notes).
