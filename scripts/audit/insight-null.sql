-- Operator template: null the insight of reviewed rows in one table.
--
-- Edit the two lines marked "EDIT 1" and "EDIT 2" by hand (table name, then the approved ids from
-- the flag query's output), nothing else. Run by the operator only, after review:
--   supabase db query --linked -f scripts/audit/insight-null.sql
--
-- The transaction aborts, and nothing changes, unless the number of updated rows equals the number
-- of ids listed.
begin;
do $$
declare
  tbl text := 'mobile_detections'; -- EDIT 1: mobile_detections, listen_sessions or detections
  ids uuid[] := array['00000000-0000-0000-0000-000000000000']::uuid[]; -- EDIT 2: the approved ids
  n bigint;
begin
  if tbl not in ('mobile_detections', 'listen_sessions', 'detections') then
    raise exception 'unknown table %', tbl;
  end if;
  execute format('update public.%I set insight = null where id = any($1)', tbl) using ids;
  get diagnostics n = row_count;
  if n <> cardinality(ids) then
    raise exception 'updated % rows for % ids; aborting', n, cardinality(ids);
  end if;
end
$$;
commit;
