-- Owner writes on mobile_detections, and a safe public tz_offset.
-- Spec: docs/superpowers/specs/2026-12-06-mobile-detections-owner-writes-design.md (§3).
--
--   1. An owner can UPDATE only `published` (column grant); every other column is written by
--      service_role or a security-definer function.
--   2. An owner can INSERT only a fresh pending draft (policy check).
--   3. The range gate trigger runs on every insert and update, so range_status and
--      range_checked_at are always recomputed from the row's data.
--   4. public_mobile_detections reads tz_offset as a valid minutes offset or null; a bad value
--      no longer fails the whole view.
--   5. The range gate resolves the primary species as scripts/range-backfill.mjs does: names
--      compared trimmed and lowercased (new helper species_name_key), the first element winning
--      a confidence tie (spec §3.3.1).
--
-- No transaction control: the applier wraps this file in one.
-- WRITE-ONLY migration: reviewed and applied manually. Do not auto-apply.

-- 1. Owner updates: `published` only. Policy "update own detections" is unchanged.
revoke update on public.mobile_detections from authenticated, anon;
grant update (published) on public.mobile_detections to authenticated;

-- 2. Owner inserts: a fresh pending draft only.
drop policy if exists "insert own detections" on public.mobile_detections;
create policy "insert own detections" on public.mobile_detections
  for insert to authenticated
  with check (
    auth.uid() = user_id
    and status = 'pending'
    and species is null
    and insight is null
    and published = false
  );

-- 3. Range gate on every write. The function first matches the backfill (spec §3.3.1): the helper
-- below, then the 20260720 body with only the ordinality tiebreak and the two name lookups changed.
create or replace function public.species_name_key(p text)
returns text
language sql
immutable
set search_path = ''
as $$ select lower(regexp_replace(p, '^[[:space:]]+|[[:space:]]+$', '', 'g')) $$;

create or replace function public.gate_mobile_detection_range()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_primary jsonb;
  v_species_id uuid;
  v_plausible boolean;
begin
  -- Highest-confidence element of the species array (worker sorts desc, but don't assume).
  select elem
    into v_primary
  from jsonb_array_elements(coalesce(NEW.species, '[]'::jsonb)) with ordinality as e(elem, ord)
  order by coalesce((elem->>'confidence')::numeric, 0) desc, ord asc
  limit 1;

  if v_primary is not null then
    select id into v_species_id from public.species
     where public.species_name_key(scientific_name) = public.species_name_key(v_primary->>'scientific_name')
     order by id
     limit 1;
    if v_species_id is null then
      select id into v_species_id from public.species
       where public.species_name_key(common_name) = public.species_name_key(v_primary->>'common_name')
       order by id
       limit 1;
    end if;
  end if;

  v_plausible := is_plausible(v_species_id, NEW.lat, NEW.lon, range_week(NEW.detected_at)::int);
  NEW.range_status := range_status_of(v_plausible);
  NEW.range_checked_at := now();
  return NEW;
end;
$$;

drop trigger if exists zzz_gate_mobile_detection_range on public.mobile_detections;
create trigger zzz_gate_mobile_detection_range
  before insert or update on public.mobile_detections
  for each row execute function public.gate_mobile_detection_range();

-- 4. Public view: 20260720_range_validity_gate.sql §7 with only tz_offset changed. The cast sits in
-- a nested case, not an `and` beside the regex test, because Postgres does not promise to
-- evaluate `and` operands in order. -840..720 is the range of getTimezoneOffset().
create or replace view public.public_mobile_detections
  with (security_invoker = false) as
  select
    m.id,
    m.detected_at,
    round(m.lat::numeric, 3) as lat,
    round(m.lon::numeric, 3) as lon,
    m.species,
    m.habitat_type,
    m.canopy_cover,
    m.water_present,
    m.disturbance_level,
    m.insight,
    l.handle as listener_handle,
    case
      when (m.device_info ->> 'tz_offset') ~ '^-?[0-9]{1,4}$' then
        case
          when (m.device_info ->> 'tz_offset')::integer between -840 and 720
          then (m.device_info ->> 'tz_offset')::integer
        end
    end as tz_offset
  from public.mobile_detections m
    left join public.listeners l on l.id = m.user_id
  where m.status = 'complete'
    and m.published = true
    and m.range_status <> 'quarantined';

grant select on public.public_mobile_detections to anon, authenticated;
