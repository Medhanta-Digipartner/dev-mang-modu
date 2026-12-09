import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, freshApp, login, seedUser, sig, type TestApp } from './helpers.js';
import { TOOLS } from './fixtures.js';

// D-71: the views for the automated auditor: report.deviation_detail_v1 (one row per deviation) and the effectiveness
// check and closing signature at the end of report.capa_v1.
let t: TestApp;
let schema: string;
const c: Record<string, string> = {};
const ids: Record<string, number> = {};
let areaId: number;
let typeId: number;
const inDays = (n: number) => new Date(Date.now() + n * 86400_000 + 5.5 * 3600_000).toISOString().slice(0, 10);

beforeAll(async () => {
  t = await freshApp();
  schema = (await t.owner<{ schema: string }[]>`select current_schema() as schema`)[0]!.schema;
  for (const [u, roles] of [['admin1', ['admin']], ['qa1', ['qa', 'user']], ['qa2', ['qa', 'user']], ['us1', ['user']], ['us2', ['user']], ['us3', ['user']]] as const) {
    ids[u] = await seedUser(t.owner, u, [...roles]);
    c[u] = (await login(t.app, u)).cookie;
  }
  areaId = (await call(t.app, c.admin1!, 'POST', '/api/areas', { name: 'Compression' })).json().id;
  typeId = (await call(t.app, c.admin1!, 'POST', '/api/deviation-types', { name: 'Equipment' })).json().id;
});
afterAll(() => t.close());

const report = (over: object = {}) => ({
  planned: false, title: 'Tablet weight drift', description: 'Weight 2 % above target for 10 minutes.', areaId,
  eventAt: new Date(Date.now() - 600_000).toISOString(), products: [{ product: 'Metformin 500', batch: 'MET-31' }],
  initialImpact: { productQuality: 'unknown', patientSafety: 'no', otherBatches: 'unknown', notes: 'Being assessed.' }, immediateAction: 'Press stopped.',
  ...over,
});
const detail = async (number: string) => (await t.owner.unsafe(`select * from ${schema}_report.deviation_detail_v1 where number = $1`, [number]))[0]!;
const capaRow = async (number: string) => (await t.owner.unsafe(`select * from ${schema}_report.capa_v1 where number = $1`, [number]))[0]!;
const latestVersion = async (id: number) => {
  const k = (await call(t.app, c.qa1!, 'GET', `/api/capas/${id}`)).json();
  return k.versions[k.versions.length - 1].id as number;
};
const emp = async (username: string) => (await t.owner<{ e: string }[]>`select employee_id as e from users where username = ${username}`)[0]!.e;
const signedAt = async (meaning: string) => (await t.owner<{ at: Date }[]>`select max(signed_at) as at from signatures where meaning = ${meaning}`)[0]!.at;

describe('auditor views (D-71)', () => {
  it('DV-11: report.deviation_detail_v1 gives one row per deviation with target dates, extensions, people (with employee ids), root cause, signatures and CAPAs', async () => {
    const r = await call(t.app, c.us1!, 'POST', '/api/deviations', report({ products: [{ product: 'Metformin 500', batch: 'MET-31' }, { product: 'Metformin 500', batch: 'MET-32' }] }));
    expect(r.statusCode, r.body).toBe(201);
    const { id, number } = r.json() as { id: number; number: string };
    let row = await detail(number);
    expect(row).toMatchObject({ planned: false, status: 'classification', classification: null, title: 'Tablet weight drift', target_date: null,
      original_target_date: null, extensions: 0, investigator: null, root_cause: null, closed_by: null, capa_numbers: [], qms_capa_numbers: [] });
    expect(row.event_at).toBeInstanceOf(Date);
    expect((await t.owner.unsafe(`select count(*)::int as n from ${schema}_report.deviation_detail_v1 where number = $1`, [number]))[0]!.n).toBe(1);

    expect((await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, { classification: 'major', typeId, impact: 'MET-31 and MET-32 at risk.', investigatorId: ids.us2, productBatchChecked: true })).statusCode).toBe(200);
    row = await detail(number);
    const first = row.target_date as Date;
    expect(row).toMatchObject({ classification: 'major', status: 'investigation', investigator: 'US2', impact_assessment: 'MET-31 and MET-32 at risk.', classified_by: 'QA1', extensions: 0 });
    expect(row.classified_at).toEqual(await signedAt('classified'));
    expect(row.original_target_date).toEqual(first);

    // Two moves later and one earlier: two extensions; the original date stays the one set at classification.
    for (const [d, why] of [[inDays(60), 'Supplier data awaited'], [inDays(90), 'Second supplier data'], [inDays(45), 'Data came early']] as const)
      expect((await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/target-date`, { targetDate: d, reason: why })).statusCode).toBe(200);
    row = await detail(number);
    expect(row.extensions).toBe(2);
    expect(row.original_target_date).toEqual(first);
    expect((row.target_date as Date).getTime()).toBeGreaterThan(first.getTime());

    const inv = await call(t.app, c.us2!, 'POST', `/api/deviations/${id}/investigate`, {
      data: { ...TOOLS, rootCause: 'Feeder paddle worn.', otherBatches: [{ product: 'Metformin 500', batch: 'MET-30', outcome: 'not_affected' }], conclusion: 'Reject the drifted tablets.' },
      signature: sig('us2'),
    });
    expect(inv.statusCode, inv.body).toBe(200);
    const k = await call(t.app, c.qa1!, 'POST', '/api/capas', { source: 'deviation', deviationId: id, type: 'corrective', strength: 'medium', description: 'Replace the paddle every 6 months.', ownerId: ids.us3, dueDate: inDays(30) });
    expect(k.statusCode, k.body).toBe(201);
    const close = await call(t.app, c.qa2!, 'POST', `/api/deviations/${id}/close`, { data: { summary: 'Tablets rejected.', finalImpact: { productQuality: 'no', patientSafety: 'no', otherBatches: 'no', notes: 'Drifted tablets rejected; rest within limits.' } }, signature: sig('qa2') });
    expect(close.statusCode, close.body).toBe(200);
    row = await detail(number);
    expect(row).toMatchObject({ status: 'closed', root_cause: 'Feeder paddle worn.', root_cause_category: TOOLS.rootCauseCategory, investigation_signed_by: 'US2',
      final_impact: 'Drifted tablets rejected; rest within limits.', approved_by: null, closed_by: 'QA2', capa_numbers: [k.json().number] });
    expect(row).toMatchObject({ root_cause_methods: ['five_whys', 'is_is_not', 'six_m', 'barrier_analysis', 'fmea'], five_whys: 'Because A / Because B / Because no interlock',
      most_likely_cause: false, human_error: false, other_batches: ['Metformin 500 MET-30: not_affected'], no_other_batches_reason: null, conclusion: 'Reject the drifted tablets.',
      initial_impact: 'Being assessed.', final_other_batches_affected: 'no', closure_summary: 'Tablets rejected.', no_capa_reason: null, weak_capa_justification: null });
    expect(row.investigation_signed_at).toEqual(await signedAt('investigation_complete'));
    expect(row.closed_at).toEqual(await signedAt('closed'));
    // D-73: who raised it and the platform employee id of each person named (separation of duties).
    expect(row).toMatchObject({ raised_by: 'US1', raised_by_employee_id: await emp('us1'), classified_by_employee_id: await emp('qa1'),
      investigator_employee_id: await emp('us2'), investigation_signed_by_employee_id: await emp('us2'), approved_by_employee_id: null,
      closed_by_employee_id: await emp('qa2') });
    expect(row.raised_at).toEqual(row.opened_at);
    expect(row.read_at.getTime()).toBeGreaterThanOrEqual(row.data_as_of.getTime());

    // A reopened deviation is not closed: no closing signer until it is closed again.
    expect((await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/reopen`, { reason: 'Customer complaint on MET-31', signature: sig('qa1') })).statusCode).toBe(200);
    expect(await detail(number)).toMatchObject({ status: 'closure', closed_by: null, closed_at: null, closed_by_employee_id: null });
  });

  it('D-74: deviation_v1 and deviation_detail_v1 give the equipment of the report at their end (code picked, name typed, or none)', async () => {
    const picked = (await call(t.app, c.us1!, 'POST', '/api/deviations', report({ equipment: 'EQ-BLD-01' }))).json() as { number: string };
    const typed = (await call(t.app, c.us1!, 'POST', '/api/deviations', report({ equipment: 'Old sifter in the corridor', equipmentNotListed: true }))).json() as { number: string };
    const none = (await call(t.app, c.us1!, 'POST', '/api/deviations', report())).json() as { number: string };
    const dv = async (n: string) => t.owner.unsafe(`select * from ${schema}_report.deviation_v1 where number = $1`, [n]);
    expect(await dv(picked.number)).toHaveLength(1);
    expect((await dv(picked.number))[0]).toMatchObject({ batch: 'MET-31', equipment_code: 'EQ-BLD-01', equipment_not_listed: false });
    expect(await detail(picked.number)).toMatchObject({ equipment_code: 'EQ-BLD-01', equipment_not_listed: false });
    expect((await dv(typed.number))[0]).toMatchObject({ equipment_code: null, equipment_name: 'Old sifter in the corridor', equipment_not_listed: true });
    expect(await detail(typed.number)).toMatchObject({ equipment_code: null, equipment_name: 'Old sifter in the corridor', equipment_not_listed: true });
    expect((await dv(none.number))[0]).toMatchObject({ equipment_code: null, equipment_name: null, equipment_not_listed: false });
    // Columns added at the end: the earlier ones keep their places.
    const cols = (await t.owner.unsafe(`select column_name as c from information_schema.columns where table_schema = $1 and table_name = 'deviation_v1' order by ordinal_position`, [`${schema}_report`])).map((r) => r.c);
    expect(cols.slice(0, 13)).toEqual(['number', 'status', 'classification', 'opened_at', 'closed_at', 'product', 'batch', 'batch_norm', 'outcome', 'read_at', 'data_as_of', 'title', 'source_ref']);
    expect(cols.slice(13)).toEqual(['equipment_code', 'equipment_name', 'equipment_not_listed']);
  });

  it('DV-08: a minor deviation closed without a CAPA shows QA\'s reason; no other batch checked shows why', async () => {
    const r = await call(t.app, c.us1!, 'POST', '/api/deviations', report({ title: 'Label smudge' }));
    const { id, number } = r.json() as { id: number; number: string };
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, { classification: 'minor', typeId, impact: 'Cosmetic only.', investigatorId: ids.us2, productBatchChecked: true });
    expect((await call(t.app, c.us2!, 'POST', `/api/deviations/${id}/investigate`, {
      data: { ...TOOLS, rootCause: 'Ink roller dirty.', otherBatches: [], noOtherReason: 'Roller cleaned before the next batch.', conclusion: 'Relabel.' }, signature: sig('us2') })).statusCode).toBe(200);
    expect((await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/close`, { data: { summary: 'Relabelled.', noCapaReason: 'Roller cleaning added to the shift check already.',
      finalImpact: { productQuality: 'no', patientSafety: 'no', otherBatches: 'no', notes: 'None.' } }, signature: sig('qa1') })).statusCode).toBe(200);
    expect(await detail(number)).toMatchObject({ status: 'closed', capa_numbers: [], other_batches: [], no_other_batches_reason: 'Roller cleaned before the next batch.',
      no_capa_reason: 'Roller cleaning added to the shift check already.' });
  });

  it('DV-02: a planned deviation shows its QA approval signer and time', async () => {
    const r = await call(t.app, c.us1!, 'POST', '/api/deviations', report({ planned: true, plannedReason: 'Alternate punch set while the usual one is polished.' }));
    const { id, number } = r.json() as { id: number; number: string };
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, { classification: 'minor', typeId, impact: 'None expected.', investigatorId: ids.us2, productBatchChecked: true });
    const d = (await call(t.app, c.qa1!, 'GET', `/api/deviations/${id}`)).json();
    expect((await call(t.app, c.qa2!, 'POST', `/api/deviations/${id}/approve`, { ...sig('qa2'), contentHash: d.approvalHash })).statusCode).toBe(200);
    const row = await detail(number);
    expect(row).toMatchObject({ planned: true, status: 'investigation', approved_by: 'QA2', approved_by_employee_id: await emp('qa2'),
      investigation_signed_by_employee_id: null, closed_by_employee_id: null });
    expect(row.approved_at).toEqual(await signedAt('approved'));
  });

  it('DV-09: report.capa_v1 gives the effectiveness check (due, when, result) and the closing signature, columns added at the end', async () => {
    const cols = (await t.owner.unsafe(`select column_name from information_schema.columns where table_schema = $1 and table_name = 'capa_v1' order by ordinal_position`, [`${schema}_report`])).map((x) => x.column_name);
    expect(cols).toEqual(['number', 'status', 'due_date', 'deviation_number', 'description', 'source', 'read_at', 'data_as_of',
      'effectiveness_mode', 'effectiveness_due', 'effectiveness_checked_at', 'effectiveness_result', 'effectiveness_note', 'verified_by', 'verified_at', 'closed_by', 'closed_at',
      'original_due_date', 'due_date_extensions']);

    // A dedicated check: verified by QA1, found not effective and closed by QA2.
    const a = (await call(t.app, c.qa1!, 'POST', '/api/capas', { source: 'audit', sourceRef: 'IA-2026-11 finding 2', type: 'preventive', strength: 'strong', description: 'Interlock the feeder speed', ownerId: ids.us3, dueDate: inDays(20) })).json();
    expect(await capaRow(a.number)).toMatchObject({ status: 'open', effectiveness_mode: null, effectiveness_due: null, verified_by: null, closed_by: null });
    // Due date moved later twice, earlier once: two extensions; the original stays.
    for (const d of [inDays(30), inDays(45), inDays(25)])
      expect((await call(t.app, c.qa1!, 'POST', `/api/capas/${a.id}/due-date`, { dueDate: d, reason: 'Parts on order' })).statusCode).toBe(200);
    const moved = await capaRow(a.number);
    expect([moved.original_due_date.toISOString().slice(0, 10), moved.due_date_extensions]).toEqual([inDays(20), 2]);
    await call(t.app, c.us3!, 'POST', `/api/capas/${a.id}/done`, { note: 'Interlock installed, change CC-77.' });
    const due = inDays(40);
    expect((await call(t.app, c.qa1!, 'POST', `/api/capas/${a.id}/verify`, { effectiveness: { mode: 'check', checkDue: due, how: 'No drift in 10 batches.' }, versionId: await latestVersion(a.id), signature: sig('qa1') })).statusCode).toBe(200);
    let row = await capaRow(a.number);
    expect(row).toMatchObject({ status: 'check', effectiveness_mode: 'check', effectiveness_checked_at: null, effectiveness_result: null, verified_by: 'QA1', closed_by: null, closed_at: null });
    expect(row.effectiveness_due.toISOString().slice(0, 10)).toBe(due);
    expect((await call(t.app, c.qa2!, 'POST', `/api/capas/${a.id}/check`, { effective: false, note: 'Drift again in batch 4.', versionId: await latestVersion(a.id), signature: sig('qa2') })).statusCode).toBe(200);
    row = await capaRow(a.number);
    expect(row).toMatchObject({ status: 'closed', effectiveness_result: 'not_effective', effectiveness_note: 'Drift again in batch 4.', verified_by: 'QA1', closed_by: 'QA2' });
    expect(row.closed_at).toEqual(row.effectiveness_checked_at);
    expect(row.closed_at).toEqual(await signedAt('closed'));

    // Monitored through the trend: closed at verification, no dedicated check.
    const b = (await call(t.app, c.qa1!, 'POST', '/api/capas', { source: 'other', sourceRef: 'Management review action 2', type: 'corrective', strength: 'weak', description: 'Retrain operators', ownerId: ids.us3, dueDate: inDays(20) })).json();
    await call(t.app, c.us3!, 'POST', `/api/capas/${b.id}/done`, { note: 'Training done.' });
    await call(t.app, c.qa1!, 'POST', `/api/capas/${b.id}/verify`, { effectiveness: { mode: 'trend', reason: 'Low risk; yearly review.' }, versionId: await latestVersion(b.id), signature: sig('qa1') });
    row = await capaRow(b.number);
    expect(row).toMatchObject({ status: 'closed', effectiveness_mode: 'trend', effectiveness_due: null, effectiveness_checked_at: null, effectiveness_result: null, closed_by: 'QA1' });
    expect(row.closed_at).toEqual(row.verified_at);
  });

  it('DV-15: deviation_detail_v1 is not open to the report roles or the public: only granted readers see it', async () => {
    for (const role of ['capa_report', 'deviation_report']) {
      const r = await t.owner.begin(async (tx) => {
        await tx.unsafe(`set local role ${role}`);
        return tx.unsafe(`select * from ${schema}_report.deviation_detail_v1`);
      }).then(() => 'ok', (e: Error) => e.message);
      expect(r).toMatch(/permission denied/);
    }
  });
});
