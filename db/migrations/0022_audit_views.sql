-- D-71: read-only views for the automated GMP auditor (owner approved, relayed by the lead, 5 Dec 2026). The auditor is
-- one more reader: on the platform it reads only the views granted to its login through the platform link switch;
-- standalone, no role is made for it (a site grants a view by hand if it wants one).
-- (1) report.deviation_detail_v1: one row per deviation (deviation_v1 has one row per batch), with the dates, people and
--     texts an auditor checks: target date now and at first, extensions, investigator, impact, root cause, the QA
--     signatures (classification, planned-deviation approval, closure) and the CAPAs.
-- (2) report.capa_v1 gains the effectiveness check and the closing signature, as new columns at the end (columns are
--     added, never removed or renamed; migration 0010).
-- Names are the printed names of the e-signatures (as signed) or the person's current full name; never a login secret.

do $$
declare
  base text := current_schema();
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, base), true);
end $$;

-- target_date is the current target closure date; original_target_date the one set at classification (the "previous"
-- date of the first change, else the current one). extensions counts changes that moved the date later (D-15).
-- impact_assessment is QA's impact at classification; final_impact QA's final assessment at closure (D-39).
-- root_cause and its category come from the latest investigation; investigation_signed_* only once it is signed.
-- classified_* is QA's classification (its e-signature, DV-2; the save for classifications made before DV-2);
-- approved_* the QA approval of a planned deviation, valid only on the latest classification; closed_* the closing
-- e-signature on the latest closure, null unless the deviation is closed (a reopened deviation is not closed).
-- capa_numbers are the CAPAs raised here; qms_capa_numbers the QMS CAPAs the closure was checked against (D-63).
create view deviation_detail_v1 with (security_barrier) as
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
  nullif(cs.data->>'weakCapaJustification', '') as weak_capa_justification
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
left join users iu on iu.id = d.investigator_id;

revoke all on deviation_detail_v1 from public;

-- capa_v1, new columns at the end. effectiveness_mode: 'check' (a dedicated check by effectiveness_due) or 'trend'
-- (monitored through the trend and review, closed at verification), DV-09. effectiveness_checked_at / _result / _note:
-- the recorded check (result effective / not_effective). verified_*: QA's verification e-signature; closed_*: the
-- closing e-signature (the verification for 'trend', the check for 'check'), null unless the CAPA is closed.
create or replace view capa_v1 with (security_barrier) as
select c.number, c.step as status, c.due_date, d.number as deviation_number, l.data->>'description' as description,
  c.source, now() as read_at, greatest(c.raised_at, l.saved_at) as data_as_of,
  l.data->'effectiveness'->>'mode' as effectiveness_mode,
  c.check_due as effectiveness_due,
  gk.signed_at as effectiveness_checked_at,
  case when l.data->'checkResult'->>'effective' = 'true' then 'effective'
       when l.data->'checkResult'->>'effective' = 'false' then 'not_effective' end as effectiveness_result,
  l.data->'checkResult'->>'note' as effectiveness_note,
  gv.printed_name as verified_by, gv.signed_at as verified_at,
  case when c.step = 'closed' then coalesce(gk.printed_name, gv.printed_name) end as closed_by,
  case when c.step = 'closed' then coalesce(gk.signed_at, gv.signed_at) end as closed_at,
  -- The due date as raised and how often it was moved later (a correction or "change due date", with its reason).
  (select (v.data->>'dueDate')::date from capa_versions v where v.capa_id = c.id order by v.version limit 1) as original_due_date,
  (select count(*)::int from capa_versions v join capa_versions p on p.capa_id = v.capa_id and p.version = v.version - 1
    where v.capa_id = c.id and (v.data->>'dueDate')::date > (p.data->>'dueDate')::date) as due_date_extensions
from capas c
left join deviations d on d.id = c.deviation_id
join latest_capa_versions l on l.capa_id = c.id
left join lateral (
  select g.printed_name, g.signed_at from capa_versions v
  join signatures g on g.object_type = 'capa' and g.object_id = v.id and g.meaning = 'verified'
  where v.capa_id = c.id order by v.version desc limit 1) gv on true
left join lateral (
  select g.printed_name, g.signed_at from capa_versions v
  join signatures g on g.object_type = 'capa' and g.object_id = v.id and g.meaning = 'closed'
  where v.capa_id = c.id and v.action = 'checked' order by v.version desc limit 1) gk on true;

revoke all on capa_v1 from public;
do $$ begin
  if exists (select from pg_roles where rolname = 'capa_report') then grant select on capa_v1 to capa_report; end if;
end $$;

reset search_path;
