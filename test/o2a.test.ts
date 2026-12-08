import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../server/app.js';
import { TEST_PROOF_KEY, call, fakePeople, fakeSignOn, freshDb, login, seedUser, sig, type TestApp } from './helpers.js';
import { TOOLS } from './fixtures.js';
import { NOT_CLASSIFIED, stop, valueWords } from '../server/words.js';

// Other products part 2 (4 Dec 2026), DIVE findings DV-1 to DV-11 and the DIVE side of AS-5. Stand-in schemas carry
// core's master data views (room_v1, equipment_v1, instrument_v1, product_v1), QLIMS's oos_v1 with an id that is not an
// RFC 4122 UUID (version digit 0, as QLIMS makes them), and ASSURE's capa_v1 with its later columns.
let t: TestApp;
let alone: Awaited<ReturnType<typeof buildApp>>;
const apps: Awaited<ReturnType<typeof buildApp>>[] = [];
const c: Record<string, string> = {};
const ids: Record<string, number> = {};
let typeId: number;
const tag = Math.random().toString(36).slice(2, 8);
const S = { md: `md_o2a_${tag}`, lims: `lims_o2a_${tag}`, qms: `qms_o2a_${tag}` };
const OOS_ID = '25a4734b-ac20-0907-8000-00000000a004';
const opened = new Date(Date.now() - 3_600_000).toISOString();

beforeAll(async () => {
  const db = await freshDb();
  await db.owner.unsafe(`
    create schema ${S.md}; create schema ${S.lims}; create schema ${S.qms};
    create table ${S.md}.room_v1 (id uuid, code text, name text, version int, active boolean, area text, grade text);
    create table ${S.md}.equipment_v1 (id uuid, code text, name text, version int, active boolean, type text, room_code text);
    create table ${S.md}.instrument_v1 (id uuid, code text, name text, version int, active boolean, type text, room_code text);
    create table ${S.md}.product_v1 (id uuid, code text, name text, version int, active boolean, strength text);
    insert into ${S.md}.room_v1 (code, name, active, area) values ('RM-104', 'Compression', true, 'Production'), ('RM-999', 'Old store', false, 'Stores');
    insert into ${S.md}.equipment_v1 (code, name, active, room_code) values ('EQ-TPR-01', 'Tablet press', true, 'RM-104');
    insert into ${S.md}.instrument_v1 (code, name, active, room_code) values ('IN-BAL-01', 'Analytical balance', true, 'RM-604');
    insert into ${S.md}.product_v1 (code, name, active) values ('FG-EX-10', 'Example tablets 10 mg', true);
    create table ${S.lims}.oos_v1 (oos_id uuid, oos_number text, sample_number text, lot_number text, item_kind text, item_code text, item_name text,
      analysis_number text, test_name text, value numeric, unit text, shown text, limit_text text, status text, phase_ii_needed boolean,
      deviation_number text, opened_at timestamptz);
    insert into ${S.lims}.oos_v1 values ('${OOS_ID}', 'OOS260004', 'LS2600894', 'E26-0122', 'MATERIAL', 'RM-MCC', 'Example cellulose', 'LA2601970',
      'Loss on drying', 9.0, '%', '9.0 %', 'NMT 5.0 %', 'OPEN', true, null, '${opened}');
    create table ${S.qms}.capa_v1 (capa_number text, title text, status text, status_text text, source_kind text, source_ref text, owner_name text,
      due_date date, closed_at timestamptz, effective boolean, data_as_of timestamptz default now(),
      capa_due_date date, effectiveness_due_date date, plan_owner_name text);
  `);
  const make = async (sources: object) => {
    const a = await buildApp({ sql: db.sql, signOn: fakeSignOn(), people: fakePeople(), proofKey: TEST_PROOF_KEY, webRoot: '/nonexistent', sources });
    apps.push(a);
    return a;
  };
  const app = await make({ masterData: { sql: db.owner, schema: S.md }, lims: { sql: db.owner, schema: S.lims }, qms: { sql: db.owner, schema: S.qms, url: 'https://qms.example.test' } });
  alone = await make({});
  t = { ...db, app, close: async () => { for (const a of apps) await a.close(); await db.close(); } };
  for (const [u, roles] of [['admo2', ['admin']], ['qao2', ['qa', 'user']], ['qbo2', ['qa', 'user']], ['uso2', ['user']], ['ivo2', ['user']]] as const) {
    ids[u] = await seedUser(t.owner, u, [...roles]);
    c[u] = (await login(t.app, u)).cookie;
  }
  c.alone = (await login(alone, 'uso2')).cookie;
  typeId = (await call(t.app, c.admo2!, 'POST', '/api/deviation-types', { name: 'Equipment' })).json().id;
});
afterAll(async () => {
  await t.owner.unsafe(`drop schema ${S.md} cascade; drop schema ${S.lims} cascade; drop schema ${S.qms} cascade;`);
  await t.close();
});

const report = (over: object = {}) => ({
  planned: false, title: 'Punch tip chipped', description: 'Upper punch 12 chipped at the end check.', room: 'RM-104', equipment: 'EQ-TPR-01',
  eventAt: new Date(Date.now() - 600_000).toISOString(), products: [{ product: 'FG-EX-10', batch: 'EX26034' }],
  initialImpact: { productQuality: 'unknown', patientSafety: 'no', otherBatches: 'unknown', notes: 'Container on hold.' }, immediateAction: 'Press stopped.', ...over,
});
const file = async (over: object = {}) => {
  const r = await call(t.app, c.uso2!, 'POST', '/api/deviations', report(over));
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: number; number: string };
};
const get = async (id: number) => (await call(t.app, c.qao2!, 'GET', `/api/deviations/${id}`)).json();
const classify = (id: number, classification = 'major', over: object = {}) => call(t.app, c.qao2!, 'POST', `/api/deviations/${id}/classify`,
  { classification, typeId, impact: 'Last hour only.', investigatorId: ids.ivo2, productBatchChecked: true, signature: sig('qao2'), ...over });

describe('DIVE fixes, other products part 2 (4 Dec 2026)', () => {
  it('DV-1: an OOS whose QLIMS id is not an RFC 4122 UUID (version digit 0) is filed; an empty id is refused', async () => {
    const body = { planned: false, title: 'OOS260004 LOD phase II', description: 'Phase II.', equipment: '', eventAt: opened, products: [], noBatch: false,
      immediateAction: 'Lot on hold.', initialImpact: { productQuality: 'yes', patientSafety: 'unknown', otherBatches: 'unknown', notes: 'Lot on hold.' } };
    const r = await call(t.app, c.qao2!, 'POST', '/api/deviations', { ...body, oos: { id: OOS_ID } });
    expect(r.statusCode, r.body).toBe(201);
    expect((await get(r.json().id)).sections.find((s: { kind: string }) => s.kind === 'report').data.oos).toMatchObject({ id: OOS_ID, number: 'OOS260004' });
    const empty = await call(t.app, c.qao2!, 'POST', '/api/deviations', { ...body, oos: { id: ' ' } });
    expect(empty.json().problems).toEqual(['Pick the OOS from the list.']);
    const unknown = await call(t.app, c.qao2!, 'POST', '/api/deviations', { ...body, oos: { id: 'not-a-qlims-id' } });
    expect(unknown.json().problems).toEqual(['This OOS is not in QLIMS. Pick it from the list again.']);
  });

  it('DV-2: the classification is e-signed ("Classified"), in the history and on the PDF; unsigned or signed by another person is refused', async () => {
    const { id } = await file();
    expect((await classify(id, 'major', { signature: undefined })).statusCode).toBe(400);
    expect((await classify(id, 'major', { signature: sig('qbo2') })).statusCode).toBe(401);
    expect((await get(id)).step).toBe('classification');
    const ok = await classify(id);
    expect(ok.statusCode, ok.body).toBe(200);
    const d = await get(id);
    expect(d.signatures.map((s: { meaning: string; printedName: string }) => [s.meaning, s.printedName])).toEqual([['classified', 'QAO2']]);
    expect(d.history.map((h: { action: string }) => h.action)).toContain('signed.classified');
    const pdf = await call(t.app, c.qao2!, 'GET', `/api/deviations/${id}/pdf`);
    expect(pdf.statusCode).toBe(200);
  });

  it('DV-3: the room is picked from master data and filed as its area; a report without a room or with an inactive room is refused', async () => {
    const { id } = await file();
    expect((await get(id)).area).toBe('RM-104 Compression');
    const again = await file();
    expect((await get(again.id)).area).toBe('RM-104 Compression');
    const [n] = await t.owner`select count(*)::int as n from areas where name like 'RM-104%'`;
    expect(n!.n).toBe(1);
    expect((await call(t.app, c.uso2!, 'POST', '/api/deviations', report({ room: undefined }))).json().problems).toEqual(['Choose an area from the list.']);
    // With master data linked, a local area is not picked on a new report: the room is.
    const areaId = (await get(id)).sections.find((s: { kind: string }) => s.kind === 'report').data.areaId;
    expect((await call(t.app, c.uso2!, 'POST', '/api/deviations', report({ room: undefined, areaId }))).json().problems).toEqual(['Choose the room from the list.']);
    expect((await call(t.app, c.uso2!, 'POST', '/api/deviations', report({ room: 'RM-999' }))).json().problems[0]).toMatch(/not an active room/);
    const opts = (await call(t.app, c.uso2!, 'GET', '/api/report-options')).json();
    expect(opts.rooms).toEqual([{ code: 'RM-104', name: 'Compression', area: 'Production' }]);
    // Sold alone: no rooms, the local areas as before.
    expect((await call(alone, c.alone!, 'GET', '/api/report-options')).json()).toEqual({ rooms: null, equipment: null, notes: [] });
  });

  it('DV-4: equipment is picked from the list (name stored with it); one not listed is typed only with "Not in the list"', async () => {
    const { id } = await file({ equipment: 'eq-tpr-01' });
    const data = (await get(id)).sections.find((s: { kind: string }) => s.kind === 'report').data;
    expect(data).toMatchObject({ equipment: 'EQ-TPR-01', equipmentName: 'Tablet press', equipmentNotListed: false });
    const bad = await call(t.app, c.uso2!, 'POST', '/api/deviations', report({ equipment: 'TPR-01' }));
    expect(bad.json().problems).toEqual(['TPR-01 is not in the equipment list. Pick the equipment from the list, or tick "Not in the list" and type it.']);
    const typed = await file({ equipment: 'Hand scoop', equipmentNotListed: true, equipmentName: 'sent by the form' });
    expect((await get(typed.id)).sections.find((s: { kind: string }) => s.kind === 'report').data).toMatchObject({ equipment: 'Hand scoop', equipmentNotListed: true });
    expect((await get(typed.id)).sections.find((s: { kind: string }) => s.kind === 'report').data.equipmentName).toBeUndefined();
    const opts = (await call(t.app, c.uso2!, 'GET', '/api/report-options')).json();
    expect(opts.equipment.map((e: { code: string }) => e.code)).toEqual(['EQ-TPR-01', 'IN-BAL-01']);
  });

  it('DV-5: the product is shown with its name, and the search finds it by name', async () => {
    const { id, number } = await file({ title: 'Name search check' });
    expect((await get(id)).batches[0]).toMatchObject({ product: 'FG-EX-10', productName: 'Example tablets 10 mg', productLabel: 'Example tablets 10 mg (FG-EX-10)' });
    const found = (await call(t.app, c.qao2!, 'GET', '/api/deviations?view=all&q=example%20tablets')).json() as { number: string; batches: string }[];
    expect(found.find((r) => r.number === number)?.batches).toBe('Example tablets 10 mg (FG-EX-10) / EX26034');
  });

  it('DV-6: stored codes in plain words, never two full stops', () => {
    expect(stop('Shift roster checked.')).toBe('Shift roster checked.');
    expect(stop('Shift roster checked')).toBe('Shift roster checked.');
    expect(valueWords({ verdict: 'ruled_out', checked: 'Roster.' })).toBe('Verdict: ruled out; Checked: Roster');
    expect(valueWords({ batchCheck: 'picked', rootCauseCategory: 'equipment', classification: 'major' }))
      .toBe('Batch check: picked, not typed (checked automatically); Root-cause category: Equipment; Classification: Major');
    expect(valueWords({ products: [{ from: 'truebatch', batch: 'TB260034', product: 'FG-LMT50' }], qmsCapas: ['QCAPA-2026-0009'] }))
      .toBe('Products: (TB260034 of FG-LMT50 (picked from TrueBatch Tablets)); CAPAs in ASSURE: (QCAPA-2026-0009)');
  });

  it('DV-7: the audit trail names the deviation number on its section rows, finds them by number, and pages', async () => {
    const { id, number } = await file();
    await classify(id);
    const rows = (await call(t.app, c.qao2!, 'GET', `/api/audit?deviation=${number}`)).json() as { action: string; record: string; objectType: string }[];
    expect(rows.find((r) => r.action === 'deviation.classified')).toMatchObject({ objectType: 'section', record: number });
    expect(rows.find((r) => r.action === 'deviation.reported')?.record).toBe(number);
    const p1 = (await call(t.app, c.qao2!, 'GET', '/api/audit?limit=2')).json() as { id: number }[];
    const p2 = (await call(t.app, c.qao2!, 'GET', '/api/audit?limit=2&offset=2')).json() as { id: number }[];
    expect(p1).toHaveLength(2);
    expect(p2).toHaveLength(2);
    expect(p2[0]!.id).toBeLessThan(p1[1]!.id);
  });

  it('DV-9: the trends say "Not classified" in one wording', async () => {
    await file();
    const m = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 7);
    const tr = (await call(t.app, c.qao2!, 'GET', `/api/trends?from=${m}&to=${m}&by=classification`)).json() as { counts: { key: string }[] };
    expect(tr.counts.map((x) => x.key)).toContain(NOT_CLASSIFIED);
    expect(tr.counts.map((x) => x.key)).not.toContain('not classified');
  });

  it('DV-11: a minor deviation signs with the root cause, the 5 whys, the other batches and the conclusion; a major one still needs every tool', async () => {
    const short = { fiveWhys: TOOLS.fiveWhys, rootCauseCategory: 'equipment', rootCause: 'Punch worn.', otherBatches: [], noOtherReason: 'Punch used on this batch only.', conclusion: 'Punch replaced; batch released.' };
    const minor = (await file()).id;
    await classify(minor, 'minor');
    // P-19 (DV-07): an empty conclusion is refused for a minor deviation too, with a clear message.
    const empty = await call(t.app, c.ivo2!, 'POST', `/api/deviations/${minor}/investigate`, { data: { ...short, conclusion: '  ' }, signature: sig('ivo2') });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().problems).toEqual(['Conclusion: required. Write what the investigation concluded before signing.']);
    const check = await call(t.app, c.ivo2!, 'POST', `/api/deviations/${minor}/investigation/check`, { data: { ...short, conclusion: '' } });
    expect(check.json().problems).toContain('Conclusion: required. Write what the investigation concluded before signing.');
    const r = await call(t.app, c.ivo2!, 'POST', `/api/deviations/${minor}/investigate`, { data: short, signature: sig('ivo2') });
    expect(r.statusCode, r.body).toBe(200);
    expect((await get(minor)).minor).toBe(true);
    const noWhys = (await file()).id;
    await classify(noWhys, 'minor');
    const w = await call(t.app, c.ivo2!, 'POST', `/api/deviations/${noWhys}/investigate`, { data: { ...short, fiveWhys: undefined }, signature: sig('ivo2') });
    expect(w.json().problems).toContain('5 Whys: required.');
    const major = (await file()).id;
    await classify(major, 'major');
    const m = await call(t.app, c.ivo2!, 'POST', `/api/deviations/${major}/investigate`, { data: { ...short, conclusion: '' }, signature: sig('ivo2') });
    expect(m.statusCode).toBe(400);
    expect(m.json().problems).toEqual(expect.arrayContaining(['Is / Is Not: required.', '6M fishbone: required.', 'Barrier analysis: required.', 'FMEA: required.', 'Conclusion: required. Write what the investigation concluded before signing.']));
  });

  it('P-21: closing a deviation whose investigation was signed without a conclusion (before P-19) says so in plain words', async () => {
    const short = { fiveWhys: TOOLS.fiveWhys, rootCauseCategory: 'equipment', rootCause: 'Punch worn.', otherBatches: [], noOtherReason: 'Punch used on this batch only.', conclusion: 'Punch replaced.' };
    const { id } = await file();
    await classify(id, 'minor');
    expect((await call(t.app, c.ivo2!, 'POST', `/api/deviations/${id}/investigate`, { data: short, signature: sig('ivo2') })).statusCode).toBe(200);
    // Stands in for an investigation signed before P-19 (D-72) without a conclusion (test database only).
    await t.owner`update sections set data = data - 'conclusion' where deviation_id = ${id} and kind = 'investigation'`;
    const r = await call(t.app, c.qbo2!, 'POST', `/api/deviations/${id}/close`, { data: { summary: 'Punch replaced.', noCapaReason: 'Punch check added already.',
      finalImpact: { productQuality: 'no', patientSafety: 'no', otherBatches: 'no', notes: 'None.' } }, signature: sig('qbo2') });
    expect(r.statusCode).toBe(409);
    expect(r.json().problems).toEqual(['The investigation has no conclusion: the investigator corrects the investigation, adds the conclusion and signs it again.']);
  });

  it('1.28.40: "Still missing" and refusals name the field in plain words, never "Too small: expected string"', async () => {
    const { id } = await file();
    await classify(id, 'minor');
    const check = await call(t.app, c.ivo2!, 'POST', `/api/deviations/${id}/investigation/check`, { data: { fiveWhys: TOOLS.fiveWhys, rootCauseCategory: 'equipment', rootCause: ' ',
      otherBatches: [{ product: '', batch: 'B1', outcome: 'not_affected' }], conclusion: 'x' } });
    expect(check.json().problems).toEqual(expect.arrayContaining(['Root cause: required.', 'Product: required.']));
    const bad = await call(t.app, c.uso2!, 'POST', '/api/deviations', report({ title: '', immediateAction: '' }));
    expect(bad.statusCode).toBe(400);
    expect(JSON.stringify(bad.json())).not.toMatch(/Too small|expected string/);
    expect(bad.json().problems).toEqual(expect.arrayContaining(['Title: required.', 'Immediate action: required.']));
  });

  it('AS-5: an ASSURE CAPA shows its own due date, its effectiveness due date and the plan owner apart', async () => {
    const { id, number } = await file();
    await t.owner.unsafe(`insert into ${S.qms}.capa_v1 (capa_number, title, status, status_text, source_kind, source_ref, owner_name, due_date,
      capa_due_date, effectiveness_due_date, plan_owner_name) values ('QCAPA-2026-0009', 'Punch interval', 'effectiveness_check',
      'Waiting for the effectiveness check', 'deviation', $1, 'Raised By', '2027-03-31', '2027-01-31', '2027-03-31', 'Plan Owner')`, [number]);
    const q = (await call(t.app, c.qao2!, 'GET', `/api/qms/capas?deviationId=${id}`)).json();
    expect(q.capas[0]).toMatchObject({ capa_due_date: '2027-01-31', effectiveness_due_date: '2027-03-31', plan_owner_name: 'Plan Owner' });
  });
});
