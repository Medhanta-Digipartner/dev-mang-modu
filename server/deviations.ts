import { z } from 'zod';
import type { Sql, Tx } from './db.js';
import { contentHash } from './signatures.js';
import { audit } from './audit.js';
import { BATCH_PRODUCTS } from './readers/truebatch.js';
import { FMEA_SCALE } from './fmea.js';

// Plant time zone for dates (target dates, overdue); storage stays UTC (DV-16).
export const PLANT_TZ = 'Asia/Kolkata';
export const CLASSIFICATIONS = ['minor', 'major', 'critical'] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];
export type Step = 'classification' | 'approval' | 'investigation' | 'closure' | 'closed' | 'rejected' | 'cancelled';
// Steps after which a deviation is no longer worked on: closed, a rejected planned deviation, or cancelled by QA as
// not a deviation (D-67). Ended deviations are not open, never overdue and are not edited.
export const ENDED: readonly Step[] = ['closed', 'rejected', 'cancelled'];
export const ended = (step: string) => (ENDED as readonly string[]).includes(step);

// Required text with plain-words messages (never zod's raw "Too small: expected string ..."; 1.28.40).
const text = (label: string, max: number) =>
  z.string({ error: `${label}: required.` }).trim().min(1, `${label}: required.`).max(max, `${label}: too long (at most ${max} characters).`);
// Lower case without spaces, dashes, slashes or dots: "B-123/A" and "b123a" match (DV-11).
export const normaliseBatch = (b: string) => b.toLowerCase().replace(/[\s\-/._]+/g, '');

const productBatch = z.object({
  product: text('Product', 200),
  batch: text('Batch number', 80).refine((b) => normaliseBatch(b).length > 0, 'A batch number needs letters or digits.'),
});

// D-57: a batch of the report picked from a linked TrueBatch product names that product (`from`); without it the batch
// was typed by hand. Kept in the report's data and on its batch rows (batches.batch_typed).
// D-60: 'lims': the lot of an OOS picked from LIMS, pulled with the OOS (never typed; only with the report's OOS).
// D-66: 'ops': the batch of a CPV signal sent from Operations, pulled with the signal (only by the automatic filing).
// D-70: 'historian': the batch of a Historian deviation note, pulled with the note (only by the automatic filing).
export const BATCH_FROM = [...BATCH_PRODUCTS, 'lims', 'ops', 'historian'] as const;
const reportProduct = productBatch.extend({ from: z.enum(BATCH_FROM).optional() });
export const ownRows = (products: { product: string; batch: string; from?: string }[]) =>
  products.map((p) => ({ product: p.product, batch: p.batch, role: 'own' as const, typed: !p.from }));

// S12 (D-34): the reporter's initial impact assessment: three quick answers and a short note.
const answer = (what: string) => z.enum(['yes', 'no', 'unknown'], { error: () => `Initial impact: answer "${what}" (yes, no or not known).` });
export const initialImpactData = z.object({
  productQuality: answer('product quality affected?'),
  patientSafety: answer('patient safety at risk?'),
  otherBatches: answer('other batches possibly affected?'),
  notes: z.string().trim().min(1, 'Initial impact: write a short assessment.').max(3000),
}, { error: () => 'Give the initial impact assessment.' });

// DV-01: the report. "None" must be said explicitly. D-57: the batch is picked from the linked TrueBatch products (the
// product comes with it); one not in the list is typed by hand, and product and batch are then free text as before.
export const reportData = z
  .object({
    planned: z.boolean(),
    title: text('Title', 200),
    description: text('Description', 5000),
    // D-61: an OOS report's area is set by the server (the QC laboratory area); any other report chooses one.
    areaId: z.number().int().positive().optional(),
    equipment: z.string().trim().max(200).default(''),
    // DV-4: equipment picked from the list (master data or LEAD); typed only with this tick. The name comes with the pick.
    equipmentNotListed: z.boolean().default(false),
    equipmentName: z.string().trim().max(200).optional(),
    // DV-3: the room picked from core's master data (its code); the server sets areaId to the room's area on filing.
    room: z.string().trim().max(60).optional(),
    eventAt: z.string().datetime({ offset: true }),
    products: z.array(reportProduct).max(20),
    noBatch: z.boolean().default(false),
    immediateAction: text('Immediate action', 5000),
    // S12: when the immediate action was taken (optional; never in the future).
    actionTakenAt: z.string().datetime({ offset: true }).nullable().default(null),
    initialImpact: initialImpactData,
    // DV-01 / 211.100(b): a planned deviation is justified before it happens.
    plannedReason: z.string().trim().max(5000).default(''),
    // D-60: the LIMS OOS whose phase II this deviation investigates. Only its id is taken from the form: the server reads
    // the OOS from LIMS on filing and keeps it here as read (number, product or material, lot, test, result, limit,
    // phase I outcome); a correction keeps the OOS of the first version.
    // DV-1 (4 Dec 2026): QLIMS ids are not all RFC 4122 UUIDs (version digit 0), so the id is any non-empty text; it is
    // checked by reading it from QLIMS's oos_v1 (pickOos), never by its shape.
    oos: z.object({ id: z.string({ error: 'Pick the OOS from the list.' }).trim().min(1, 'Pick the OOS from the list.').max(100, 'Pick the OOS from the list.') }).passthrough().optional(),
  })
  .superRefine((d, ctx) => {
    if (!d.oos && !d.areaId && !d.room) ctx.addIssue({ code: 'custom', path: ['areaId'], message: 'Choose an area from the list.' });
    // D-60: an OOS brings its lot (read from LIMS on filing).
    if (d.products.length === 0 && !d.noBatch && !d.oos) ctx.addIssue({ code: 'custom', path: ['products'], message: 'Give the product and batch, or tick "no product or batch concerned".' });
    if (d.products.length > 0 && d.noBatch) ctx.addIssue({ code: 'custom', path: ['noBatch'], message: 'Either list products and batches or tick "none", not both.' });
    if (d.oos && d.planned) ctx.addIssue({ code: 'custom', path: ['planned'], message: 'An OOS phase II investigation is an unplanned deviation.' });
    if (!d.oos && d.products.some((p) => p.from === 'lims')) ctx.addIssue({ code: 'custom', path: ['products'], message: 'A lot from QLIMS comes only with its OOS: pick the OOS.' });
    if (d.planned && !d.plannedReason) ctx.addIssue({ code: 'custom', path: ['plannedReason'], message: 'Give the reason for the planned deviation.' });
    // DV-13: the event cannot be in the future (2 minutes allowed for clock differences).
    if (new Date(d.eventAt).getTime() > Date.now() + 120_000) ctx.addIssue({ code: 'custom', path: ['eventAt'], message: 'When it happened cannot be in the future.' });
    if (d.actionTakenAt && new Date(d.actionTakenAt).getTime() > Date.now() + 120_000) ctx.addIssue({ code: 'custom', path: ['actionTakenAt'], message: 'When the action was taken cannot be in the future.' });
  });
export type ReportData = z.infer<typeof reportData>;

// DV-03, DV-20: QA's classification, including the independent check of product and batch.
export const classificationData = z.object({
  classification: z.enum(CLASSIFICATIONS),
  typeId: z.number().int().positive(),
  impact: text('Impact assessment', 5000),
  investigatorId: z.number().int().positive(),
  // D-58: the tick is needed only when a batch of the report was typed by hand (batchCheckOf); see checkClassification.
  productBatchChecked: z.boolean().default(false),
});
export type ClassificationData = z.infer<typeof classificationData>;

// D-58: how product and batch were checked. 'picked': every batch of the report was picked from, or pulled by, a
// TrueBatch product (D-57), so it was checked there and QA does not tick; 'qa': a batch was typed by hand (or saved
// before D-57), so QA ticks that it checked it against the batch record; 'none': no product or batch concerned.
export type BatchCheck = 'picked' | 'qa' | 'none';
export async function batchCheckOf(tx: Tx | Sql, deviationId: number): Promise<BatchCheck> {
  const [r] = await tx<{ n: number; typed: number }[]>`
    select count(*)::int as n, count(*) filter (where b.batch_typed is not false)::int as typed
    from batches b join latest_sections s on s.id = b.section_id and s.kind = 'report'
    where b.deviation_id = ${deviationId} and b.role = 'own'`;
  return !r!.n ? 'none' : r!.typed ? 'qa' : 'picked';
}
/** D-58: the classification as stored (how product and batch were checked), or the problem when QA must tick and did not. */
export async function checkClassification(tx: Tx | Sql, deviationId: number, c: ClassificationData) {
  const batchCheck = await batchCheckOf(tx, deviationId);
  if (batchCheck === 'qa' && !c.productBatchChecked) return { problem: 'Confirm that product and batch were checked.' } as const;
  return { data: { ...c, productBatchChecked: batchCheck === 'qa', batchCheck } } as const;
}

// typed: the report's own batch typed by hand (true) or picked from a linked product (false), D-57; null otherwise.
export async function writeBatches(tx: Tx, deviationId: number, sectionId: number, rows: { product: string; batch: string; role: 'own' | 'other'; outcome?: string | null; typed?: boolean | null }[]) {
  for (const r of rows) {
    await tx`insert into batches (section_id, deviation_id, role, product, batch, batch_norm, outcome, batch_typed)
      values (${sectionId}, ${deviationId}, ${r.role}, ${r.product}, ${r.batch}, ${normaliseBatch(r.batch)}, ${r.outcome ?? null}, ${r.typed ?? null})`;
  }
}

// Adds a section version (DV-14). The first version needs no reason; later ones do (checked by the DB too).
export async function addSection(tx: Tx, deviationId: number, kind: string, data: unknown, userId: number, reason: string | null = null) {
  const [prev] = await tx<{ id: number; version: number }[]>`
    select id::int, version from latest_sections where deviation_id = ${deviationId} and kind = ${kind}`;
  const [row] = await tx<{ id: number; version: number }[]>`
    insert into sections (deviation_id, kind, version, data, saved_by, reason, supersedes)
    values (${deviationId}, ${kind}, ${(prev?.version ?? 0) + 1}, ${tx.json(data as never)}, ${userId}, ${reason}, ${prev?.id ?? null})
    returning id::int, version`;
  return row!;
}

/**
 * Files a report (DV-01): the next number of the year, the report section, its batches, the audit row. Null when the
 * area is not an active area. sourceRef: the record of a linked system an automatic report was filed for (D-50).
 */
export async function fileDeviation(tx: Tx, d: ReportData, reporterId: number, sourceRef: string | null = null): Promise<{ id: number; number: string } | null> {
  const [area] = await tx`select 1 from areas where id = ${d.areaId ?? 0} and active`;
  if (!area) return null;
  // Numbers are sequential per year and never reused (the lock serialises numbering).
  await tx`select pg_advisory_xact_lock(hashtext('deviation_number'))`;
  const [y] = await tx<{ year: number }[]>`select extract(year from now() at time zone ${PLANT_TZ})::int as year`;
  const year = y!.year;
  const [s] = await tx<{ seq: number }[]>`select coalesce(max(seq), 0)::int + 1 as seq from deviations where year = ${year}`;
  const seq = s!.seq;
  const number = `DEV-${year}-${String(seq).padStart(4, '0')}`;
  const [dev] = await tx<{ id: number }[]>`
    insert into deviations (year, seq, number, planned, reporter_id, source_ref) values (${year}, ${seq}, ${number}, ${d.planned}, ${reporterId}, ${sourceRef})
    returning id::int`;
  const section = await addSection(tx, dev!.id, 'report', d, reporterId);
  await writeBatches(tx, dev!.id, section.id, ownRows(d.products));
  await audit(tx, { actorId: reporterId, action: 'deviation.reported', objectType: 'deviation', objectId: dev!.id,
    new: { number, ...d, ...(sourceRef ? { sourceRef } : {}) } });
  return { id: dev!.id, number };
}

// Target closure date from the report date (plant time) and the classification (D-10).
export async function targetDate(tx: Tx | Sql, deviationId: number, classification: Classification): Promise<string> {
  const [s] = await tx<{ minor: number; major: number; critical: number }[]>`
    select target_days_minor as minor, target_days_major as major, target_days_critical as critical from settings`;
  const [r] = await tx<{ d: string }[]>`
    select to_char((reported_at at time zone ${PLANT_TZ})::date + ${s![classification]}::int, 'YYYY-MM-DD') as d
    from deviations where id = ${deviationId}`;
  return r!.d;
}

// SQL fragment: overdue = past the target date in plant time and still open.
export const overdueSql = (sql: Sql) =>
  sql`(d.target_date is not null and d.target_date < (now() at time zone ${PLANT_TZ})::date and d.step not in ('closed', 'rejected', 'cancelled'))`;

// Fishbone (Ishikawa) categories: possible causes considered per category (owner decision D-26). Optional;
// older investigations without it read as empty. Saved and signed with the investigation.
export const FISHBONE = [
  ['man', 'People'], ['machine', 'Machine / equipment'], ['method', 'Method'],
  ['material', 'Material'], ['measurement', 'Measurement'], ['environment', 'Environment'],
] as const;
const cause = z.string().trim().max(2000).default('');
export const fishboneData = z.object({ man: cause, machine: cause, method: cause, material: cause, measurement: cause, environment: cause });

// S13 (D-33, D-35): investigation tools, required on every deviation (owner's house method).
// Every text field names itself in its message, so the investigator sees exactly what is missing.
const req = (label: string, max = 2000) =>
  z.string({ error: `${label}: required.` }).trim().min(1, `${label}: required.`).max(max, `${label}: too long.`);
export const ROOT_CAUSE_CATEGORIES = ['system', 'process', 'human', 'equipment', 'material', 'environment'] as const;
export const IS_IS_NOT = [['what', 'What'], ['where', 'Where'], ['when', 'When'], ['who', 'Who'], ['extent', 'Extent']] as const;
const isRow = (q: string) => z.object({ is: req(`Is / Is Not, ${q}: is`, 1000), isNot: req(`Is / Is Not, ${q}: is not`, 1000), tells: req(`Is / Is Not, ${q}: what it tells`, 1000) },
  { error: (i) => (i.input === undefined ? `Is / Is Not, ${q}: required.` : undefined) });
export const isIsNotData = z.object({ what: isRow('what'), where: isRow('where'), when: isRow('when'), who: isRow('who'), extent: isRow('extent') },
  { error: (i) => (i.input === undefined ? 'Is / Is Not: required.' : undefined) });
const mCheck = (m: string) => z.object({
  checked: req(`6M, ${m}: what was checked`),
  evidence: req(`6M, ${m}: evidence`),
  verdict: z.enum(['ruled_in', 'ruled_out'], { error: () => `6M, ${m}: ruled in or ruled out?` }),
}, { error: (i) => (i.input === undefined ? `6M, ${m}: required.` : undefined) });
export const sixMData = z.object({
  man: mCheck('People'), machine: mCheck('Machine / equipment'), method: mCheck('Method'),
  material: mCheck('Material'), measurement: mCheck('Measurement'), environment: mCheck('Environment'),
}, { error: (i) => (i.input === undefined ? '6M fishbone: required.' : undefined) }).refine((m) => Object.values(m).some((x) => x.verdict === 'ruled_in'),
  { message: '6M: at least one M must be ruled in (the root cause sits there).' });
export const fiveWhysData = z.object({
  problem: req('5 Whys: problem statement', 1000),
  whys: z.array(z.object({ answer: z.string().trim().max(1000), evidence: z.string().trim().max(1000) }))
    .min(3, '5 Whys: at least 3 whys, each with evidence.').max(7, '5 Whys: at most 7 whys.'),
}, { error: (i) => (i.input === undefined ? '5 Whys: required.' : undefined) }).superRefine((w, ctx) => w.whys.forEach((x, i) => {
  // Each missing piece names its why, as on the screen.
  if (!x.answer) ctx.addIssue({ code: 'custom', path: ['whys', i, 'answer'], message: `5 Whys, why ${i + 1}: answer required.` });
  if (!x.evidence) ctx.addIssue({ code: 'custom', path: ['whys', i, 'evidence'], message: `5 Whys, why ${i + 1}: evidence required.` });
}));

// S14 (D-36): barrier analysis, FMEA (every deviation); KT checklist (lab / OOS types); fault tree (critical).
const yn = (label: string) => z.enum(['yes', 'no'], { error: () => `${label}: answer yes or no.` });
const verdictOf = (label: string) => z.enum(['ruled_in', 'ruled_out'], { error: () => `${label}: ruled in or ruled out?` });
export const barriersData = z.array(z.object({
  barrier: req('Barrier analysis: barrier', 500),
  worked: z.enum(['yes', 'no', 'not_present'], { error: () => 'Barrier analysis: did the barrier work (yes, no, not present)?' }),
  whyFailed: z.string().trim().max(1000).default(''),
}).refine((b) => b.worked === 'yes' || b.whyFailed.length > 0, { message: 'Barrier analysis: say why each failed or missing barrier did not stop it.' }),
{ error: (i) => (i.input === undefined ? 'Barrier analysis: required.' : undefined) }).min(1, 'Barrier analysis: list at least one barrier that should have prevented it.').max(20);
// D-64: severity, occurrence and detection are picked from the QMS 1-5 word scales (server/fmea.ts); score S x O x D.
const score = (label: string) => z.number({ error: `FMEA: ${label} (1 to 5).` })
  .int(`FMEA: ${label} (1 to 5).`).min(1, `FMEA: ${label} (1 to 5).`).max(FMEA_SCALE, `FMEA: ${label} (1 to 5).`);
export const fmeaData = z.object({
  scale: z.literal(FMEA_SCALE, { error: () => 'FMEA: pick severity, occurrence and detection again on the 1 to 5 scale.' }),
  severity: score('severity'), occurrence: score('occurrence'), detection: score('detection'),
  patientRisk: req('FMEA: risk to the patient if the CAPA is not done', 2000),
}, { error: (i) => (i.input === undefined ? 'FMEA: required.' : undefined) });
export const KT_CHECKS = [['solutionPrep', 'Solution preparation'], ['dilution', 'Dilution'], ['instrument', 'Instrument'], ['column', 'Column'],
  ['calculation', 'Calculation'], ['glassware', 'Glassware'], ['labelling', 'Labelling']] as const;
export const ktData = z.object({
  analystInterview: req('KT 1A: analyst interview'),
  checklist: z.object(Object.fromEntries(KT_CHECKS.map(([k, l]) => [k, z.enum(['ok', 'error', 'na'], { error: () => `KT 1A checklist: ${l} (OK, error or not applicable).` })])) as unknown as Record<(typeof KT_CHECKS)[number][0], z.ZodEnum<{ ok: 'ok'; error: 'error'; na: 'na' }>>,
    { error: (i) => (i.input === undefined ? 'KT 1A: checklist required.' : undefined) }),
  sameSampleReproduces: yn('KT: can the OOS be reproduced with the same sample'),
  freshPrepReproduces: yn('KT: with a fresh sample preparation'),
  instrumentMalfunctionLogged: yn('KT: any instrument malfunction log'),
  secondAnalystSame: yn('KT: does a second analyst get the same result'),
  hypothesisTesting: req('KT 1A: hypothesis testing (re-injection, fresh preparation)'),
  assignableLabCause: yn('KT 1A: assignable lab cause found with proof'),
  phase1b: z.object({ manufacturingReview: z.string().trim().max(3000).default(''), retestPlan: z.string().trim().max(3000).default('') }).prefault({}),
}, { error: (i) => (i.input === undefined ? 'KT: required for a lab / OOS deviation.' : undefined) }).superRefine((k, ctx) => {
  if (k.assignableLabCause === 'no' && (!k.phase1b.manufacturingReview || !k.phase1b.retestPlan)) {
    ctx.addIssue({ code: 'custom', path: ['phase1b'], message: 'KT 1B: no lab cause was found, so write the manufacturing review and the retest plan.' });
  }
});
export const faultTreeData = z.object({
  topEvent: req('Fault tree: top event', 500),
  topGate: z.enum(['OR', 'AND']).default('OR'),
  branches: z.array(z.object({
    id: z.string().min(1).max(20), parent: z.string().max(20).nullable(), gate: z.enum(['OR', 'AND']).default('OR'),
    text: req('Fault tree: branch', 500), evidence: req('Fault tree: evidence for each branch', 1000), verdict: verdictOf('Fault tree: each branch'),
  })).min(2, 'Fault tree: at least 2 branches, each tested with evidence.').max(40),
}, { error: (i) => (i.input === undefined ? 'Fault tree: required for a critical deviation.' : undefined) }).superRefine((t, ctx) => {
  const ids = new Set(t.branches.map((b) => b.id));
  const parent = new Map(t.branches.map((b) => [b.id, b.parent]));
  // Every branch must lead up to the top event (no missing parents, no loops).
  const reachesTop = (id: string) => { let cur: string | null | undefined = id; for (let i = 0; i <= t.branches.length; i++) { cur = parent.get(cur!); if (cur === null) return true; if (cur === undefined) return false; } return false; };
  if (ids.size !== t.branches.length || t.branches.some((b) => !reachesTop(b.id))) {
    ctx.addIssue({ code: 'custom', message: 'Fault tree: each branch hangs from the top event or another branch.' });
  }
});
// Which context-dependent tools a deviation needs (D-33): KT for lab / OOS types, the fault tree when critical.
// DV-11 (4 Dec 2026, minimum compliance): a minor deviation needs only the root cause, the 5 whys, the other batches and
// the conclusion; Is / Is Not, the 6M fishbone, the barrier analysis and the FMEA are needed for major and critical ones.
// DV-07 (P-19): every investigation is signed with a conclusion, minor ones too.
// Returns the problems and the data to store: a tool that applies is stored as checked (trimmed, known fields
// only); a tool that does not apply is kept only if it is valid (e.g. from before a reclassification), else dropped.
export const CONCLUSION_REQUIRED = 'Conclusion: required. Write what the investigation concluded before signing.';
export type ToolContext = { labOos: boolean; critical: boolean; minor?: boolean };
type ToolKeys = { kt?: unknown; faultTree?: unknown; isIsNot?: unknown; sixM?: unknown; barriers?: unknown; fmea?: unknown; conclusion?: unknown };
export function applyContext<T extends ToolKeys>(d: T, ctx: ToolContext): { problems: string[]; data: T } {
  const problems: string[] = [];
  const data = { ...d };
  const full = !ctx.minor;
  for (const [key, schema, needed] of [
    ['isIsNot', isIsNotData, full], ['sixM', sixMData, full], ['barriers', barriersData, full], ['fmea', fmeaData, full],
    ['kt', ktData, ctx.labOos], ['faultTree', faultTreeData, ctx.critical],
  ] as const) {
    const r = (schema as z.ZodTypeAny).safeParse(d[key]);
    if (r.success) data[key] = r.data;
    else if (needed) problems.push(...r.error.issues.map((i) => i.message));
    else delete data[key];
  }
  if (!String(d.conclusion ?? '').trim()) problems.push(CONCLUSION_REQUIRED);
  return { problems, data };
}
export const contextProblems = (d: ToolKeys, ctx: ToolContext) => applyContext(d, ctx).problems;
export async function investigationContext(tx: Tx | Sql, deviationId: number): Promise<ToolContext & { minor: boolean }> {
  const [r] = await tx<{ lab_oos: boolean | null; classification: string | null }[]>`
    select t.lab_oos, d.classification from deviations d
    left join latest_sections c on c.deviation_id = d.id and c.kind = 'classification'
    left join deviation_types t on t.id::text = c.data->>'typeId'
    where d.id = ${deviationId}`;
  return { labOos: !!r?.lab_oos, critical: r?.classification === 'critical', minor: r?.classification === 'minor' };
}

// DV-04 to DV-07: the investigation, signed by the investigator.
export const investigationData = z
  .strictObject({
    // DV-11: checked by applyContext (needed for major and critical deviations).
    isIsNot: z.unknown().optional(),
    sixM: z.unknown().optional(),
    fiveWhys: fiveWhysData,
    rootCauseCategory: z.enum(ROOT_CAUSE_CATEGORIES, { error: () => 'Choose the root-cause category.' }),
    barriers: z.unknown().optional(),
    fmea: z.unknown().optional(),
    // Checked against the deviation by contextProblems (lab / OOS type, critical).
    kt: z.unknown().optional(),
    faultTree: z.unknown().optional(),
    // S7 fishbone text of investigations signed before S13; new investigations use sixM.
    fishbone: fishboneData.optional(),
    rootCause: text('Root cause', 5000),
    // DV-04 / SchM 1.5(s): the true root cause could not be confirmed; the most likely one is stated.
    mostLikely: z.boolean().default(false),
    humanError: z.boolean().default(false),
    humanErrorJustification: z.string().trim().max(5000).default(''),
    // DV-06 / 211.192: other batches and products checked, or why none could be associated.
    otherBatches: z.array(productBatch.extend({ outcome: z.enum(['affected', 'not_affected']) })).max(50),
    noOtherReason: z.string().trim().max(2000).default(''),
    // DV-07: required for every deviation (applyContext).
    conclusion: z.string().trim().max(5000).default(''),
  })
  .superRefine((d, ctx) => {
    if (d.humanError && !d.humanErrorJustification) ctx.addIssue({ code: 'custom', path: ['humanErrorJustification'], message: 'Explain why human error is the cause and how process, procedure or system causes were ruled out.' });
    if (d.otherBatches.length === 0 && !d.noOtherReason) ctx.addIssue({ code: 'custom', path: ['otherBatches'], message: 'List the other batches or products checked, or say why none could be affected.' });
  });
// A draft is the form as it stands: any shape, kept small. It is never signed and never counts for the step.
// The known parts must have their shape (objects, lists, text), so a draft can always be shown and printed.
const loose = z.record(z.string(), z.unknown());
export const investigationDraft = z.object({
  isIsNot: z.record(z.string(), z.object({ is: z.string(), isNot: z.string(), tells: z.string() }).partial()).optional(),
  sixM: z.record(z.string(), z.object({ checked: z.string(), evidence: z.string(), verdict: z.string() }).partial()).optional(),
  fiveWhys: z.object({ problem: z.string(), whys: z.array(z.object({ answer: z.string(), evidence: z.string() }).partial()) }).partial().optional(),
  otherBatches: z.array(z.object({ product: z.string(), batch: z.string(), outcome: z.string() }).partial()).optional(),
  rootCause: z.string().optional(), rootCauseCategory: z.string().optional(), conclusion: z.string().optional(),
  noOtherReason: z.string().optional(), humanErrorJustification: z.string().optional(),
  mostLikely: z.boolean().optional(), humanError: z.boolean().optional(),
  fishbone: loose.optional(), barriers: z.array(loose).optional(), fmea: loose.optional(), kt: loose.optional(), faultTree: loose.optional(),
}).strict().refine((d) => JSON.stringify(d).length <= 200_000, 'The draft is too large.');
export type InvestigationData = z.infer<typeof investigationData>;

export const latestId = async (tx: Tx | Sql, id: number, kind: string) =>
  (await tx<{ id: number }[]>`select id::int from latest_sections where deviation_id = ${id} and kind = ${kind}`)[0]?.id;
export const isSigned = async (tx: Tx | Sql, sectionId: number | undefined, meaning: string) =>
  sectionId !== undefined && (await tx`select 1 from signatures where object_type = 'section' and object_id = ${sectionId} and meaning = ${meaning}`).length > 0;

// The planned-deviation approval covers the report and the classification (S2). It stays valid only while
// both are unchanged: the stored hash must match the hash of the current versions (DV-14, DV-16).
async function approvalValid(tx: Tx, id: number): Promise<boolean> {
  const rows = await tx<{ id: number; kind: string; data: unknown }[]>`
    select id::int, kind, data from latest_sections where deviation_id = ${id} and kind in ('report', 'classification')`;
  const report = rows.find((r) => r.kind === 'report');
  const classification = rows.find((r) => r.kind === 'classification');
  if (!classification) return false;
  const [s] = await tx<{ content_hash: string }[]>`
    select content_hash from signatures where object_type = 'section' and object_id = ${classification.id} and meaning = 'approved'`;
  return s?.content_hash === contentHash('section', classification.id, { report: report?.data, classification: classification.data });
}

// The step a deviation is in after its sections changed (DV-14: a correction supersedes earlier signatures).
export async function recomputeStep(tx: Tx, d: { id: number; planned: boolean; step: Step }): Promise<Step> {
  if (ended(d.step)) return d.step;
  const classification = await latestId(tx, d.id, 'classification');
  if (!classification) return 'classification';
  if (d.planned && !(await approvalValid(tx, d.id))) return 'approval';
  const investigation = await latestId(tx, d.id, 'investigation');
  if (!(await isSigned(tx, investigation, 'investigation_complete'))) return 'investigation';
  return 'closure';
}


// People who can investigate or own a CAPA: active people in the id map. Their permission is checked when they act;
// the write-time check against core's employee view comes with the platform links (slice 4).
