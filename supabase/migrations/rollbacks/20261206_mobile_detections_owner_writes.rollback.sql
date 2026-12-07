-- Rollback for 20261206_mobile_detections_owner_writes.sql: restores the state before it. Owners
-- get the table-wide UPDATE grant back (which covers `published` too); policy "insert own
-- detections" checks only auth.uid() = user_id (20260628); the range gate trigger fires only on
-- insert or update of species, lat, lon (20260720 §6); the range gate function has its 20260720
-- body back (exact name match, arbitrary tie order) and species_name_key is dropped; and the view
-- casts tz_offset with a plain ::integer (20260720 §7). No data changes in either direction.
--
-- APPLY WITH: supabase db query --linked -f <this file>
-- WRITE-ONLY rollback: reviewed and applied manually. Do not auto-apply.

grant update on public.mobile_detections to authenticated, anon;

drop policy if exists "insert own detections" on public.mobile_detections;
create policy "insert own detections" on public.mobile_detections
  for insert to authenticated with check (auth.uid() = user_id);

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
  from jsonb_array_elements(coalesce(NEW.species, '[]'::jsonb)) as elem
  order by coalesce((elem->>'confidence')::numeric, 0) desc
  limit 1;

  if v_primary is not null then
    select id into v_species_id from public.species
     where scientific_name = (v_primary->>'scientific_name')
     limit 1;
    if v_species_id is null then
      select id into v_species_id from public.species
       where common_name = (v_primary->>'common_name')
       limit 1;
    end if;
  end if;

  v_plausible := is_plausible(v_species_id, NEW.lat, NEW.lon, range_week(NEW.detected_at)::int);
  NEW.range_status := range_status_of(v_plausible);
  NEW.range_checked_at := now();
  return NEW;
end;
$$;

drop function public.species_name_key(text);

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
