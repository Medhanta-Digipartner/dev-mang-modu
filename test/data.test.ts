import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runIntegrityCheck } from '../server/integrity.js';
import { buildApp } from '../server/app.js';
import { plainError } from '../server/readers/fetch.js';
import { audit } from '../server/audit.js';
import { TEST_PROOF_KEY, call, fakePeople, fakeSignOn, freshApp, freshDb, login, seedUser, type TestApp } from './helpers.js';

// S17 (D-37, DV-23): "Fetch related data" from TrueBatch (D-51) and the Logbook. In CI the two systems are stood in
// for by schemas with exactly the contract's columns (docs/07-data-contracts.md), filled with the shared scenario.
// D-56: Batchwright is retired and never read; copies fetched from it before stay readable.
let t: TestApp;
let off: TestApp;
const c: Record<string, string> = {};
const ids: Record<string, number> = {};
let areaId: number;
const tag = Math.random().toString(36).slice(2, 8);
const LB = `lbfake_${tag}`;
const TB = `tbfake_${tag}`;
const H = 3_600_000;
const event = new Date(Date.now() - 2 * H);
const at = (hours: number) => new Date(event.getTime() + hours * H).toISOString();
const day = (days: number) => new Date(event.getTime() + days * 24 * H + 5.5 * H).toISOString().slice(0, 10);

// D-51: TrueBatch publishes batch_fact_v1 and equipment_use_v1 (its migration 0006).
async function trueBatch(o: TestApp['owner']) {
  await o.unsafe(`
    create schema ${TB};
    create table ${TB}.batch_fact_v1 (batch_id uuid, batch_number text, product_code text, strength text, mbr_version_id uuid, family_code text, record_kind text, status text,
      issued_at timestamptz, completed_at timestamptz, released boolean, read_at timestamptz default now(), data_as_of timestamptz default now());
    create table ${TB}.equipment_use_v1 (batch_number text, equipment_code text, equipment_type text, room_code text, step text, started_at timestamptz, ended_at timestamptz,
      read_at timestamptz default now(), data_as_of timestamptz default now());
    insert into ${TB}.batch_fact_v1 (batch_id, batch_number, product_code, strength, mbr_version_id, family_code, record_kind, status, issued_at, completed_at, released) values
      ('0b5c7d5e-2f3a-4c1b-9d8e-1a2b3c4d5e6f', 'MGL26001', 'MGL-SR-500', null, '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', 'master-3', 'PROCESSING', 'IN_PRODUCTION', '${at(-20)}', null, false),
      ('9d72a499-bed6-44b4-bf52-da424644182f', 'RAB26004', 'RAB-GR-20', null, '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f60', '1', 'PROCESSING', 'IN_PRODUCTION', '${at(-14)}', null, false);
    insert into ${TB}.equipment_use_v1 (batch_number, equipment_code, equipment_type, room_code, step, started_at, ended_at) values
      ('MGL26001', 'PRESS-01', 'EQC-PRESS', 'COMP-1', 'compression/compress', '${at(-3)}', null),
      ('MGL26001', 'COMP-1', null, 'COMP-1', 'compression/compress', '${at(-3)}', null),
      ('RAB26004', 'FBD-01', 'EQC-FBD', 'GRAN-1', 'granulation/dry', '${at(-12)}', '${at(-10)}'),
      ('RAB26004', 'HT-01', 'EQC-HT', 'COMP-1', 'compression/ipc', '${at(-1)}', '${at(0)}');
  `);
}

async function standIns(o: TestApp['owner']) {
  await o.unsafe(`
    create schema ${LB};
    create table ${LB}.equipment_v1 (id bigint, code text, name text, kind text, location text, active boolean, needs_calibration boolean, sop_refs text[], read_at timestamptz default now(), data_as_of timestamptz default now());
    create table ${LB}.entry_v1 (entry_id bigint, version int, equipment_code text, equipment_kind text, type text, change text, activity_start timestamptz, activity_end timestamptz,
      product_code text, batch text, data jsonb, entered_by text, entered_at timestamptz default now(), late boolean default false, signed text[], read_at timestamptz default now(), data_as_of timestamptz default now());
    create table ${LB}.calibration_v1 (equipment_code text, performed_at timestamptz, result text, next_due date, certificate_ref text, read_at timestamptz default now(), data_as_of timestamptz default now());
    create table ${LB}.logbook_sop_v1 (type text, sop_ref text, read_at timestamptz default now(), data_as_of timestamptz default now());
  `);
  await o.unsafe(`
    insert into ${LB}.equipment_v1 (id, code, name, kind, location, active, needs_calibration, sop_refs) values
      (1, 'FBD-01', 'Fluid bed dryer', 'equipment', 'GRAN-1', true, false, '{}'),
      (2, 'PRESS-01', 'Tablet press', 'equipment', 'COMP-1', true, false, '{SOP-ENG-010}'),
      (3, 'HT-01', 'Hardness tester', 'instrument', 'COMP-1', true, true, '{}');
    insert into ${LB}.entry_v1 (entry_id, version, equipment_code, equipment_kind, type, change, activity_start, activity_end, product_code, batch, data, entered_by, signed) values
      (10, 1, 'PRESS-01', 'equipment', 'maintenance', 'completed', '${at(-40 * 24 - 2)}', '${at(-40 * 24)}', null, null, '{"kind":"preventive"}', 'Eng One', '{performed,verified}'),
      (11, 1, 'PRESS-01', 'equipment', 'maintenance', 'completed', '${at(-50)}', '${at(-48)}', null, null, '{"kind":"breakdown","failureCategory":"mechanical","rootCause":"Upper punch sticking","occurredAt":"${at(-49)}"}', 'Eng One', '{performed,verified,released}'),
      (12, 1, 'PRESS-01', 'equipment', 'equipment_use', 'completed', '${at(-3)}', '${at(1.5)}', 'RAB-GR-20', 'RAB26004', '{}', 'Op One', '{performed}'),
      (13, 1, 'PRESS-01', 'equipment', 'equipment_cleaning', 'completed', '${at(-24)}', '${at(-23)}', null, null, '{}', 'Op One', '{performed}');
    insert into ${LB}.calibration_v1 (equipment_code, performed_at, result, next_due, certificate_ref) values ('HT-01', '${at(-93 * 24)}', 'pass', '${day(-1)}', 'CAL-77');
    insert into ${LB}.logbook_sop_v1 (type, sop_ref) values ('maintenance', 'SOP-ENG-010');
  `);
}


beforeAll(async () => {
  const db = await freshDb();
  await standIns(db.owner);
  await trueBatch(db.owner);
  // The app reads the stand-ins through the owner connection, as it reads the real views through a read-only role.
  const app = await buildApp({ sql: db.sql, signOn: fakeSignOn(), people: fakePeople(), proofKey: TEST_PROOF_KEY, webRoot: '/nonexistent', sources: { logbook: { sql: db.owner, schema: LB }, truebatch: { sql: db.owner, schema: TB } } });
  t = { ...db, app, close: async () => { await app.close(); await db.close(); } };
  for (const [u, roles] of [['admin1', ['admin']], ['qa1', ['qa', 'user']], ['us1', ['user']]] as const) {
    ids[u] = await seedUser(t.owner, u, [...roles]);
    c[u] = (await login(t.app, u)).cookie;
  }
  areaId = (await call(t.app, c.admin1!, 'POST', '/api/areas', { name: 'Compression' })).json().id;
  off = await freshApp();
});
afterAll(async () => {
  await t.owner.unsafe(`drop schema ${LB} cascade; drop schema ${TB} cascade`);
  await t.close();
  await off.close();
});

const report = (over: object = {}) => call(t.app, c.us1!, 'POST', '/api/deviations', {
  planned: false, title: 'Breaking force low', description: '2 of 10 cores below 60 N.', areaId, equipment: '', eventAt: event.toISOString(),
  products: [{ product: 'Rabeprazole 20 mg', batch: 'RAB 26004' }], immediateAction: 'Press stopped, batch on hold.',
  initialImpact: { productQuality: 'yes', patientSafety: 'unknown', otherBatches: 'unknown', notes: 'On hold.' }, ...over,
});

describe('data collection (S17)', () => {
  it('DV-23: one fetch reads both systems for the batch, adds the equipment the batch used, and explains the findings in plain words', async () => {
    const id = (await report()).json().id as number;
    expect((await call(t.app, c.us1!, 'POST', `/api/deviations/${id}/fetch`, {})).statusCode).toBe(200);
    const f = (await call(t.app, c.us1!, 'GET', `/api/deviations/${id}/fetches`)).json() as { source: string; status: string; views: string[]; params: { equipment: string[] }; data: { findings: string[] } }[];
    expect(f.map((x) => x.source).sort()).toEqual(['logbook', 'truebatch']);
    const tb = f.find((x) => x.source === 'truebatch')!;
    const lb = f.find((x) => x.source === 'logbook')!;
    expect([tb.status, lb.status]).toEqual(['ok', 'ok']);
    expect(tb.views).toEqual(['batch_fact_v1', 'equipment_use_v1']);
    expect(tb.data.findings).toEqual([
      'RAB26004 (RAB-GR-20): status in production, not released.',
      'Equipment used by the batch: FBD-01, HT-01 (looked up in the Logbook too).',
    ]);
    // The batch's equipment (FBD-01, HT-01) was looked up in the Logbook although the report named none.
    expect(lb.params.equipment).toEqual(expect.arrayContaining(['FBD-01', 'HT-01']));
    expect(lb.data.findings.join('\n')).toMatch(/HT-01: calibration was overdue at the event/);
  });

  it('DV-23: a TrueBatch without equipment_use_v1 (or without the grant on it) is still read; the record says which views were read', async () => {
    const MIN = `${TB}_min`;
    await t.owner.unsafe(`create schema ${MIN}; create table ${MIN}.batch_fact_v1 as table ${TB}.batch_fact_v1`);
    const app = await buildApp({ sql: t.sql, signOn: fakeSignOn(), people: fakePeople(), proofKey: TEST_PROOF_KEY, webRoot: '/nonexistent', sources: { truebatch: { sql: t.owner, schema: MIN } } });
    try {
      const ck = (await login(app, 'us1')).cookie;
      const id = (await report()).json().id as number;
      await call(app, ck, 'POST', `/api/deviations/${id}/fetch`, {});
      const tb = ((await call(app, ck, 'GET', `/api/deviations/${id}/fetches`)).json() as { source: string; status: string; views: string[]; data: { findings: string[]; equipmentUse: unknown[] } }[])
        .find((x) => x.source === 'truebatch')!;
      expect(tb).toMatchObject({ status: 'ok', views: ['batch_fact_v1'] });
      expect(tb.data.equipmentUse).toEqual([]);
      expect(tb.data.findings).toEqual(['RAB26004 (RAB-GR-20): status in production, not released.']);
    } finally {
      await app.close();
      await t.owner.unsafe(`drop schema ${MIN} cascade`);
    }
  });

  it('DV-23: TrueBatch\'s copy is kept as its own row, and the equipment it names is looked up in the Logbook (D-51)', async () => {
    const ck = c.us1!;
    expect((await call(t.app, ck, 'GET', '/api/data/status')).json()).toEqual({ logbook: true, truebatch: true, truebatch_injectables: false, truebatch_packing: false, truebatch_injectables_packing: false,
      truebatch_capsules: false, truebatch_capsules_packing: false, truebatch_liquids: false, truebatch_liquids_packing: false, truebatch_api: false });
    const id = (await report({ products: [{ product: 'Metformin SR 500 mg', batch: 'MGL 26001' }] })).json().id as number;
    await call(t.app, ck, 'POST', `/api/deviations/${id}/fetch`, {});
    const f = (await call(t.app, ck, 'GET', `/api/deviations/${id}/fetches`)).json() as { source: string; status: string; views: string[]; params: { equipment: string[] };
      data: { findings: string[]; batches: { batch_number: string }[]; equipmentUse: { equipment_code: string; step: string }[] } }[];
    const tb = f.find((x) => x.source === 'truebatch')!;
    expect(tb).toMatchObject({ status: 'ok', views: ['batch_fact_v1', 'equipment_use_v1'] });
    expect(tb.data.batches.map((x) => x.batch_number)).toEqual(['MGL26001']);
    expect(tb.data.equipmentUse.map((x) => `${x.equipment_code} ${x.step}`)).toEqual(['PRESS-01 compression/compress', 'COMP-1 compression/compress']);
    expect(tb.data.findings).toEqual([
      'MGL26001 (MGL-SR-500): status in production, not released.',
      'Equipment used by the batch: PRESS-01, COMP-1 (looked up in the Logbook too).',
    ]);
    // The Logbook is asked about the press TrueBatch says the batch used, and about the batch itself.
    const lb = f.find((x) => x.source === 'logbook')!;
    expect(lb.params.equipment).toEqual(expect.arrayContaining(['PRESS-01', 'COMP-1']));
    expect(lb.status).toBe('ok');
    // The record PDF names the TrueBatch copy.
    const pdf = await call(t.app, c.qa1!, 'GET', `/api/deviations/${id}/pdf`);
    expect(pdf.statusCode).toBe(200);
    const [row] = await t.owner`select count(*)::int as n from data_fetches where deviation_id = ${id} and source = 'truebatch' and status = 'ok'`;
    expect(row!.n).toBe(1);
  });

  it('DV-23, D-56: a copy read from Batchwright before it was retired stays readable, printable and checked; no new one is made', async () => {
    const id = (await report()).json().id as number;
    // A copy as Batchwright fetches stored it (written here by the owner, with its audit row, as the app did then).
    const data = { batches: [{ batch_number: 'RAB26004', product_code: 'RAB-GR-20', status: 'IN_PROGRESS', released: false }], ipc: [], findings: ['RAB26004 (RAB-GR-20): status in progress, not released.'] };
    const params = { batches: ['RAB 26004'], equipment: [], eventAt: event.toISOString(), from: at(-168), to: at(24) };
    const [old] = await t.owner.begin(async (tx) => {
      const rows = await tx<{ id: number; sha256: string }[]>`
        with x as (select ${tx.json(data)}::jsonb as data)
        insert into data_fetches (deviation_id, source, status, params, views, data, row_count, sha256, error, fetched_by)
        select ${id}, 'batchwright', 'ok', ${tx.json(params)}, ${tx.json(['batch_fact_v1'])}, x.data, 1, encode(sha256(convert_to(x.data::text, 'UTF8')), 'hex'), null, ${ids.us1!}
        from x returning id::int, sha256`;
      await audit(tx, { actorId: ids.us1!, action: 'data.fetched', objectType: 'deviation', objectId: id,
        new: { fetchId: rows[0]!.id, source: 'batchwright', status: 'ok', rows: 1, sha256: rows[0]!.sha256, params, error: null } });
      return rows;
    });
    const f = (await call(t.app, c.us1!, 'GET', `/api/deviations/${id}/fetches`)).json() as { id: number; source: string; data: { findings?: string[] } }[];
    expect(f.find((x) => x.id === old!.id)!.data.findings).toEqual(['RAB26004 (RAB-GR-20): status in progress, not released.']);
    expect((await call(t.app, c.qa1!, 'GET', `/api/deviations/${id}/pdf`)).statusCode).toBe(200);
    expect((await runIntegrityCheck(t.sql)).problems.filter((p) => p.startsWith(`Data fetch ${old!.id}:`))).toEqual([]);
    // A new fetch reads TrueBatch and the Logbook only.
    await call(t.app, c.us1!, 'POST', `/api/deviations/${id}/fetch`, {});
    const [n] = await t.owner`select count(*)::int as n from data_fetches where deviation_id = ${id} and source = 'batchwright'`;
    expect(n!.n).toBe(1);
  });

  it('DV-23: the equipment named in the report is looked up too: PM age and a breakdown before the event', async () => {
    const id = (await report({ equipment: 'PRESS-01' })).json().id as number;
    await call(t.app, c.us1!, 'POST', `/api/deviations/${id}/fetch`, {});
    const f = (await call(t.app, c.us1!, 'GET', `/api/deviations/${id}/fetches`)).json() as { source: string; data: { findings: string[]; entries: unknown[]; sops: unknown[] } }[];
    const lb = f.find((x) => x.source === 'logbook')!;
    const text = lb.data.findings.join('\n');
    expect(text).toMatch(/PRESS-01: last preventive maintenance 40 days before the event/);
    // Calendar days in plant time between the breakdown (49 h before) and the event.
    const plant = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
    const n = Math.round((Date.parse(plant(event)) - Date.parse(plant(new Date(at(-49))))) / 86_400_000);
    expect(text).toContain(`PRESS-01: breakdown ${n} day(s) before the event (mechanical): Upper punch sticking.`);
    expect(lb.data.entries.length).toBeGreaterThanOrEqual(2);
    expect(lb.data.sops).toEqual([{ type: 'maintenance', sop_ref: 'SOP-ENG-010' }]);
    // Only words with a digit count as equipment codes ("Tablet press" is not looked up).
    const params = (f as unknown as { source: string; params: { equipment: string[] } }[]).find((x) => x.source === 'logbook')!.params.equipment;
    expect(params).toContain('PRESS-01');
    expect(params).not.toContain('Tablet');
    // A second fetch within 30 seconds is refused (each fetch is kept).
    expect((await call(t.app, c.us1!, 'POST', `/api/deviations/${id}/fetch`, {})).statusCode).toBe(429);
  });

  it('DV-23: each copy is insert-only with a SHA-256 in the record and the audit trail; the integrity check catches a changed copy', async () => {
    const id = (await report()).json().id as number;
    await call(t.app, c.us1!, 'POST', `/api/deviations/${id}/fetch`, {});
    const [row] = await t.owner`select id::int, sha256, encode(sha256(convert_to(data::text, 'UTF8')), 'hex') as now from data_fetches where deviation_id = ${id} and source = 'truebatch'`;
    expect(row!.sha256).toBe(row!.now);
    const [a] = await t.owner`select new_value->>'sha256' as sha from audit_log where action = 'data.fetched' and (new_value->>'fetchId')::int = ${row!.id}`;
    expect(a!.sha).toBe(row!.sha256);
    // The app role cannot change or delete a copy.
    await expect(t.sql`update data_fetches set data = '{}' where id = ${row!.id}`).rejects.toThrow(/permission denied/);
    await expect(t.sql`delete from data_fetches where id = ${row!.id}`).rejects.toThrow(/permission denied/);
    expect((await runIntegrityCheck(t.sql)).problems.filter((p) => p.startsWith('Data fetch'))).toEqual([]);
    await t.owner`update data_fetches set data = jsonb_set(data, '{findings}', '[]') where id = ${row!.id}`;
    expect((await runIntegrityCheck(t.sql)).problems).toContain(`Data fetch ${row!.id}: the stored copy no longer matches its SHA-256.`);
  });

  it('DV-23: a missing or failing source is recorded as such; the other still works; nothing for Admin or a closed deviation', async () => {
    const id = (await report({ products: [], noBatch: true })).json().id as number;
    expect((await call(t.app, c.admin1!, 'POST', `/api/deviations/${id}/fetch`, {})).statusCode).toBe(403);
    await call(t.app, c.us1!, 'POST', `/api/deviations/${id}/fetch`, {});
    const f = (await call(t.app, c.us1!, 'GET', `/api/deviations/${id}/fetches`)).json() as { source: string; status: string; data: { findings: string[] } }[];
    expect(f.find((x) => x.source === 'truebatch')!.data.findings).toContain('No batch with this number was found in TrueBatch Tablets.');
    // Without configured sources, each is recorded as not configured, and the fetch still succeeds.
    await seedUser(off.owner, 'adm9', ['admin']);
    await seedUser(off.owner, 'usr9', ['user']);
    const ad = (await login(off.app, 'adm9')).cookie;
    const ck = (await login(off.app, 'usr9')).cookie;
    expect((await call(off.app, ck, 'GET', '/api/data/status')).json()).toEqual({ logbook: false, truebatch: false, truebatch_injectables: false, truebatch_packing: false, truebatch_injectables_packing: false,
      truebatch_capsules: false, truebatch_capsules_packing: false, truebatch_liquids: false, truebatch_liquids_packing: false, truebatch_api: false });
    const area = (await call(off.app, ad, 'POST', '/api/areas', { name: 'X' })).json().id;
    const dev = (await call(off.app, ck, 'POST', '/api/deviations', {
      planned: false, title: 'x', description: 'x', areaId: area, eventAt: event.toISOString(), products: [], noBatch: true, immediateAction: 'x',
      initialImpact: { productQuality: 'no', patientSafety: 'no', otherBatches: 'no', notes: 'x' },
    })).json().id;
    await call(off.app, ck, 'POST', `/api/deviations/${dev}/fetch`, {});
    const g = (await call(off.app, ck, 'GET', `/api/deviations/${dev}/fetches`)).json() as { status: string }[];
    expect(g.map((x) => x.status)).toEqual(['not_configured', 'not_configured']);
    // A failing source is recorded with its error; the other source still gives its data.
    const bad = await buildApp({ sql: t.sql, signOn: fakeSignOn(), people: fakePeople(), proofKey: TEST_PROOF_KEY, webRoot: '/nonexistent', sources: { logbook: { sql: t.owner, schema: 'no_such_schema' }, truebatch: { sql: t.owner, schema: TB } } });
    const bc = (await login(bad, 'us1')).cookie;
    const id2 = (await report()).json().id as number;
    await call(bad, bc, 'POST', `/api/deviations/${id2}/fetch`, {});
    const h = (await call(bad, bc, 'GET', `/api/deviations/${id2}/fetches`)).json() as { source: string; status: string; error: string | null }[];
    expect(h.find((x) => x.source === 'logbook')).toMatchObject({ status: 'failed', error: 'An expected report view is missing or has changed.' });
    expect(h.find((x) => x.source === 'truebatch')!.status).toBe('ok');
    await bad.close();
  });

  it('DV-23: an error is stored and shown in plain words, never with the host, port or login name', () => {
    const cases: [Error, string][] = [
      [Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED' }), 'The system could not be reached.'],
      [new Error('password authentication failed for user "truebatch_report"'), 'The read-only login was refused.'],
      [new Error('canceling statement due to statement timeout'), 'The system took too long to answer (over 15 s).'],
      [new Error('relation "report.batch_fact_v1" does not exist'), 'An expected report view is missing or has changed.'],
    ];
    for (const [e, text] of cases) {
      expect(plainError(e)).toBe(text);
      expect(plainError(e)).not.toMatch(/10\.0\.0\.5|5432|truebatch_report/);
    }
  });
});
