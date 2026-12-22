-- Insight writes: service role only.
-- Spec: docs/superpowers/specs/2026-11-23-insight-write-lockdown-design.md (§3.5).
--
-- Before this migration, client roles (anon, authenticated, and PUBLIC by default) could execute the
-- insight and taxonomy RPCs below, and an owner or node could set insight text on its own rows.
-- After it:
--
--   1. The three insight RPCs are executable by service_role only. PUBLIC is revoked too: Postgres
--      grants EXECUTE on a new function to PUBLIC, so revoking anon and authenticated alone would
--      leave them callable. Function bodies and signatures do not change.
--      claim_node_insights and set_species_taxonomy, which the spec also names, are made
--      service_role only by 20261221_function_execute_grants, which sorts and applies before this
--      file. Rolling that migration back grants PUBLIC EXECUTE on these three again: re-apply this
--      file afterwards.
--   2. A BEFORE INSERT OR UPDATE guard on mobile_detections, listen_sessions and detections ignores
--      insight (and, on detections, insight_requested_at) written by a client role: on INSERT the
--      column is set to null, on UPDATE it keeps its old value. It never raises, so an old client
--      that still sends insight keeps working and its text is dropped. The guard tests
--      current_user, which is the function owner inside a SECURITY DEFINER function, so the RPCs'
--      own writes pass, as do writes made directly as service_role. The guard functions are not
--      SECURITY DEFINER.
--
-- No data changes.
--
-- ORDER (expand/contract, AGENTS.md § Migrations): apply after 20261221_function_execute_grants,
-- only once the service-role callers (api/_insight/save.mjs, used by api/insight.js) and the
-- clients that stop calling these RPCs are deployed, and only after the PR is green at its final
-- head. Applied earlier, the running deploy's anon-key calls fail.
--
-- ROLLBACK: rollbacks/20261221_insight_write_lockdown.rollback.sql.
--
-- No transaction control: the applier wraps this file in one.
-- APPLY WITH: supabase db query --linked -f <this file>
-- WRITE-ONLY migration: reviewed and applied manually. Do not auto-apply.

-- 1. The three insight RPCs: service_role only.
revoke execute on function public.set_detection_insight(uuid, text) from anon, authenticated, public;
grant  execute on function public.set_detection_insight(uuid, text) to service_role;

revoke execute on function public.set_session_insight(uuid, text) from anon, authenticated, public;
grant  execute on function public.set_session_insight(uuid, text) to service_role;

revoke execute on function public.set_node_detection_insight(uuid, text) from anon, authenticated, public;
grant  execute on function public.set_node_detection_insight(uuid, text) to service_role;


-- 2. Guards. Not SECURITY DEFINER: current_user must be the role running the statement (or the
-- owner of the SECURITY DEFINER function running it), never this function's owner.
create or replace function public.guard_listen_insight()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' then
      new.insight := null;
    else
      new.insight := old.insight;
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.guard_detection_insight()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' then
      new.insight := null;
      new.insight_requested_at := null;
    else
      new.insight := old.insight;
      new.insight_requested_at := old.insight_requested_at;
    end if;
  end if;
  return new;
end;
$$;

-- BEFORE triggers fire in name order, and before RLS WITH CHECK: on mobile_detections the guard
-- nulls insight before the "insert own detections" policy (insight is null) is checked, and runs
-- before zzz_gate_mobile_detection_range. On detections it sets columns that
-- seed_species_on_detection and zzz_gate_detection_range do not touch.
drop trigger if exists guard_insight on public.mobile_detections;
create trigger guard_insight
  before insert or update on public.mobile_detections
  for each row execute function public.guard_listen_insight();

drop trigger if exists guard_insight on public.listen_sessions;
create trigger guard_insight
  before insert or update on public.listen_sessions
  for each row execute function public.guard_listen_insight();

drop trigger if exists guard_insight on public.detections;
create trigger guard_insight
  before insert or update on public.detections
  for each row execute function public.guard_detection_insight();
