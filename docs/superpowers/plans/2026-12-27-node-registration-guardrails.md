# Node registration guard rails Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let any signed-in account register a node, within limits the database enforces, and let David or Noah hide a bad node everywhere at once.

**Architecture:** One migration adds `hidden_nodes`, restrictive RLS policies that hide a node's rows from client roles, and service-role functions that hide a node and register one under a lock. `provision-node` calls those functions instead of inserting the row. `api/register-node.js` checks the input and posts a Slack alert.

**Tech Stack:** Postgres (Supabase, RLS, plpgsql), Deno Edge Function, Vercel Node functions, React, `node:test`, the repo's local Supabase stack.

**Spec:** `docs/superpowers/specs/2026-12-27-node-registration-guardrails-design.md`

## Global Constraints

- Depth `subtle-correctness`. One PR covers Tasks 1-5; Task 7 is a follow-up PR. No control file changes.
- Limits: 5 nodes per account per 7 days; 20 nodes that are not hidden per 24 hours across all accounts.
- Refusal codes, in this order: `node_identity`, `account_hidden_node`, `account_limit`, `daily_limit`.
- Every new SECURITY DEFINER function sets `search_path = public`. Every new function and table revokes from `public`, `anon` and `authenticated` by name, because Supabase's default privileges grant to the last two. The one exception is `hidden_node_ids()`, which those two roles must be able to execute.
- Never copy the `grant ... to anon, authenticated` line from `20261106_claim_node_insights_skip_quarantined.sql`.
- No test reaches the network. No task sends anything to production; Task 6 owns that.
- Node credentials, account emails, the provision secret and the webhook address never appear in a log, an alert or an error body.
- Error bodies are `{ error: <string> }`, plus `code` on a registration refusal.
- Tasks 1-3 need Docker (Colima on David's Mac). If it cannot start, the task is blocked, not passed.
- Each changed behaviour is seen failing first; keep that output for the PR.

**Settled since the spec:** spec §7 asked how a Pi reacts to refused uploads. In `magora-acoustic-biodiversity` at `24503ae`, `firmware/detect.py` lines 120-140 print a non-2xx Supabase answer and drop the record. It is not queued, so nothing grows on the device.

**Where the spec's tests run:** spec §6 item 7 (two connections at once) and the speed check need committed rows, and `npm run test:db` itests roll everything back on a shared stack. They get their own script with its own local stack (Task 3), as `scripts/db/insight-lockdown-check.mjs` does.

## Review Focus

- An account with a hidden node, whose steward signs in and opens their journal: the node is missing and nothing on the page breaks. Pinned in Task 1 (`the steward's own nodes read returns only the visible node`).
- A name such as `<!channel> free birds` or `<https://evil.example|Magora>`: it shows as plain text in Slack. Pinned in Task 5 (`summarizeRegistration` escaping).
- A name in Persian, Japanese or with an emoji: accepted. Pinned in Task 5 (`parseRegistration` names).
- Someone presses Register twice quickly: two nodes at most, each counted, and the limit still holds. Pinned in Task 3 (`one place left, two callers`).
- Slack is down or slow: registration still succeeds within a few seconds and the credentials reach the wizard. Pinned in Task 5 (`a failed alert`).

---

### Task 1: Hide a node everywhere

**Files:**
- create: `supabase/migrations/20261228_node_registration_guardrails.sql`
- create: `supabase/migrations/rollbacks/20261228_node_registration_guardrails.rollback.sql`
- create: `scripts/db/node-registration-guardrails.itest.mjs`
- create: `docs/runbooks/hide-node.md`
- existing: `scripts/db/mobile-detections-owner-writes.itest.mjs` (the pattern for the itest)
- existing: `supabase/migrations/20260625_baseline_prehistory.sql`
- existing: `supabase/migrations/20260710_journal_follows.sql`
- existing: `supabase/migrations/20260724_node_banner.sql`
- existing: `supabase/migrations/20261106_claim_node_insights_skip_quarantined.sql`
- existing: `supabase/migrations/20261221_function_execute_grants.sql`
- command: `npm run test:db -- --only node-registration-guardrails`
- command: `npm run check:migrations`

**Interfaces:**
- Produces, in the migration:
  - table `public.hidden_nodes (node_id uuid primary key references public.nodes(id) on delete cascade, reason text not null, hidden_at timestamptz not null default now())`
  - `public.hidden_node_ids() returns uuid[]` (sql, stable, SECURITY DEFINER; `coalesce(array_agg(node_id), '{}')`)
  - `public.hide_node(p_node_id uuid, p_reason text) returns text`
  - `public.unhide_node(p_node_id uuid) returns text`

- [ ] **Step 1: Write the failing itest.** Copy the harness of the `existing` itest: one transaction ending in ROLLBACK, all migrations applied inside it, `check`, `asRole`, `attempt`. Fixtures: steward S, stranger X, nodes H and V both owned by S with auth users of the same ids, and for each node one row in `detections`, `aci_logs`, `node_habitat`, `pulses`, `pulse_narratives`, `node_reports` and `node_status_events`, plus one `journal_follows` row from a listener with `follows_public = true`. Checks:
  - `hide_node(H, 'spam')` returns H's name. Then, for each reader in `anon`, X, S and H, each of the eight tables, `occurrences_view` (by `datasetName`) and `public_journal_followers` returns V's row and not H's.
  - `the steward's own nodes read returns only the visible node`: as S, `select id from nodes where owner_id = S` returns exactly `[V]` with no error.
  - As `service_role`, all of H's rows are still readable.
  - As H, an insert into `detections` and into `aci_logs` fails with 42501 and "row-level security". As V, both succeed.
  - After `unhide_node(H)`, every read above returns H's row too.
  - `hide_node` raises for an unknown id, for `''` and for `'  '`. A second `hide_node(H, 'other')` succeeds and leaves `reason = 'spam'` and `hidden_at` unchanged. `unhide_node(V)` raises.
  - With one claimable detection on each of H and V (named, confidence 0.9, no insight, detected now), `claim_node_insights(20)` as `service_role` returns the id of V's detection and not of H's. The function returns detection ids, not node ids. `anon` and `authenticated` cannot execute it.
  - As S, `set_node_banner(H, null)` raises `node not found`; `set_node_banner(V, null)` returns V's row.
  - `anon` and `authenticated` get "permission denied" on select, insert, update and delete of `hidden_nodes`, and on executing `hide_node` and `unhide_node`. Both can execute `hidden_node_ids()`.
  - `every table that references nodes is covered`: from `pg_constraint`, list `public` tables with a foreign key to `public.nodes`. Each has a restrictive SELECT policy, or is in this map in the test: `node_follows` and `journal_follows` ("own rows only"), `hidden_nodes` ("no client access"). Assert too that `nodes` and `pulse_narratives` have the policy, since they have no such key.
  - Rollback, last: while H is hidden the file raises and changes nothing. After `unhide_node(H)` it applies; `hidden_nodes` and the new functions are gone, no restrictive policy remains on the eight tables, and `pg_get_functiondef` of `claim_node_insights` and `set_node_banner`, `pg_get_viewdef` of both views, their `reloptions`, and the ACLs of all four equal the values captured just before the migration was applied. Capture them in the apply loop.
- [ ] **Step 2: Run** `npm run test:db -- --only node-registration-guardrails`. Expected: FAIL, `hide_node` does not exist.
- [ ] **Step 3: Write the migration** (no transaction control; header in the style of the `existing` migrations). Fixed parts:
  - On `nodes` (with `id`) and on `detections`, `aci_logs`, `node_habitat`, `pulses`, `node_reports`, `node_status_events` (with `node_id`):
    ```sql
    create policy "hidden nodes are not readable" on public.detections
      as restrictive for select to anon, authenticated
      using (not (node_id = any ((select public.hidden_node_ids())::uuid[])));
    ```
    On `detections` and `aci_logs` the SELECT condition is then wrapped as `coalesce(not (node_id = any ((select public.hidden_node_ids())::uuid[])), false)` (Task 3 Step 5; spec §3.2).
  - On `pulse_narratives`, the same policy name with `using (exists (select 1 from public.pulses p where p.id = pulse_id))`. RLS on `pulses` applies inside it.
  - On `detections` and `aci_logs`, `"hidden nodes cannot upload"`, restrictive, `for insert to anon, authenticated`, `with check` of the unwrapped expression above.
  - `alter view public.occurrences_view set (security_invoker = true)`.
  - `create or replace` of `public_journal_followers`, `claim_node_insights` and `set_node_banner` from their latest definitions, each adding only the hidden-node condition. No grant statements for these three; `create or replace` keeps their grants. In `set_node_banner`, the hidden check raises `node not found` where the unknown id does.
- [ ] **Step 4: Write the rollback.** It locks `hidden_nodes`, raises if it holds any row, then drops the policies before the functions they use, restores the three definitions and the view option, and drops the table. It does not grant `claim_node_insights` to client roles. Its header says to put the old `provision-node` back first.
- [ ] **Step 5: Run it.** Expected: PASS. Then `npm run check:migrations`: ok.
- [ ] **Step 6: Write `docs/runbooks/hide-node.md`**, under 40 lines: when to hide, the exact `select public.hide_node('<id>', '<reason>');` and `select public.unhide_node('<id>');` for the Supabase SQL editor, how to list hidden nodes (`select * from public.hidden_nodes;`), that the account cannot register while it owns a hidden node, and what hiding does not undo (spec §4).
- [ ] **Step 7: Commit** (`feat(db): hide a node from every public read and stop its uploads`)

### Task 2: Registration limits in the database

**Files:**
- modify: `supabase/migrations/20261228_node_registration_guardrails.sql`
- modify: `supabase/migrations/rollbacks/20261228_node_registration_guardrails.rollback.sql`
- modify: `scripts/db/node-registration-guardrails.itest.mjs`
- existing: `supabase/migrations/20260626_add_species_whitelist.sql`
- existing: `supabase/functions/provision-node/index.ts` (the row it inserts today)
- command: `npm run test:db -- --only node-registration-guardrails`

**Interfaces:**
- Consumes: `hidden_nodes` from Task 1.
- Produces, all SECURITY DEFINER, executable by `service_role` only:
  - `public.node_registration_refusal(p_owner_id uuid) returns text`: `null` or a code.
  - `public.register_node(p_node_id uuid, p_owner_id uuid, p_name text, p_hardware_type text, p_lat double precision, p_lon double precision, p_elevation_m double precision, p_elevation_unit text, p_habitat_type text, p_species_whitelist jsonb) returns text`: `null` when inserted, or a code.
  - `public.cancel_node_registration(p_node_id uuid) returns void`

- [ ] **Step 1: Write the failing checks**, adding to the itest. Insert fixture nodes with explicit `created_at`:
  - `account_limit`: 4 nodes in the last 7 days gives `null`, 5 gives `account_limit`; 5 where one is 7 days and 1 minute old gives `null`.
  - `daily_limit`: 19 nodes by other accounts in the last 24 hours gives `null`, 20 gives `daily_limit`; 20 where one is hidden gives `null`; 20 where one is 24 hours and 1 minute old gives `null`.
  - `account_hidden_node`: the owner has one hidden node, of any age. After `unhide_node`, `null`.
  - `node_identity`: the owner id is a node's id.
  - Order: an owner who is a node, owns a hidden node and is over both limits gets `node_identity`; without the first, `account_hidden_node`; without the second, `account_limit`.
  - `register_node` with an auth user present returns `null` and stores every field: owner, name, hardware, `st_x` = lon, `st_y` = lat, elevation, unit, habitat, whitelist, `is_active = true`. A JSON `null` or SQL null whitelist is stored as SQL null. Over the limit it returns the code and inserts nothing.
  - `register_node` raises and inserts nothing when `p_owner_id` is null, and when no `auth.users` row has `p_node_id`.
  - `provision-node`'s cleanup order: after `register_node` returns `null`, delete the auth user, assert the `nodes` row is still there, then call `cancel_node_registration`; the row is gone. A late `register_node` for the same id then raises and inserts nothing.
  - `cancel_node_registration`, called with the auth user already deleted, leaves a row created 61 minutes ago and succeeds for an unknown id.
  - `anon` and `authenticated` cannot execute any of the three.
  - Rollback also drops all three.
- [ ] **Step 2: Run it.** Expected: FAIL, `node_registration_refusal` does not exist.
- [ ] **Step 3: Implement.** `register_node` and `cancel_node_registration` are `volatile` plpgsql, and their first statement is `perform pg_advisory_xact_lock(hashtext('magora.node_registration'));` on its own, so the counts that follow see rows committed while waiting. Order in `register_node`: lock, null owner, auth user, refusal, insert.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Commit** (`feat(db): enforce node registration limits under a lock`)

### Task 3: Simultaneous registrations, and speed

**Files:**
- create: `scripts/db/node-registration-check.mjs`
- modify: `supabase/migrations/20261228_node_registration_guardrails.sql` (two policies, Step 5)
- modify: `scripts/db/local-stack.mjs` (free ports, so another project's local stack does not block these tests; approved by David 2026-12-27)
- modify: `scripts/db/local-stack.test.mjs`
- existing: `scripts/db/insight-lockdown-check.mjs` (the pattern: own stack, exit codes 0, 1 and 2)
- existing: `scripts/db/apply-migrations.mjs`
- existing: `src/lib/mapSections.js`
- existing: `src/pages/NodePage.jsx`
- existing: `api/_report/payload.js`
- command: `node scripts/db/node-registration-check.mjs`
- command: `node scripts/db/local-stack.test.mjs`
- command: `npm run test:db -- --only node-registration-guardrails`

**Interfaces:**
- Consumes: Task 1 and 2's functions.

- [ ] **Step 1: Write the script.** On its own stack, apply every migration before `20261228_node_registration_guardrails.sql`. Seed 20 nodes, 500,000 detections and 200,000 `aci_logs` rows, spread evenly over the nodes and over the last 60 days, with the user triggers on `detections` disabled, `range_status = 'plausible'` and confidence 0.9, then `analyze`. The node-page reads use a node that Step 1 does not hide later, so every measured query returns rows both times; assert that it does. Measure as `anon` with `EXPLAIN (ANALYZE, VERBOSE, FORMAT JSON)` (without `VERBOSE` the plan omits the expressions Step 2 looks for): one warm-up, then the median of 15 runs, for the SQL equivalents of:
  - the feed query and the map's `nodes` query in `mapSections.js` `todayQueries`;
  - the node page's detections and `aci_logs` reads in `NodePage.jsx`.

  Then apply the new migration, hide 10 nodes, and measure again.
- [ ] **Step 2: Speed checks**, for each query: the set of indexes used is unchanged; after the migration, `hidden_node_ids` appears in the `Output` of at least one `InitPlan` node, every such node has `Actual Loops` = 1, and it appears in no `Filter`, `Index Cond` or `Output` elsewhere; the median grows by at most 10 ms. Print both medians.
- [ ] **Step 3: Concurrency checks** `one place left, two callers`, once for the account limit (4 recent nodes for one owner) and once for the daily limit (19 recent nodes, two different owners). Two connections each open a transaction. The first calls `register_node` and holds; the second calls it and must still be waiting after 500 ms (read `wait_event_type = 'Lock'` from `pg_stat_activity`). Commit the first. Assert the results are `null` and the limit's code, and that exactly one row was added.
- [ ] **Step 4: Prove the lock matters.** Replace `register_node` on the local stack with a copy that has no lock line and run the same scenario. The script fails itself unless both callers then succeed. Restore the real function afterwards.
- [ ] **Step 5: The long-report read** (amended 2026-12-27, approved by David). Add a second shape: 3 nodes with 300,000, 170,000 and 30,000 detections over 300 days, and nothing hidden. As `anon`, measure `detectionRows` in `api/_report/payload.js` for the largest node over 365 days, `limit 1000 offset 100000`, with literal values, before and after the migration. Checks, on top of Step 2's: it returns 1,000 rows both times, and its list of plan node types, leaving out `InitPlan` subtrees, is unchanged. With the unwrapped policies the plan gains a `Sort`: see this check FAIL first. Then wrap the SELECT condition of `detections` and `aci_logs` as Task 1 Step 3 says, and see it PASS.
- [ ] **Step 6: Run** every command in the Files block. Expected: every line PASS, exit 0. If a speed check fails, stop and go back to spec §3.2; do not raise the bar. The two rare reads accepted in spec §4 are not measured here.
- [ ] **Step 7: Commit** (`test(db): simultaneous node registrations and read speed`; for the amendment, `fix(db): keep long report reads on their index under the hide policies`)

### Task 4: `provision-node` uses the limits

**Files:**
- create: `supabase/functions/provision-node/provision.js`
- create: `supabase/functions/provision-node/provision.test.mjs`
- modify: `supabase/functions/provision-node/index.ts`
- command: `node supabase/functions/provision-node/provision.test.mjs`
- command: `npm run check:deno`

**Interfaces:**
- Consumes: the three functions from Task 2, by name and parameter names.
- Produces, in `provision.js` (plain JavaScript with JSDoc types, no imports, so Deno and Node both load it):
  - `provisionNode({ admin, fields, log }) -> Promise<{ status: number, body: object }>`. `admin` is the service-role Supabase client; `fields` is the parsed request body; `log(message, detail)` is `console.error` in production.
  - Success is `{ status: 200, body: { node_id, email, password } }`, as today.

- [ ] **Step 1: Write the failing test** with a fake `admin` that records the order of calls:
  - Success: calls are `rpc node_registration_refusal`, `createUser`, `rpc register_node`, with every parameter mapped; an empty whitelist and a missing one go as `null`; `elevation_unit` is `'m'` only for `'m'`, else `'ft'`.
  - Each refusal code from the first call: no `createUser`. Status 429 for `account_limit` and `daily_limit`, 403 for `account_hidden_node` and `node_identity`. The body is `{ error, code }` with the exact messages in spec §3.6.
  - The first call returning an error, throwing, or returning `'something_new'`: 500, no `createUser`.
  - `register_node` returning a code: `deleteUser` is called, `cancel_node_registration` is not, and the refusal is returned.
  - `register_node` returning an error, throwing, or returning an unknown code: `deleteUser`, then `cancel_node_registration`, in that order, then 500.
  - `deleteUser` failing by returned error and by throw: `cancel_node_registration` is still called, and `log` gets the node id. `cancel_node_registration` failing: `log` gets the node id.
  - No `log` call or error body in any case contains the password or the node's email.
  - A call that never answers counts as failed after `CALL_TIMEOUT_MS = 10_000` (an exported constant, and the default of an optional `timeoutMs` argument): for each of the first check, `createUser` and `register_node`, and for all cleanup steps at once, the same calls, log and 500 as an error. `deleteUser` has answered or timed out before the cancel starts. No timer is left running.
- [ ] **Step 2: Run it.** Expected: FAIL, the module does not exist.
- [ ] **Step 3: Implement `provisionNode`,** moving the user creation out of `index.ts`. A 500 body is `{ error: 'Provisioning failed' }`; the cause goes to `log`. `index.ts` keeps CORS, the secret check, JSON parsing and the required-field checks.
- [ ] **Step 4: Run both commands.** Expected: PASS, and `check-deno: ok (2 function(s))`.
- [ ] **Step 5: Commit** (`feat(provision-node): register through the limited database function`)

### Task 5: Endpoint checks, alert and wizard

**Files:**
- create: `src/lib/nodeOptions.js`
- create: `api/_lib/registration.js`
- create: `api/_lib/registration.test.mjs`
- create: `api/_node_status/notify.test.mjs`
- modify: `api/_node_status/notify.js`
- modify: `api/register-node.js`
- modify: `api/register-node.test.mjs`
- modify: `src/pages/RegisterNode.jsx`
- existing: `api/regional-species.test.mjs` (reads the wizard's source; must still pass)
- command: `node api/_lib/registration.test.mjs`
- command: `node api/_node_status/notify.test.mjs`
- command: `node api/register-node.test.mjs`
- command: `npm test`
- command: `npm run lint:ratchet`
- command: `npm run build`

**Interfaces:**
- Consumes: the `{ error, code }` answers from Task 4.
- Produces:
  - `src/lib/nodeOptions.js`: `HARDWARE_OPTIONS` and `HABITAT_OPTIONS`, moved unchanged from `RegisterNode.jsx`, `MAX_NAME_LENGTH = 60`, and `nameError(value) -> string | null` (why a name is refused). The wizard and `parseRegistration` both use `nameError`.
  - `api/_lib/registration.js`: `parseRegistration(body) -> { error: string } | { value: { name, hardware_type, lat, lon, elevation_m, elevation_unit, habitat_type, species_whitelist } }`.
  - `api/_node_status/notify.js`: `summarizeRegistration({ name, lat, lon, nodeUrl, ownerId, nodeId }) -> string`, and `ALERT_TIMEOUT_MS = 3000` used by `postOperatorAlert`.

- [ ] **Step 1: Write the failing tests for `parseRegistration`.** Every error names its field.
  - Names accepted: `'a'`, 60 characters, `'  Willow Creek  '` (value `'Willow Creek'`), `'باغ پرندگان'`, `'森の音'`, `'Nest 🐦'`. Refused: `''`, `'   '`, 61 characters, `'a\u0000b'`, `'a\nb'`, `'a\u2028b'`, `'a\u202Eb'`, `'a\u2066b'`, `'a\uD83D'`, `7`, `['a']`, missing. Length counts code points. Write these characters as escapes in the source.
  - `lat`: `90` and `-90` accepted; `90.01`, `'40'`, `null`, `NaN`, `Infinity` refused. `lon`: the same at `180`.
  - `hardware_type`: each `HARDWARE_OPTIONS` id accepted; `'pi'`, `'constructor'` and missing refused. `habitat_type`: each `HABITAT_OPTIONS` value accepted; `'riparian'` refused.
  - `elevation_unit`: `'ft'`, `'m'` and absent accepted; `'km'` and `null` refused. `elevation_m`: absent and `null` accepted; for feet or no unit, `-1500` and `30000` accepted, `-1501` and `30001` refused; for metres, `-500` and `9000` accepted, `-501` and `9001` refused; `'6300'` refused.
  - `species_whitelist`: absent, `null`, `[]` and 2,000 names accepted; 2,001 names, a 101-character name, `''`, `'a\u0000'` or `'a\uD83D'` inside it, `[1]` and `'Robin'` refused.
  - A body of `undefined`, `null`, `'x'` or `[]` is refused, not thrown.
- [ ] **Step 2: Write the failing tests for `notify.js`.**
  - `summarizeRegistration` contains the coordinates, `nodeUrl`, the owner id and exactly `select public.hide_node('<nodeId>', 'reason');`. For the name `<!channel> & <https://evil.example|x>` it contains `&lt;!channel&gt; &amp; &lt;https://evil.example|x&gt;` and no `<!channel>`. Backticks in a name become `'`, so the only ones in the message surround the hide command, and the message calls the name `named by its registrant`. `summarizeTransition` treats a name the same way.
  - `a webhook that never answers`: stub `fetch` with a promise that settles only by rejecting when `init.signal` aborts. In real time, `postOperatorAlert` resolves with `ok: false` after at least 2.5 and less than 4.5 seconds. The test holds a 6-second timer that fails it, because the timer behind `AbortSignal.timeout` does not keep Node running. `ALERT_TIMEOUT_MS === 3000`. With no `SLACK_WEBHOOK_URL` it sends nothing.
- [ ] **Step 3: Update `api/register-node.test.mjs`.** `BODY` uses `rpi-4` and `wetland`. The nodes read stays, because `recentNodeCount` does (spec §3.6; Task 7 removes both). Add:
  - 5 recent nodes: 429 with the `account_limit` message and code, and nothing reaches `provision-node`. 4 recent nodes, a failed read and a read that throws all go on.
  - `provision-node` giving no usable answer: 502 `Registration did not finish. Please get in touch before trying again.`, no alert, and one log line with the account id and no secret. Cases: the request fails, is never answered, or its body never arrives; a 200 without a `node_id`, of `null`, or that is not JSON. The limit is `PROVISION_TIMEOUT_MS = 60_000`, exported, passed to `AbortSignal.timeout`, and more than five times `CALL_TIMEOUT_MS`.
  - Bad input is 400 with the auth call only; nothing reaches `provision-node`.
  - The body sent to `provision-node` holds the parsed values and the token's `owner_id`.
  - For each refusal code, an upstream 429 or 403 with `{ error, code }` is passed through with the same status and body, and no alert is sent.
  - On success one alert is posted, its text holds `https://portal.test/node/<node_id>` for the request header `host: portal.test`, and it contains neither the returned email nor the password.
  - `a failed alert`: when the webhook rejects, answers 500, never answers (the same stub, answered within 4.5 seconds), or is not configured, the answer is still 200 with the credentials, and one log line holds the node id and not the webhook address, email or password.
- [ ] **Step 4: Run the three test files.** Expected: FAIL for the reasons above.
- [ ] **Step 5: Implement.** In `register-node.js`, the order is: method, configuration, session, `parseRegistration`, `recentNodeCount`, `provision-node`, alert, answer. Keep `recentNodeCount`, `RATE_WINDOW_DAYS` and `RATE_LIMIT`, marked temporary with the reason in spec §3.6. In `RegisterNode.jsx`, import the two lists, `MAX_NAME_LENGTH` and `nameError`, and cut what is typed in the name input to that many code points. Continue on step 1 goes on only when `nameError` returns null, and a refused name shows the reason there, because step 1 is the only place the name can be edited. A test runs the button's own handler on refused and accepted names. Change nothing else. Do not use `maxLength`: it counts UTF-16 units, so it would stop an emoji name at 30. A test runs the input's own expression on 60 and 61 letters and on 60 and 61 emoji.
- [ ] **Step 6: Run every command in the Files block.** Expected: all pass.
- [ ] **Step 7: Commit** (`feat(register): check input, pass refusals through and alert on each new node`)

### Task 6 (operator): Roll out

Each step needs David's or Noah's explicit approval. Record the results on the PR.

1. The PR is green at its final head, with every thread resolved.
2. Read production's definitions of `occurrences_view`, `public_journal_followers`, `claim_node_insights` and `set_node_banner`, their grants, and `pg_policies` for the eight tables. Compare them with the local stack after every migration before `20261228`. Stop on any difference.
3. Apply `20261228_node_registration_guardrails.sql` with `supabase db query --linked -f <file>`. Then, read only: `hidden_nodes` is empty, the ten restrictive policies exist, and with the public key `hidden_nodes` is refused, `rpc/hide_node` is refused, and the feed and one node page still load.
   Until step 4 is done, hiding a node does not stop its account from registering, and frees a place in the endpoint's old count.
4. Deploy `provision-node` from the PR's head. `supabase/config.toml` keeps JWT verification off. Then a POST with no secret answers 401 from the function itself (`{"error":"Unauthorized"}`), which shows the gateway still lets requests through.
5. Merge. After the deploy, a signed-in POST to `/api/register-node` with `lat: 91` answers 400 and creates nothing.
6. Confirm by name only that `SLACK_WEBHOOK_URL` is set in Vercel Production. If it is not, David or Noah sets it and redeploys before this work is called done.
7. The next real registration posts an alert. Until then, report the alert as not yet seen in production.
8. David updates advisory entry P15: what is enforced, and the accepted risk in spec §1.

Rollback order: revert Task 7 if it has merged, revert the merge, redeploy the old `provision-node`, then run the database rollback. It refuses while any node is hidden.

### Task 7: Remove the endpoint's old count (a separate PR, after Task 6 step 5)

**Files:**
- modify: `api/register-node.js`
- modify: `api/register-node.test.mjs`
- command: `node api/register-node.test.mjs`

**Interfaces:**
- Consumes: the new `provision-node` running in production (Task 6 step 4).

- [ ] **Step 1: Check** that production runs the new `provision-node` (Task 6 step 4 is recorded on this PR). Otherwise stop: previews would have no limit.
- [ ] **Step 2: Change the test first:** remove the two `recentNodeCount` tests and the nodes read from the allowed URLs. Run it. Expected: FAIL, an unexpected nodes read.
- [ ] **Step 3: Remove** `recentNodeCount`, `RATE_WINDOW_DAYS`, `RATE_LIMIT` and their comment. Run it. Expected: PASS.
- [ ] **Step 4: Commit** (`refactor(register): drop the endpoint's node count, the database enforces it`)
