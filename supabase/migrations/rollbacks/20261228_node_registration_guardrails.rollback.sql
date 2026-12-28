-- Rollback for 20261228_node_registration_guardrails.sql: restores the state before it. Drops the
-- hide and upload policies, puts back occurrences_view's option and the earlier definitions of
-- public_journal_followers (20260710), claim_node_insights (20261106) and set_node_banner (20260724),
-- then drops the new functions, including the three that limit registrations, and hidden_nodes.
--
-- ORDER: put the old api/register-node.js and then the old provision-node Edge Function back FIRST.
-- The new provision-node calls functions this file removes.
--
-- It refuses to run while any node is hidden, because dropping the policies would publish that node
-- again. To go ahead, unhide each node deliberately with public.unhide_node(id).
--
-- No grants: CREATE OR REPLACE keeps the ones in place. In particular claim_node_insights stays
-- service_role only (20261221_function_execute_grants).
--
-- No transaction control: the applier wraps this file in one.
-- APPLY WITH: supabase db query --linked -f <this file>
-- WRITE-ONLY rollback: reviewed and applied manually. Do not auto-apply.

-- 1. Refuse while a node is hidden. The lock stops a hide_node call that starts meanwhile: it waits, or
-- fails with a deadlock error, and either way hides nothing that this file then publishes. It
-- must not be ACCESS EXCLUSIVE: a visitor's query locks its table and then reads hidden_nodes through
-- the policy, while this file goes on to lock those tables, so blocking that read would deadlock.
do $$
begin
  lock table public.hidden_nodes in share row exclusive mode;
  if exists (select 1 from public.hidden_nodes) then
    raise exception 'refusing to roll back: a node is hidden, and this would publish it again';
  end if;
end
$$;

-- 2. Policies, before the function they use. pulse_narratives comes first: its policy reads pulses, so
-- its readers lock pulse_narratives before pulses, and the other order would deadlock with them.
drop policy "hidden nodes are not readable" on public.pulse_narratives;
drop policy "hidden nodes are not readable" on public.nodes;
drop policy "hidden nodes are not readable" on public.detections;
drop policy "hidden nodes are not readable" on public.aci_logs;
drop policy "hidden nodes are not readable" on public.node_habitat;
drop policy "hidden nodes are not readable" on public.pulses;
drop policy "hidden nodes are not readable" on public.node_reports;
drop policy "hidden nodes are not readable" on public.node_status_events;
drop policy "hidden nodes cannot upload" on public.detections;
drop policy "hidden nodes cannot upload" on public.aci_logs;

-- 3. Views and functions, back to their earlier definitions.
alter view public.occurrences_view reset (security_invoker);

create or replace view public.public_journal_followers
  with (security_invoker = false) as
select
  jf.node_id,
  jf.follower_id as listener_id,
  l.handle,
  l.display_name,
  l.avatar_path,
  jf.created_at
from public.journal_follows jf
join public.listeners l on l.id = jf.follower_id
where l.follows_public = true;

create or replace function public.claim_node_insights(max_rows int default 20)
returns setof uuid
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  update public.detections
     set insight_requested_at = now()
   where id in (
     select id from public.detections
      where insight is null
        and (insight_requested_at is null or insight_requested_at < now() - interval '3 hours')
        and confidence >= 0.30
        and species_name is not null
        and range_status is distinct from 'quarantined'
        and detected_at > now() - interval '2 days'
      order by detected_at desc
      limit max_rows
   )
  returning id;
end;
$$;

create or replace function public.set_node_banner(
  p_node_id uuid,
  p_path    text
)
returns public.nodes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner uuid;
  result  public.nodes;
begin
  -- A definer function bypasses RLS, so authorization is explicit and fails closed.
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;

  select owner_id into v_owner from public.nodes where id = p_node_id;
  if not found then
    raise exception 'node not found';
  end if;
  -- Covers the unowned case too: owner_id null is never equal to a non-null auth.uid().
  if v_owner is distinct from auth.uid() then
    raise exception 'only the node owner can change its photo';
  end if;

  -- Keep the stored value a path, never a URL, and require it to sit in the caller's own folder —
  -- so a crafted call cannot point a node at another user's uploaded file.
  if p_path is not null and p_path !~ ('^' || auth.uid()::text || '/[A-Za-z0-9._-]+$') then
    raise exception 'invalid banner path';
  end if;

  update public.nodes set banner_path = p_path where id = p_node_id
  returning * into result;

  return result;
end;
$$;

-- 4. New functions, then the table.
drop function public.register_node(uuid, uuid, text, text, double precision, double precision, double precision, text, text, jsonb);
drop function public.cancel_node_registration(uuid);
drop function public.node_registration_refusal(uuid);
drop function public.hide_node(uuid, text);
drop function public.unhide_node(uuid);
drop function public.hidden_node_ids();
drop table public.hidden_nodes;
