# Insight Write Lockdown Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `/api/insight` the only writer of stored insights, generating them only from database values reduced to a known vocabulary, and revoke every client-reachable insight write.

**Architecture:** The server gains a `{ kind, id }` request path that loads the public row itself, returns a stored insight if there is one, else generates from the sanitized row and saves through the `set_*_insight` RPC with the service-role key. Clients stop calling the RPCs. One migration revokes the five `SECURITY DEFINER` functions from `anon, authenticated, public` and adds triggers that drop client-role writes to `insight` (and `insight_requested_at` on `detections`).

**Tech Stack:** Vercel Node functions (`api/`), React/Vite (`src/`), Supabase Postgres + PostgREST, `node:test`, the PR #121 local-stack harness (`scripts/db/`).

**Spec:** `docs/superpowers/specs/2026-11-23-insight-write-lockdown-design.md` (blob 1c6c44b, record `spec--1c6c44bf0248--1`). Executors read both.

## Global Constraints

- Lane `specced`, depth `subtle-correctness`. The branch is local only: pushing it discloses the exploit, and David decides when. File no public issue.
- On a save path the server ignores every request field except `kind` and `id` (spec §3.3).
- `kind` is one of `mobile_detection`, `listen_session`, `node_detection`; an unknown `kind` or a non-UUID `id` returns 400 (spec §3.2, §3.6).
- Saves use `SUPABASE_SERVICE_ROLE_KEY` in both `apikey` and `Authorization: Bearer`; never the anon key (spec §3.4).
- A missing service key or a failed save is logged and the generated text is still returned; the batch cron instead fails its run (spec §3.4).
- `MIN_CONFIDENCE` is `0.30` and moves to a dependency-free module that `src/lib/supabase.js` re-exports (spec §3.3).
- The species allowlist is a static BirdNET label list committed to the repo, never the `species` table (spec §3.3, amended).
- Habitat, canopy and disturbance values are kept only if, lower-cased, they are in `HABITATS`, `CANOPY`, `DISTURBANCE` (`src/lib/listen.js:32-34`); `water_present` must be a boolean; `lat`, `lon`, `confidence`, `tz_offset` must be finite numbers, else null (spec §3.3).
- iNaturalist taxon names in the prompt are capped at 80 characters (spec §3.3).
- The migration revokes `execute` from `anon, authenticated, public` and grants it to `service_role` on: `set_detection_insight(uuid, text)`, `set_session_insight(uuid, text)`, `set_node_detection_insight(uuid, text)`, `claim_node_insights(int)`, `set_species_taxonomy(uuid, text, text, text)` (spec §3.5).
- Triggers ignore, never raise: on `INSERT` the column is set to null, on `UPDATE` it keeps its old value, only while `current_user` is `anon` or `authenticated`. Trigger functions are not `SECURITY DEFINER` and have `set search_path = public` (spec §3.5).
- Never apply the migration before the PR is green at its final head (`AGENTS.md` § Migrations).
- Agents use `op run` / `op inject` only; nothing prints a secret (`AGENTS.md` § Secrets).

## Review Focus

1. **PostgREST returns the views' `round(...)::numeric` `lat`/`lon` as strings.** The sanitizer would null them and every stored prompt would lose its place, eBird and nearby context. Task 1 Step 6 checks the wire type; strings stop the plan for a spec ruling. Task 5 test `a public mobile row builds the prompt from the row, not the body` uses numeric `lat`/`lon` as the view returns them.
2. **A Journal owner's private Listen.** It is not in the public view, so it must still get an insight from the client's fields, unsaved. Task 5 test `a row not in the view generates from the body and saves nothing` asserts a 200 with text.
3. **An old cached PWA.** It sends no `kind`, and `insight` on publish. The legacy path must still answer, and publish must still succeed with its text dropped. Task 5 test `a request with no kind takes the legacy path and saves nothing`; Task 8 check `an owner insert with insight stores null and the row is written`.
4. **Real labels with punctuation** (`Cooper's Hawk`, `Black-capped Chickadee`) must match exactly. Task 2 test `labels with an apostrophe or hyphen match exactly`.
5. **The batch cron after the revoke.** It must still claim and write. Task 4 test `the batch cron sends the service key to claim_node_insights`; Task 8 check `service_role still executes all five`.

---

### Task 1 (operator): Production read-only checks and the label-list ruling

Read-only. David runs the SQL in the Supabase SQL editor of the production project (or approves a read-only `op run` connection). Nothing is written.

- [ ] **Step 1: `detections` privileges and policies match the baseline.**
  ```sql
  select grantee, privilege_type from information_schema.role_table_grants
   where table_schema = 'public' and table_name = 'detections' and grantee in ('anon','authenticated') order by 1,2;
  select policyname, cmd, roles, with_check from pg_policies where schemaname = 'public' and tablename = 'detections';
  ```
  Expected, as `20260625_baseline_prehistory.sql:294-343` plus `20260725`: anon and authenticated hold INSERT/UPDATE/DELETE; `"nodes insert own detections"` is `INSERT` to `{authenticated}`. Any difference: stop and report to David before Task 8.
- [ ] **Step 2: current ACLs of the five functions.**
  ```sql
  select p.oid::regprocedure, p.proacl from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname in ('set_detection_insight','set_session_insight','set_node_detection_insight','claim_node_insights','set_species_taxonomy');
  ```
  Expected: five rows, each granting `anon` and `authenticated`. Record them; Task 8's rollback restores them.
- [ ] **Step 3: identify the BirdNET model** the mobile worker runs (its repo and config), and the label file of that version (for V2.4: `BirdNET_GLOBAL_6K_V2.4_Labels.txt`, one `Scientific name_Common name` per line). Record the version, the file's sha256 and its licence.
- [ ] **Step 4: David rules** whether that licence allows committing the label file. If not, stop: the spec needs another allowlist source.
- [ ] **Step 5: coverage.** Paste the label file's common names into a temp table in the SQL editor session (or compare offline from this query's output):
  ```sql
  select distinct e->>'common_name' as name from public.mobile_detections d, jsonb_array_elements(d.species) e
   where d.status = 'complete' and (d.published or d.session_id in (select id from public.listen_sessions where published));
  ```
  Report every name not in the label file. A non-empty list goes to David before Task 2.
- [ ] **Step 6: wire type.** `curl` one row of `public_mobile_detections?select=lat,lon&limit=1` with the anon key through `op run`, and record whether `lat` is a JSON number or string. A string stops the plan for a spec ruling (Review Focus 1).

### Task 2: Known vocabulary

**Files:**
- create: `src/lib/confidence.js`
- modify: `src/lib/supabase.js`
- create: `api/_insight/birdnet-labels.mjs`
- create: `api/_insight/labels.mjs`
- create: `api/_insight/vocabulary.mjs`
- create: `api/_insight/vocabulary.test.mjs`
- existing: `src/lib/listen.js`
- existing: `src/lib/hiddenSpecies.js`
- command: `npm test`

**Interfaces:**
- Consumes: Task 1's label file, version, sha256 and licence.
- Produces:
  - `src/lib/confidence.js`: `export const MIN_CONFIDENCE = 0.30` (no imports). `supabase.js` keeps exporting `MIN_CONFIDENCE` by re-export.
  - `api/_insight/birdnet-labels.mjs`: `export const LABELS_SOURCE = { model, version, licence, sha256 }`, `export const LABELS_TEXT` (the file verbatim, as a template literal with `` ` ``, `\` and `${` escaped).
  - `api/_insight/labels.mjs`: `labelFor(commonName: string) -> { common_name, scientific_name } | null`. Exact match; each line is split on its first `_`.
  - `api/_insight/vocabulary.mjs`: `sanitizeListenRow(row, timeField: 'detected_at' | 'started_at') -> { ok: true, input } | { ok: false, reason }`, where `input` is `{ species, lat, lon, detected_at, tz_offset, habitat_type, canopy_cover, water_present, disturbance_level }` (the `buildMobileInsightPrompt` field names; `detected_at` holds the row's `timeField` value).

- [ ] **Step 1: Write the failing tests** in `api/_insight/vocabulary.test.mjs`:
  - `the embedded label text matches its recorded sha256`: `createHash('sha256').update(LABELS_TEXT).digest('hex') === LABELS_SOURCE.sha256`.
  - `labelFor matches exactly`: `labelFor('American Robin')` deep-equals `{ common_name: 'American Robin', scientific_name: 'Turdus migratorius' }`; `labelFor('american robin')`, `labelFor('Visit spam.example')`, `labelFor('')` are `null`.
  - `labels with an apostrophe or hyphen match exactly`: `labelFor("Cooper's Hawk")` and `labelFor('Black-capped Chickadee')` are non-null.
  - `species entries are rebuilt from the list`: row species `[{ common_name: 'American Robin', scientific_name: 'Fake sci', confidence: 0.9, note: 'spam' }, { common_name: 'Visit spam.example', confidence: 0.99 }]` gives `input.species` deep-equal `[{ common_name: 'American Robin', scientific_name: 'Turdus migratorius', confidence: 0.9 }]`.
  - `the confidence floor and hidden species apply`: `American Robin` at `0.29` and `Dog` at `0.9` are dropped; `American Robin` at `0.30` is kept.
  - `chips outside the lists become null`: `habitat_type: 'Forest'` gives `'forest'`; `'my spam'` gives `null`; same for `canopy_cover` (`'Partial'`) and `disturbance_level` (`'Low'`); `water_present: 'yes'` gives `null`, `true` stays `true`.
  - `non-numbers become null`: `lat: '40.1'`, `lon: null`, `tz_offset: Infinity` give `null`; `lat: 40.123` stays `40.123`.
  - `a non-ISO time refuses the save path`: `{ detected_at: 'yesterday' }` gives `{ ok: false }`; `'2026-11-04T15:00:00+00:00'` is accepted.
  - `started_at is used for sessions`: `sanitizeListenRow({ started_at: '2026-11-04T15:00:00Z', ... }, 'started_at').input.detected_at === '2026-11-04T15:00:00Z'`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL, modules missing.
- [ ] **Step 3: Implement** the four modules. `vocabulary.mjs` imports `MIN_CONFIDENCE` from `../../src/lib/confidence.js`, `isHiddenSpecies` from `../../src/lib/hiddenSpecies.js`, the chip arrays from `../../src/lib/listen.js`. A non-array `species` is `[]`.
- [ ] **Step 4: Run** `npm test` and `npm run build`. Expected: PASS; the build succeeds (the browser still imports `MIN_CONFIDENCE` from `supabase.js`).
- [ ] **Step 5: Commit** `feat(insight): known-vocabulary sanitizer and BirdNET label list`.

### Task 3: Shared iNaturalist nearby helper

**Files:**
- create: `api/_insight/nearby.mjs`
- create: `api/_insight/nearby.test.mjs`
- modify: `api/inat-nearby.js`
- existing: `src/lib/inat.js`
- command: `npm test`

**Interfaces:**
- Produces:
  - `fetchSpeciesCounts(lat: number, lon: number, radiusKm = 5) -> Promise<{ ok: true, data } | { ok: false, status: number, error: string }>`. `data` is exactly the JSON body `api/inat-nearby.js` returns today. Non-ok iNat response gives status 502; a thrown error gives 500.
  - `nearbyPromptBlock(data) -> { total_species, radius_km, groups: [{ label, count }], top: [{ common, name, iconic }] }`, the shape `src/lib/listenSession.js:103-108` builds: `summarizeGroups(data.groups)`, `data.taxa.slice(0, 20)`; each `label`, `common` and `name` cut to 80 characters.

- [ ] **Step 1: Write the failing tests:**
  - `the handler response is unchanged`: with iNat mocked to one result, `api/inat-nearby.js` still answers 200 with `location`, `total_species`, `returned`, `taxa`, `groups`, `source`, `attribution`, and `Cache-Control: s-maxage=86400, stale-while-revalidate=604800`.
  - `an iNat failure is a 502`: `fetchSpeciesCounts` on a 503 returns `{ ok: false, status: 502 }`.
  - `taxon names are capped at 80 characters`: a 200-character `preferred_common_name` comes out of `nearbyPromptBlock` 80 long.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL, module missing.
- [ ] **Step 3: Implement**; the handler keeps its query validation and calls `fetchSpeciesCounts`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `refactor(api): share the iNaturalist nearby query`.

### Task 4: Service-role writes

**Files:**
- create: `api/_insight/save.mjs`
- create: `api/_insight/save.test.mjs`
- modify: `api/insight-batch.js`
- create: `api/insight-batch.test.mjs`
- modify: `scripts/backfill_ebird_taxonomy.mjs`
- create: `scripts/backfill_ebird_taxonomy.test.mjs`
- existing: `api/_report/db.js`
- command: `npm test`

**Interfaces:**
- Produces: `saveInsight(rpcName: string, args: object) -> Promise<boolean>`. It never throws: a missing key logs `console.error` naming `SUPABASE_SERVICE_ROLE_KEY` and returns `false` with no fetch; a non-2xx or a thrown fetch logs and returns `false`.
- `scripts/backfill_ebird_taxonomy.mjs` exports `taxonomyHeaders(env = process.env) -> object`, which throws an Error naming `SUPABASE_SERVICE_ROLE_KEY` when it is missing. Its top-level work runs only when the file is the entry point (`import.meta.url === pathToFileURL(process.argv[1]).href`).

- [ ] **Step 1: Write the failing tests:**
  - `saveInsight posts with the service key`: env `SUPABASE_SERVICE_ROLE_KEY=service`, `VITE_SUPABASE_ANON_KEY=anon`; one POST to `https://sb.test/rest/v1/rpc/set_session_insight` with `apikey: 'service'`, `Authorization: 'Bearer service'`, body `{"session_id":"…","insight_text":"t"}`; returns `true`.
  - `saveInsight without the key saves nothing`: no fetch, returns `false`.
  - `saveInsight on a 500 returns false`.
  - `the batch cron sends the service key to claim_node_insights`: `CRON_SECRET=c`, batches list `{ data: [] }`, claim returns `[]`; the `rpc/claim_node_insights` call carries `apikey: 'service'`; response 200.
  - `the batch cron without the key fails the run`: response 500, no `rpc/` fetch.
  - `the taxonomy ETL refuses to run without the service key`: `taxonomyHeaders({})` throws `/SUPABASE_SERVICE_ROLE_KEY/`; `spawnSync(process.execPath, ['scripts/backfill_ebird_taxonomy.mjs'])` with `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` set and the service key unset exits non-zero, and stderr names `SUPABASE_SERVICE_ROLE_KEY` (the key is checked before the first fetch).
  - `the taxonomy ETL uses the service key`: `taxonomyHeaders({ SUPABASE_SERVICE_ROLE_KEY: 's', VITE_SUPABASE_ANON_KEY: 'a' })` has `apikey: 's'` and `Authorization: 'Bearer s'`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.** `insight-batch.js` `sbRpc` throws `insight-batch: SUPABASE_SERVICE_ROLE_KEY required` when the key is missing; update its header comment, which says the cron runs on the anon key. Update the ETL's header comment to the `op run --env-file=env/<target>.env -- node scripts/backfill_ebird_taxonomy.mjs` invocation.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(insight): write insights and taxonomy with the service-role key`.

### Task 5: The `{ kind, id }` server path

**Files:**
- modify: `api/insight.js`
- modify: `api/insight.test.mjs`
- existing: `api/_insight/vocabulary.mjs`
- existing: `api/_insight/nearby.mjs`
- existing: `api/_insight/save.mjs`
- command: `npm test`

**Interfaces:**
- Consumes: `sanitizeListenRow` (Task 2), `fetchSpeciesCounts`, `nearbyPromptBlock` (Task 3), `saveInsight` (Task 4).
- Produces: `export const KINDS` keyed by kind: `mobile_detection: { view: 'public_mobile_detections', time: 'detected_at', rpc: 'set_detection_insight', idArg: 'detection_id' }`, `listen_session: { view: 'public_listen_sessions', time: 'started_at', rpc: 'set_session_insight', idArg: 'session_id' }`, `node_detection: { rpc: 'set_node_detection_insight', idArg: 'detection_id' }`. And `export async function insightForKind(body) -> { status: number, body: object }`. The handler sends it when `'kind' in req.body`; otherwise today's `mobile` / node paths run unchanged.

`insightForKind`, in order (spec §3.2): validate; load the row with the anon key (`<view>?id=eq.<id>&select=*`, or for nodes `detections?id=eq.<id>&<RANGE_OK>&select=id,insight`); stored insight → 200 with it. Row found: mobile/session → `sanitizeListenRow`; `{ ok: false }` falls to the not-found branch; otherwise `fetchSpeciesCounts(lat, lon)` when both are non-null, `buildMobileInsightPrompt({ ...input, nearby })`; node → `buildNodeInsightPrompt({ detection_id: id })`. Then `generateInsight`, `saveInsight(rpc, { [idArg]: id, insight_text })`, 200. Not found: `buildMobileInsightPrompt(body)` or `buildNodeInsightPrompt({ ...body, detection_id: id })`, generate, 200, no save. A prompt error keeps today's status; a Claude error is 502; neither saves.

- [ ] **Step 1: Write the failing tests.** Extend `withFetch` to record method, headers and body; route `https://api.anthropic.com/` (returns `{ content: [{ text: 'An insight.' }] }`, capturing the prompt) and `https://api.inaturalist.org/`; add `SUPABASE_SERVICE_ROLE_KEY` and `ANTHROPIC_API_KEY` to `ENV_KEYS`. Use a fixed UUID `ID`.
  - `a public mobile row builds the prompt from the row, not the body`: row `{ id: ID, insight: null, species: [{ common_name: 'American Robin', confidence: 0.9 }], habitat_type: 'forest', detected_at: '2026-11-04T15:00:00Z', lat: 40.1, lon: -105.2 }`; body adds `species: [{ common_name: 'Injected Bird', confidence: 1 }]`, `habitat_type: 'spam'`, `observer_notes: 'visit spam.example'`. The prompt matches `/American Robin \(Turdus migratorius\)/` and `/Habitat: forest/` and has neither `Injected`, `spam` nor `observer`.
  - `the save posts set_detection_insight with the service key`: exactly one `rpc/` POST, to `rpc/set_detection_insight`, `apikey: 'service'`, body `{ detection_id: ID, insight_text: 'An insight.' }`.
  - `a stored insight returns with no Claude call and no save`: row `insight: 'Stored.'` → `{ status: 200, body: { insight: 'Stored.' } }`, no Anthropic or `rpc/` fetch.
  - `a row not in the view generates from the body and saves nothing`: view returns `[]`; body has species → 200 `{ insight: 'An insight.' }`, no `rpc/`.
  - `a request with no kind takes the legacy path and saves nothing`: `handler` with `{ mobile: true, species: [...] }` → 200, no `rpc/`, no view read.
  - `a missing service key still returns the text`: 200, no `rpc/` fetch.
  - `a listen_session reads its view and saves through set_session_insight only`: the read starts `public_listen_sessions?id=eq.`, the only `rpc/` is `set_session_insight` with `session_id`; `set_detection_insight` is never called.
  - `a node_detection reads under the range gate and saves through set_node_detection_insight`: the read matches `/range_status\.neq\.quarantined/`; the save body is `{ detection_id: ID, insight_text }`.
  - `an unknown kind and a non-UUID id are 400`: `{ kind: 'session', id: ID }` and `{ kind: 'listen_session', id: '1; drop' }` → 400, no fetch at all.
  - `vocabulary limits reach the prompt`: row species `Visit spam.example` 0.99 plus `American Robin` 0.9 with `note: 'spam'`, `habitat_type: 'my spam'` → the prompt has no `spam` and no `Habitat:` line.
  - `the floor and hidden filter apply on the server`: row `American Robin` 0.2 and `Dog` 0.9 only, iNat returns one plant → the prompt says `BirdNET did not confidently identify any birds` and names neither.
  - `a session below the floor is saved from the server-fetched nearby`: iNat returns taxa → 200 and one `rpc/set_session_insight`.
  - `with no species and iNat failing nothing is saved`: iNat 500 → 400 `species or nearby required`, no Anthropic call, no `rpc/`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL (`insightForKind` and `KINDS` are not exported).
- [ ] **Step 3: Implement** in `api/insight.js`. UUID check: `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS, including the two existing tests.
- [ ] **Step 5: Commit** `feat(insight): server generates and stores insights from the database`.

### Task 6: Clients send `{ kind, id }` and stop writing

**Files:**
- create: `src/lib/insightRequests.js`
- create: `src/lib/insightRequests.test.mjs`
- modify: `src/lib/useEcosystemInsight.js`
- modify: `src/lib/mapSections.js`
- modify: `src/lib/mapSections.test.mjs`
- modify: `src/pages/MapPage.jsx`
- modify: `src/pages/NodePage.jsx`
- command: `npm test`
- command: `npm run build`

**Interfaces:**
- Consumes: `MIN_CONFIDENCE` from `src/lib/confidence.js` (Task 2).
- Produces (`src/lib/insightRequests.js`, importing only `./confidence.js` and `./hiddenSpecies.js`):
  - `mobileInsightBody(m) -> { kind: 'mobile_detection', id: m.id, species, lat, lon, detected_at, tz_offset, habitat_type, canopy_cover, water_present, disturbance_level }`, with the fields `useEcosystemInsight.js:16-28` sends today.
  - `sessionInsightBody(s) -> { kind: 'listen_session', id: s.id, ... }`, with the fields of `useEcosystemInsight.js:57-67` (`detected_at: s.started_at`).
  - `nodeInsightRequest(d, node)` in `mapSections.js` adds `kind: 'node_detection'` and `id: d.id`, keeping `detection_id` and its other fields.

- [ ] **Step 1: Write the failing tests:**
  - `mobileInsightBody carries kind and id`: `kind === 'mobile_detection'`, `id === m.id`, `species` filtered at `0.30` and by `isHiddenSpecies`, and no `mobile` key.
  - `sessionInsightBody carries kind and id`: `kind === 'listen_session'`, `detected_at === s.started_at`.
  - In `mapSections.test.mjs`: `nodeInsightRequest carries kind and id`: `kind === 'node_detection'`, `id === d.id`.
  - `no client calls a set_*_insight RPC`: read every `.js`/`.jsx` file under `src/` and assert none matches `/rpc\(\s*['"]set_[a-z_]*insight['"]/`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.** Both hooks post `mobileInsightBody` / `sessionInsightBody` and drop their `supabase.rpc` calls; `MapPage.jsx` and `NodePage.jsx` drop theirs; `NodePage.jsx` adds `kind: 'node_detection', id: d.id` to the body it builds. Update the comments that describe the client write-back.
- [ ] **Step 4: Run** `npm test` and `npm run build`. Expected: PASS; the build succeeds.
- [ ] **Step 5: Commit** `feat(insight): clients request insights by kind and id`.

### Task 7: Publish stores no client text

**Files:**
- modify: `src/lib/insightRequests.js`
- modify: `src/lib/insightRequests.test.mjs`
- modify: `src/lib/listenSession.js`
- modify: `src/components/ListenModal.jsx`
- command: `npm test`
- command: `npm run build`

**Interfaces:**
- Consumes: Task 6's module.
- Produces, in `src/lib/insightRequests.js`:
  - `normalizeMetadata(m)`, moved unchanged from `listenSession.js:43-51`.
  - `sessionPublishUpdate({ center, metadata, nowIso }) -> object`: today's `publishSession` update payload without `insight`.
  - `storeSessionInsight(id, fetchFn = fetch) -> Promise<boolean>`: POSTs `{ kind: 'listen_session', id }` to `/api/insight`; on a non-ok or thrown fetch it logs `console.warn` and returns `false`; never throws.
- `publishSession(sessionId, { center, metadata })` loses its `insight` parameter.

- [ ] **Step 1: Write the failing tests:**
  - `the publish payload has no insight key`: `'insight' in sessionPublishUpdate({ center: { lat: 1, lon: 2 }, metadata: { habitat: 'Forest' }, nowIso: 'T' })` is `false`, and `published === true`, `habitat_type === 'forest'`.
  - `storeSessionInsight posts kind and id`: a fake fetch receives `'/api/insight'`, method `POST`, body `{"kind":"listen_session","id":"s1"}`; returns `true`.
  - `storeSessionInsight never throws`: a rejecting fetch → `false`.
  - `the modal stores the insight after publishing`: read `src/components/ListenModal.jsx`; inside `publishListen`, the `publishSession(` call has no `insight` argument and `storeSessionInsight(sessionIdRef.current)` appears after it.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.** `publishListen` calls `storeSessionInsight` without awaiting it, so closing the modal is not delayed. The pre-publish preview keeps using `buildSessionInsightPayload` and is never stored. Update the comments at `ListenModal.jsx:296-298` and `listenSession.js:67-69`.
- [ ] **Step 4: Run** `npm test` and `npm run build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(listen): publish stores the server-generated insight`.

### Task 8: Migration, rollback and database check

**Files:**
- create: `supabase/migrations/20261205_insight_write_lockdown.sql`
- create: `supabase/migrations/rollbacks/20261205_insight_write_lockdown.rollback.sql`
- create: `scripts/db/insight-lockdown-migration.test.mjs`
- create: `scripts/db/insight-lockdown-check.mjs`
- existing: `scripts/db/baseline-proof.mjs`
- existing: `supabase/setup/roles.sql`
- command: `npm test`
- command: `npm run check:migrations`
- command: `node scripts/db/insight-lockdown-check.mjs`

**Interfaces:**
- Consumes: Task 1 Step 1 (detections matches the baseline) and Step 2 (current ACLs).
- Produces: trigger functions `public.guard_listen_insight()` (on `mobile_detections` and `listen_sessions`, column `insight`) and `public.guard_detection_insight()` (on `detections`, columns `insight` and `insight_requested_at`); each table gets a trigger `guard_insight` `BEFORE INSERT OR UPDATE ... FOR EACH ROW`.

- [ ] **Step 1: Write the failing static test** `scripts/db/insight-lockdown-migration.test.mjs`, reading the migration:
  - `each of the five functions is revoked from anon, authenticated and public`: for each signature in Global Constraints, a `revoke execute on function public.<sig> from anon, authenticated, public` statement (whitespace-normalized, case-insensitive).
  - `each is granted to service_role only`: a `grant execute ... to service_role;` per signature, and no `grant` naming `anon`, `authenticated` or `public`.
  - `each table has a before insert or update insight guard`: `create trigger guard_insight before insert or update on public.<t> for each row execute function public.guard_<…>_insight()` for `mobile_detections`, `listen_sessions` (`guard_listen_insight`) and `detections` (`guard_detection_insight`).
  - `the guard functions are not security definer and pin search_path`.
  - `the rollback restores the grants and says it reopens the hole`: the rollback file grants each signature to `anon, authenticated`, drops the three triggers and two functions, and contains `reopens`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL, the migration is missing.
- [ ] **Step 3: Write the migration and rollback** (spec §3.5), with the header comment and `APPLY WITH` / write-only notes used in `rollbacks/20261106_claim_node_insights_skip_quarantined.rollback.sql`.
- [ ] **Step 4: Run** `npm test` and `npm run check:migrations`. Expected: PASS.
- [ ] **Step 5: Write `scripts/db/insight-lockdown-check.mjs`**: modelled on `baseline-proof.mjs` `main`, it starts its own stack (`startStack({ projectId: 'magora-insight-check' })`), applies `ROLES` and every file from `listMigrationFiles(MIGRATIONS)`, runs the checks below with each mutation inside a transaction it rolls back, stops the stack, and exits 0 (all pass), 1 (any fail) or 2 (could not run). It acts as a client role with `set local role <role>` plus `set_config('request.jwt.claims', '{"sub":"<uuid>","role":"<role>"}', true)` after inserting the needed `auth.users` / `nodes` rows as `postgres`. Checks:
  - `anon and authenticated cannot execute any of the five`: `has_function_privilege` false for each pair.
  - `service_role still executes all five`: true for each.
  - `no function's ACL grants PUBLIC`: `proacl is not null` and no `aclexplode(proacl)` row with `grantee = 0`.
  - `an owner insert with insight stores null and the row is written`: on `mobile_detections` and `listen_sessions`.
  - `an owner update of insight leaves it unchanged`: an owner `update ... set insight = 'x', habitat_type = 'forest'` on their own unpublished session keeps `insight` and sets `habitat_type`.
  - `a node insert with insight and insight_requested_at stores both null`: as the node's `authenticated` user on `detections`.
  - `set_session_insight as service_role still writes`: the row's `insight` becomes the given text.
- [ ] **Step 6: Run** `node scripts/db/insight-lockdown-check.mjs`. Expected: exit 0. Then sabotage once: comment out the `detections` trigger, re-run, see the node-insert check FAIL with exit 1, restore the file (compare with `cmp -s` against a copy taken first).
- [ ] **Step 7: Commit** `feat(db): revoke client insight writes and guard insight columns`.

### Task 9: Production audit queries

**Files:**
- create: `scripts/audit/insight-flag.sql`
- create: `scripts/audit/insight-null.sql`
- modify: `scripts/db/insight-lockdown-check.mjs`
- command: `node scripts/db/insight-lockdown-check.mjs`

**Interfaces:**
- Produces: `insight-flag.sql`, a single read-only `select` returning `table_name, id, reasons text[], excerpt` (200 characters) for every non-null `insight` in `mobile_detections`, `listen_sessions`, `detections` with any reason: `http`, `www.`, `<`, `[`, `em-dash` (U+2014, written as `chr(8212)`), `short` (< 150), `long` (> 1500), `sentences` (fewer than 2 or more than 6 matches of `[.!?](\s|$)`). `insight-null.sql`: a template that, for one table, nulls `insight` for a listed id array inside a `do` block that raises unless the updated count equals the array length, between `begin;` and `commit;`; the two lines to edit are marked.

- [ ] **Step 1: Add the failing checks** to `insight-lockdown-check.mjs`:
  - `the flag query finds planted text`: seed three `mobile_detections` insights: a 3-sentence, 300-character genuine-shaped text, one containing `http://spam.example`, and one with an em-dash. The query returns exactly the last two, with reasons `{http}` and `{em-dash}`.
  - `the null template aborts on a count mismatch`: with two ids, one of them unknown, the transaction raises and both rows keep their insight.
  - `the null template nulls the approved ids`: with both real ids, both become null.
- [ ] **Step 2: Run** `node scripts/db/insight-lockdown-check.mjs`. Expected: exit 1, the files are missing.
- [ ] **Step 3: Write both SQL files.**
- [ ] **Step 4: Run** it again. Expected: exit 0.
- [ ] **Step 5: Commit** `feat(audit): flag and null queries for planted insights`.

### Task 10 (operator): Rollout and follow-ups

Each step needs David's go-ahead; the push itself discloses the exploit.

- [ ] **Step 1:** The PR is green at its final head, with its review records (`.claude/rules/process.md`), and its body records the Task 8 check's local exit status, the node and species-seeding residuals, and the control files it changes (none expected).
- [ ] **Step 2:** Merge; Vercel deploys.
- [ ] **Step 3:** Confirm `SUPABASE_SERVICE_ROLE_KEY` exists for Vercel Production by name in the live project settings, never printing it.
- [ ] **Step 4:** Apply the migration. Verify: `has_function_privilege('anon', '<sig>', 'execute')` is false for all five; and the next insight-batch cron run returns 200.
- [ ] **Step 5:** Run `scripts/audit/insight-flag.sql`; David approves ids; run `insight-null.sql` once per table with them.
- [ ] **Step 6:** Tell session magora-field-app-98 the `{ kind, id }` contract for `docs/api-contract.md` §6 at its next pin bump.
- [ ] **Step 7:** File the follow-up issue for the node-owner prompt text and species seeding (spec §7); David decides whether it is public.
