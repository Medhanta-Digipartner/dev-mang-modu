import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../server/app.js';
import { TEST_PROOF_KEY, call, fakePeople, fakeSignOn, freshDb, login, seedUser, type TestApp } from './helpers.js';
import { valueWords } from '../server/words.js';
import { testInstrument } from '../server/readers/lims.js';

// Other products part 3 (4 Dec 2026), DIVE leftovers A-1, A-2, A-5. Stand-in schemas carry core's master data views and
// QLIMS's oos_v1 and instrument_use_v1 (its batch_number is the analysis number).
let t: TestApp;
let noUse: Awaited<ReturnType<typeof buildApp>>;
const apps: Awaited<ReturnType<typeof buildApp>>[] = [];
const c: Record<string, string> = {};
const tag = Math.random().toString(36).slice(2, 8);
const S = { md: `md_o3b_${tag}`, lims: `lims_o3b_${tag}`, bare: `limsbare_o3b_${tag}` };
const OOS = { a: '25a4734b-ac20-0907-8000-00000000b001', b: '25a4734b-ac20-0907-8000-00000000b002' };
const opened = new Date(Date.now() - 3_600_000).toISOString();

beforeAll(async () => {
  const db = await freshDb();
  await db.owner.unsafe(`
    create schema ${S.md}; create schema ${S.lims}; create schema ${S.bare};
    create table ${S.md}.room_v1 (id uuid, code text, name text, version int, active boolean, area text, grade text);
    create table ${S.md}.equipment_v1 (id uuid, code text, name text, version int, active boolean, type text, room_code text);
    create table ${S.md}.instrument_v1 (id uuid, code text, name text, version int, active boolean, type text, room_code text);
    create table ${S.md}.product_v1 (id uuid, code text, name text, version int, active boolean, strength text);
    insert into ${S.md}.room_v1 (code, name, active, area) values ('RM-104', 'Compression', true, 'Production'),
      ('RM-604', 'Wet chemistry laboratory', true, 'QC laboratory'), ('RM-110', 'Balance room', true, 'QC laboratory');
    insert into ${S.md}.instrument_v1 (code, name, active, room_code) values ('EQQ-OV-01', 'Hot air oven', true, 'RM-604');
    create table ${S.lims}.oos_v1 (oos_id uuid, oos_number text, sample_number text, lot_number text, item_kind text, item_code text, item_name text,
      analysis_number text, test_name text, value numeric, unit text, shown text, limit_text text, status text, phase_ii_needed boolean,
      deviation_number text, opened_at timestamptz);
    insert into ${S.lims}.oos_v1 values
      ('${OOS.a}', 'OOS260101', 'LS2601001', 'E26-9001', 'MATERIAL', 'EXC-EX-01', 'Example cellulose', 'LA2609001', 'Loss on drying', 9.0, '%', '9.0 %', 'NMT 7.0 %', 'OPEN', true, null, '${opened}'),
      ('${OOS.b}', 'OOS260102', 'LS2601002', 'E26-9002', 'MATERIAL', 'EXC-EX-01', 'Example cellulose', 'LA2609002', 'Loss on drying', 8.0, '%', '8.0 %', 'NMT 7.0 %', 'OPEN', true, null, '${opened}');
    create table ${S.lims}.instrument_use_v1 (batch_number text, equipment_code text, equipment_type text, room_code text, step_name text, started_at timestamptz);
    -- R7-13: the oven of the LOD test is used before the last balance weighing, and a later test uses another instrument:
    -- the OOS (Loss on drying) names the oven, not the newest instrument of the analysis or the balance.
    insert into ${S.lims}.instrument_use_v1 values
      ('LA2609001', 'IN-BAL-01', 'Balance', 'RM-110', 'Loss on drying › Loss on drying / residue on ignition', now() - interval '3 hours'),
      ('LA2609001', 'EQQ-OV-01', 'Hot air oven', 'RM-604', 'Loss on drying › Loss on drying / residue on ignition', now() - interval '150 minutes'),
      ('LA2609001', 'IN-BAL-01', 'Balance', 'RM-110', 'Loss on drying › Loss on drying / residue on ignition', now() - interval '2 hours'),
      ('LA2609001', 'IN-KF-01', 'KF titrator', 'RM-110', 'Water (KF) › Titration', now() - interval '1 hour'),
      ('LA2609002', 'IN-KF-01', 'KF titrator', 'RM-110', 'Water (KF) › Titration', now() - interval '1 hour');
    create table ${S.bare}.oos_v1 as select * from ${S.lims}.oos_v1;
  `);
  const make = async (sources: object) => {
    const a = await buildApp({ sql: db.sql, signOn: fakeSignOn(), people: fakePeople(), proofKey: TEST_PROOF_KEY, webRoot: '/nonexistent', sources });
    apps.push(a);
    return a;
  };
  const app = await make({ masterData: { sql: db.owner, schema: S.md }, lims: { sql: db.owner, schema: S.lims } });
  noUse = await make({ lims: { sql: db.owner, schema: S.bare } });
  t = { ...db, app, close: async () => { for (const a of apps) await a.close(); await db.close(); } };
  for (const [u, roles] of [['admo3', ['admin']], ['qao3', ['qa', 'user']]] as const) {
    await seedUser(t.owner, u, [...roles]);
    c[u] = (await login(t.app, u)).cookie;
  }
  c.noUse = (await login(noUse, 'qao3')).cookie;
});
afterAll(async () => {
  await t.owner.unsafe(`drop schema ${S.md} cascade; drop schema ${S.lims} cascade; drop schema ${S.bare} cascade;`);
  await t.close();
});

const oosReport = (id: string, over: object = {}) => ({
  planned: false, title: 'LOD phase II', description: 'Phase II.', equipment: '', eventAt: opened, products: [], noBatch: false, oos: { id },
  immediateAction: 'Lot on hold.', initialImpact: { productQuality: 'yes', patientSafety: 'unknown', otherBatches: 'unknown', notes: 'Lot on hold.' }, ...over,
});

describe('DIVE leftovers, other products part 3 (4 Dec 2026)', () => {
  it('A-1: the OOS list names the instrument last used in the analysis and its room; without instrument_use_v1 it still lists', async () => {
    const list = (await call(t.app, c.qao3!, 'GET', '/api/oos')).json();
    const a = list.oos.find((o: { number: string }) => o.number === 'OOS260101');
    expect(a).toMatchObject({ instrument: 'EQQ-OV-01', instrumentRoom: 'RM-604' });
    // R7-13: LA2609002 used only an instrument of another test: nothing prefilled (the room is picked by hand).
    expect(list.oos.find((o: { number: string }) => o.number === 'OOS260102').instrumentRoom).toBeUndefined();
    const bare = (await call(noUse, c.noUse!, 'GET', '/api/oos')).json();
    expect(bare.oos).toHaveLength(2);
    expect(bare.oos[0].instrumentRoom).toBeUndefined();
  });

  it('A-1, A-5: an OOS filed with its room is in that room\'s area and keeps the room; the PDF data names the material', async () => {
    const r = await call(t.app, c.qao3!, 'POST', '/api/deviations', oosReport(OOS.a, { room: 'RM-604' }));
    expect(r.statusCode, r.body).toBe(201);
    const d = (await call(t.app, c.qao3!, 'GET', `/api/deviations/${r.json().id}`)).json();
    expect(d.area).toBe('RM-604 Wet chemistry laboratory');
    expect(d.sections.find((s: { kind: string }) => s.kind === 'report').data.room).toBe('RM-604');
    expect(d.productNames).toMatchObject({ 'EXC-EX-01': 'Example cellulose' });
    expect(d.batches[0].productLabel).toBe('Example cellulose (EXC-EX-01)');
    // A room not in master data is refused.
    const bad = await call(t.app, c.qao3!, 'POST', '/api/deviations', oosReport(OOS.b, { room: 'RM-000' }));
    expect(bad.statusCode).toBe(400);
    // Without a room, as before: the QC laboratory area.
    const plain = await call(t.app, c.qao3!, 'POST', '/api/deviations', oosReport(OOS.b));
    expect(plain.statusCode, plain.body).toBe(201);
    expect((await call(t.app, c.qao3!, 'GET', `/api/deviations/${plain.json().id}`)).json().area).toBe('QC laboratory (QLIMS)');
  });

  it('A-2: with master data linked the areas are its areas with their rooms; not linked: null (the local list)', async () => {
    const md = (await call(t.app, c.admo3!, 'GET', '/api/master-areas')).json();
    expect(md.areas).toEqual([
      { name: 'Production', rooms: ['RM-104 Compression'] },
      { name: 'QC laboratory', rooms: ['RM-110 Balance room', 'RM-604 Wet chemistry laboratory'] },
    ]);
    expect((await call(noUse, c.noUse!, 'GET', '/api/master-areas')).json().areas).toBeNull();
  });

  it('R7-13: the instrument of the OOS test: not a balance when another instrument ran it; a balance alone; none for another test', () => {
    const use = (code: string, type: string, room: string, stepName: string) => ({ code, type, room, stepName });
    const lod = 'Loss on drying › Loss on drying / residue on ignition';
    const uses = [use('IN-KF-01', 'KF titrator', 'RM-110', 'Water (KF) › Titration'), use('IN-BAL-01', 'Balance', 'RM-110', lod),
      use('EQQ-HAO-01', 'Hot air oven', 'RM-604', lod)];
    expect(testInstrument(uses, 'Loss on drying')?.code).toBe('EQQ-HAO-01');
    expect(testInstrument(uses, 'Water (KF)')?.code).toBe('IN-KF-01');
    expect(testInstrument([uses[1]!], 'Loss on drying')?.room).toBe('RM-110');
    expect(testInstrument(uses, 'Assay')).toBeUndefined();
    expect(testInstrument(uses, '')).toBeUndefined();
  });

  it('A-5: the QA product and batch check reads "done" / "not done"', () => {
    expect(valueWords({ productBatchChecked: false })).toBe('QA product/batch check: not done');
    expect(valueWords({ productBatchChecked: true })).toBe('QA product/batch check: done');
  });
});
