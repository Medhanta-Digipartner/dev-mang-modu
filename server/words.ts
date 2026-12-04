// One way of writing dates, times and history lines on screens and PDFs (suite display rules, 20 Nov 2026).
// Pure code: the web pages import this file too, so the screen and the PDF say the same thing.

import { PRODUCT_NAME } from './readers/products.js';

const PLANT_TZ = 'Asia/Kolkata';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const parts = (d: Date) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: PLANT_TZ, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { day: Number(p.day), month: MONTHS[Number(p.month) - 1]!, year: p.year!, time: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` };
};

const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// One instant in plant time, 24-hour, to the minute, the suite's one standard (display round 1201) on screens and PDFs
// alike: "20 Nov 2026, 21:21 IST", always with the year. `full` and `now` are kept for older callers and no longer
// change anything.
export function plantDateTime(d: Date | string | null | undefined, _full = true, _now?: Date): string {
  if (d === null || d === undefined || d === '') return '—';
  if (typeof d === 'string' && DAY_ONLY.test(d)) return plantDay(d);
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return String(d);
  const p = parts(x);
  return `${p.day} ${p.month} ${p.year}, ${p.time} IST`;
}

// "20 Nov 2026". A plain YYYY-MM-DD is that plant day; a timestamp is shown as its plant day.
export function plantDay(d: Date | string | null | undefined): string {
  if (d === null || d === undefined || d === '') return '—';
  if (typeof d === 'string' && DAY_ONLY.test(d)) {
    const [y, m, day] = d.split('-').map(Number) as [number, number, number];
    return `${day} ${MONTHS[m - 1]} ${y}`;
  }
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return String(d);
  const p = parts(x);
  return `${p.day} ${p.month} ${p.year}`;
}

export const STEP_WORDS: Record<string, string> = {
  classification: 'Awaiting classification', approval: 'Awaiting approval', investigation: 'Investigation',
  closure: 'Awaiting closure', closed: 'Closed', rejected: 'Rejected', cancelled: 'Cancelled by QA: not a deviation',
  open: 'Open', done: 'Done, awaiting QA', check: 'Effectiveness check due',
};

export const MEANING_WORDS: Record<string, string> = {
  approved: 'Approved', rejected: 'Rejected', investigation_complete: 'Investigation complete', verified: 'Verified',
  closed: 'Closed', reopened: 'Reopened', cancelled: 'Cancelled: not a deviation', classified: 'Classified',
};

const ACTION_WORDS: Record<string, string> = {
  login: 'Signed in',
  logout: 'Signed out',
  'login.failed': 'Failed sign-in',
  'password.changed': 'Password changed',
  'password.change_failed': 'Password change refused',
  'user.created': 'User created',
  'user.updated': 'User changed',
  'user.locked': 'Account locked (too many wrong passwords)',
  'user.password_reset': 'Temporary password issued',
  'alert.acknowledged': 'Security alert acknowledged',
  'ai.suggested': 'Assistant suggestion asked',
  'area.created': 'Area added',
  'attachment.added': 'Attachment added',
  'attachment.withdrawn': 'Attachment withdrawn',
  'capa.raised': 'CAPA raised',
  'capa.corrected': 'CAPA corrected',
  'capa.done': 'CAPA done',
  'capa.verified': 'CAPA verified',
  'capa.checked': 'Effectiveness checked',
  'capa.due_changed': 'Due date changed',
  'data.fetched': 'Data fetched',
  'deviation.reported': 'Reported',
  'deviation.classified': 'Classified',
  'deviation.investigated': 'Investigation saved',
  'deviation.closed': 'Closed',
  'deviation.reopened': 'Reopened',
  'deviation.cancelled': 'Cancelled by QA: not a deviation',
  'deviation.capa_raised': 'CAPA raised',
  'deviation.target_date_changed': 'Target date changed',
  'deviation_type.created': 'Deviation type added',
  'deviation_type.lab_changed': 'Deviation type changed',
  'investigation.draft_saved': 'Investigation draft saved',
  'settings.updated': 'Settings changed',
  'signature.failed': 'Signature refused',
};

const sentence = (s: string) => {
  const w = s.replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2').replaceAll(/[._]+/g, ' ').trim().toLowerCase();
  return w.replace(/ id$/, '').replace(/^\w/, (c) => c.toUpperCase());
};

// A history action in words: "signed.cancelled" -> "Signed: Cancelled: not a deviation".
export function actionWords(a: string): string {
  if (ACTION_WORDS[a]) return ACTION_WORDS[a];
  if (a.startsWith('signed.')) {
    const m = a.slice('signed.'.length);
    return `Signed: ${MEANING_WORDS[m] ?? sentence(m)}`;
  }
  return sentence(a);
}

const KEY_WORDS: Record<string, string> = {
  step: 'Status', targetDate: 'Target date', dueDate: 'Due date', checkDue: 'Check due', labOos: 'OOS type',
  sha256: 'SHA-256', contentHash: 'Content hash', signatureId: 'Signature', attachmentId: 'Attachment', fetchId: 'Fetch',
  capas: 'CAPAs', capa: 'CAPA', noCapaReason: 'Reason for no CAPA', weakCapaJustification: 'Why a weak CAPA is enough', sixM: '6M', typeId: 'Type', investigatorId: 'Investigator', ownerId: 'Owner', fiveWhys: '5 whys', isIsNot: 'Is / is not', fishbone: 'Fishbone', fmea: 'FMEA', kt: 'Kepner-Tregoe', stepBefore: 'Status before', noBatch: 'No batch involved', notADeviation: 'Not a deviation', initialImpact: 'Initial impact', finalImpact: 'Final impact', eventAt: 'Event time', actionTakenAt: 'Action taken at', areaId: 'Area',
  qmsCapas: 'CAPAs in ASSURE', batchCheck: 'Batch check', rootCauseCategory: 'Root-cause category', productBatchChecked: 'QA product/batch check',
  from: 'Picked from', equipmentNotListed: 'Equipment not in the list', equipmentName: 'Equipment name', room: 'Room', otherBatches: 'Other batches',
};

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

// DV-6, DV-9 (4 Dec 2026): stored codes in plain words, one wording on screens, PDFs and the audit trail.
export const CLASS_WORDS: Record<string, string> = { minor: 'Minor', major: 'Major', critical: 'Critical' };
export const NOT_CLASSIFIED = 'Not classified';
export const BATCH_CHECK_WORDS: Record<string, string> = {
  qa: 'checked by QA against the batch record (typed by hand)',
  picked: 'picked, not typed (checked automatically)',
  none: 'no product or batch concerned',
};
/** Where a batch came from (D-57, D-60, D-66), in words. */
export const fromWords = (from: string) => (PRODUCT_NAME as Record<string, string>)[from] ?? ({ lims: 'QLIMS', ops: 'Operations', historian: 'Historian' } as Record<string, string>)[from] ?? from;
/**
 * R7-14: the "picked" batch check in words, by where the report's batches came from (its products' `from`): a TrueBatch
 * product = "the batch record", an OOS lot = "the QLIMS/MMS lot", Operations = "Operations". Unknown: the batch record.
 */
export const pickedWords = (froms: unknown[]) => {
  const where = [...new Set(froms.map((f) => (f === 'lims' ? 'the QLIMS/MMS lot' : f === 'ops' ? 'Operations' : f === 'historian' ? 'the Historian' : 'the batch record')))];
  return `picked from ${where.length ? where.join(' and ') : 'the batch record'} (checked automatically)`;
};
/** The `from` of each product row of a report's data. */
export const reportFroms = (report: unknown) =>
  (Array.isArray((report as { products?: unknown } | undefined)?.products) ? (report as { products: { from?: unknown }[] }).products : [])
    .map((p) => p?.from).filter(Boolean);
const VALUE_WORDS: Record<string, Record<string, string>> = {
  verdict: { ruled_in: 'ruled in', ruled_out: 'ruled out' },
  worked: { yes: 'worked', no: 'did not work', not_present: 'not present' },
  outcome: { affected: 'affected', not_affected: 'not affected' },
  batchCheck: BATCH_CHECK_WORDS,
  classification: CLASS_WORDS,
  productQuality: { unknown: 'not known' }, patientSafety: { unknown: 'not known' }, otherBatches: { unknown: 'not known' },
};
/** A sentence with exactly one full stop at its end (no "..", DV-6). Empty: a dash. */
export const stop = (s: string) => {
  const t = String(s ?? '').trim();
  if (!t) return '—';
  return /[.!?]$/.test(t) ? t.replace(/\.{2,}$/, '.') : `${t}.`;
};
// A batch row of a report or an investigation: "TB260034 of FG-LMT50 (picked from TrueBatch Tablets)".
const batchWords = (b: Record<string, unknown>) => {
  const from = b.from ? ` (picked from ${fromWords(String(b.from))})` : '';
  const outcome = b.outcome ? `: ${VALUE_WORDS.outcome![String(b.outcome)] ?? String(b.outcome)}` : '';
  return `${String(b.batch ?? '—')} of ${String(b.product ?? '—')}${from}${outcome}`;
};

function scalar(key: string, v: unknown, full: boolean): string {
  if (v === null || v === undefined || v === '') return '—';
  // A-5: "QA product/batch check: not done", not "...checked by QA: no".
  if (typeof v === 'boolean') return key === 'productBatchChecked' ? (v ? 'done' : 'not done') : v ? 'yes' : 'no';
  if (typeof v === 'number') return /id$/i.test(key) ? String(v) : v.toLocaleString('en-IN');
  const s = String(v);
  if (key === 'step') return STEP_WORDS[s] ?? sentence(s);
  if (VALUE_WORDS[key]?.[s]) return VALUE_WORDS[key]![s]!;
  if (key === 'from') return fromWords(s);
  if (key === 'rootCauseCategory') return s.replace(/^\w/, (c) => c.toUpperCase());
  if (ISO_TIME.test(s)) return plantDateTime(s, full);
  if (DAY_ONLY.test(s)) return plantDay(s);
  return s;
}

// An old or new value in a history line, in words: {"step":"classification"} -> "Status: Awaiting classification".
// `full` is kept for older callers: times always carry the year now (display round 1201).
export function valueWords(v: unknown, key = '', full = true): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) {
    if (!v.length) return '—';
    if (['products', 'otherBatches'].includes(key) && v.every((x) => x && typeof x === 'object' && 'batch' in x)) return v.map((x) => batchWords(x as Record<string, unknown>)).join('; ');
    return v.map((x) => valueWords(x, key, full)).join('; ');
  }
  if (typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>)
      .filter(([k, x]) => x !== undefined && !(k === 'equipmentNotListed' && x === false))
      .map(([k, x]) => {
        // A part ending in a full stop is not followed by "; " after the stop (DV-6: "notes.; Other" read badly).
        const inner = typeof x === 'object' && x !== null ? `(${valueWords(x, k, full) || '—'})` : scalar(k, x, full).replace(/(?<!\.)\.$/, '');
        return `${KEY_WORDS[k] ?? sentence(k)}: ${inner}`;
      })
      .join('; ');
  }
  return scalar(key, v, full);
}

// What an OOS was taken from, in words (display backlog 19 Nov 2026). LIMS migration 0031 adds batch_number, point_code
// and room_code to oos_v1 for an environmental-monitoring OOS: "point RM207-CP1, room RM-207, taken during batch TI260016".
// A product or material OOS: "FG-EX-10 Example tablets, lot EX26001". An EM OOS read before those columns (item kind ROOM
// ...) calls its lot_number the sampling point.
export interface OosWhere { itemKind?: string; itemCode?: string; itemName?: string; lot?: string; point?: string; room?: string; batch?: string }
const isProductKind = (k: string | undefined) => ['', 'product', 'material'].includes(String(k ?? '').trim().toLowerCase());
export const isEmOos = (o: OosWhere) => !!(o.point || o.room) || !isProductKind(o.itemKind);
export function oosWhere(o: OosWhere): string {
  if (!isEmOos(o)) return `${[o.itemCode, o.itemName].filter(Boolean).join(' ')}, lot ${o.lot ?? ''}`;
  const point = o.point || o.lot;
  const room = o.room || (String(o.itemKind ?? '').toLowerCase() === 'room' ? o.itemCode : '');
  return [point ? `point ${point}` : '', room ? `room ${room}` : '', o.batch ? `taken during batch ${o.batch}` : ''].filter(Boolean).join(', ')
    || [o.itemCode, o.itemName].filter(Boolean).join(' ');
}
// The area of an EM OOS: its room ("RM-207 Aseptic filling room (vials)" when LIMS names the room), not the QC laboratory.
export function oosRoomArea(o: OosWhere): string | null {
  if (!isEmOos(o)) return null;
  const room = o.room || (String(o.itemKind ?? '').toLowerCase() === 'room' ? o.itemCode : '');
  if (!room) return null;
  const name = String(o.itemKind ?? '').toLowerCase() === 'room' && o.itemCode === room ? o.itemName : '';
  return `${room}${name ? ` ${name}` : ''}`.slice(0, 200);
}
// "Assay of FG-EX-10 Example tablets, lot EX26001" / "Contact plate, grade B (CFU/plate), point RM207-CP1, room RM-207, ...".
export const oosWhat = (o: OosWhere & { test?: string }) => `${o.test ?? ''}${isEmOos(o) ? ',' : ' of'} ${oosWhere(o)}`;

// A title stored at the 200-character limit was cut when it was filed (no data rewrite): shown with "…", the full stored
// text on hover where the screen has one.
export const TITLE_LIMIT = 200;
export const titleText = (t: unknown): string => {
  const s = String(t ?? '');
  return s.length >= TITLE_LIMIT ? `${s.trimEnd()}…` : s;
};
