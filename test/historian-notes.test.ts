import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type Sql } from '../server/db.js';
import { HISTORIAN_FEED, fileHistorianNotes, scheduleAutoRaise } from '../server/autoraise.js';
import { APP_ROLE, TEST_DATABASE_URL, call, freshApp, login, seedUser, type TestApp } from './helpers.js';

// D-70 (Historian phase 2-3 C2): each deviation note a person sent to Deviations in the Historian
// (report.deviation_note_v1: TrueBatch's columns plus equipment, title, event time, kind, trend link, sender) is filed
// here once, by historian.auto; in the area of the equipment's master-data room when it is known, else "Historian (automatic)".
let t: TestApp;
let reader: Sql;
const hs = `histnote_${process.pid}`;
const md = `histmd_${process.pid}`;
const c: Record<string, string> = {};
const src = () => ({ sql: reader, schema: hs });
const mdSrc = () => ({ sql: reader, schema: md });

interface Note { id: number; batch?: string | null; product?: string | null; eq?: string; kind?: 'alarm' | 'anomaly'; sent?: string | null; reference?: string | null; daysAgo?: number; url?: string | null }
async function note(n: Note) {
  const q = (v: string | null | undefined) => (v == null ? 'null' : `'${v}'`);
  const sent = n.sent === undefined ? `now() - interval '${n.daysAgo ?? 0} days'` : n.sent ?? 'null';
  const url = n.url === undefined ? `https://historian.example.test/#/snapshot/${n.id}` : n.url;
  await t.owner.unsafe(`insert into ${hs}.deviation_note_v1 (note_id, source_ref, batch_number, product_code, step, note, reference, status, noted_at,
      decision, sent_at, equipment_id, equipment_code, title, event_at, last_at, events, kind, trend_url, sent_by)
    values (${n.id}, 'historian:note:${n.id}', ${q(n.batch)}, ${q(n.product)}, ${n.batch ? "'Compression'" : 'null'},
      'Main compression force above the action limit (12.4 kN, limit 12.0 kN) for 3 min.', ${q(n.reference)}, null, now() - interval '1 hour',
      ${n.sent === null ? "'open'" : "'sent'"}, ${sent}, gen_random_uuid(), ${q(n.eq ?? 'EQ-TPR-01')}, 'Action limit: main compression force high on ${n.eq ?? 'EQ-TPR-01'}',
      now() - interval '2 hours', now() - interval '90 minutes', 3, '${n.kind ?? 'alarm'}', ${q(url)}, 'QA Example')`);
}

type Filed = { source_ref: string; area: string; username: string; title: string; description: string; equipment: string; equipment_name: string | null;
  not_listed: string | null; room: string | null; no_batch: boolean; products: { product: string; batch: string; from?: string }[]; event_at: string };
const filedAs = async (ref: string) => (await t.owner<Filed[]>`
  select d.source_ref, a.name as area, u.username, s.data->>'title' as title, s.data->>'description' as description, s.data->>'equipment' as equipment,
    s.data->>'equipmentName' as equipment_name, s.data->>'equipmentNotListed' as not_listed, s.data->>'room' as room, (s.data->>'noBatch')::boolean as no_batch,
    s.data->'products' as products, s.data->>'eventAt' as event_at
  from deviations d join users u on u.id = d.reporter_id join latest_sections s on s.deviation_id = d.id and s.kind = 'report'
  join areas a on a.id = (s.data->>'areaId')::int where d.source_ref = ${ref}`)[0];

beforeAll(async () => {
  t = await freshApp();
  await seedUser(t.owner, 'hsqa', ['qa', 'user']);
  c.qa = (await login(t.app, 'hsqa')).cookie;
  // A stand-in for the Historian's report.deviation_note_v1 (its migration 0010, same columns), readable as through a platform link.
  await t.owner.unsafe(`create schema ${hs}; create table ${hs}.deviation_note_v1 (note_id bigint, source_ref text, batch_number text, product_code text,
    step text, note text, reference text, status text, noted_at timestamptz, read_at timestamptz default now(), data_as_of timestamptz default now(),
    decision text, sent_at timestamptz, equipment_id uuid, equipment_code text, title text, event_at timestamptz, last_at timestamptz, events int,
    kind text, trend_url text, sent_by text);
    grant usage on schema ${hs} to ${APP_ROLE}; grant select on ${hs}.deviation_note_v1 to ${APP_ROLE}`);
  // And for core's master data (rooms and equipment).
  await t.owner.unsafe(`create schema ${md};
    create table ${md}.room_v1 (id uuid, code text, name text, version int, active boolean, area text);
    create table ${md}.equipment_v1 (id uuid, code text, name text, version int, active boolean, type text, room_code text);
    create table ${md}.instrument_v1 (id uuid, code text, name text, version int, active boolean, type text, room_code text);
    insert into ${md}.room_v1 (code, name, active, area) values ('RM-104', 'Compression', true, 'Production');
    insert into ${md}.equipment_v1 (code, name, active, room_code) values ('EQ-TPR-01', 'Tablet press', true, 'RM-104'), ('EQ-FBD-01', 'Fluid bed dryer', true, null);
    grant usage on schema ${md} to ${APP_ROLE}; grant select on all tables in schema ${md} to ${APP_ROLE}`);
  reader = connect(TEST_DATABASE_URL, { role: APP_ROLE }, 1);
});
afterAll(async () => {
  await reader?.end();
  await t.owner.unsafe(`drop schema if exists ${hs} cascade; drop schema if exists ${md} cascade`);
  await t.close();
});

describe('deviation notes from the Historian (D-70)', () => {
  it('DV-01: a sent note without a batch is filed once by historian.auto, no batch, equipment as given, the trend link in the text', async () => {
    await note({ id: 1, eq: 'EQ-TPR-01' });
    await note({ id: 2, sent: null });                      // open in the Historian: not filed
    await note({ id: 3, reference: 'DEV-2026-0001' });      // has a number already: not filed
    await note({ id: 4, daysAgo: 40 });                     // older than the look-back
    const first = await fileHistorianNotes(t.sql, src());
    expect(first).toEqual({ filed: [expect.stringMatching(/^DEV-\d{4}-\d{4}$/)], problems: [] });
    expect(await fileHistorianNotes(t.sql, src())).toEqual({ filed: [], problems: [] });   // never twice

    const r = (await filedAs('historian:note:1'))!;
    expect(r).toMatchObject({ area: 'Historian (automatic)', username: 'historian.auto', title: 'Action limit: main compression force high on EQ-TPR-01',
      equipment: 'EQ-TPR-01', equipment_name: null, not_listed: 'false', room: null, no_batch: true, products: [] });
    expect(r.description).toContain('Main compression force above the action limit');
    expect(r.description).toContain('alarm (action limit excursion) on EQ-TPR-01, no batch running, 3 events. Sent to Deviations in the Historian by QA Example.');
    expect(r.description).toContain('Open the trend in Historian: https://historian.example.test/#/snapshot/1');
    expect(Math.abs(Date.parse(r.event_at) - (Date.now() - 2 * 3_600_000))).toBeLessThan(120_000);
    expect(HISTORIAN_FEED.prefix).toBe('historian:note:');
    const list = (await call(t.app, c.qa!, 'GET', '/api/deviations?view=all')).json() as { number: string; area: string; step: string }[];
    expect(list.find((x) => x.number === first.filed[0])).toMatchObject({ area: 'Historian (automatic)', step: 'classification' });
    const [u] = await t.owner<{ password_hash: string }[]>`select password_hash from users where username = 'historian.auto'`;
    expect(u!.password_hash).toBe('!');
  });

  it('DV-01: with a batch, the product and batch are pulled (from the Historian, not typed); an anomaly says so', async () => {
    await note({ id: 5, batch: 'EX26005', product: 'FG-EX-10', kind: 'anomaly', url: null });
    expect((await fileHistorianNotes(t.sql, src())).filed).toHaveLength(1);
    const r = (await filedAs('historian:note:5'))!;
    expect(r).toMatchObject({ no_batch: false, products: [{ product: 'FG-EX-10', batch: 'EX26005', from: 'historian' }] });
    expect(r.description).toContain('anomaly (approved model) on EQ-TPR-01, batch EX26005, step Compression');
    expect(r.description).not.toContain('Open the trend');   // no address published: no link
    const [b] = await t.owner<{ typed: boolean }[]>`select b.batch_typed as typed from batches b join deviations d on d.id = b.deviation_id where d.source_ref = 'historian:note:5'`;
    expect(b!.typed).toBe(false);
  });

  it('DV-3, DV-4: with master data linked, the equipment is matched there and the note is filed in its room\'s area; else the Historian area', async () => {
    await note({ id: 6, eq: 'EQ-TPR-01' });   // in RM-104
    await note({ id: 7, eq: 'EQ-FBD-01' });   // no room
    await note({ id: 8, eq: 'EQ-GONE-01' });  // not in master data
    expect((await fileHistorianNotes(t.sql, src(), mdSrc())).filed).toHaveLength(3);
    expect(await filedAs('historian:note:6')).toMatchObject({ area: 'RM-104 Compression', room: 'RM-104', equipment: 'EQ-TPR-01', equipment_name: 'Tablet press' });
    expect(await filedAs('historian:note:7')).toMatchObject({ area: 'Historian (automatic)', room: null, equipment: 'EQ-FBD-01', equipment_name: 'Fluid bed dryer' });
    expect(await filedAs('historian:note:8')).toMatchObject({ area: 'Historian (automatic)', equipment: 'EQ-GONE-01', not_listed: 'true' });
  });

  it('DV-01: a person cannot mark a batch as from the Historian: it comes only with its note', async () => {
    const [a] = await t.owner<{ id: number }[]>`insert into areas (name) values ('Historian test area') returning id::int`;
    const res = await call(t.app, c.qa!, 'POST', '/api/deviations', { planned: false, title: 'Typed', description: 'Typed', areaId: a!.id, equipment: '',
      eventAt: new Date().toISOString(), products: [{ product: 'FG-EX-10', batch: 'EX26099', from: 'historian' }], noBatch: false, immediateAction: 'None', actionTakenAt: null,
      initialImpact: { productQuality: 'unknown', patientSafety: 'unknown', otherBatches: 'unknown', notes: 'To assess.' } });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('comes only with its deviation note');
  });

  it('D-70: the schedule files the notes while the Historian is linked', async () => {
    await note({ id: 9 });
    const logged: string[] = [];
    const stop = scheduleAutoRaise(t.sql, { historian: src() }, (m) => logged.push(m), 100);
    try {
      for (let i = 0; i < 50 && !logged.length; i++) await new Promise((r) => setTimeout(r, 100));
    } finally { stop(); }
    expect(logged).toEqual([expect.stringMatching(/^deviation notes from the Historian filed as DEV-/)]);
    expect(await t.owner`select 1 from deviations where source_ref = 'historian:note:9'`).toHaveLength(1);
  });
});
