import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Content } from 'pdfmake/interfaces.js';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { parseId, requirePermission } from '../auth.js';
import { FISHBONE, PLANT_TZ, normaliseBatch } from '../deviations.js';
import { fields, heading, plant, render, t, table } from '../pdf.js';
import { BATCH_PRODUCTS, PRODUCT_NAME } from '../readers/products.js';
import { capaDue, capaOwner, withQmsOpen, type QmsCapa, type QmsSource } from '../readers/qms.js';
import { fmeaLine } from '../fmea.js';
import { CLASS_WORDS, MEANING_WORDS, NOT_CLASSIFIED, STEP_WORDS, actionWords, oosWhat, pickedWords, plantDay, reportFroms, stop, titleText, valueWords, type OosWhere } from '../words.js';

// D-57, D-59: a kept copy is named by its source (each TrueBatch product from the one list; Batchwright's older copies).
const SOURCE_NAME: Record<string, string> = { batchwright: 'Batch record (earlier system, retired)', ...Object.fromEntries(BATCH_PRODUCTS.map((p) => [p, `Batch record (${PRODUCT_NAME[p]})`])) };

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const trendQuery = z.object({
  from: month,
  to: month,
  by: z.enum(['area', 'type', 'classification']).default('area'),
  product: z.string().trim().max(200).default(''),
});
// S10 (D-30): one simple statistical flag. A month is marked when its count is above its own usual level:
// the average of the 12 months before it plus 3 times the square root of that average (a c-chart upper limit,
// as for counts of events). At least 6 earlier months are needed, and a month needs at least 3 deviations.
const BASELINE_MONTHS = 12;
const MIN_HISTORY = 6;
const MIN_COUNT = 3;
export const addMonths = (m: string, k: number) => {
  const i = Number(m.slice(0, 4)) * 12 + Number(m.slice(5)) - 1 + k;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
};
export interface Spike { key: string | null; month: string; n: number; mean: number; limit: number }
export function spikeFlags(rows: { key: string; month: string; n: number }[], from: string, to: string, firstMonth: string): Spike[] {
  // Series: each key, and null for all deviations together. Months before the first deviation on record do not count as history.
  const series = new Map<string | null, Map<string, number>>([[null, new Map()]]);
  for (const r of rows) {
    if (!series.has(r.key)) series.set(r.key, new Map());
    series.get(r.key)!.set(r.month, (series.get(r.key)!.get(r.month) ?? 0) + r.n);
    series.get(null)!.set(r.month, (series.get(null)!.get(r.month) ?? 0) + r.n);
  }
  const start = firstMonth;
  const out: Spike[] = [];
  for (const [key, byMonth] of series) {
    for (let m = from; m <= to; m = addMonths(m, 1)) {
      const n = byMonth.get(m) ?? 0;
      if (n < MIN_COUNT) continue;
      const history: number[] = [];
      for (let k = 1; k <= BASELINE_MONTHS; k++) {
        const h = addMonths(m, -k);
        if (h >= start) history.push(byMonth.get(h) ?? 0);
      }
      if (history.length < MIN_HISTORY) continue;
      const mean = history.reduce((a, b) => a + b, 0) / history.length;
      const limit = mean + 3 * Math.sqrt(mean);
      // The limit is shown rounded down, so a marked count is always visibly above it.
      if (n > limit) out.push({ key, month: m, n, mean: Math.round(mean * 10) / 10, limit: Math.floor(limit * 10) / 10 });
    }
  }
  return out;
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);
const STEP = STEP_WORDS;
const MEANING = MEANING_WORDS;
// A kept copy's outcome, in words.
const FETCH_STATUS: Record<string, string> = { ok: 'read', not_configured: 'not linked', failed: 'could not be read' };
const rows = (n: unknown) => `${Number(n).toLocaleString('en-IN')} ${Number(n) === 1 ? 'row' : 'rows'}`;
// A history line's old and new values and action, in words (no raw keys or JSON on the PDF). Fixed widths: a long
// hash in Old or New wraps inside its column instead of pushing the table off the page.
const ID_KEYS: Record<string, keyof Names> = { areaId: 'area', typeId: 'type', investigatorId: 'user', ownerId: 'user' };
// Ids become names; the signature id and the content hash are dropped (the signature has its own line).
const readable = (v: unknown, names: Names): unknown => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  return Object.fromEntries(Object.entries(v as Row).filter(([k]) => !['signatureId', 'contentHash', 'sha256'].includes(k)).map(([k, x]) => {
    const m = ID_KEYS[k];
    return m ? [k.replace(/Id$/, ''), names[m].get(Number(x)) ?? '—'] : [k, x];
  }));
};
const historyTable = (history: Row[], names: Names) => table(['When', 'Who', 'What', 'Old', 'New', 'Reason'], history.map((h) => [plant(h.at as string), h.actor ?? 'System', actionWords(String(h.action)), valueWords(readable(h.oldValue, names)), valueWords(readable(h.newValue, names)), h.reason ?? '']), [55, 45, 60, 135, 135, 60]);

// Reads one of this app's own JSON endpoints as the same user, so the PDF shows exactly what the screen shows.
async function asUser<T>(app: FastifyInstance, req: FastifyRequest, url: string): Promise<{ status: number; body: T }> {
  const res = await app.inject({ method: 'GET', url, headers: { cookie: req.headers.cookie ?? '', 'x-background-poll': '1' } });
  return { status: res.statusCode, body: res.json() as T };
}

const sendPdf = (reply: FastifyReply, name: string, pdf: Buffer) =>
  reply.header('content-type', 'application/pdf').header('content-disposition', `attachment; filename="${name}.pdf"`).send(pdf);

type Row = Record<string, unknown>;
// A stored key as a label: "eventAt" -> "event at".
const words = (k: string) => k.replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2').replaceAll('_', ' ').toLowerCase();
// A stored key as a printed label: "eventAt" -> "When it happened", "stepBefore" -> "Status before".
const LABELS: Record<string, string> = { eventAt: 'When it happened', noBatch: 'No batch involved', stepBefore: 'Status before', actionTakenAt: 'Action taken at', notADeviation: 'Not a deviation', noCapaReason: 'Reason for no CAPA', weakCapaJustification: 'Why a weak CAPA is enough', sixM: '6M', productBatchChecked: 'QA product/batch check' };
const label = (k: string) => LABELS[k] ?? words(k).replace(/ id$/, '').replace(/^\w/, (c) => c.toUpperCase());
const val = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
type Names = { area: Map<number, string>; type: Map<number, string>; user: Map<number, string> };
// Ids in stored data are printed with their names, so every version is readable on its own (DV-21).
const NAMED: Record<string, [keyof Names, string]> = { areaId: ['area', 'area'], typeId: ['type', 'type'], investigatorId: ['user', 'investigator'], ownerId: ['user', 'owner'] };
const dataRows = (data: Row, names: Names, products: Map<string, string> = new Map()): [string, unknown][] =>
  Object.entries(data).flatMap(([k, v]): [string, unknown][] => {
    // The fishbone prints one row per category that has text (D-26).
    if (k === 'fishbone' && v && typeof v === 'object') {
      return FISHBONE.filter(([key]) => (v as Row)[key]).map(([key, label]) => [`Fishbone: ${label}`, val((v as Row)[key])]);
    }
    // D-60: the LIMS OOS of an OOS phase II investigation, as read from LIMS when it was filed.
    if (k === 'oos' && v && typeof v === 'object') {
      const o = v as Row;
      return [['QLIMS OOS', `${val(o.number)}: ${oosWhat(o as OosWhere & { test?: string })}, sample ${val(o.sample)}, analysis ${val(o.analysis)}; result ${val(o.result)}, limit ${val(o.limit)}; ${val(o.phaseI)} (OOS opened ${plant(o.openedAt as string)})`]];
    }
    // D-67: QA's "not a deviation", in words.
    if (k === 'notADeviation') return [['Not a deviation', v ? 'yes: cancelled by QA' : 'no']];
    if (k === 'stepBefore') return [['Status before', STEP[String(v)] ?? val(v)]];
    // D-63: the QMS CAPAs a closure was checked against.
    if (k === 'qmsCapas' && Array.isArray(v)) return [['CAPAs in ASSURE (checked at closure)', v.length ? v.join(', ') : 'none']];
    // S13 tools print readably (D-35).
    if (k === 'isIsNot' && v && typeof v === 'object') {
      return Object.entries(v as Record<string, Row>).map(([q, r]): [string, unknown] => [`is / is not: ${q}`, `is: ${val(r.is)} | is not: ${val(r.isNot)} | tells: ${val(r.tells)}`]);
    }
    if (k === 'sixM' && v && typeof v === 'object') {
      return FISHBONE.map(([key, label]): [string, unknown] => {
        const m = ((v as Row)[key] ?? {}) as Row;
        // DV-6: one full stop after each part, never two.
        return [`6M: ${label}`, `${m.verdict === 'ruled_in' ? 'RULED IN' : m.verdict === 'ruled_out' ? 'ruled out' : '—'}. Checked: ${stop(val(m.checked))} Evidence: ${stop(val(m.evidence))}`];
      });
    }
    if (k === 'fiveWhys' && v && typeof v === 'object') {
      const w = v as { problem?: unknown; whys?: Row[] };
      return [['5 whys: problem', val(w.problem)], ...(w.whys ?? []).map((x, i): [string, unknown] => [`why ${i + 1}`, `${val(x.answer)} (evidence: ${val(x.evidence)})`])];
    }
    // S14 tools print readably (D-36).
    if (k === 'barriers' && Array.isArray(v)) {
      return (v as Row[]).map((b, i): [string, unknown] => [`barrier ${i + 1}`, `${val(b.barrier)}: ${({ yes: 'worked', no: 'did not work', not_present: 'not present' } as Record<string, string>)[String(b.worked)] ?? val(b.worked)}${b.whyFailed ? `; why: ${val(b.whyFailed)}` : ''}`]);
    }
    if (k === 'fmea' && v && typeof v === 'object') {
      const f = v as Row;
      return [['FMEA', `${fmeaLine(f)}. Risk to the patient: ${val(f.patientRisk)}`]];
    }
    if (k === 'kt' && v && typeof v === 'object') {
      const x = v as Row & { checklist?: Row; phase1b?: Row };
      return [
        ['KT 1A: analyst interview', val(x.analystInterview)],
        ['KT 1A: checklist', Object.entries(x.checklist ?? {}).map(([c, r]) => `${c} ${({ ok: 'OK', error: 'ERROR', na: 'n/a' } as Record<string, string>)[String(r)] ?? val(r)}`).join('; ')],
        ['KT questions', `same sample reproduces: ${val(x.sameSampleReproduces)}; fresh preparation reproduces: ${val(x.freshPrepReproduces)}; instrument malfunction logged: ${val(x.instrumentMalfunctionLogged)}; second analyst same: ${val(x.secondAnalystSame)}`],
        ['KT 1A: hypothesis testing', val(x.hypothesisTesting)],
        ['KT 1A: assignable lab cause', val(x.assignableLabCause)],
        ...(x.assignableLabCause === 'no' ? [['KT 1B: manufacturing review', val(x.phase1b?.manufacturingReview)], ['KT 1B: retest plan', val(x.phase1b?.retestPlan)]] as [string, unknown][] : []),
      ];
    }
    if (k === 'faultTree' && v && typeof v === 'object') {
      const ft = v as { topEvent?: unknown; topGate?: unknown; branches?: Row[] };
      const branches = Array.isArray(ft.branches) ? ft.branches : [];
      const lines: [string, unknown][] = [['fault tree: top event', `${val(ft.topEvent)} (branches: ${val(ft.topGate)})`]];
      const walk = (parent: unknown, depth: number) => {
        for (const b of branches.filter((x) => (x.parent ?? null) === parent)) {
          lines.push([`fault tree ${'  '.repeat(depth)}${val(b.id)}`, `${val(b.text)}: ${b.verdict === 'ruled_in' ? 'RULED IN' : 'ruled out'}; evidence: ${val(b.evidence)}${branches.some((x) => x.parent === b.id) ? `; sub-branches: ${val(b.gate)}` : ''}`]);
          if (depth < 20) walk(b.id, depth + 1);
        }
      };
      walk(null, 0);
      return lines;
    }
    // The initial impact assessment prints as readable answers (D-34).
    if (k === 'initialImpact' && v && typeof v === 'object') {
      const a = v as Row;
      const word = (x: unknown) => ({ yes: 'yes', no: 'no', unknown: 'not known' } as Record<string, string>)[String(x)] ?? val(x);
      return [['Initial impact', `product quality ${word(a.productQuality)}; patient safety ${word(a.patientSafety)}; other batches ${word(a.otherBatches)}. ${stop(val(a.notes))}`]];
    }
    // D-39: QA's final impact assessment at closure, readable like the initial one.
    if (k === 'finalImpact' && v && typeof v === 'object') {
      const a = v as Row;
      return [['Final impact', `product quality affected: ${val(a.productQuality)}; patient safety at risk: ${val(a.patientSafety)}; other batches affected: ${val(a.otherBatches)}. ${stop(val(a.notes))}`]];
    }
    // DV-6: plain words for stored codes. "Product batch checked" is said by "Batch check" when that is stored (D-58).
    if (k === 'productBatchChecked' && 'batchCheck' in data) return [];
    if (k === 'equipmentNotListed') return v ? [['Equipment', 'not in the equipment list (typed by hand)']] : [];
    if (k === 'equipmentName') return [];
    if (k === 'equipment' && v) return [['Equipment', data.equipmentName ? `${val(v)} ${val(data.equipmentName)}` : val(v)]];
    if (k === 'room') return [];
    if (k === 'classification' && typeof v === 'string') return [['Classification', CLASS_WORDS[v] ?? v]];
    // A-5: batch lines with the product's name beside its code: "E26-0122 of EXC-MCC101 Microcrystalline cellulose".
    if (['products', 'otherBatches'].includes(k) && Array.isArray(v) && products.size) {
      const named = v.map((x) => {
        const b = x as Row;
        const name = typeof b?.product === 'string' ? products.get(b.product.trim().toUpperCase()) : undefined;
        return name && name !== b.product ? { ...b, product: `${b.product} ${name}` } : x;
      });
      return [[label(k), valueWords(named, k)]];
    }
    const n = NAMED[k];
    return [n ? [label(k), names[n[0]].get(Number(v)) ?? '—'] : [label(k), valueWords(v, k)]];
  });
async function loadNames(sql: Sql): Promise<Names> {
  const rows = async (q: Promise<{ id: number; name: string }[]>) => new Map((await q).map((r) => [r.id, r.name]));
  return {
    area: await rows(sql`select id::int, name from areas`),
    type: await rows(sql`select id::int, name from deviation_types`),
    user: await rows(sql`select id::int, full_name || ' (' || username || ')' as name from users`),
  };
}

export function reportRoutes(app: FastifyInstance, sql: Sql, qms?: QmsSource) {
  const reader = { preHandler: requirePermission() };

  // DV-11: every deviation that names a batch, as its own batch or as an "other batch" checked, with status.
  app.get<{ Querystring: { batch?: string } }>('/api/batch-lookup', reader, async (req, reply) => {
    const norm = normaliseBatch((req.query.batch ?? '').slice(0, 80));
    if (!norm) return reply.code(400).send({ error: 'invalid_request', problems: ['Type a batch number.'] });
    // D-63: open CAPAs counted once, the QMS's included when it owns CAPA.
    return withQmsOpen(qms, await sql<{ number: string; openCapas: number }[]>`
      select d.id::int, d.number, d.step, d.classification, to_char(d.target_date, 'YYYY-MM-DD') as "targetDate",
        r.data->>'title' as title, b.role, b.product, b.batch, b.outcome,
        (d.step not in ('closed', 'rejected', 'cancelled')) as open,
        (select count(*)::int from capas c where c.deviation_id = d.id and c.step <> 'closed') as "openCapas"
      from batches b join latest_sections s on s.id = b.section_id
      join deviations d on d.id = b.deviation_id
      join latest_sections r on r.deviation_id = d.id and r.kind = 'report'
      where b.batch_norm = ${norm}
      order by (d.step not in ('closed', 'rejected', 'cancelled')) desc, d.id desc`, (m) => req.log.warn(m));
  });

  // DV-12: counts by month split by area, type or classification, for a period and product; CAPA counts too.
  app.get<{ Querystring: Record<string, string> }>('/api/trends', reader, async (req, reply) => {
    const q = trendQuery.safeParse(req.query);
    // At most 120 months, the span the screen shows.
    const span = q.success ? (Number(q.data.to.slice(0, 4)) - Number(q.data.from.slice(0, 4))) * 12 + Number(q.data.to.slice(5)) - Number(q.data.from.slice(5)) : -1;
    if (!q.success || span < 0 || span >= 120) return reply.code(400).send({ error: 'invalid_request', problems: ['Choose a period of at most 120 months, "from" before "to".'] });
    const { from, to, by, product } = q.data;
    const like = '%' + likeEscape(product) + '%';
    // Deviations reported in the period (plant months), optionally for a product (free text, D-12).
    const devsIn = (from: string, to: string) => sql`
      select d.id, d.classification, to_char(d.reported_at at time zone ${PLANT_TZ}, 'YYYY-MM') as month,
        a.name as area, ty.name as type
      from deviations d
      join latest_sections r on r.deviation_id = d.id and r.kind = 'report'
      left join areas a on a.id = (r.data->>'areaId')::bigint
      left join latest_sections c on c.deviation_id = d.id and c.kind = 'classification'
      left join deviation_types ty on ty.id = (c.data->>'typeId')::bigint
      where to_char(d.reported_at at time zone ${PLANT_TZ}, 'YYYY-MM') between ${from} and ${to}
        -- D-67: a report QA cancelled as not a deviation is not counted as a deviation.
        and d.step <> 'cancelled'
        and (${product === ''} or exists (select 1 from batches b where b.section_id = r.id and b.product ilike ${like}))`;
    const key = by === 'area' ? sql`coalesce(area, '—')` : by === 'type' ? sql`coalesce(type, ${NOT_CLASSIFIED})` : sql`coalesce(classification, ${NOT_CLASSIFIED})`;
    const countsIn = (f: string, t: string) => sql<{ key: string; month: string; n: number }[]>`
      select ${key} as key, month, count(*)::int as n from (${devsIn(f, t)}) x group by 1, 2 order by 1, 2`;
    // S10 (D-30): counted from 12 months before the period, so the first months have a baseline; the table shows the period.
    const all = await countsIn(addMonths(from, -BASELINE_MONTHS), to);
    const counts = all.filter((r) => r.month >= from);
    // Months before the site's first deviation are not history; quiet months after it count as 0.
    const [first] = await sql<{ m: string | null }[]>`select to_char(min(reported_at) at time zone ${PLANT_TZ}, 'YYYY-MM') as m from deviations where step <> 'cancelled'`;
    const spikes = spikeFlags(all, from, to, first?.m ?? to);
    // Every spelling of the product that matched, so variants are seen and not silently missed (DV-12).
    const products = product === '' ? [] : (await sql<{ product: string; n: number }[]>`
      select b.product, count(distinct d.id)::int as n
      from deviations d join latest_sections r on r.deviation_id = d.id and r.kind = 'report'
      join batches b on b.section_id = r.id
      where to_char(d.reported_at at time zone ${PLANT_TZ}, 'YYYY-MM') between ${from} and ${to} and b.product ilike ${like} and d.step <> 'cancelled'
      group by b.product order by b.product`);
    // CAPAs raised in the period; with a product filter, those of the matching deviations.
    const capas = await sql<{ source: string; step: string; outcome: string; n: number }[]>`
      select c.source, c.step,
        case when v.data->'checkResult'->>'effective' = 'true' then 'effective'
             when v.data->'checkResult'->>'effective' = 'false' then 'not_effective'
             when v.data->'effectiveness'->>'mode' = 'trend' then 'trend'
             else 'pending' end as outcome,
        count(*)::int as n
      from capas c join latest_capa_versions v on v.capa_id = c.id
      where to_char(c.raised_at at time zone ${PLANT_TZ}, 'YYYY-MM') between ${from} and ${to}
        -- With a product filter: CAPAs of any deviation of that product, also one reported before the period.
        and (${product === ''} or c.deviation_id in (select r.deviation_id from latest_sections r join batches b on b.section_id = r.id
                                                       where r.kind = 'report' and b.product ilike ${like}))
      group by 1, 2, 3`;
    // S14 (D-36): Pareto of root-cause categories in the period, and repeats: the same category 3 or more
    // times in the 6 months up to "to" (a system failure that needs a systemic CAPA).
    const byCategory = (f: string, t: string) => sql<{ category: string; n: number }[]>`
      select i.data->>'rootCauseCategory' as category, count(*)::int as n
      from (${devsIn(f, t)}) x join latest_sections i on i.deviation_id = x.id and i.kind = 'investigation'
      -- Signed investigations only: a correction awaiting re-signing does not count yet.
      where i.data ? 'rootCauseCategory'
        and exists (select 1 from signatures g where g.object_type = 'section' and g.object_id = i.id and g.meaning = 'investigation_complete')
      group by 1 order by 2 desc, 1`;
    const pareto = await byCategory(from, to);
    const repeats = (await byCategory(addMonths(to, -5), to)).filter((r) => r.n >= 3);
    // D-63: while the QMS owns CAPA, its CAPAs are counted in the QMS; the counts here are the old local CAPAs only.
    return { from, to, by, counts, products, capas, capasInQms: !!qms, spikes, pareto, repeats };
  });

  // DV-21: one PDF per deviation: every section with all versions, signatures, CAPAs, attachments and history.
  app.get<{ Params: { id: string } }>('/api/deviations/:id/pdf', reader, async (req, reply) => {
    const id = parseId(req.params.id);
    if (id === null) return reply.code(400).send({ error: 'invalid_request' });
    const { status, body: d } = await asUser<Row & { sections: Row[]; signatures: Row[]; batches: Row[]; history: Row[]; attachments: Row[] }>(app, req, `/api/deviations/${id}`);
    if (status !== 200) return reply.code(status).send(d);
    const { body: capas } = await asUser<Row[]>(app, req, `/api/capas?deviationId=${id}&status=all`);
    const { body: fromQms } = await asUser<{ linked: boolean; off: boolean; note: string | null; capas: QmsCapa[] }>(app, req, `/api/qms/capas?deviationId=${id}`);
    const [s] = await sql<{ site_name: string }[]>`select site_name from settings`;
    const latestIds = new Set(d.sections.filter((x) => x.latest).map((x) => x.id));
    const names = await loadNames(sql);
    const products = new Map(Object.entries((d.productNames ?? {}) as Record<string, string>));
    const content: Content[] = [
      t(`${d.number} · ${titleText((d.sections.find((x) => x.kind === 'report' && x.latest)?.data as Row)?.title)}`, { bold: true, fontSize: 14 }),
      fields([
        ['Status', STEP[String(d.step)]], ['Classification', CLASS_WORDS[String(d.classification)] ?? 'Not classified'], ['Planned', d.planned ? 'yes' : 'no'],
        ['Target date', plantDay(d.targetDate as string)], ['Overdue', d.overdue ? 'yes' : 'no'], ['Area', d.area],
        ['Reported by', `${val(d.reporter)} · ${plant(d.reportedAt as string)}`], ['Investigator', d.investigator], ['Open CAPAs', d.openCapas],
      ]),
      heading('Product and batches'),
      table(['Role', 'Product', 'Batch', 'Outcome'], d.batches.map((b) => [b.role === 'own' ? 'Concerned' : 'Other batch checked', b.productLabel ?? b.product, `${b.batch}${b.typed ? ' (typed by hand)' : ''}`, b.outcome ?? ''])),
    ];
    for (const kind of ['cancellation', 'report', 'classification', 'investigation_draft', 'investigation', 'closure', 'target_date']) {
      const versions = d.sections.filter((x) => x.kind === kind);
      if (!versions.length) continue;
      content.push(heading({ cancellation: 'Cancelled by QA: not a deviation', report: 'Report', classification: 'Classification', investigation_draft: 'Investigation drafts (saved while investigating, not signed)', investigation: 'Investigation', closure: 'Closure', target_date: 'Target date changes' }[kind]!));
      for (const v of [...versions].reverse()) {
        // A draft is never current or superseded: it is a saved working copy (D-35).
        const state = kind === 'investigation_draft' ? ' (draft, not signed)' : latestIds.has(v.id) ? ' (current)' : ' (superseded by a correction)';
        content.push(t(`${kind === 'investigation_draft' ? 'Draft' : 'Version'} ${v.version}${state} · ${val(v.savedBy)} · ${plant(v.savedAt as string)}${v.reason ? ` · reason: ${v.reason}` : ''}`, { bold: true, fontSize: 8, margin: [0, 4, 0, 2] }));
        // R7-14: "picked from" names where the batches came from (the batch record, the QLIMS/MMS lot, Operations).
        const data = kind === 'classification' && (v.data as Row)?.batchCheck === 'picked'
          ? { ...(v.data as Row), batchCheck: pickedWords(reportFroms(d.sections.find((x) => x.kind === 'report' && x.latest)?.data)) } : v.data as Row;
        content.push(fields(dataRows(data, names, products)));
        for (const g of d.signatures.filter((x) => x.sectionId === v.id)) {
          content.push(t(`Signed: ${MEANING[String(g.meaning)] ?? g.meaning} · ${val(g.printedName)} · ${plant(g.signedAt as string)}${latestIds.has(v.id) ? '' : ' (superseded)'}`, { fontSize: 8, margin: [0, 2, 0, 0] }));
        }
      }
    }
    // S17 (DV-23): data collected from TrueBatch (D-51) and the Logbook: every fetch, with its findings (copies read from
    // Batchwright before it was retired, D-56, are printed as they were kept).
    const fetches = await sql<{ id: number; source: string; status: string; params: Row; data: { findings?: string[] }; row_count: number; sha256: string; error: string | null; fetched_at: string; by: string }[]>`
      select f.id::int, f.source, f.status, f.params, f.data, f.row_count, f.sha256, f.error, f.fetched_at, u.full_name as by
      from data_fetches f join users u on u.id = f.fetched_by where f.deviation_id = ${id} order by f.id`;
    if (fetches.length) {
      content.push(heading('Data collected (read from other systems)'));
      for (const f of fetches.filter((x) => !(x.source === 'batchwright' && x.status === 'not_configured'))) {
        content.push(t(`${SOURCE_NAME[f.source] ?? 'LEAD (logbooks)'} · ${FETCH_STATUS[f.status] ?? f.status} · ${plant(f.fetched_at)} · ${f.by} · ${rows(f.row_count)} · SHA-256 ${f.sha256}${f.error ? ` · ${f.error}` : ''}`, { bold: true, fontSize: 8, margin: [0, 4, 0, 2] }));
        content.push(t(`Matched: batches ${val((f.params.batches as string[] | undefined)?.join(', '))}; equipment ${val((f.params.equipment as string[] | undefined)?.join(', '))}`, { fontSize: 8 }));
        for (const x of f.data.findings ?? []) content.push(t(`• ${x}`, { fontSize: 8 }));
      }
    }
    // D-63: the QMS's CAPAs for this deviation, as read now (the QMS owns CAPA while linked); then any local CAPAs.
    if (fromQms.linked) {
      content.push(heading('CAPAs in ASSURE (read from ASSURE)'));
      if (fromQms.off) content.push(t(val(fromQms.note), { fontSize: 8 }));
      // AS-5: the CAPA due date and the effectiveness due date in their own labelled columns; the owner from the plan.
      else content.push(table(['Number', 'Title', 'Status', 'Owner', 'CAPA due', 'Effectiveness due', 'Effective'], fromQms.capas.map((c) => [c.capa_number, c.title, c.status_text, capaOwner(c) ?? '', capaDue(c) ? plantDay(capaDue(c)) : '', c.effectiveness_due_date ? plantDay(c.effectiveness_due_date) : '', c.effective === null ? '' : c.effective ? 'yes' : 'no']), [60, '*', 65, 60, 45, 50, 35]));
    }
    if (!fromQms.linked || capas.length) content.push(heading(fromQms.linked ? 'CAPAs recorded here before ASSURE was linked' : 'CAPAs'), table(['Number', 'Type', 'What', 'Owner', 'Status', 'Due'], capas.map((c) => [c.number, c.type, c.description, c.owner, STEP[String(c.step)], plantDay(c.dueDate as string)]), [60, 50, '*', 70, 70, 50]));
    content.push(heading('Attachments'), table(['File', 'Size', 'SHA-256', 'By', 'When', 'Withdrawn'], d.attachments.map((a) => [a.filename, a.size, a.sha256, a.uploadedBy, plant(a.uploadedAt as string), a.withdrawnReason ?? '']), ['*', 30, 120, 50, 60, 60]));
    content.push(heading('History (audit trail)'), historyTable(d.history, names));
    return sendPdf(reply, String(d.number), await render(s!.site_name, `Deviation ${d.number}`, req.user!.fullName, content));
  });

  // DV-21: one PDF per CAPA: every version, signatures and history.
  app.get<{ Params: { id: string } }>('/api/capas/:id/pdf', reader, async (req, reply) => {
    const id = parseId(req.params.id);
    if (id === null) return reply.code(400).send({ error: 'invalid_request' });
    const { status, body: c } = await asUser<Row & { versions: Row[]; signatures: Row[]; history: Row[] }>(app, req, `/api/capas/${id}`);
    if (status !== 200) return reply.code(status).send(c);
    const [s] = await sql<{ site_name: string }[]>`select site_name from settings`;
    const content: Content[] = [
      t(String(c.number), { bold: true, fontSize: 14 }),
      fields([
        ['Status', STEP[String(c.step)]], ['Source', c.source === 'deviation' ? `Deviation ${val(c.deviationNumber)}` : `${val(c.source)}: ${val(c.sourceRef)}`],
        ['Owner', c.owner], ['Due date', plantDay(c.dueDate as string)], ['Check due', c.checkDue ? plantDay(c.checkDue as string) : ''], ['Overdue', c.overdue ? 'yes' : 'no'],
        ['Raised by', `${val(c.raisedBy)} · ${plant(c.raisedAt as string)}`],
      ]),
      heading('Versions'),
    ];
    const names = await loadNames(sql);
    const current = Math.max(...c.versions.map((v) => Number(v.version)));
    for (const v of [...c.versions].reverse()) {
      // Each version adds to the one before; the highest is in force, earlier ones are kept as history.
      const isCurrent = Number(v.version) === current;
      content.push(t(`Version ${v.version}${isCurrent ? ' (current)' : ' (superseded)'} · ${words(String(v.action))} · ${val(v.savedBy)} · ${plant(v.savedAt as string)}${v.reason ? ` · reason: ${v.reason}` : ''}`, { bold: true, fontSize: 8, margin: [0, 4, 0, 2] }));
      content.push(fields(dataRows(v.data as Row, names)));
      for (const g of c.signatures.filter((x) => x.versionId === v.id)) {
        content.push(t(`Signed: ${MEANING[String(g.meaning)] ?? g.meaning} · ${val(g.printedName)} · ${plant(g.signedAt as string)}`, { fontSize: 8, margin: [0, 2, 0, 0] }));
      }
    }
    content.push(heading('History (audit trail)'), historyTable(c.history, names));
    return sendPdf(reply, String(c.number), await render(s!.site_name, `CAPA ${c.number}`, req.user!.fullName, content));
  });
}
