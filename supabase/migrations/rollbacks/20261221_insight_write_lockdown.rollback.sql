-- Rollback for 20261221_insight_write_lockdown.sql: restores the state before it. Drops the three
-- guard_insight triggers and both guard functions, and grants EXECUTE on the three insight RPCs
-- back to anon and authenticated, as they stood after 20261221_function_execute_grants (which
-- removed PUBLIC; its own rollback restores PUBLIC). service_role keeps its grant. No data changes
-- in either direction.
--
-- Applying this reopens client writes of insight text: client roles can again call the insight
-- RPCs and set insight on their own rows. Apply it only to undo a broken rollout, and re-apply the forward migration as soon as the cause is fixed.
--
-- No transaction control: the applier wraps this file in one.
-- APPLY WITH: supabase db query --linked -f <this file>
-- WRITE-ONLY rollback: reviewed and applied manually. Do not auto-apply.

drop trigger if exists guard_insight on public.mobile_detections;
drop trigger if exists guard_insight on public.listen_sessions;
drop trigger if exists guard_insight on public.detections;

drop function if exists public.guard_listen_insight();
drop function if exists public.guard_detection_insight();

grant execute on function public.set_detection_insight(uuid, text) to anon, authenticated;
grant execute on function public.set_session_insight(uuid, text) to anon, authenticated;
grant execute on function public.set_node_detection_insight(uuid, text) to anon, authenticated;
