-- Rollback for 20261206_mobile_detections_owner_writes.sql: restores the state before it. Owners
-- get the table-wide UPDATE grant back (which covers `published` too); policy "insert own
-- detections" checks only auth.uid() = user_id (20260628); the range gate trigger fires only on
-- insert or update of species, lat, lon (20260720 §6); and the view casts tz_offset with a plain
-- ::integer (20260720 §7). No data changes in either direction.
--
-- APPLY WITH: supabase db query --linked -f <this file>
-- WRITE-ONLY rollback: reviewed and applied manually. Do not auto-apply.

grant update on public.mobile_detections to authenticated, anon;

drop policy if exists "insert own detections" on public.mobile_detections;
create policy "insert own detections" on public.mobile_detections
  for insert to authenticated with check (auth.uid() = user_id);

drop trigger if exists zzz_gate_mobile_detection_range on public.mobile_detections;
create trigger zzz_gate_mobile_detection_range
  before insert or update of species, lat, lon on public.mobile_detections
  for each row execute function public.gate_mobile_detection_range();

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
    (m.device_info ->> 'tz_offset')::integer as tz_offset
  from public.mobile_detections m
    left join public.listeners l on l.id = m.user_id
  where m.status = 'complete'
    and m.published = true
    and m.range_status <> 'quarantined';

grant select on public.public_mobile_detections to anon, authenticated;
