-- Function EXECUTE grants on the SECURITY DEFINER writers.
--
--   1. PUBLIC loses the implicit EXECUTE it holds on these eight functions. Each keeps the
--      explicit grants its own migration gave it, except as item 2 changes them.
--   2. upsert_pulse, set_pulse_narrative, set_species_taxonomy and claim_node_insights become
--      service_role only (revoked from anon and authenticated). Their only callers are server
--      code that authenticates with SUPABASE_SERVICE_ROLE_KEY: api/_pulse/db.js,
--      api/narrative-ondemand.js, api/insight-batch.js and scripts/backfill_ebird_taxonomy.mjs.
--      The same hardening as record_node_status (20260721).
--   3. Functions postgres creates from now on carry no PUBLIC EXECUTE. Supabase's own default
--      privileges still grant EXECUTE to anon, authenticated and service_role.
--
-- Order: deploy the server code that uses the service role key BEFORE applying this file.
-- The DO block fails the migration if any grant did not take, because REVOKE by a role that
-- does not own the function only warns.
--
-- No transaction control: the applier wraps this file in one.
-- WRITE-ONLY migration: reviewed and applied manually. Do not auto-apply.

-- 1. No implicit PUBLIC EXECUTE.
revoke execute on function
  public.claim_node_insights(integer),
  public.set_detection_insight(uuid, text),
  public.set_node_banner(uuid, text),
  public.set_node_detection_insight(uuid, text),
  public.set_pulse_narrative(uuid, text, text, text, text),
  public.set_session_insight(uuid, text),
  public.set_species_taxonomy(uuid, text, text, text),
  public.upsert_pulse(uuid, public.pulse_kind, timestamptz, timestamptz, text, numeric, jsonb, text, jsonb, jsonb, jsonb, text)
from public;

-- 2. Server-only writers: service_role only.
revoke execute on function
  public.claim_node_insights(integer),
  public.set_pulse_narrative(uuid, text, text, text, text),
  public.set_species_taxonomy(uuid, text, text, text),
  public.upsert_pulse(uuid, public.pulse_kind, timestamptz, timestamptz, text, numeric, jsonb, text, jsonb, jsonb, jsonb, text)
from anon, authenticated;

grant execute on function
  public.claim_node_insights(integer),
  public.set_pulse_narrative(uuid, text, text, text, text),
  public.set_species_taxonomy(uuid, text, text, text),
  public.upsert_pulse(uuid, public.pulse_kind, timestamptz, timestamptz, text, numeric, jsonb, text, jsonb, jsonb, jsonb, text)
to service_role;

-- 3. New functions: no PUBLIC EXECUTE by default. A default that removes a privilege can only
-- be set without IN SCHEMA.
alter default privileges for role postgres revoke execute on functions from public;

do $$
declare
  all_eight regprocedure[] := array[
    'public.claim_node_insights(integer)',
    'public.set_detection_insight(uuid, text)',
    'public.set_node_banner(uuid, text)',
    'public.set_node_detection_insight(uuid, text)',
    'public.set_pulse_narrative(uuid, text, text, text, text)',
    'public.set_session_insight(uuid, text)',
    'public.set_species_taxonomy(uuid, text, text, text)',
    'public.upsert_pulse(uuid, public.pulse_kind, timestamptz, timestamptz, text, numeric, jsonb, text, jsonb, jsonb, jsonb, text)'
  ]::regprocedure[];
  server_only regprocedure[] := array[
    'public.claim_node_insights(integer)',
    'public.set_pulse_narrative(uuid, text, text, text, text)',
    'public.set_species_taxonomy(uuid, text, text, text)',
    'public.upsert_pulse(uuid, public.pulse_kind, timestamptz, timestamptz, text, numeric, jsonb, text, jsonb, jsonb, jsonb, text)'
  ]::regprocedure[];
  bad text;
begin
  select string_agg(p.oid::regprocedure::text, ', ') into bad
  from pg_proc p
  cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  where a.grantee = 0 and a.privilege_type = 'EXECUTE' and p.oid = any (all_eight);
  if bad is not null then
    raise exception 'PUBLIC still holds EXECUTE on: %', bad;
  end if;

  select string_agg(f::text || ' (' || r || ')', ', ') into bad
  from unnest(server_only) f
  cross join unnest(array['anon', 'authenticated']) r
  where has_function_privilege(r, f, 'EXECUTE');
  if bad is not null then
    raise exception 'still executable by a client role: %', bad;
  end if;

  select string_agg(f::text, ', ') into bad
  from unnest(all_eight) f
  where not has_function_privilege('service_role', f, 'EXECUTE');
  if bad is not null then
    raise exception 'service_role cannot execute: %', bad;
  end if;
end
$$;
