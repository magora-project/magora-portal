# mobile_detections owner writes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owners can update only `published` and insert only a fresh pending draft, the range gate runs on every write, and a bad `tz_offset` reads as null in `public_mobile_detections`.

**Architecture:** One migration and its rollback. One new itest applies `roles.sql`, the baseline and every migration inside a single transaction on the `npm run test:db` stack, runs its checks under savepoints, then rolls the whole transaction back, so it leaves the stack as it found it.

**Tech Stack:** Postgres (Supabase local stack), Node ESM itests (`scripts/db/*.itest.mjs`, `pg` via `scripts/db/pg.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-06-mobile-detections-owner-writes-design.md`

## Global Constraints

- Migration `supabase/migrations/20261206_mobile_detections_owner_writes.sql`; rollback `supabase/migrations/rollbacks/20261206_mobile_detections_owner_writes.rollback.sql`.
- `revoke update on public.mobile_detections from authenticated, anon;` then `grant update (published) on public.mobile_detections to authenticated;`. Policy `update own detections` unchanged.
- Policy `insert own detections` (to `authenticated`) checks `auth.uid() = user_id and status = 'pending' and species is null and insight is null and published = false`.
- Trigger `zzz_gate_mobile_detection_range`: `before insert or update on public.mobile_detections for each row execute function public.gate_mobile_detection_range()`. Task 1 leaves the function unchanged; Task 3 replaces it as below.
- View `public_mobile_detections`: the `20260720_range_validity_gate.sql` §7 definition with only `tz_offset` changed to the nested `case` of spec §3.4 (regex `'^-?[0-9]{1,4}$'`, then `between -840 and 720`, else null). Columns, order, types, `security_invoker = false`, `where`, and `grant select ... to anon, authenticated` unchanged.
- The rollback restores the pre-migration state exactly (spec §3.5), changes no data, and carries the manual-apply header the existing rollbacks carry.
- The itest changes nothing that survives it: everything runs in one transaction that ends in `ROLLBACK`, on success or failure.
- (Task 3) Helper `public.species_name_key(p text) returns text language sql immutable set search_path = ''`, body `select lower(regexp_replace(p, '^[[:space:]]+|[[:space:]]+$', '', 'g'))` (spec §3.3.1). No grant or revoke on it.
- (Task 3) `create or replace function public.gate_mobile_detection_range()`: the `20260720_range_validity_gate.sql` body (lines 240-274) with only three changes: the primary is selected `from jsonb_array_elements(coalesce(NEW.species, '[]'::jsonb)) with ordinality as e(elem, ord)` ordered by `coalesce((elem->>'confidence')::numeric, 0) desc, ord asc limit 1`; the scientific lookup is `where public.species_name_key(scientific_name) = public.species_name_key(v_primary->>'scientific_name') order by id limit 1`; the common lookup likewise with `common_name`. Signature, `returns trigger`, `language plpgsql`, `security definer`, `set search_path = public`, the `is_plausible`/`range_status_of`/`range_checked_at` lines and `return NEW` unchanged. It goes in the same migration file, before the trigger recreate.
- (Task 3) The rollback re-creates the function with the exact `20260720` body, then `drop function public.species_name_key(text);`, both before its view section.

## Review Focus

- Discarding a Listen (`src/lib/listenSession.js` deletes own rows by `session_id`) must still work: pinned by `owner delete still works` (Task 1).
- `ListenModal.jsx` inserts without a `published` key, relying on the default: pinned by `insert without published passes` (Task 1).
- The insight write (`set_detection_insight`, called with the anon or user key) must still land: pinned by `set_detection_insight still writes` (Task 1).
- The inference worker's service-role update of `species`/`status` must still work and still gate: pinned by `service-role inference update gates` (Task 1).

---

### Task 1: Migration, rollback and its itest

**Files:**
- existing: `scripts/db/apply-migrations.mjs` (`listMigrationFiles`, `transactionLayout`)
- existing: `scripts/db/pg.mjs` (`connect`)
- existing: `scripts/db/baseline-proof.mjs` (`MIGRATIONS`, `ROLES`, `BASELINE`)
- existing: `supabase/migrations/20260720_range_validity_gate.sql` (view §7, trigger §6)
- existing: `supabase/migrations/20260628_listen_phase1_mobile_detections.sql` (policies)
- create: `scripts/db/mobile-detections-owner-writes.itest.mjs`
- create: `supabase/migrations/20261206_mobile_detections_owner_writes.sql`
- create: `supabase/migrations/rollbacks/20261206_mobile_detections_owner_writes.rollback.sql`
- command: `npm run check:migrations`
- command: `npm test`
- command: `npm run test:db`

**Interfaces:**
- Consumes: `connect('MAGORA_LOCAL_DB_URL', { writeTarget: 'local', localPorts: [port] })`; `listMigrationFiles(dir) -> string[]`; `transactionLayout(sql) -> { own, problem? }`.
- Produces: nothing later tasks import.

**The itest's shape.** Same pass/fail counter and exit convention as `scripts/db/schema-snapshot.itest.mjs`. One client. `BEGIN`; apply `ROLES`, then every file from `listMigrationFiles(MIGRATIONS)` in order, as plain `client.query(sql)` inside the open transaction. A file whose `transactionLayout(sql).own` is true (today only `20260727_ingest_node_id_constraints.sql`) has its opening `begin;` line and closing `commit;` line removed first: assert each matches exactly one whole line (`/^begin;$/im`, `/^commit;$/im`) and that `transactionLayout` of the stripped text returns `own: false`, else fail the itest without applying it. A `problem` fails the itest. Each file assumes it starts in a fresh transaction, and the baseline sets transaction-local settings (`set_config('search_path', '', true)`, `set local check_function_bodies = false`) that would otherwise leak into every later file. So read `current_setting('search_path')` and `current_setting('check_function_bodies')` once after `BEGIN`, and after each file restore both with `set_config(<name>, <saved>, true)`. `ROLLBACK` in a `finally`, then `client.end()`.

Each check runs under `savepoint s` / `rollback to savepoint s` so an expected error does not abort the transaction. Acting as a role: `set local role authenticated` (or `service_role`) and `select set_config('request.jwt.claims', json_build_object('sub', <uid>, 'role', <role>)::text, true)`; `reset role` after. Fixtures, as `postgres` after the migrations:
- Two `auth.users` rows (`id`, `email`): owner `O` and other user `X`.
- Species `A` (allowed) and `B` (implausible) in `public.species` (`common_name`, `scientific_name`, and a non-empty `ebird_code`: `is_plausible` from `20260722_range_gate_precision.sql` returns null, so `unchecked`, for a species without one).
- `replace_range_cell(range_cell_key(32.2, -110.9), 0::smallint, array[A], 'itest')`.
- Rows owned by `O` at lat 32.2, lon -110.9: `Q`, complete, `species = [B]`, so quarantined, `published = false`; `P`, pending, no species.

Error classes: a privilege denial is SQLSTATE `42501` with a message starting `permission denied`; a policy denial is `42501` with a message containing `row-level security`.

- [ ] **Step 1: Write the failing itest** `scripts/db/mobile-detections-owner-writes.itest.mjs`, with these checks:
  - `owner can publish`: as `O`, `update mobile_detections set published = true where id = P` succeeds and reports one row.
  - `owner cannot write <col>`, for each of `range_status = 'plausible'`, `range_checked_at = now()`, `status = 'complete'`, `species = '[]'`, `insight = 'x'`, `user_id = X`, `lat = 0`: as `O` on `P`, a privilege denial.
  - `published quarantined row stays hidden`: as `O`, publish `Q`; then `Q.range_status = 'quarantined'`, and `Q` is absent from `public_mobile_detections`.
  - `pending insert passes`: as `O`, insert `{user_id: O, lat, lon, status: 'pending', published: false}` succeeds.
  - `insert without published passes`: as `O`, the same without `published` succeeds.
  - `insert <bad> refused`, for `status = 'complete'`, `species = '[]'`, `insight = 'x'`, `published = true`: as `O`, a policy denial.
  - `owner delete still works`: as `O`, delete `P` reports one row.
  - `set_detection_insight still writes`: as `O`, `select set_detection_insight(P, 'hi')`, then `P.insight = 'hi'` (read as `postgres`).
  - `service-role range_status recomputed`: as `service_role`, `update ... set range_status = 'plausible' where id = Q`, then `Q.range_status = 'quarantined'`.
  - `service-role inference update gates`: as `service_role`, set `P` to `status = 'complete'`, `species = [B]`; then `P.range_status = 'quarantined'`.
  - `tz_offset <value>`: rows inserted as `postgres`, `status = 'complete'`, `published = true`, no species, with `device_info` of `{"tz_offset":"abc"}`, `{"tz_offset":"1.5"}`, `{"tz_offset":"9999"}`, `{"tz_offset":"99999999999"}`, `{}` and SQL null read `tz_offset` null from the view; `{"tz_offset":"-420"}` reads -420; `{"tz_offset":420}` reads 420; `select tz_offset from public_mobile_detections` (every row, the column itself; `count(*)` would not evaluate the expression) succeeds.
  - `rollback restores old behaviour` (last, so its changes are also rolled back): apply the rollback file; as `O`, `update ... set range_status = 'plausible' where id = Q` succeeds and `Q.range_status = 'plausible'`; as `O`, an insert with `status = 'complete'` succeeds; with a `{"tz_offset":"abc"}` published row, `select tz_offset from public_mobile_detections` fails with SQLSTATE `22P02`.
- [ ] **Step 2: Run it** (`npm run test:db -- --only owner-writes`). Expected: FAIL. On the current schema, `owner cannot write ...`, `insert <bad> refused`, `service-role range_status recomputed` and the `tz_offset` checks for invalid values fail; the rollback check fails because the rollback file does not exist yet.
- [ ] **Step 3: Write the migration** `supabase/migrations/20261206_mobile_detections_owner_writes.sql`: the grants, the `insert own detections` drop and recreate, the trigger recreate and the view, each with the exact values in Global Constraints and a header comment naming the spec. No transaction control.
- [ ] **Step 4: Write the rollback** `supabase/migrations/rollbacks/20261206_mobile_detections_owner_writes.rollback.sql`: `grant update on public.mobile_detections to authenticated, anon`; the policy as `auth.uid() = user_id` only; the trigger with `update of species, lat, lon`; the view with `(m.device_info ->> 'tz_offset')::integer as tz_offset`. Header as `rollbacks/20261106_claim_node_insights_skip_quarantined.rollback.sql`.
- [ ] **Step 5: Run it** (`npm run test:db -- --only owner-writes`). Expected: PASS, every check. Then `npm run test:db` (all itests, to show the stack is left as found), `npm run check:migrations` and `npm test`. Expected: each exits 0.
- [ ] **Step 6: Commit** (`fix(db): owner writes on mobile_detections and a safe public tz_offset`).

### Task 3: The gate resolves species as the backfill does

Added 2026-12-07 for the CodeRabbit finding on #133 (spec §3.3.1). Task 1 is committed; this task changes the same three files in a new commit.

**Files:**
- existing: `supabase/migrations/20260720_range_validity_gate.sql` (`gate_mobile_detection_range`, lines 240-274)
- existing: `scripts/range-backfill.mjs` (`norm`, `backfillMobile`)
- modify: `supabase/migrations/20261206_mobile_detections_owner_writes.sql`
- modify: `supabase/migrations/rollbacks/20261206_mobile_detections_owner_writes.rollback.sql`
- modify: `scripts/db/mobile-detections-owner-writes.itest.mjs`
- command: `npm run check:migrations`
- command: `npm test`
- command: `npm run test:db`

**Interfaces:**
- Consumes: the Task 1 itest's fixtures (`O`, species `A` allowed and `B` implausible, the cell at 32.2, -110.9) and its savepoint/role helpers.
- Produces: `public.species_name_key(text) -> text`.

- [ ] **Step 1: Add the failing checks** to the itest, before `rollback restores old behaviour`. Rows as `postgres` unless stated, at lat 32.2, lon -110.9, owned by `O`:
  - `case-mismatched scientific name quarantines`: insert a pending row with `species = [{scientific_name: '  ' || upper(B.scientific_name) || '  ', common_name: 'zz-nomatch', confidence: 0.9}]`; its `range_status` is `quarantined`. Then as `O`, publish it; it stays `quarantined` and is absent from `public_mobile_detections` (after setting `status = 'complete'` as `postgres` first, so only the range gate can hide it).
  - `case-mismatched common name quarantines`: the same with `scientific_name: 'zz-nomatch'` and the common name `'  ' || upper(B.common_name) || '  '`.
  - `tie picks the first element`: two rows, each with two elements of `confidence: 0.5`: `[B, A]` reads `quarantined`; `[A, B]` reads `plausible`.
  - `species_name_key(null) is null`, and `species_name_key(E'\t Foo Bar \n') = 'foo bar'`.
  - Extend `rollback restores old behaviour`: after the rollback, a row inserted with the case-mismatched scientific name of `B` reads `unchecked`, and `to_regprocedure('public.species_name_key(text)')` is null.
- [ ] **Step 2: Run it** (`npm run test:db -- --only owner-writes`). Expected: FAIL on the new checks except `[A, B]` (and that one may pass by chance on the old ordering: say so if it does). `species_name_key` checks fail because the function does not exist.
- [ ] **Step 3: Migration**: add the helper and the function replacement per Global Constraints, before the trigger section; extend the header list with a fifth item naming spec §3.3.1.
- [ ] **Step 4: Rollback**: add the `20260720` function body and the `drop function`, per Global Constraints; extend its header sentence.
- [ ] **Step 5: Run it** (`npm run test:db -- --only owner-writes`). Expected: PASS, every check. Then `npm run test:db`, `npm run check:migrations`, `npm test` and `npm run lint:ratchet`. Expected: each exits 0.
- [ ] **Step 6: Commit** (`fix(db): the range gate resolves species as the backfill does`).

### Task 2 (operator): Apply to production

Only after the PR is green at its final head and merged (AGENTS.md § Migrations). David applies `supabase/migrations/20261206_mobile_detections_owner_writes.sql` the way the recent migrations were applied, then checks, as the anon key, that `public_mobile_detections?select=tz_offset&limit=1` returns 200. Afterwards the field app bumps `portal-pin.txt` and refreshes `supabase/contract-schema.sql` (spec §6, out of this plan).
