-- Read-only audit: list stored AI insight text that looks unusual, so an operator can review it.
--
-- One select, no writes. Run by the operator only, after review of this file:
--   supabase db query --linked -f scripts/audit/insight-flag.sql
--
-- Covers mobile_detections, listen_sessions and detections. Each row is a non-null insight with at
-- least one reason: http, www., <, [, em-dash (U+2014), short (< 150 characters), long (> 1500),
-- sentences (fewer than 2 or more than 6 matches of [.!?] followed by whitespace or the end).
-- The excerpt is the first 200 characters.
select s.table_name, s.id, r.reasons, left(s.insight, 200) as excerpt
from (
  select 'mobile_detections'::text as table_name, id, insight from public.mobile_detections where insight is not null
  union all
  select 'listen_sessions', id, insight from public.listen_sessions where insight is not null
  union all
  select 'detections', id, insight from public.detections where insight is not null
) s
cross join lateral (
  select array_remove(array[
    case when s.insight ilike '%http%' then 'http' end,
    case when s.insight ilike '%www.%' then 'www.' end,
    case when strpos(s.insight, '<') > 0 then '<' end,
    case when strpos(s.insight, '[') > 0 then '[' end,
    case when strpos(s.insight, chr(8212)) > 0 then 'em-dash' end,
    case when length(s.insight) < 150 then 'short' end,
    case when length(s.insight) > 1500 then 'long' end,
    case when n.sentences < 2 or n.sentences > 6 then 'sentences' end
  ], null) as reasons
  from (select count(*) as sentences from regexp_matches(s.insight, '[.!?](\s|$)', 'g')) n
) r
where cardinality(r.reasons) > 0
order by s.table_name, s.id;
