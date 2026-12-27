# Unused endpoints, report-cron auth and spatial_ref_sys grants — design

- **Date:** 2026-12-22
- **Status:** draft. The design David approved in the 2026-12-22 session, written up for review.
- **Lane:** Specced. Depth `subtle-correctness` (it touches `api/` and a control file,
  `.github/lint-baseline.json`).
- **Decisions (David, 2026-12-22):** delete both unused endpoints (§3.1); the `spatial_ref_sys`
  grants are removed by Supabase on request, with a read-only check script here (§3.3).
- **Amendment (David, 2026-12-24; measured 2026-12-26):** production runs PostgreSQL 17.6, where
  `anon` and `authenticated` also hold MAINTAIN on `public.spatial_ref_sys` (`has_table_privilege`,
  read-only, 2026-12-26). MAINTAIN joins the revoke (§3.3 item 1) and the check (§3.3 item 2).
  §§3.1, 3.2 and the rest of §3.3 shipped in #145 unchanged.

This document specifies; it implements nothing.

## 1. Why

Four items, read from the tree at `c6faecf` and, for §1.4, from production on 2026-12-22:

1. **`api/update-location.js`** accepts an unauthenticated `POST {lat, lon, node_name}` and PATCHes
   `nodes.location` for the named node with `SUPABASE_SERVICE_ROLE_KEY`.
2. **`api/seed-guilds.js`** accepts an unauthenticated `POST`, calls Anthropic with
   `ANTHROPIC_API_KEY`, and PATCHes `species` rows with the service-role key.
3. **`api/report-cron.js`** checks `authorization` only when `CRON_SECRET` is set. The other four
   cron handlers (`insight-batch`, `node-status-check`, `pulse-batch`, `range-allowlist-build`)
   refuse when it is unset. Production has `CRON_SECRET`; Preview does not (`vercel env ls`,
   2026-12-22), and every Preview deploy uses production Supabase (`AGENTS.md`).
4. **`public.spatial_ref_sys`** (PostGIS, in `public`, RLS off) grants `anon` and `authenticated`
   INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER and REFERENCES, as well as SELECT; on PostgreSQL 17
   (production is 17.6) they also hold MAINTAIN, which allows VACUUM, ANALYZE, REINDEX, CLUSTER,
   REFRESH MATERIALIZED VIEW and LOCK TABLE (measured 2026-12-26). The owner and the
   grantor of every grant is `supabase_admin` (a superuser), with no grant option. `postgres`, the
   role migrations run as, is neither the owner, a superuser, nor a member of `supabase_admin`. The
   20260725 migration already recorded these grants as a known item.

## 2. Callers

- `update-location` and `seed-guilds`: no caller in `src/`, `api/`, `scripts/` or `supabase/`;
  none in local checkouts of `magora-acoustic-biodiversity` and `magora-field-app`; no Production
  request in the Vercel logs searched on 2026-12-22 (the search returns hits for `insight-batch`,
  back to 2026-12-18, so the window is at least that). Node locations are set at provisioning
  (`provision-node`). The 20260725 migration comment names `update-location` as a `nodes` writer;
  that comment is history and stays.
- `report-cron`: only the three `vercel.json` cron entries, which send `CRON_SECRET` in Production.

## 3. Design

### 3.1 Delete the two endpoints

Delete `api/update-location.js` and `api/seed-guilds.js`. After deletion no function serves either
path: `vercel.json`'s catch-all rewrite (`/(.*)` to `/index.html`) answers it with the SPA's HTML,
which reads and writes nothing. No routing change is needed; the property is that no handler runs.

- `seed-guilds.js` holds the repo's one `no-unused-vars` finding. `.github/lint-baseline.json`
  lowers `no-unused-vars` to the count `npm run lint:ratchet` then reports (expected 0), in the same
  PR (`AGENTS.md` § Commands).
- `docs/superpowers/specs/2026-10-28-staging-and-secrets-design.md` lists both under service-role
  key holders and `seed-guilds` under Anthropic users. Drop them from both lists. No other wording.

### 3.2 report-cron refuses without CRON_SECRET

Replace the optional check in `api/report-cron.js` with the shape the other cron handlers use:

```js
if (!process.env.CRON_SECRET || req.headers?.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
  return res.status(401).json({ error: 'unauthorized' })
}
```

It stays the first statement of the handler, before the cadence check and any fetch. Production
behaviour is unchanged. On Preview the endpoint returns 401, as the other crons already do there.

### 3.3 spatial_ref_sys: Supabase revokes, a script checks

No migration can change these grants (§1.4): a `REVOKE` run as `postgres` only warns that no
privileges could be revoked. Moving PostGIS out of `public` is refused (`postgis` is not
relocatable), and dropping and re-creating it would cascade into every geography column.

1. **Support request.** David asks Supabase support to run, as `supabase_admin`, on project
   `wqxmmuwrfltpaxnuddwk`:
   `REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES, MAINTAIN ON public.spatial_ref_sys FROM anon, authenticated;`
   SELECT stays, so PostGIS reads by every role keep working. The PR carries the request text.
2. **Check script** `scripts/db/spatial-ref-sys-grants-check.mjs`, modelled on
   `scripts/db/insight-lockdown-check.mjs` (output and exit codes) and
   `scripts/db/privilege-check.mjs` (how it reaches a live database):
   - Takes `--db-url-env <NAME>`, the name of the environment variable holding the URL, as
     `privilege-check.mjs` does, and connects with `connect(NAME, { readOnly: true })` from
     `scripts/db/pg.mjs`, which sets `default_transaction_read_only` and never logs the URL. The
     operator runs it under `op run --env-file=<a file holding only an op:// reference>`.
   - Imports `runChecks` from `scripts/db/insight-lockdown-check.mjs` rather than copying it.
   - Exports `checks({ one })`, the list of `[name, fn]` pairs:
     - `anon and authenticated hold no write privilege on public.spatial_ref_sys`: for each role in
       `anon`, `authenticated` and each privilege in INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER,
       REFERENCES, MAINTAIN, `has_table_privilege(role, 'public.spatial_ref_sys', priv)`. Passes
       when every answer is false; otherwise lists the held pairs. MAINTAIN exists from
       PostgreSQL 17; on an older server its query errors, and the check FAILs, naming each such
       pair as unverified by its error code and still listing every other held pair (a failed
       query never stops the loop). The check's name stays as above, so a passing line still reads the same.
     - `anon and authenticated can still read public.spatial_ref_sys`: `has_table_privilege` SELECT
       is true for both.
     - `SRID 4326 is present`: `select count(*) from public.spatial_ref_sys where srid = 4326` is 1.
   - Prints one PASS/FAIL line per check; exits 0 (all pass), 1 (any fail), 2 (could not run).
   - CI does not run it. Today it is expected to exit 1 on the first check. It is the proof that
     Supabase's change landed, and is run again after the request is answered.

### 3.4 Rollback

Each part is a revert of its commit. §3.3 changes no database state from this repo; if the revoke
breaks a read, Supabase re-grants on request.

## 4. Testing

- **`api/report-cron.test.mjs`** (new), calling the default handler with a stub `res`, a
  `fetch` stub that records any call, and `query: { cadence: 'bogus' }` in every case, so a request
  that passes the check stops at the cadence check (400) and never fetches:
  1. `CRON_SECRET` unset, no header → 401.
  2. `CRON_SECRET` unset, header `Bearer undefined` → 401.
  3. `CRON_SECRET` set, wrong bearer → 401.
  4. `CRON_SECRET` set, no header → 401.
  5. `CRON_SECRET` set, right bearer → 400 (the request got past the check).
  Every case also asserts `fetch` was not called. Each restores `process.env.CRON_SECRET` and
  `globalThis.fetch` after itself. The test must fail on the current code (cases 1 and 2 return
  400 there); run it once before the fix and record that.
- **`scripts/db/spatial-ref-sys-grants-check.test.mjs`** (new): `checks` against a fake `one` that
  answers from a table, covering all clear (all PASS), one write privilege held (FAIL naming it),
  SELECT missing (FAIL), and SRID 4326 missing (FAIL); `runChecks` returns the failure count.
- **Live run** of the check script against production, recorded in the PR with its exit status:
  expected exit 1 today, on the write-privilege check only. Run on 2026-12-26 before the
  MAINTAIN amendment: exit 1 on that check only, as expected.
- **MAINTAIN (amendment):** the test asserts `WRITE_PRIVILEGES` includes MAINTAIN, and that a held
  `authenticated:MAINTAIN` alone fails the first check and is named in its FAIL line. That case must
  fail on the code from #145; run it once before the change and record that.
- **Deletion:** `npm test`, `npm run lint:ratchet` and `npm run build` pass after the deletion; a
  grep for `update-location` and `seed-guilds` in `src/ api/ scripts/ vercel.json` finds nothing.
- **After the Production deploy,** two requests that write nothing on either version:
  `POST /api/update-location` with body `{}` (the old handler answers 400 JSON
  `lat and lon required` before any write) and `GET /api/seed-guilds` (the old handler answers 405
  JSON `POST only`). Each passes when the response is not JSON (`content-type` `text/html`), showing
  no handler ran. Never send a `POST` to `seed-guilds`, or a `POST` with `lat` and `lon` to
  `update-location`, as either would write on the old version.

## 5. Out of scope

- The eight pre-existing `public` SECURITY DEFINER functions: a separate decision.
- A tamper monitor for `spatial_ref_sys` (considered and declined, 2026-12-22).
- Rewording the 20260725 migration's comment.
