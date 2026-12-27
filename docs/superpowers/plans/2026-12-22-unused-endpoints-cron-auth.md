# Unused endpoints, report-cron auth and spatial_ref_sys grants Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task, with a fresh reviewer on each task by depth (`.claude/rules/process.md`, stage 6). Use superpowers:executing-plans only if the user explicitly asks for in-session execution; keep the per-task reviewer and name the departure in the PR description. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove two unused service-key endpoints, make `report-cron` refuse without `CRON_SECRET`, and add a read-only check for the `spatial_ref_sys` write grants that Supabase is asked to revoke.

**Architecture:** Two file deletions plus their lint-baseline and doc fallout; a one-statement change in `api/report-cron.js` with a new handler test; one new read-only script under `scripts/db/` that reuses `connect` and `runChecks`. No migration.

**Tech Stack:** Node ESM, `node:test`, `pg` via `scripts/db/pg.mjs`, Vercel functions.

**Spec:** `docs/superpowers/specs/2026-12-22-unused-endpoints-cron-auth-design.md`

## Global Constraints

- Depth `subtle-correctness`; the PR names the control file `.github/lint-baseline.json`.
- Ships only through the advisory's private fork; nothing is pushed to `origin`. Commit messages and PR text stay neutral (say what the code does, not what was exposed).
- The cron check is exactly: `if (!process.env.CRON_SECRET || req.headers?.authorization !== \`Bearer ${process.env.CRON_SECRET}\`) return res.status(401).json({ error: 'unauthorized' })`, the first statement of the handler.
- The check script only reads: `connect(NAME, { readOnly: true })`; it never prints the URL.
- Write privileges checked: INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES, for roles `anon` and `authenticated`; MAINTAIN joins them in Task 5 (spec amendment, 2026-12-26).
- Amendment (2026-12-26): the advisory was published on 2026-12-22, which removed its private fork; Tasks 1-3 shipped through `origin` as #145 with David's approval. Task 5 ships through `origin` the same way.
- Never send a `POST` to `/api/seed-guilds`, or a `POST` with `lat` and `lon` to `/api/update-location`.

## Review Focus

- `req.headers` absent (a bare `{}` request): the check must answer 401, not throw. Pinned in Task 1 (case "no headers object").
- `CRON_SECRET` set to the empty string: treated as unset, so 401. Pinned in Task 1.
- `has_table_privilege` errors if the table is missing (PostGIS dropped): the script must report FAIL or exit 2, not crash with a stack trace. Pinned in Task 3 (`runChecks` turns a throw into FAIL).

---

### Task 1: report-cron refuses without CRON_SECRET

**Files:**
- create: `api/report-cron.test.mjs`
- modify: `api/report-cron.js`
- command: `node --test api/report-cron.test.mjs`

**Interfaces:**
- Consumes: `export default async function handler(req, res)` in `api/report-cron.js`.
- Produces: nothing other tasks use.

- [ ] **Step 1: Write the failing test** `api/report-cron.test.mjs` in the style of `api/insight-batch.test.mjs`: a `run(secret, fn)` helper that saves and restores `process.env.CRON_SECRET` and `globalThis.fetch` (a stub that pushes to `calls` and returns `{ ok: false, status: 500 }`), and a `call(req)` helper with a stub `res` capturing `status` and `json`. Every request carries `query: { cadence: 'bogus' }`. Tests, each also asserting `calls.length === 0`:
  - `unset secret, no header -> 401`: secret deleted, `headers: {}` → `status === 401`.
  - `unset secret, "Bearer undefined" -> 401`: secret deleted, `authorization: 'Bearer undefined'` → 401.
  - `empty secret, "Bearer " -> 401`: secret `''`, `authorization: 'Bearer '` → 401.
  - `wrong bearer -> 401`: secret `'s3'`, `authorization: 'Bearer nope'` → 401.
  - `set secret, no header -> 401`: secret `'s3'`, `headers: {}` → 401.
  - `no headers object -> 401`: secret `'s3'`, request without `headers` → 401.
  - `right bearer passes the check -> 400`: secret `'s3'`, `authorization: 'Bearer s3'` → 400 and body `error` matches `/unsupported cadence/`.
- [ ] **Step 2: Run it** (`node --test api/report-cron.test.mjs`). Expected: FAIL on the three unset/empty-secret cases (they return 400 today).
- [ ] **Step 3: Implement** the Global Constraints check in place of the optional `secret` block in `api/report-cron.js`; update the comment above it to say the endpoint refuses when `CRON_SECRET` is unset, like the other cron handlers.
- [ ] **Step 4: Run it.** Expected: PASS, 7 tests.
- [ ] **Step 5: Commit** (`fix(api): report-cron requires CRON_SECRET like the other crons`).

### Task 2: Remove the two unused endpoints

**Files:**
- delete: `api/update-location.js`
- delete: `api/seed-guilds.js`
- modify: `.github/lint-baseline.json`
- modify: `docs/superpowers/specs/2026-10-28-staging-and-secrets-design.md` (drop `update-location` and `seed-guilds` from the service-role list, and `seed-guilds` from the Anthropic list)
- command: `npm run lint:ratchet`
- command: `npm test`
- command: `npm run build`

**Interfaces:**
- Consumes: none.
- Produces: none.

- [ ] **Step 1: Delete** both files with `git rm`.
- [ ] **Step 2: Run** `npm run lint:ratchet`. Expected: it reports `no-unused-vars` below its baseline of 1 (expected 0) and asks for the baseline to be lowered.
- [ ] **Step 3: Set** `"no-unused-vars"` in `.github/lint-baseline.json` to the count Step 2 reported; leave the other rules unchanged.
- [ ] **Step 4: Edit** the two lists in the staging-and-secrets spec: remove the names only, no other wording.
- [ ] **Step 5: Verify.** `npm run lint:ratchet`, `npm test` and `npm run build` exit 0; `git grep -n -E "update-location|seed-guilds" -- src api scripts vercel.json` prints nothing.
- [ ] **Step 6: Commit** (`chore(api): remove two unused endpoints`).

### Task 3: spatial_ref_sys grants check

**Files:**
- existing: `scripts/db/pg.mjs`
- existing: `scripts/db/insight-lockdown-check.mjs`
- create: `scripts/db/spatial-ref-sys-grants-check.mjs`
- create: `scripts/db/spatial-ref-sys-grants-check.test.mjs`
- command: `node scripts/db/spatial-ref-sys-grants-check.test.mjs`

**Interfaces:**
- Consumes: `connect(envName, { readOnly: true })` from `scripts/db/pg.mjs`; `runChecks(list, { log }) -> Promise<number>` from `scripts/db/insight-lockdown-check.mjs`.
- Produces: `checks({ one }) -> Array<[name: string, fn: () => Promise<true | string>]>`, where `one(sql, params) -> Promise<row>`; `WRITE_PRIVILEGES` and `ROLES` arrays; a CLI `node scripts/db/spatial-ref-sys-grants-check.mjs --db-url-env <NAME>` exiting 0 (all pass), 1 (any fail), 2 (could not run: missing flag, connect failure).

- [ ] **Step 1: Write the failing test** `scripts/db/spatial-ref-sys-grants-check.test.mjs` with the `ok(name, cond)` counter style of `scripts/db/privilege-check.test.mjs`. A `fakeOne(state)` answers `has_table_privilege` queries from `state.held` (a set of `"role:PRIV"`, matched on the `$1`/`$3` params) and the SRID count from `state.srid4326`. Cases:
  - `all clear -> 0 failures`: `held = {anon:SELECT, authenticated:SELECT}`, `srid4326 = 1` → `runChecks` returns 0.
  - `a held write privilege fails, named`: adds `anon:TRUNCATE` → returns 1, and the logged FAIL line includes `anon TRUNCATE`.
  - `missing SELECT fails`: `held = {anon:SELECT}` → returns 1.
  - `missing SRID 4326 fails`: `srid4326 = 0` → returns 1.
  - `a throwing query is a FAIL, not a crash`: `one` throws → returns 3.
  - `WRITE_PRIVILEGES` equals `['INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES']` and `ROLES` equals `['anon','authenticated']`.
  The test exits 1 when any case fails.
- [ ] **Step 2: Run it.** Expected: FAIL, the module does not exist.
- [ ] **Step 3: Implement** `scripts/db/spatial-ref-sys-grants-check.mjs`: the three checks named in spec §3.3 item 2, querying `select has_table_privilege($1, 'public.spatial_ref_sys', $2) as v` per role and privilege (params `[role, priv]`; update the fake to match whichever param positions you use) and `select count(*)::int as n from public.spatial_ref_sys where srid = 4326`; `main(argv)` parses `--db-url-env` like `privilege-check.mjs`, connects read-only, runs `runChecks`, prints a summary line, closes the client, returns the exit code; the `import.meta.url` guard of `insight-lockdown-check.mjs`, with a connect error printed by message only and exit 2.
- [ ] **Step 4: Run it.** Expected: PASS, every case.
- [ ] **Step 5: Run** `node scripts/db/spatial-ref-sys-grants-check.mjs` with no flag. Expected: a usage line and exit 2.
- [ ] **Step 6: Commit** (`feat(db): read-only spatial_ref_sys grants check`).

### Task 4 (operator): Live run, support request, post-deploy checks

- [ ] **Step 1:** With David's approval for the 1Password prompt, run the check against production: `op run --env-file=<scratch file holding only the op:// reference for MAGORA_PROD_DB_URL> -- node scripts/db/spatial-ref-sys-grants-check.mjs --db-url-env MAGORA_PROD_DB_URL`. Expected today: exit 1, FAIL only on the write-privilege check, both other checks PASS. Record the output and exit status in the PR.
- [ ] **Step 2:** Put the support-request text (spec §3.3 item 1, the REVOKE and the project ref, nothing else) in the PR body for David to file.
- [ ] **Step 3:** After the fork PR merges and the Production deploy is Ready, send the two requests in spec §4 "After the Production deploy" and record each status and `content-type`. Expected: both `text/html`.
- [ ] **Step 4:** After Supabase answers, re-run Step 1. Expected: exit 0. Then P17 can be closed on the advisory.

### Task 5: MAINTAIN joins the spatial_ref_sys check

Spec amendment (2026-12-26): production is PostgreSQL 17.6 and both roles hold MAINTAIN. Task 4 Step 2's request text carries `MAINTAIN` after `REFERENCES`, and Step 4's exit 0 then also proves MAINTAIN was revoked.

**Files:**
- modify: `scripts/db/spatial-ref-sys-grants-check.mjs`
- modify: `scripts/db/spatial-ref-sys-grants-check.test.mjs`
- command: `node scripts/db/spatial-ref-sys-grants-check.test.mjs`

**Interfaces:**
- Consumes: `checks({ one })` and `WRITE_PRIVILEGES` from Task 3.
- Produces: `WRITE_PRIVILEGES` equal to `['INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES','MAINTAIN']`; the first check's name, the CLI and its exit codes are unchanged.

- [ ] **Step 1: Write the failing test.** In `scripts/db/spatial-ref-sys-grants-check.test.mjs`: change the `WRITE_PRIVILEGES` assertion to the seven-entry list above, and add `a held MAINTAIN fails, named`: `base()` plus `authenticated:MAINTAIN` → `runChecks` returns 1, and the logged FAIL line includes `authenticated MAINTAIN`.
- [ ] **Step 2: Run it.** Expected: FAIL on both changed cases (the code from #145 never asks about MAINTAIN). Record the output.
- [ ] **Step 3: Implement.** Append `'MAINTAIN'` to `WRITE_PRIVILEGES` in `scripts/db/spatial-ref-sys-grants-check.mjs`, and name it in the file's header comment, with the note that MAINTAIN exists from PostgreSQL 17 and an older server makes the check FAIL.
- [ ] **Step 4: Run it.** Expected: PASS, every case.
- [ ] **Step 5: Commit** (`fix(db): spatial_ref_sys grants check covers MAINTAIN`).
