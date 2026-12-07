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

-- 3. Range gate on every write (the function is unchanged).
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
