import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROOF_SECONDS } from '../server/signatures.js';
import { sealPending } from '../server/routes/auth.js';
import { call, directory, proofFor, sig, freshApp, login, seedUser, TEST_PROOF_KEY, type TestApp } from './helpers.js';

let t: TestApp;
const c: Record<string, string> = {};
const ids: Record<string, number> = {};
let areaId: number;
let typeId: number;

beforeAll(async () => {
  t = await freshApp();
  for (const [u, roles] of [['admin1', ['admin']], ['qa1', ['qa', 'user']], ['qa2', ['qa', 'user']], ['us1', ['user']], ['us2', ['user']]] as const) {
    ids[u] = await seedUser(t.owner, u, [...roles]);
    c[u] = (await login(t.app, u)).cookie;
  }
  areaId = (await call(t.app, c.admin1!, 'POST', '/api/areas', { name: 'Granulation' })).json().id;
  typeId = (await call(t.app, c.admin1!, 'POST', '/api/deviation-types', { name: 'Process' })).json().id;
});
afterAll(() => t.close());

const report = (over: object = {}) => ({
  planned: false,
  title: 'Mixer stopped during granulation',
  description: 'The RMG stopped for 10 minutes due to a power dip.',
  areaId,
  equipment: 'RMG-01',
  eventAt: new Date(Date.now() - 3600_000).toISOString(),
  products: [{ product: 'Paracetamol 500 mg', batch: 'PCM-2401' }],
  initialImpact: { productQuality: 'unknown', patientSafety: 'no', otherBatches: 'unknown', notes: 'Being assessed.' }, immediateAction: 'Restarted after QA informed.',
  ...over,
});
const classify = (over: object = {}) => ({
  classification: 'major', typeId, impact: 'Granule moisture to be checked.', investigatorId: ids.us2, productBatchChecked: true, ...over,
});
const reportAs = async (user: string, over: object = {}) => {
  const res = await call(t.app, c[user]!, 'POST', '/api/deviations', report(over));
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: number; number: string };
};
const get = async (id: number, user = 'qa1') => (await call(t.app, c[user]!, 'GET', `/api/deviations/${id}`)).json();

describe('report', () => {
  it('DV-01: anyone reports a deviation and gets a sequential number that is never reused', async () => {
    const a = await reportAs('us1');
    const b = await reportAs('us1');
    const year = new Date().getFullYear();
    expect(a.number).toMatch(new RegExp(`^DEV-${year}-\\d{4}$`));
    expect(Number(b.number.slice(-4))).toBe(Number(a.number.slice(-4)) + 1);
    expect((await get(a.id)).step).toBe('classification');
  });

  it('DV-01: the reporter gives an initial impact assessment (three answers and a note); the action time cannot be in the future', async () => {
    const missing = await call(t.app, c.us1!, 'POST', '/api/deviations', report({ initialImpact: undefined }));
    expect(missing.statusCode).toBe(400);
    const partial = await call(t.app, c.us1!, 'POST', '/api/deviations', report({ initialImpact: { productQuality: 'yes', patientSafety: 'maybe', otherBatches: 'no', notes: '' } }));
    expect(partial.json().problems).toEqual(expect.arrayContaining([expect.stringMatching(/patient safety/), expect.stringMatching(/short assessment/)]));
    const future = await call(t.app, c.us1!, 'POST', '/api/deviations', report({ actionTakenAt: new Date(Date.now() + 3_600_000).toISOString() }));
    expect(future.json().problems).toEqual([expect.stringMatching(/action was taken cannot be in the future/)]);
    const ok = await call(t.app, c.us1!, 'POST', '/api/deviations', report({ actionTakenAt: new Date(Date.now() - 300_000).toISOString() }));
    expect(ok.statusCode, ok.body).toBe(201);
    const d = (await call(t.app, c.us1!, 'GET', `/api/deviations/${ok.json().id}`)).json();
    expect(d.sections[0].data.initialImpact).toMatchObject({ productQuality: 'unknown', patientSafety: 'no' });
  });

  it('DV-01: required fields, and product/batch or an explicit "none"', async () => {
    for (const bad of [{ title: '' }, { immediateAction: '' }, { products: [] }, { areaId: 999999 }]) {
      expect((await call(t.app, c.us1!, 'POST', '/api/deviations', report(bad))).statusCode).toBe(400);
    }
    const none = await call(t.app, c.us1!, 'POST', '/api/deviations', report({ products: [], noBatch: true }));
    expect(none.statusCode).toBe(201);
  });

  it('DV-01: a planned deviation needs the reason for it', async () => {
    const res = await call(t.app, c.us1!, 'POST', '/api/deviations', report({ planned: true }));
    expect(res.statusCode).toBe(400);
    expect(res.json().problems).toContain('Give the reason for the planned deviation.');
  });

  it('DV-13: the event time cannot be in the future; the report time is server time', async () => {
    const future = await call(t.app, c.us1!, 'POST', '/api/deviations', report({ eventAt: new Date(Date.now() + 3600_000).toISOString() }));
    expect(future.statusCode).toBe(400);
    const { id } = await reportAs('us1');
    const d = await get(id);
    expect(Math.abs(new Date(d.reportedAt).getTime() - Date.now())).toBeLessThan(60_000);
  });

  it('DV-18 PL-01: reporting needs deviations.deviation.report; the old Admin codes (audit, settings) do not give it', async () => {
    expect((await call(t.app, c.admin1!, 'POST', '/api/deviations', report())).statusCode).toBe(403);
  });
});

describe('classify', () => {
  it('DV-03: QA classifies; the target date follows the classification and the investigation step opens', async () => {
    const { id } = await reportAs('us1');
    const res = await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify());
    expect(res.statusCode, res.body).toBe(200);
    const d = await get(id);
    expect(d).toMatchObject({ step: 'investigation', classification: 'major', investigator: 'US2' });
    const expected = new Date(new Date(d.reportedAt).getTime() + 30 * 86400_000 + 5.5 * 3600_000).toISOString().slice(0, 10);
    expect(d.targetDate).toBe(expected);
  });

  it('DV-03: a plain user cannot classify', async () => {
    const { id } = await reportAs('us1');
    expect((await call(t.app, c.us2!, 'POST', `/api/deviations/${id}/classify`, classify())).statusCode).toBe(403);
  });

  it('DV-20: the reporter cannot classify their own deviation, and product/batch must be confirmed', async () => {
    const { id } = await reportAs('qa1');
    const own = await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify());
    expect(own.statusCode).toBe(403);
    expect(own.json().error).toBe('reporter_cannot_classify');
    const unchecked = await call(t.app, c.qa2!, 'POST', `/api/deviations/${id}/classify`, classify({ productBatchChecked: false }));
    expect(unchecked.statusCode).toBe(400);
    expect((await call(t.app, c.qa2!, 'POST', `/api/deviations/${id}/classify`, classify())).statusCode).toBe(200);
  });

  it('DV-20: a batch picked from, or pulled by, a TrueBatch product is checked automatically; QA ticks only for a typed batch (D-58)', async () => {
    const own = async (id: number) => (await t.owner<{ data: Record<string, unknown> }[]>`
      select data from latest_sections where deviation_id = ${id} and kind = 'classification'`)[0]!.data;
    // Picked: no tick needed; stored as checked automatically.
    const { id: picked } = await reportAs('us1');
    await t.owner`update batches set batch_typed = false where deviation_id = ${picked}`;
    expect((await call(t.app, c.qa2!, 'POST', `/api/deviations/${picked}/classify`, classify({ productBatchChecked: false }))).statusCode).toBe(200);
    expect(await own(picked)).toMatchObject({ productBatchChecked: false, batchCheck: 'picked' });
    // No product or batch concerned: nothing to tick.
    const { id: none } = await reportAs('us1', { products: [], noBatch: true });
    expect((await call(t.app, c.qa2!, 'POST', `/api/deviations/${none}/classify`, classify({ productBatchChecked: undefined }))).statusCode).toBe(200);
    expect(await own(none)).toMatchObject({ batchCheck: 'none' });
    // Typed by hand: the tick stays, also on a correction.
    const { id: typed } = await reportAs('us1');
    expect((await call(t.app, c.qa2!, 'POST', `/api/deviations/${typed}/classify`, classify({ productBatchChecked: false }))).json().problems).toEqual(['Confirm that product and batch were checked.']);
    expect((await call(t.app, c.qa2!, 'POST', `/api/deviations/${typed}/classify`, classify())).statusCode).toBe(200);
    expect(await own(typed)).toMatchObject({ productBatchChecked: true, batchCheck: 'qa' });
    const fix = await call(t.app, c.qa2!, 'POST', `/api/deviations/${typed}/correct`, { kind: 'classification', reason: 'Type corrected', data: classify({ productBatchChecked: false }) });
    expect(fix.statusCode).toBe(400);
  });

  it('DV-19: a deviation is classified only once in its classification step', async () => {
    const { id } = await reportAs('us1');
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify());
    expect((await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify())).statusCode).toBe(409);
  });

  it('target closure days come from the settings, which Admin changes with a reason (audited)', async () => {
    const put = await call(t.app, c.admin1!, 'PUT', '/api/settings', { siteName: 'Plant 1', targetDaysMinor: 10, targetDaysMajor: 30, targetDaysCritical: 15, reason: 'SOP QA-012 rev 3' });
    expect(put.statusCode).toBe(200);
    const { id } = await reportAs('us1');
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify({ classification: 'minor' }));
    const d = await get(id);
    const days = (new Date(d.targetDate).getTime() - new Date(new Date(d.reportedAt).getTime() + 5.5 * 3600_000).setUTCHours(0, 0, 0, 0)) / 86400_000;
    expect(days).toBe(10);
    const [row] = await t.owner`select * from audit_log where action = 'settings.updated'`;
    expect(row!.reason).toBe('SOP QA-012 rev 3');
  });
});

describe('planned deviations', () => {
  const planned = () => reportAs('us1', { planned: true, plannedReason: 'Alternate sieve size while the 1.0 mm sieve is repaired.' });

  it('DV-02: a planned deviation waits for QA approval with an e-signature before it proceeds', async () => {
    const { id } = await planned();
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify({ classification: 'minor' }));
    let d = await get(id);
    expect(d.step).toBe('approval');
    const bad = await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/approve`, { proof: 'not-a-proof', contentHash: d.approvalHash });
    expect(bad.statusCode).toBe(401);
    const ok = await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/approve`, { ...sig('qa1'), contentHash: d.approvalHash });
    expect(ok.statusCode, ok.body).toBe(200);
    d = await get(id);
    expect(d.step).toBe('investigation');
    expect(d.signatures).toEqual([expect.objectContaining({ meaning: 'classified', printedName: 'QA1' }), expect.objectContaining({ meaning: 'approved', printedName: 'QA1' })]);
  });

  it('DV-02: QA can reject a planned deviation with a reason; a plain user cannot approve', async () => {
    const { id } = await planned();
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify({ classification: 'minor' }));
    const d = await get(id);
    expect((await call(t.app, c.us2!, 'POST', `/api/deviations/${id}/approve`, { ...sig('us2'), contentHash: d.approvalHash })).statusCode).toBe(403);
    const res = await call(t.app, c.qa2!, 'POST', `/api/deviations/${id}/reject`, { ...sig('qa2'), contentHash: d.approvalHash, reason: 'Use the spare sieve instead.' });
    expect(res.statusCode).toBe(200);
    expect((await get(id)).step).toBe('rejected');
  });

  it('DV-16: a signature is refused when the content changed since it was shown', async () => {
    const { id } = await planned();
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify({ classification: 'minor' }));
    const res = await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/approve`, { ...sig('qa1'), contentHash: 'a'.repeat(64) });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('content_changed');
  });

  it('DV-18 PL-05: an approval signature needs deviations.deviation.approve at core; a refused one is audited', async () => {
    const { id } = await planned();
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify({ classification: 'minor' }));
    const hash = (await get(id)).approvalHash;
    // Revoked at core since sign-on: the session still holds the code, the fresh proof does not.
    const p = directory.get('qa2')!;
    const before = p.permissions;
    p.permissions = before.filter((x) => x !== 'deviations.deviation.approve');
    const res = await call(t.app, c.qa2!, 'POST', `/api/deviations/${id}/approve`, { ...sig('qa2'), contentHash: hash });
    p.permissions = before;
    expect(res.statusCode).toBe(401);
    const [row] = await t.owner`select reason from audit_log where action = 'signature.failed' and object_id = ${String(id)}`;
    expect(row!.reason).toContain('no deviations.deviation.approve at core');
  });
});

describe('lists and search', () => {
  it('waiting for me: QA sees deviations to classify except their own; the investigator sees theirs', async () => {
    const own = await reportAs('qa1');
    const other = await reportAs('us1');
    const list = (await call(t.app, c.qa1!, 'GET', '/api/deviations?view=mine')).json() as { id: number }[];
    expect(list.map((d) => d.id)).toContain(other.id);
    expect(list.map((d) => d.id)).not.toContain(own.id);
    await call(t.app, c.qa2!, 'POST', `/api/deviations/${other.id}/classify`, classify());
    const inv = (await call(t.app, c.us2!, 'GET', '/api/deviations?view=mine')).json() as { id: number }[];
    expect(inv.map((d) => d.id)).toContain(other.id);
  });

  it('DV-11: the search finds a deviation by batch number, ignoring case, spaces and dashes', async () => {
    const { id } = await reportAs('us1', { products: [{ product: 'Ibuprofen 400', batch: 'IBU-77/A' }] });
    const res = (await call(t.app, c.us2!, 'GET', '/api/deviations?view=all&q=ibu77a')).json() as { id: number }[];
    expect(res.map((d) => d.id)).toEqual([id]);
  });

  it('overdue: past the target date and still open, listed first; QA can move the date with a reason', async () => {
    const { id } = await reportAs('us1');
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify());
    await t.owner`update deviations set target_date = current_date - 3 where id = ${id}`;
    const overdue = (await call(t.app, c.us1!, 'GET', '/api/deviations?view=overdue')).json() as { id: number; overdue: boolean }[];
    expect(overdue[0]).toMatchObject({ id, overdue: true });
    const later = new Date(Date.now() + 10 * 86400_000).toISOString().slice(0, 10);
    expect((await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/target-date`, { targetDate: later, reason: '' })).statusCode).toBe(400);
    expect((await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/target-date`, { targetDate: later, reason: 'Waiting for lab result' })).statusCode).toBe(200);
    const d = await get(id);
    expect(d).toMatchObject({ targetDate: later, overdue: false });
    expect(d.sections.find((s: { kind: string }) => s.kind === 'target_date').data.previous).not.toBe(later);
  });
});

describe('records', () => {
  it('DV-14: the application cannot change or delete section versions, batches or signatures', async () => {
    const { id } = await reportAs('us1');
    for (const stmt of [
      t.sql`update sections set data = '{}' where deviation_id = ${id}`,
      t.sql`delete from sections where deviation_id = ${id}`,
      t.sql`delete from batches where deviation_id = ${id}`,
      t.sql`delete from signatures`,
      t.sql`delete from deviations where id = ${id}`,
    ]) await expect(stmt).rejects.toThrow(/permission denied/);
  });

  it('DV-15: reporting and classifying are in the history with the actor', async () => {
    const { id } = await reportAs('us1');
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify());
    const d = await get(id);
    expect(d.history.map((h: { action: string; actor: string }) => [h.action, h.actor])).toEqual([
      ['deviation.reported', 'US1'],
      ['signed.classified', 'QA1'],
      ['deviation.classified', 'QA1'],
    ]);
  });
});

describe('review fixes (S2)', () => {
  it('an impossible or too-early target date is refused; none can be set while approval is pending', async () => {
    const { id } = await reportAs('us1');
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify());
    expect((await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/target-date`, { targetDate: '2026-02-30', reason: 'x' })).statusCode).toBe(400);
    expect((await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/target-date`, { targetDate: '1990-01-01', reason: 'x' })).statusCode).toBe(400);
    const p = await reportAs('us1', { planned: true, plannedReason: 'Trial' });
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${p.id}/classify`, classify({ classification: 'minor' }));
    const later = new Date(Date.now() + 40 * 86400_000).toISOString().slice(0, 10);
    expect((await call(t.app, c.qa1!, 'POST', `/api/deviations/${p.id}/target-date`, { targetDate: later, reason: 'x' })).statusCode).toBe(409);
  });

  it('DV-02: the person who reported a planned deviation cannot approve it', async () => {
    const p = await reportAs('qa1', { planned: true, plannedReason: 'Trial' });
    await call(t.app, c.qa2!, 'POST', `/api/deviations/${p.id}/classify`, classify({ classification: 'minor' }));
    const hash = (await get(p.id)).approvalHash;
    const res = await call(t.app, c.qa1!, 'POST', `/api/deviations/${p.id}/approve`, { ...sig('qa1'), contentHash: hash });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('reporter_cannot_approve');
  });

  it('DV-11: a batch number needs letters or digits; "%" or "/" in the search match nothing special', async () => {
    expect((await call(t.app, c.us1!, 'POST', '/api/deviations', report({ products: [{ product: 'X', batch: '--' }] }))).statusCode).toBe(400);
    const all = (await call(t.app, c.us1!, 'GET', '/api/deviations?view=all')).json().length;
    expect(all).toBeGreaterThan(0);
    for (const q of ['%', '/', '_']) {
      expect((await call(t.app, c.us1!, 'GET', `/api/deviations?view=all&q=${encodeURIComponent(q)}`)).json()).toHaveLength(0);
    }
  });

  it('area and type names stay unique regardless of case, also when renamed', async () => {
    const id = (await call(t.app, c.admin1!, 'POST', '/api/areas', { name: 'Coating' })).json().id;
    expect((await call(t.app, c.admin1!, 'PATCH', `/api/areas/${id}`, { name: 'granulation', reason: 'x' })).statusCode).toBe(409);
    expect((await call(t.app, c.admin1!, 'POST', '/api/areas', { name: 'COATING' })).statusCode).toBe(409);
  });

  it('DV-03: an Admin adds the usual deviation types in one click (audited; missing ones only), so QA can classify', async () => {
    expect((await call(t.app, c.qa1!, 'POST', '/api/deviation-types/defaults')).statusCode).toBe(403);
    await call(t.app, c.admin1!, 'POST', '/api/deviation-types', { name: 'equipment' });   // already there under another case
    const first = await call(t.app, c.admin1!, 'POST', '/api/deviation-types/defaults');
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().added).toEqual(['Process (manufacturing)', 'Packing', 'QC laboratory', 'Facility / utility', 'Material', 'Documentation', 'Other']);
    expect((await call(t.app, c.admin1!, 'POST', '/api/deviation-types/defaults')).json().added).toEqual([]);
    const types = (await call(t.app, c.qa1!, 'GET', '/api/deviation-types')).json() as { id: number; name: string; labOos: boolean }[];
    expect(types.filter((x) => x.labOos).map((x) => x.name)).toEqual(['QC laboratory']);
    const audited = await t.owner`select count(*)::int as n from audit_log where action = 'deviation_type.created' and (new_value->>'default')::boolean`;
    expect(audited[0]!.n).toBe(7);
    const id = (await call(t.app, c.us1!, 'POST', '/api/deviations', report())).json().id;
    const res = await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, {
      classification: 'minor', typeId: types.find((x) => x.name === 'Process (manufacturing)')!.id, impact: 'This batch only.', investigatorId: ids.us2, productBatchChecked: true });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('R8-5 admin / system accounts and people without a Deviations right are not offered as investigator or CAPA owner', async () => {
    const sa = await seedUser(t.owner, 'superadmin', ['qa']);
    const none = await seedUser(t.owner, 'noright', ['user']);
    directory.get('noright')!.permissions = ['qms.document.read'];   // core took the Deviations rights away
    const people = (await call(t.app, c.qa1!, 'GET', '/api/people')).json() as { id: number }[];
    expect(people.map((p) => p.id)).toContain(ids.us2);
    expect(people.map((p) => p.id)).not.toContain(sa);
    expect(people.map((p) => p.id)).not.toContain(none);
  });

  it('PL-08 refuses an inactive or unknown item: a person core lists as inactive is not offered or accepted as investigator', async () => {
    const locked = await seedUser(t.owner, 'lockedinv', ['user']);
    directory.get('lockedinv')!.active = false;   // deactivated in core (PL-08)
    const people = (await call(t.app, c.qa1!, 'GET', '/api/people')).json() as { id: number }[];
    expect(people.map((p) => p.id)).not.toContain(locked);
    const { id } = await reportAs('us1');
    expect((await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify({ investigatorId: locked }))).statusCode).toBe(400);
  });
});

describe('e-signatures through core re-authentication (DV-16, DV-17, PL-05)', () => {
  const awaitingApproval = async () => {
    const { id } = await reportAs('us1', { planned: true, plannedReason: 'Alternate sieve size while the 1.0 mm sieve is repaired.' });
    await call(t.app, c.qa1!, 'POST', `/api/deviations/${id}/classify`, classify({ classification: 'minor' }));
    return { id, hash: (await get(id)).approvalHash as string };
  };
  const approve = (id: number, hash: string, proof: string) =>
    call(t.app, c.qa2!, 'POST', `/api/deviations/${id}/approve`, { proof, contentHash: hash });
  const failures = (id: number) => t.owner`select reason from audit_log where action = 'signature.failed' and object_id = ${String(id)}`;

  it('PL-05 a signature needs a fresh password at core and is the signed-in person; a bad proof is audited and signs nothing', async () => {
    const cases: [string, string][] = [
      ['invalid proof', 'not-a-proof'],
      ['proof expired', proofFor('qa2', Date.now() - (PROOF_SECONDS + 5) * 1000)],
      ['signed by another person', proofFor('qa1')],
      ['proof for another meaning', proofFor('qa2', undefined, ['closed'])],
    ];
    for (const [why, proof] of cases) {
      const { id, hash } = await awaitingApproval();
      expect((await approve(id, hash, proof)).statusCode, why).toBe(401);
      expect((await failures(id))[0]!.reason).toContain(why);
      expect((await get(id)).step).toBe('approval');
    }
  });

  it('PL-05 a signing proof is spent by the save that used it; content that changed does not spend it', async () => {
    const first = await awaitingApproval();
    const proof = proofFor('qa2');
    expect((await approve(first.id, 'a'.repeat(64), proof)).statusCode).toBe(409);
    expect((await approve(first.id, first.hash, proof)).statusCode).toBe(200);
    const again = await awaitingApproval();
    expect((await approve(again.id, again.hash, proof)).statusCode).toBe(401);
    expect((await failures(again.id))[0]!.reason).toContain('proof already used');
  });

  it('PL-05 /sign asks core for the signed-in person\'s password again and hands the sign window a signing proof', async () => {
    const start = await call(t.app, c.qa2!, 'GET', '/sign?meanings=approved');
    expect(start.statusCode).toBe(302);
    const pending = start.cookies.find((x) => x.name === 'signon');
    const page = await t.app.inject({ method: 'GET', url: String(start.headers.location), headers: { cookie: `signon=${pending!.value}` } });
    expect(page.headers['cache-control']).toBe('no-store');
    const proof = /"signProof":"([^"]+)"/.exec(page.body)?.[1];
    const { id, hash } = await awaitingApproval();
    expect((await approve(id, hash, proof!)).statusCode).toBe(200);
    expect((await call(t.app, c.qa2!, 'GET', '/sign?meanings=reviewed')).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'GET', url: '/sign?meanings=approved' })).statusCode).toBe(401);
  });

  it('PL-05 a signature is refused when core did not ask for the password again after it started (auth_time)', async () => {
    const start = await call(t.app, c.qa2!, 'GET', '/sign?meanings=approved');
    const [state, verifier] = start.cookies.find((x) => x.name === 'signon')!.value.split('.');
    const late = sealPending(TEST_PROOF_KEY, `${state}.${verifier}.sign.${Date.now() + 60_000}.approved`);
    const page = await t.app.inject({ method: 'GET', url: String(start.headers.location), headers: { cookie: `signon=${late}` } });
    expect(page.body).toContain('not asked for again');
    expect(page.body).not.toContain('signProof');
  });

  it('MED-01 PL-05: a forged sign-on cookie with startedAt=0 is refused', async () => {
    const start = await call(t.app, c.qa2!, 'GET', '/sign?meanings=approved');
    const [state, verifier] = start.cookies.find((x) => x.name === 'signon')!.value.split('.');
    const forged = `${state}.${verifier}.sign.0.approved`;
    const page = await t.app.inject({ method: 'GET', url: String(start.headers.location), headers: { cookie: `signon=${forged}` } });
    expect(page.statusCode).toBe(400);
    expect(page.body).not.toContain('signProof');
    const empty = sealPending(TEST_PROOF_KEY, `${state}.${verifier}.sign..approved`);
    const again = await t.app.inject({ method: 'GET', url: String(start.headers.location), headers: { cookie: `signon=${empty}` } });
    expect(again.body).toContain('not asked for again');
    expect(again.body).not.toContain('signProof');
  });

  it('PL-01 (D-43) the old Admin block is gone: a person holding deviations.deviation.approve signs, whatever else they hold', async () => {
    await seedUser(t.owner, 'adminqa', ['admin', 'qa']);
    const cookie = (await login(t.app, 'adminqa')).cookie;
    const { id, hash } = await awaitingApproval();
    const res = await call(t.app, cookie, 'POST', `/api/deviations/${id}/approve`, { proof: proofFor('adminqa'), contentHash: hash });
    expect(res.statusCode, res.body).toBe(200);
  });
});
