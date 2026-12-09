-- D-74 (release 1.28.43, auditor SOP-QA-004 recurrence by the same equipment): deviation_v1 and deviation_detail_v1 gain
-- at their end the equipment the deviation is about, from the report (no new field, nothing typed): equipment_code,
-- equipment_name, equipment_not_listed. The batch step is not a field here (a TrueBatch note filed automatically names it
-- only in its title and description), so no step column. Columns are added at the end, never removed or renamed
-- (migration 0010); the views' grants stay.

do $$
declare
  base text := current_schema();
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, base), true);
end $$;

create or replace view deviation_v1 with (security_barrier) as
select d.number, d.step as status, d.classification, d.reported_at as opened_at,
  case when d.step = 'closed' then (
    select g.signed_at from latest_sections l
    join signatures g on g.object_type = 'section' and g.object_id = l.id and g.meaning = 'closed'
    where l.deviation_id = d.id and l.kind = 'closure') end as closed_at,
  b.product, b.batch, b.batch_norm, b.outcome,
  now() as read_at,
  greatest(d.reported_at,
    (select max(s.saved_at) from sections s where s.deviation_id = d.id),
    (select max(g.signed_at) from sections s join signatures g on g.object_type = 'section' and g.object_id = s.id
     where s.deviation_id = d.id)) as data_as_of,
  rp.data->>'title' as title,
  d.source_ref,
  -- Added at the end (D-74): as in deviation_detail_v1 below.
  case when not coalesce((rp.data->>'equipmentNotListed')::boolean, false) and rp.data->>'equipment' ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,59}$'
    then rp.data->>'equipment' end as equipment_code,
  coalesce(nullif(rp.data->>'equipmentName', ''), case when coalesce((rp.data->>'equipmentNotListed')::boolean, false)
    or rp.data->>'equipment' !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,59}$' then nullif(rp.data->>'equipment', '') end) as equipment_name,
  coalesce((rp.data->>'equipmentNotListed')::boolean, false) as equipment_not_listed
from deviations d
left join latest_sections rp on rp.deviation_id = d.id and rp.kind = 'report'
left join (batches b join latest_sections bs on bs.id = b.section_id) on b.deviation_id = d.id;

create or replace view deviation_detail_v1 with (security_barrier) as
select d.number, d.planned, d.classification, d.step as status,
  rp.data->>'title' as title, d.reported_at as opened_at,
  case when rp.data->>'eventAt' ~ '^\d{4}-\d{2}-\d{2}T' then (rp.data->>'eventAt')::timestamptz end as event_at,
  d.target_date,
  coalesce((select (t.data->>'previous')::date from sections t where t.deviation_id = d.id and t.kind = 'target_date'
            order by t.version limit 1), d.target_date) as original_target_date,
  (select count(*)::int from sections t where t.deviation_id = d.id and t.kind = 'target_date'
     and (t.data->>'targetDate')::date > (t.data->>'previous')::date) as extensions,
  iu.full_name as investigator,
  cl.data->>'impact' as impact_assessment,
  inv.data->>'rootCause' as root_cause,
  inv.data->>'rootCauseCategory' as root_cause_category,
  gi.printed_name as investigation_signed_by, gi.signed_at as investigation_signed_at,
  cs.data->'finalImpact'->>'notes' as final_impact,
  coalesce(gc.printed_name, cu.full_name) as classified_by, coalesce(gc.signed_at, cl.saved_at) as classified_at,
  ga.printed_name as approved_by, ga.signed_at as approved_at,
  case when d.step = 'closed' then gz.printed_name end as closed_by,
  case when d.step = 'closed' then gz.signed_at end as closed_at,
  array(select c.number from capas c where c.deviation_id = d.id order by c.id) as capa_numbers,
  array(select jsonb_array_elements_text(case when jsonb_typeof(cs.data->'qmsCapas') = 'array' then cs.data->'qmsCapas' else '[]'::jsonb end))
    as qms_capa_numbers,
  d.source_ref,
  now() as read_at,
  greatest(d.reported_at,
    (select max(s.saved_at) from sections s where s.deviation_id = d.id),
    (select max(g.signed_at) from sections s join signatures g on g.object_type = 'section' and g.object_id = s.id
     where s.deviation_id = d.id),
    (select max(c.raised_at) from capas c where c.deviation_id = d.id)) as data_as_of,
  -- Added at the end (auditor cards): how the root cause was found and what the investigation and closure say.
  -- root_cause_methods: the tools the latest investigation holds (five_whys always; is_is_not, six_m (6M fishbone),
  -- fishbone (before S13), barrier_analysis, fmea, kepner_tregoe, fault_tree when used); five_whys: the answers in order.
  -- other_batches: the other batches or products checked, "<product> <batch>: affected|not_affected" (DV-06), else
  -- no_other_batches_reason. no_capa_reason / weak_capa_justification: QA's reasons at closure (D-33), empty when not needed.
  array_remove(array[
    case when jsonb_typeof(inv.data->'fiveWhys') = 'object' then 'five_whys' end,
    case when jsonb_typeof(inv.data->'isIsNot') = 'object' then 'is_is_not' end,
    case when jsonb_typeof(inv.data->'sixM') = 'object' then 'six_m' end,
    case when jsonb_typeof(inv.data->'fishbone') = 'object' then 'fishbone' end,
    case when jsonb_typeof(inv.data->'barriers') = 'array' and jsonb_array_length(inv.data->'barriers') > 0 then 'barrier_analysis' end,
    case when jsonb_typeof(inv.data->'fmea') = 'object' then 'fmea' end,
    case when jsonb_typeof(inv.data->'kt') = 'object' then 'kepner_tregoe' end,
    case when jsonb_typeof(inv.data->'faultTree') = 'object' then 'fault_tree' end], null) as root_cause_methods,
  (select string_agg(nullif(w->>'answer', ''), ' / ' order by n) from jsonb_array_elements(
     case when jsonb_typeof(inv.data->'fiveWhys'->'whys') = 'array' then inv.data->'fiveWhys'->'whys' else '[]'::jsonb end) with ordinality x(w, n)) as five_whys,
  (inv.data->>'mostLikely')::boolean as most_likely_cause,
  (inv.data->>'humanError')::boolean as human_error,
  nullif(inv.data->>'humanErrorJustification', '') as human_error_justification,
  array(select concat_ws(' ', b->>'product', b->>'batch') || coalesce(': ' || (b->>'outcome'), '') from jsonb_array_elements(
     case when jsonb_typeof(inv.data->'otherBatches') = 'array' then inv.data->'otherBatches' else '[]'::jsonb end) b) as other_batches,
  nullif(inv.data->>'noOtherReason', '') as no_other_batches_reason,
  nullif(inv.data->>'conclusion', '') as conclusion,
  rp.data->'initialImpact'->>'notes' as initial_impact,
  cs.data->'finalImpact'->>'otherBatches' as final_other_batches_affected,
  nullif(cs.data->>'summary', '') as closure_summary,
  nullif(cs.data->>'disposition', '') as batch_disposition,
  nullif(cs.data->>'noCapaReason', '') as no_capa_reason,
  nullif(cs.data->>'weakCapaJustification', '') as weak_capa_justification,
  -- Added at the end (D-73, auditor separation of duties): who raised the deviation and when, and the platform employee
  -- id (users.employee_id = identity employee_v1.id, the id the other products' views give) of each person named.
  ru.full_name as raised_by, d.reported_at as raised_at, ru.employee_id as raised_by_employee_id,
  coalesce(gcu.employee_id, cu.employee_id) as classified_by_employee_id,
  iu.employee_id as investigator_employee_id,
  giu.employee_id as investigation_signed_by_employee_id,
  gau.employee_id as approved_by_employee_id,
  case when d.step = 'closed' then gzu.employee_id end as closed_by_employee_id,
  -- Added at the end (D-74, 1.28.43): the equipment the deviation is about, as the report holds it (DV-4: picked from the
  -- list, master data or LEAD; typed only with the "not listed" tick; a TrueBatch note filed automatically gives the
  -- rooms and equipment its batch used at the step, D-58). equipment_code: the picked code (null when typed or a list);
  -- join master_data report.equipment_v1 on code for its id. equipment_name: the name with the pick, the typed name, or
  -- the automatic list.
  case when not coalesce((rp.data->>'equipmentNotListed')::boolean, false) and rp.data->>'equipment' ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,59}$'
    then rp.data->>'equipment' end as equipment_code,
  coalesce(nullif(rp.data->>'equipmentName', ''), case when coalesce((rp.data->>'equipmentNotListed')::boolean, false)
    or rp.data->>'equipment' !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,59}$' then nullif(rp.data->>'equipment', '') end) as equipment_name,
  coalesce((rp.data->>'equipmentNotListed')::boolean, false) as equipment_not_listed
from deviations d
left join latest_sections rp on rp.deviation_id = d.id and rp.kind = 'report'
left join latest_sections cl on cl.deviation_id = d.id and cl.kind = 'classification'
left join users cu on cu.id = cl.saved_by
left join signatures gc on gc.object_type = 'section' and gc.object_id = cl.id and gc.meaning = 'classified'
left join signatures ga on ga.object_type = 'section' and ga.object_id = cl.id and ga.meaning = 'approved'
left join latest_sections inv on inv.deviation_id = d.id and inv.kind = 'investigation'
left join signatures gi on gi.object_type = 'section' and gi.object_id = inv.id and gi.meaning = 'investigation_complete'
left join latest_sections cs on cs.deviation_id = d.id and cs.kind = 'closure'
left join signatures gz on gz.object_type = 'section' and gz.object_id = cs.id and gz.meaning = 'closed'
left join users iu on iu.id = d.investigator_id
left join users ru on ru.id = d.reporter_id
left join users gcu on gcu.id = gc.user_id
left join users giu on giu.id = gi.user_id
left join users gau on gau.id = ga.user_id
left join users gzu on gzu.id = gz.user_id;

reset search_path;
