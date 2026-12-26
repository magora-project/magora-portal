-- Rollback for 20261221_function_execute_grants.sql: restores the grants before it. anon and
-- authenticated get EXECUTE back on the four server-only writers, PUBLIC gets EXECUTE back on
-- all eight, and functions postgres creates get PUBLIC EXECUTE by default again. service_role
-- already held EXECUTE on all eight before the forward migration, so its grant stays.
-- Roll back only after reverting the server code, or keep that code: it works either way.
--
-- APPLY WITH: supabase db query --linked -f <this file>

alter default privileges for role postgres grant execute on functions to public;

grant execute on function
  public.claim_node_insights(integer),
  public.set_pulse_narrative(uuid, text, text, text, text),
  public.set_species_taxonomy(uuid, text, text, text),
  public.upsert_pulse(uuid, public.pulse_kind, timestamptz, timestamptz, text, numeric, jsonb, text, jsonb, jsonb, jsonb, text)
to anon, authenticated;

grant execute on function
  public.claim_node_insights(integer),
  public.set_detection_insight(uuid, text),
  public.set_node_banner(uuid, text),
  public.set_node_detection_insight(uuid, text),
  public.set_pulse_narrative(uuid, text, text, text, text),
  public.set_session_insight(uuid, text),
  public.set_species_taxonomy(uuid, text, text, text),
  public.upsert_pulse(uuid, public.pulse_kind, timestamptz, timestamptz, text, numeric, jsonb, text, jsonb, jsonb, jsonb, text)
to public;
