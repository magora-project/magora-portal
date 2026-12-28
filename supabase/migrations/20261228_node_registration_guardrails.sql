-- Node registration guard rails: hide a node everywhere, and limit registrations.
-- Spec: docs/superpowers/specs/2026-12-27-node-registration-guardrails-design.md (§3.1-§3.6).
--
-- An operator hides a node with public.hide_node(id, reason) and undoes it with
-- public.unhide_node(id) (docs/runbooks/hide-node.md). While a node is hidden:
--
--   1. anon and authenticated cannot read its rows in the eight publicly readable node tables.
--      The policies are RESTRICTIVE, so they are ANDed with every permissive policy on the table.
--      The steward and the node itself are client roles too, so they do not see it either.
--      service_role bypasses RLS and still reads everything.
--   2. The node cannot insert into detections or aci_logs.
--   3. The paths that bypassed RLS leave it out: occurrences_view now runs with the caller's
--      rights; public_journal_followers, claim_node_insights and set_node_banner check hidden_nodes.
--
-- Registration: the provision-node Edge Function calls register_node instead of inserting into nodes.
-- It allows 5 nodes per account in 7 days and 20 nodes that are not hidden in 24 hours across all
-- accounts, and refuses an account that owns a hidden node. The limits are not a trigger on nodes, so an
-- operator's insert and a staging refresh are not limited.
--
-- Applying this file hides nothing: hidden_nodes starts empty. No existing row changes. The limits apply
-- only once provision-node calls these functions.
--
-- public_journal_followers starts from 20260710_journal_follows, claim_node_insights from
-- 20261106_claim_node_insights_skip_quarantined and set_node_banner from 20260724_node_banner. Each
-- gains only the hidden-node condition. CREATE OR REPLACE keeps their grants, so none is granted
-- here: 20261221_function_execute_grants made claim_node_insights service_role only.
--
-- Before applying, capture production's definitions of those three, of occurrences_view and of the
-- policies on the eight tables, and stop if they differ from the repo (spec §5).
--
-- ROLLBACK: rollbacks/20261228_node_registration_guardrails.rollback.sql. It refuses to run while any
-- node is hidden.
--
-- No transaction control: the applier wraps this file in one.
-- APPLY WITH: supabase db query --linked -f <this file>
-- WRITE-ONLY migration: reviewed and applied manually. Do not auto-apply.

-- ── hidden_nodes ─────────────────────────────────────────────────────────────
-- A separate table, not a column on nodes: pages read nodes with `select *` and would publish the
-- reason. RLS is on with no policy. Supabase's default privileges grant new tables to anon and
-- authenticated, so they are revoked by name.
create table public.hidden_nodes (
  node_id   uuid        primary key references public.nodes(id) on delete cascade,
  reason    text        not null,
  hidden_at timestamptz not null default now()
);

alter table public.hidden_nodes enable row level security;
revoke all on table public.hidden_nodes from public, anon, authenticated;

-- ── hidden_node_ids ──────────────────────────────────────────────────────────
-- SECURITY DEFINER because the policies below run as the caller, who cannot read hidden_nodes.
-- Returns ids only, and an empty array (never null) when nothing is hidden: `= any (null)` is null,
-- which would hide every row.
create function public.hidden_node_ids()
returns uuid[]
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(array_agg(node_id), '{}') from public.hidden_nodes;
$$;

revoke all on function public.hidden_node_ids() from public;
grant execute on function public.hidden_node_ids() to anon, authenticated, service_role;

-- ── hide_node / unhide_node (operators only) ─────────────────────────────────
-- Both return the node's name, so the operator sees which node it was.
create function public.hide_node(p_node_id uuid, p_reason text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
begin
  -- Blank means no character other than whitespace.
  if p_reason is null or p_reason !~ '\S' then
    raise exception 'a reason is required';
  end if;

  select name into v_name from public.nodes where id = p_node_id;
  if not found then
    raise exception 'node not found';
  end if;

  -- Hiding a hidden node keeps the first reason and time.
  insert into public.hidden_nodes (node_id, reason) values (p_node_id, p_reason)
  on conflict (node_id) do nothing;

  return v_name;
end;
$$;

create function public.unhide_node(p_node_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.hidden_nodes where node_id = p_node_id;
  if not found then
    raise exception 'node is not hidden';
  end if;

  return (select name from public.nodes where id = p_node_id);
end;
$$;

revoke all on function public.hide_node(uuid, text) from public, anon, authenticated;
revoke all on function public.unhide_node(uuid) from public, anon, authenticated;
grant execute on function public.hide_node(uuid, text) to service_role;
grant execute on function public.unhide_node(uuid) to service_role;

-- ── Registration limits (service_role only) ──────────────────────────────────
-- The one place the rules are defined. Returns null, or the first code that applies. Without the lock
-- that register_node takes, the answer can be out of date at once: provision-node calls this first only
-- to avoid creating an auth user for a request that would be refused.
create function public.node_registration_refusal(p_owner_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if exists (select 1 from public.nodes where id = p_owner_id) then
    return 'node_identity';
  end if;

  if exists (
    select 1 from public.nodes n
    join public.hidden_nodes h on h.node_id = n.id
    where n.owner_id = p_owner_id
  ) then
    return 'account_hidden_node';
  end if;

  if (
    select count(*) from public.nodes
    where owner_id = p_owner_id and created_at > now() - interval '7 days'
  ) >= 5 then
    return 'account_limit';
  end if;

  -- Hidden nodes do not count, so hiding spam frees places for real builders.
  if (
    select count(*) from public.nodes n
    where n.created_at > now() - interval '24 hours'
      and not exists (select 1 from public.hidden_nodes h where h.node_id = n.id)
  ) >= 20 then
    return 'daily_limit';
  end if;

  return null;
end;
$$;

-- Returns null when the node was inserted, or the refusal code when it was not.
create function public.register_node(
  p_node_id           uuid,
  p_owner_id          uuid,
  p_name              text,
  p_hardware_type     text,
  p_lat               double precision,
  p_lon               double precision,
  p_elevation_m       double precision,
  p_elevation_unit    text,
  p_habitat_type      text,
  p_species_whitelist jsonb
)
returns text
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_code text;
begin
  -- Must stay the first statement, on its own, in a volatile function: each later statement then sees
  -- the rows committed while this one waited, so two callers cannot both take the last place.
  perform pg_advisory_xact_lock(hashtext('magora.node_registration'));

  if p_owner_id is null then
    raise exception 'an owner is required';
  end if;

  -- nodes.id has no foreign key to auth.users. Without this check, a call that runs after
  -- provision-node cleaned up would leave a public node that nobody can use.
  if not exists (select 1 from auth.users where id = p_node_id) then
    raise exception 'no auth user has this node id';
  end if;

  v_code := public.node_registration_refusal(p_owner_id);
  if v_code is not null then
    return v_code;
  end if;

  insert into public.nodes (
    id, owner_id, name, hardware_type, location, elevation_m, elevation_unit, habitat_type, is_active,
    species_whitelist
  ) values (
    p_node_id, p_owner_id, p_name, p_hardware_type, st_setsrid(st_makepoint(p_lon, p_lat), 4326),
    p_elevation_m, p_elevation_unit, p_habitat_type, true,
    nullif(p_species_whitelist, 'null'::jsonb)
  );

  return null;
end;
$$;

-- Undoes a register_node whose answer was lost. The caller deletes the auth user first: the lock makes
-- this wait for a register_node that is running, and one that starts later finds no auth user and fails.
-- The age limit keeps a wrong id from deleting an established node.
create function public.cancel_node_registration(p_node_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtext('magora.node_registration'));

  delete from public.nodes where id = p_node_id and created_at > now() - interval '1 hour';
end;
$$;

revoke all on function public.node_registration_refusal(uuid) from public, anon, authenticated;
revoke all on function public.register_node(uuid, uuid, text, text, double precision, double precision, double precision, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.cancel_node_registration(uuid) from public, anon, authenticated;
grant execute on function public.node_registration_refusal(uuid) to service_role;
grant execute on function public.register_node(uuid, uuid, text, text, double precision, double precision, double precision, text, text, jsonb) to service_role;
grant execute on function public.cancel_node_registration(uuid) to service_role;

-- ── Read rules ───────────────────────────────────────────────────────────────
-- The scalar subquery lets Postgres evaluate hidden_node_ids() once per query, not once per row.
-- On the two large tables, coalesce hides the same rows (and a null answer hides too) but keeps the
-- planner from expecting almost no rows when there are few nodes, which made it sort long report reads.
create policy "hidden nodes are not readable" on public.nodes
  as restrictive for select to anon, authenticated
  using (not (id = any ((select public.hidden_node_ids())::uuid[])));

create policy "hidden nodes are not readable" on public.detections
  as restrictive for select to anon, authenticated
  using (coalesce(not (node_id = any ((select public.hidden_node_ids())::uuid[])), false));

create policy "hidden nodes are not readable" on public.aci_logs
  as restrictive for select to anon, authenticated
  using (coalesce(not (node_id = any ((select public.hidden_node_ids())::uuid[])), false));

create policy "hidden nodes are not readable" on public.node_habitat
  as restrictive for select to anon, authenticated
  using (not (node_id = any ((select public.hidden_node_ids())::uuid[])));

create policy "hidden nodes are not readable" on public.pulses
  as restrictive for select to anon, authenticated
  using (not (node_id = any ((select public.hidden_node_ids())::uuid[])));

create policy "hidden nodes are not readable" on public.node_reports
  as restrictive for select to anon, authenticated
  using (not (node_id = any ((select public.hidden_node_ids())::uuid[])));

create policy "hidden nodes are not readable" on public.node_status_events
  as restrictive for select to anon, authenticated
  using (not (node_id = any ((select public.hidden_node_ids())::uuid[])));

-- pulse_narratives has no node_id. RLS on pulses applies inside this subquery.
create policy "hidden nodes are not readable" on public.pulse_narratives
  as restrictive for select to anon, authenticated
  using (exists (select 1 from public.pulses p where p.id = pulse_id));

-- ── Uploads ──────────────────────────────────────────────────────────────────
create policy "hidden nodes cannot upload" on public.detections
  as restrictive for insert to anon, authenticated
  with check (not (node_id = any ((select public.hidden_node_ids())::uuid[])));

create policy "hidden nodes cannot upload" on public.aci_logs
  as restrictive for insert to anon, authenticated
  with check (not (node_id = any ((select public.hidden_node_ids())::uuid[])));

-- ── Paths that bypass RLS ────────────────────────────────────────────────────
-- Ran as its owner until now. The caller's own read rules on detections, species and nodes apply.
alter view public.occurrences_view set (security_invoker = true);

-- Still runs as its owner, to read past journal_follows' owner-only RLS.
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
where l.follows_public = true
  and not exists (select 1 from public.hidden_nodes h where h.node_id = jf.node_id);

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
        and not exists (select 1 from public.hidden_nodes h where h.node_id = detections.node_id)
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
  -- This returns the whole nodes row, so a hidden node reads as an unknown one.
  if not found or exists (select 1 from public.hidden_nodes h where h.node_id = p_node_id) then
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
