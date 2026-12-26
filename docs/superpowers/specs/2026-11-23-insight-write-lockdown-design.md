# Insight write lockdown — design

- **Date:** 2026-11-23
- **Status:** draft. The design David approved in the 2026-11-23 session, written up for review.
- **Lane / depth:** `specced`, `subtle-correctness` (a migration, an `api/` write path).
- **Reported by:** the magora-field-app session, from CodeRabbit's review of magora-field-app PR #1.
  Verified against magora-portal `origin/main` 70911dc. Production grants and data were not queried
  while writing this spec.
- **Amended 2026-12-05** (David's rulings, same day), against `origin/main` 47cdd90, after the
  pre-history baseline and the database test harness (PR #121) landed: the node insert path, the
  species-table poisoning path and `set_species_taxonomy` (§1); a static label list (§3.3); an
  unconditional `detections` trigger (§3.5); integration tests (§6).

This document specifies; it implements nothing.

## 1. Why

Four `SECURITY DEFINER` functions are granted `execute` to `anon, authenticated`:

| Function | Migration | Writes |
|---|---|---|
| `set_detection_insight(uuid, text)` | `20260704_set_detection_insight.sql:14-29` | `mobile_detections.insight` |
| `set_session_insight(uuid, text)` | `20260707_listen_sessions.sql:127-141` | `listen_sessions.insight` |
| `set_node_detection_insight(uuid, text)` | `20260708_node_insight_batch.sql:47-61` | `detections.insight` |
| `claim_node_insights(int)` | `20260708_node_insight_batch.sql:19-43`, redefined in `20261106_claim_node_insights_skip_quarantined.sql:37-62` | `detections.insight_requested_at` |

The three `set_*` functions write caller-supplied text to any row whose `insight` is null, with no
check on the caller or the text. The anon key ships in the web and app bundles, so anyone can store
arbitrary text (spam, links, abuse) as the insight on any row they can name, and the write-once rule
makes it permanent: the genuine insight can never replace it. Ids of every public row are listed by
`public_mobile_detections` and `public_listen_sessions`. `claim_node_insights` lets anyone stamp
`insight_requested_at` on eligible node detections repeatedly, so the batch cron skips them and they
never get a stored insight.

A second path needs no RPC (spec review F1, Codex, 2026-11-23). The owner policies let an
authenticated owner insert and update `insight` directly on their own rows: `"update own sessions"`
(`20260707_listen_sessions.sql:65-66`) and `"insert own detections"` / `"update own detections"`
(`20260628_listen_phase1_mobile_detections.sql:56-59`). The publish flow uses this today:
`ListenModal.jsx:341` passes the client-held `insightText` to `publishSession`
(`src/lib/listenSession.js:70-78`), a plain `update` on `listen_sessions`. Anyone who signs up can
therefore publish arbitrary text as their own Listen's public insight.

Three more paths reach the same columns or the prompt (amendment, 2026-12-05):

- **Node inserts.** `api/register-node.js` hands any signed-up user a node's credentials, and the
  node signs in as `authenticated` with `auth.uid() = node_id`. The policy `"nodes insert own
  detections"` (`20260625_baseline_prehistory.sql:318`) and `GRANT ALL ON TABLE public.detections TO
  anon, authenticated` (`:342-343`) let it insert a detection with `insight` already set, which no RPC
  is needed to write, or with `insight_requested_at` set, which the batch then skips.
- **Species seeding.** The trigger `seed_species_on_detection` runs `auto_seed_species`
  (`baseline:50-64, 273`), a `SECURITY DEFINER` function that inserts each new detection's
  `species_name` into `species`. Through a node insert, anyone can add any text as a `species`
  `common_name`, so the `species` table cannot serve as an allowlist of real birds.
- **`set_species_taxonomy(uuid, text, text, text)`** (`20260714_species_ebird_taxonomy.sql`) is
  `SECURITY DEFINER` and callable with the anon key, for the ETL `scripts/backfill_ebird_taxonomy.mjs`.
  It fills any null `ebird_code`, `family` or `order_name` on any `species` row, and `family` reaches
  the node prompt (`api/insight.js:375`) for every node's detections of that species.

No data is read and no other column changes. The impact is defacement of public content and starving
the batch.

The flaw is already described publicly (CodeRabbit on magora-field-app PR #1, and that repo's
`supabase/contract-schema.sql`), so this fix does not rely on secrecy.

## 2. Threat model

The attacker holds the public anon key, can sign up and so act as `authenticated` on rows they own,
can register a node and insert detections as it, can call any RPC granted to `anon` or `authenticated`, and can POST anything to `/api/insight`. After
this change the attacker can still choose *which* public row gets an insight
generated, and when; the attacker cannot choose the stored text, which is generated only from
database values, and on the mobile and session paths those values are reduced to a known vocabulary
(§3.3) so an owner cannot steer the prompt through their own rows either. The node path keeps a
narrower residual (§3.3, node detection). Cost abuse of `/api/insight` (an unauthenticated Claude call) is out of scope;
§3.2's stored-first rule reduces it for public rows.

## 3. Design

### 3.1 One writer: `/api/insight`

The browser and the field app stop writing insights. `/api/insight` is the only path that stores one,
and it stores only text it generated from a row it read itself.

**Request body.** `{ "kind": "mobile_detection" | "listen_session" | "node_detection", "id": "<uuid>" }`.
`kind` is required to save: the session hook today sends a session id as `detection_id`, so the server
cannot otherwise tell a session from a detection. Response: `{ "insight": "<text>" }`.

### 3.2 Request handling

For a request with a `kind`:

1. **Validate.** An unknown `kind`, or an `id` that is not a UUID, returns 400.
2. **Load the public row** with the anon key, as the server reads today:
   - `mobile_detection`: `public_mobile_detections?id=eq.<id>`.
   - `listen_session`: `public_listen_sessions?id=eq.<id>`.
   - `node_detection`: the existing `detections` read in `buildNodeInsightPrompt`, which applies
     `RANGE_OK` (quarantined rows are not returned).
3. **Stored insight present:** return it. No Claude call, no write.
4. **Row found, insight null:** build the prompt from the row alone (§3.3), generate, then save
   best-effort through the matching `set_*_insight` RPC with `SUPABASE_SERVICE_ROLE_KEY`, and return
   the text.
5. **Row not found** (an owner's private Journal Listen, an unpublished or quarantined row, a bad id):
   generate from the fields the client sent, exactly as the mobile and node paths do today, return the
   text, and never save.

A request with **no `kind`** (an old cached PWA, the field app before its pin bump) is handled as
today's legacy request: generate from the client's fields, return the text, never save.

Every save goes through the server, keyed by the `kind` the server validated, so a session id can only
reach `set_session_insight`, and so on.

### 3.3 Prompt input comes from the database

On a save path the server ignores every field in the request body except `kind` and `id`.

- **Mobile detection:** species, `lat`, `lon` (already rounded to 3 decimals by the view),
  `detected_at`, `tz_offset`, `habitat_type`, `canopy_cover`, `water_present`, `disturbance_level`,
  from `public_mobile_detections`.
- **Listen session:** the same fields from `public_listen_sessions`, with `started_at` as the time.
  The view has no `tz_offset`; the server uses its existing longitude fallback.
- **Node detection:** `buildNodeInsightPrompt({ detection_id: id })` with no fallback fields, the call
  `api/insight-batch.js:72` already makes.
- **Known vocabulary only (mobile and session; spec review F1, Codex, 2026-11-23).** An owner writes
  the species and habitat values on their own rows, so "from the database" alone does not keep owner
  text out of the prompt. On the save path the server rebuilds each input from a fixed vocabulary
  before building the prompt:
  - **Species:** an entry is kept only if its `common_name` exactly matches an entry of a static
    BirdNET label list committed to the repo (below). The kept entry is rebuilt as
    `{ common_name, scientific_name }` from that list entry plus the row's numeric `confidence`; every
    other key is dropped. Then the `MIN_CONFIDENCE` / `isHiddenSpecies` filter applies.
  - **Habitat, canopy, disturbance:** kept only if, after lower-casing, the value is one of the chips
    in `src/lib/listen.js:32-34` (`HABITATS`, `CANOPY`, `DISTURBANCE`), else null. `water_present`
    must be a boolean, else null.
  - **Numbers:** `lat`, `lon`, `confidence` and `tz_offset` must be finite numbers, else the field is
    null (the prompt already handles a missing one); a non-ISO `detected_at` / `started_at` makes the
    request fall back to §3.2 step 5 (no save).
  - **Label list (amended 2026-12-05).** The `species` table is not used: anyone can add rows to it
    (§1, species seeding). The list is the label file of the BirdNET model version the mobile worker
    runs, committed as data with its source version and licence recorded beside it; no database write
    can change it. The plan's first task identifies that version, and David confirms the licence
    allows committing the file before it lands. The same task measures, read-only against
    production, how many distinct `common_name` values in published `mobile_detections.species` are
    not in the list, so a mismatch (a renamed label, an older model) is seen before rollout.
- **Nearby context (spec review F2, Codex, 2026-11-23).** The session and mobile prompts use the
  iNaturalist "nearby" block, which the modal fetches in the browser; `api/insight.js:151` refuses a
  request with neither species nor nearby. On the save path the server fetches nearby itself for the
  row's rounded coordinates, reusing the query in `api/inat-nearby.js` (extracted into a shared helper
  both call), so a published Listen with no bird above the floor still gets a stored insight. Taxon
  names in that block are iNaturalist research-grade names, third-party text the attacker does not
  control; each is capped at 80 characters. If the iNat fetch fails and no species survive, the
  request returns the error it returns today and nothing is saved.
- **Node residual (accepted in this spec).** Any signed-up user can register a node and owns its
  `nodes` and `node_habitat` rows (`api/register-node.js`), and the node prompt includes free text
  from them: node name, habitat notes, dominant vegetation. A node owner can therefore steer the
  insight on their own node's detections, and only theirs. This spec does not change the node
  prompt; the residual is recorded here and in the PR body, and a follow-up issue tracks it.
- **Species filter.** The client today drops species below `MIN_CONFIDENCE` and those matching
  `isHiddenSpecies` before sending them. The server applies the same filter to the loaded row.
  `src/lib/hiddenSpecies.js` has no imports and can be imported by `api/`. `MIN_CONFIDENCE` (0.30)
  lives in `src/lib/supabase.js`, which creates the browser client, so it moves to a dependency-free
  module that both the browser and `api/` import; `supabase.js` re-exports it so existing imports keep
  working.

### 3.4 Writers

- **Clients.** `src/lib/useEcosystemInsight.js` (both hooks), `src/pages/MapPage.jsx` and
  `src/pages/NodePage.jsx` send `{ kind, id }` and drop every `supabase.rpc('set_*_insight')` call.
  For a row not in the public view (the Journal's own private Listens) the client still sends its
  fields, which §3.2 step 5 uses and never stores.
- **Publish flow.** `publishSession` no longer sends `insight`. The modal's pre-publish insight stays a
  preview only: the row is not public yet, so it is generated from the modal's fields and never stored
  (§3.2 step 5). After `publishSession` succeeds, the modal calls `/api/insight` with
  `{ kind: 'listen_session', id }`; the row is now public, so the server generates from the database and
  stores it. The stored text can differ from the preview the owner saw; that is accepted.
- **Batch cron.** `api/insight-batch.js` `sbRpc` authenticates with `SUPABASE_SERVICE_ROLE_KEY`,
  matching `api/_report/db.js`.
- **Server save helper.** One helper, modelled on `api/_report/db.js`, posts to `rpc/<name>` with the
  service-role key. If the key is missing it logs an error and skips the save; the generated text is
  still returned. The batch cron fails its run instead, because without the key it can do nothing.
- **Taxonomy ETL.** `scripts/backfill_ebird_taxonomy.mjs` calls `set_species_taxonomy` with
  `SUPABASE_SERVICE_ROLE_KEY` instead of the anon key, run as `op run --env-file=env/<target>.env --
  node scripts/backfill_ebird_taxonomy.mjs`, and exits non-zero naming the variable if it is missing.

### 3.5 Migration

A new migration, following `20260723_node_reports.sql:94-97`, for all five signatures:

```sql
revoke execute on function public.set_detection_insight(uuid, text) from anon, authenticated, public;
grant  execute on function public.set_detection_insight(uuid, text) to service_role;
```

and likewise for `set_session_insight(uuid, text)`, `set_node_detection_insight(uuid, text)`,
`claim_node_insights(int)` and `set_species_taxonomy(uuid, text, text, text)`. `public` is included because Postgres grants `execute` on a new function
to PUBLIC by default; revoking only `anon` and `authenticated` would leave the functions callable.
Function bodies and signatures do not change. No data changes.

The same migration closes the owner path (§1) with one trigger function and a `BEFORE INSERT OR
UPDATE` row trigger on each of `mobile_detections` and `listen_sessions`. While `current_user` is
`anon` or `authenticated`:

- on `INSERT`, it sets `new.insight := null`;
- on `UPDATE`, it sets `new.insight := old.insight`.

It ignores the column rather than raising, so an old cached PWA that still sends `insight` on publish
keeps publishing; its text is dropped. The `set_*_insight` RPCs are `SECURITY DEFINER`, so inside them
`current_user` is the function owner and the trigger lets the write through; a PostgREST call with the
service-role key runs as `service_role` and passes too. The trigger function is not `SECURITY
DEFINER`, and has `set search_path = public`.

Node `detections` gets the same `BEFORE INSERT OR UPDATE` guard (amended 2026-12-05; the baseline
shows the node insert path, §1), from a second trigger function that, while `current_user` is `anon`
or `authenticated`, also pins `insight_requested_at`: on `INSERT` both columns are set to null, on
`UPDATE` both keep their old values. `claim_node_insights` and `set_node_detection_insight` are
`SECURITY DEFINER`, so their writes pass. Its firing order relative to `seed_species_on_detection`
does not matter: the two set different columns. The plan's first task
still confirms, read-only, that production's privileges and policies on `detections` match the
baseline; a difference is reported to David before the migration is written.

The rollback drops the triggers and both trigger functions and restores the original grants (`to
anon, authenticated` for all five, as `20260714_species_ebird_taxonomy.sql:38` and the insight
migrations grant them), and says in a comment that applying it reopens this hole.

### 3.6 Errors

| Condition | Result |
|---|---|
| Unknown `kind`, or `id` not a UUID | 400 |
| Claude error | 502, nothing saved (today's behaviour) |
| Save RPC fails, or service key missing | error logged; text returned; next viewer regenerates |
| Two first viewers at once | both generate; the RPC's `insight is null` rule keeps the first write |
| Client role sends `insight` on insert or update | the trigger drops it; the rest of the write succeeds |
| A node inserts a detection with `insight` or `insight_requested_at` | the trigger nulls both; the detection is stored |
| Taxonomy ETL run without the service-role key | exits non-zero naming the variable; nothing written |
| Post-publish `/api/insight` call fails | logged; the session stays without an insight until its first viewer generates one |

## 4. Production audit

A runbook step after the migration is applied. It runs through `op run` with references from
`env/*.env`; it prints no secret.

1. **Flag (read-only).** A query over `mobile_detections`, `listen_sessions` and `detections` returns
   every row with a non-null `insight` that matches any of: `http`, `www.`, `<`, `[`, an em-dash
   (`generateInsight` strips em-dashes, so a genuine insight never has one), length under 150 or over
   1500 characters, or fewer than 2 or more than 6 sentences. Output per row: table, id, the reasons,
   and a 200-character excerpt.
2. **Review.** David reviews the list and approves ids.
3. **Null.** One statement per table nulls `insight` for the approved ids only, inside a transaction
   that aborts unless the updated row count equals the approved count. Those rows regenerate through
   the new path.

**Limit:** a plant written to look like genuine Haiku prose passes every heuristic. The audit reduces
the risk; it does not prove absence.

## 5. Rollout

1. The PR is green at its final head.
2. Merge; Vercel deploys the server write path and the client change.
3. Confirm `SUPABASE_SERVICE_ROLE_KEY` is set for Vercel Production by checking the live Vercel
   project settings (by name, never printing the value). A provisioning note is not enough.
4. Apply the migration.
5. Run the audit (§4).
6. Tell the magora-field-app session: it changes `docs/api-contract.md` §6 to the `{ kind, id }`
   contract at its next portal pin bump.

Between steps 2 and 4 the old RPCs are still anon-callable. That window is no worse than today. After
step 4, old cached PWAs and the field app's current contract lose only their best-effort write-back,
which already logs and continues on failure.

## 6. Testing

In `api/insight.test.mjs`, with `fetch` mocked:

1. On a public row, species, text and location fields in the request body are ignored: the prompt is
   built from the mocked row.
2. A save goes to `rpc/set_<kind>_insight` with the service-role key in `apikey` and `Authorization`,
   never the anon key.
3. A stored insight is returned with no Claude call and no save.
4. No save for: a row not in the public view, a request with no `kind`, a missing service key.
5. `kind` routes to the right view and RPC; a `listen_session` id never reaches `set_detection_insight`.
6. Unknown `kind` and a non-UUID `id` return 400.
7. The server species filter drops a species below `MIN_CONFIDENCE` and a hidden one.
8. `insight-batch.js` `sbRpc` sends the service-role key.
9. A static test reads the new migration and asserts, for each of the five signatures, a `revoke`
   naming `anon`, `authenticated` and `public`, and a `grant` to `service_role` only; and a `BEFORE
   INSERT OR UPDATE` trigger on `mobile_detections`, `listen_sessions` and `detections` calling an
   insight guard.
10. `publishSession`'s update payload has no `insight` key, and the modal calls `/api/insight` with
    `{ kind: 'listen_session', id }` after a successful publish.
11. On the save path, a species whose `common_name` is not in the label list, an extra key
    on a species entry, and a habitat value outside the chip lists never reach the prompt.
12. A public session whose species all fall below the floor gets its prompt from the server-fetched
    nearby block and is saved; with the iNat fetch also failing, nothing is saved.

13. The taxonomy ETL refuses to run without `SUPABASE_SERVICE_ROLE_KEY` and sends it, never the anon
    key, to `rpc/set_species_taxonomy`.

Each test must fail against the current code (checked by running it before the fix).

**Database integration test (amended 2026-12-05).** PR #121 landed the local-stack harness. A script
built on it (`startStack`, `applyFiles`, as `scripts/db/baseline-proof.mjs` does) starts its own
throwaway stack, applies `supabase/setup/roles.sql` and every repo migration in order, and checks
(it is not an `*.itest.mjs`: those share one `npm run test:db` stack and must undo their changes,
and a full migration replay cannot be undone):
`has_function_privilege` is false for `anon` and `authenticated` and true for `service_role` on all
five signatures, and each function's `pg_proc.proacl` is not null (a null ACL means the default,
which grants PUBLIC) and has no `aclexplode` entry with grantee `0` (PUBLIC), since `has_function_privilege` does not accept PUBLIC as a role; as an authenticated owner, an insert with `insight` set stores null and an
update of `insight` on their own row leaves it unchanged, on `mobile_detections` and
`listen_sessions`; as an authenticated node, a `detections` insert with `insight` and
`insight_requested_at` set stores both null; and `set_session_insight` called as `service_role` still
writes. CI does not run it; the PR records the local run and its exit status. Step 4 of §5 is
also checked by hand against production after applying: `has_function_privilege('anon', '<signature>',
'execute')` is false for all five.

## 7. Out of scope

- Rate limiting or authenticating `/api/insight`.
- Node-owner free text in the node prompt (§3.3, node residual); a follow-up issue tracks it.
- Species seeding by node inserts (`auto_seed_species`, §1). The mobile and session prompts no longer
  depend on the table (§3.3). The residual: a node can seed a `species` row for a name no node has
  reported yet, with its own `raw_label` as `scientific_name`, and the node prompt prints that
  `scientific_name` for every node's later detections of that name. The same follow-up issue tracks it.
- Saving insights for owner-private rows (decided 2026-11-23: public rows only).
- Changing the RPCs' bodies or return types.
- The field app's own code; it follows the contract at its pin bump.
