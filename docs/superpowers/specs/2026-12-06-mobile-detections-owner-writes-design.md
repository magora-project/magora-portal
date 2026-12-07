# mobile_detections owner writes and the public tz_offset — design

- **Date:** 2026-12-06
- **Status:** draft. The design David approved in the 2026-12-06 session, written up for review.
- **Lane:** Specced. Depth `subtle-correctness` (it adds a migration).
- **Source:** two schema findings raised on magora-project/magora-field-app#1, whose
  `supabase/contract-schema.sql` copies this repo's schema at the field app's portal pin.
- **Amended** 2026-12-07 (§3.3.1, §3.5, §5 items 7-10): a CodeRabbit finding on
  magora-project/magora-portal#133 showed the gate and `scripts/range-backfill.mjs` resolve species
  differently, which the every-write trigger makes visible on publish. David chose to fix it here.

This document specifies; it implements nothing.

## 1. Why

Three defects, all in `public.mobile_detections` and its public view:

1. **Owner updates are unrestricted.** Policy `update own detections`
   (`20260628_listen_phase1_mobile_detections.sql`) checks only `auth.uid() = user_id`, and
   `authenticated` holds table-wide `UPDATE`. An owner can therefore write any column of their own row:
   `range_status`, `range_checked_at`, `status`, `species`, `insight`, `user_id`, `lat`, `lon`.
   Trigger `zzz_gate_mobile_detection_range` (`20260720_range_validity_gate.sql`) fires only on
   `insert or update of species, lat, lon`, so an update that sets `range_status` alone keeps the
   value written. An owner can set `range_status = 'plausible'` on a quarantined row, then
   `published = true`, and the row appears in `public_mobile_detections`.
2. **Owner inserts are unrestricted.** Policy `insert own detections` also checks only
   `auth.uid() = user_id`. An owner can insert a row that is already `status = 'complete'`, with
   any `species` and `insight`, and `published = true`; it appears in `public_mobile_detections`
   without the inference worker ever processing it. (The range gate does run on insert, so a
   quarantined species is still withheld.)
3. **A bad `tz_offset` breaks the public feed.** `public_mobile_detections` selects
   `(m.device_info ->> 'tz_offset')::integer`. `device_info` is client-written jsonb, so one published
   row whose `tz_offset` is not an integer string (`"abc"`, `"1.5"`, `"99999999999"`) makes the cast
   fail, and every select of the view that reaches that row errors, including MapPage's Global feed
   and JournalPage.

## 2. Who writes these rows today

Read from the tree at `016ccf7`:

| Writer | Role | Writes |
|---|---|---|
| `src/lib/listenQueue.js` | `authenticated` | INSERT: `id, user_id, lat, lon, status: 'pending', audio_path, device_info, detected_at`, the four habitat fields, `observer_notes, synced_at, published: false` |
| `src/components/ListenModal.jsx` | `authenticated` | INSERT: `id, user_id, lat, lon, status: 'pending', audio_path, device_info, session_id` |
| `src/lib/listenSession.js` | `authenticated` | DELETE by `session_id` (policy `delete own detections`) |
| magora-field-app (its spec §3, "Post (consent)") | `authenticated` | INSERT as `listenQueue.js`; UPDATE `published = true` on its own row |
| `set_detection_insight` | security definer | UPDATE `insight` |
| inference worker, `scripts/range-backfill.mjs` | `service_role` | UPDATE `status`, `species`, `audio_path`, `range_status`, `range_checked_at` |

No portal code updates `mobile_detections` as the owner. The only owner update any client needs is
`published`.

## 3. Design

One migration, `supabase/migrations/20261206_mobile_detections_owner_writes.sql`, with
`supabase/migrations/rollbacks/20261206_mobile_detections_owner_writes.rollback.sql`.

### 3.1 Owner updates: `published` only

- `revoke update on public.mobile_detections from authenticated, anon;`
- `grant update (published) on public.mobile_detections to authenticated;`
- Policy `update own detections` is unchanged: it still limits which rows an owner can update.

After this, an `authenticated` UPDATE naming any other column fails with a privilege error.
`service_role` and security-definer functions (owned by `postgres`) keep their access. Realtime and
SELECT are unaffected.

### 3.2 Owner inserts: a fresh pending draft only

Replace policy `insert own detections` (drop and create, same name, same role) with:

```sql
create policy "insert own detections" on public.mobile_detections
  for insert to authenticated
  with check (
    auth.uid() = user_id
    and status = 'pending'
    and species is null
    and insight is null
    and published = false
  );
```

Every insert listed in §2 satisfies it: both portal sites send `status: 'pending'`, no `species` or
`insight`, and `published` false or defaulted to false. Column INSERT grants are not narrowed: the
inserted columns vary by site and the policy covers the publish path.

### 3.3 Range gate on every write

Recreate the trigger without a column list:

```sql
drop trigger if exists zzz_gate_mobile_detection_range on public.mobile_detections;
create trigger zzz_gate_mobile_detection_range
  before insert or update on public.mobile_detections
  for each row execute function public.gate_mobile_detection_range();
```

`range_status` and `range_checked_at` are then recomputed from the row's data on every write, by any
role. Accepted consequences:

- Publishing re-checks the row against the allowlist as it stands at publish time. A row whose cell
  was rebuilt since capture can change status when published.
- `range_checked_at` moves on every update, including `set_detection_insight` and the worker's writes.
- A hand-set `range_status` from any role no longer sticks, including the one
  `scripts/range-backfill.mjs` PATCHes. The backfill computes the status itself, so it must resolve
  species the way the gate does; §3.3.1 makes the gate match it.
- An error raised inside the gate now fails any update of the row, including a publish. The gate
  casts `confidence` to `numeric`; the inference worker writes it as a JSON number, so no row in the
  tree carries a non-numeric one.

#### 3.3.1 The gate resolves species as the backfill does

Before this change, the backfill's result held because a publish never re-ran the gate. Now it
does, so the two must agree. They disagree today in two ways:

1. **Name matching.** The gate matches `scientific_name`, then `common_name`, exactly.
   `scripts/range-backfill.mjs` matches both after `trim()` and lower-casing. A detection whose name
   differs from `public.species` only by case or surrounding whitespace is quarantined by the
   backfill, and would read `unchecked` (and so become public) when its owner publishes it.
2. **Ties for the primary species.** The gate orders by `confidence` descending with no tiebreak, so
   among equal confidences it may pick any element. The backfill picks the first in array order.

`create or replace function public.gate_mobile_detection_range()`: the `20260720_range_validity_gate.sql`
body with only these changes (same signature, `security definer`, `set search_path = public`):

- The primary element is selected `with ordinality` and ordered by
  `coalesce((elem->>'confidence')::numeric, 0) desc, <ordinality> asc`: the first of the highest.
- Each lookup compares `public.species_name_key(<column>) = public.species_name_key(<payload name>)`,
  scientific name first, then common name as now, each `order by id limit 1`.
- A new helper:

```sql
create or replace function public.species_name_key(p text)
returns text
language sql
immutable
set search_path = ''
as $$ select lower(regexp_replace(p, '^[[:space:]]+|[[:space:]]+$', '', 'g')) $$;
```

  It returns null for null input, so a missing name still matches nothing. It is a pure function
  over its argument, so `anon` and `authenticated` keep the default execute grant.

Accepted limits: JavaScript's `trim()` also strips some non-ASCII spaces (U+00A0, U+FEFF and the
line separators) that `[[:space:]]` may not, and `toLowerCase()` and `lower()` can differ outside
ASCII; species names are ASCII. Two species rows whose keys collide resolve to the lowest `id` here
and to the last-fetched row in the backfill. The lookups no longer use an index on `public.species`;
the table is small and the trigger runs once per row written.

### 3.4 Public view: a valid `tz_offset` or null

`create or replace view public.public_mobile_detections` with the current definition from
`20260720_range_validity_gate.sql` §7, changing only the `tz_offset` expression:

```sql
case
  when (m.device_info ->> 'tz_offset') ~ '^-?[0-9]{1,4}$' then
    case
      when (m.device_info ->> 'tz_offset')::integer between -840 and 720
      then (m.device_info ->> 'tz_offset')::integer
    end
end as tz_offset
```

-840 to 720 is the range of JavaScript's `Date.prototype.getTimezoneOffset()` (UTC+14 to UTC-12), which
is what clients stamp. A null, absent, non-integer or out-of-range value yields null. The regex test is
null when the text is null, so the outer `case` falls through to null. The cast sits in a nested
`case`, not an `and` beside the regex test, because Postgres does not promise to evaluate `and`
operands in order; `case` evaluates its condition before its branch. Columns, their order and types (`tz_offset` stays `integer`),
`security_invoker = false`, the `where` clause and the `grant select ... to anon, authenticated` are
unchanged.

### 3.5 Rollback

The rollback restores the state before this migration: `grant update on public.mobile_detections to
authenticated, anon` (the table-wide grant, which also covers `published`); policy
`insert own detections` with `auth.uid() = user_id` only; the trigger with
`update of species, lat, lon`; the `20260720_range_validity_gate.sql` body of
`gate_mobile_detection_range`, then `drop function public.species_name_key(text)`; and the view with
the plain `::integer` cast. It changes no data. It
carries the header the existing rollbacks carry (manual apply, write-only).

## 4. Expand and contract

No running deploy loses a write it makes: the portal makes no owner update, and every insert it makes
satisfies §3.2. The field app's only owner update is `published`. The view keeps its columns and types.
The migration can be applied before or after any portal or field-app deploy.

## 5. Testing

A new itest, `scripts/db/mobile-detections-owner-writes.itest.mjs`, runs under `npm run test:db`. On
the local stack it applies `supabase/setup/roles.sql`, the baseline and every migration in order (as
`scripts/db/baseline-proof.mjs` does), then checks the following. The rows used are a species and
cell that the gate quarantines, and one it passes. Each check acts as `authenticated` with
`request.jwt.claims` set to the row owner's id, unless it says otherwise:

1. Owner UPDATE of `published` succeeds.
2. Owner UPDATE of each of `range_status`, `range_checked_at`, `status`, `species`, `insight`,
   `user_id`, `lat` fails with a privilege error.
3. A quarantined row, published by its owner, is absent from `public_mobile_detections`.
4. Owner INSERT of a pending draft succeeds. INSERT with `status = 'complete'`, with `species` set,
   with `insight` set, or with `published = true` each fails the policy.
5. A `service_role` UPDATE that sets `range_status = 'plausible'` on a quarantined row leaves it
   `'quarantined'`.
6. Complete, published rows with `device_info` `{"tz_offset": "abc"}`, `"1.5"`, `"9999"`,
   `"99999999999"`, `{}` and `null` read back from the view with `tz_offset` null; `"-420"` reads -420,
   and the numeric json `420` reads 420. A select of the whole view does not error.
7. Applying the rollback then restores the old behaviour for checks 1, 2, 6 and 8 (owner update of
   `range_status` succeeds; `"abc"` breaks the view; a case-mismatched name reads `unchecked`),
   proving the tests can fail.
8. A row whose primary species names the implausible species with different case and surrounding
   spaces (`"  B-SCI  "` for `B-sci`) is quarantined on insert, and stays quarantined and absent from
   the view after its owner publishes it. Likewise for a common name that matches only that way.
9. With two elements of equal top confidence, the first in array order is the primary: an implausible
   species first quarantines the row, a plausible one first does not.
10. `species_name_key(null)` is null.

The itest must leave the stack as it found it (the `run-itests.mjs` contract), so it removes what it
applied before it exits, whatever the outcome; the plan says how. `npm run check:migrations` must
pass (rollback present).

## 6. Out of scope

- The field-app follow-up: bumping its `portal-pin.txt`, refreshing its `supabase/contract-schema.sql`
  and resolving the two threads on magora-field-app#1. That happens in the field-app repo after this
  merges.
- Owner edits of notes or habitat fields after capture. If a client adds them, a later migration
  grants those columns.
- Validating `device_info` on write. The read-side fix in §3.4 is enough to protect the feed.
