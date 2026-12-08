import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Sql, Tx } from '../db.js';
import { audit } from '../audit.js';
import type { Sources } from '../readers/fetch.js';
import { checkPlace } from '../readers/place.js';
import { roomArea, type Room } from '../readers/masterdata.js';
import { confirmPicks } from '../readers/picks.js';
import type { BatchProduct } from '../readers/truebatch.js';
import type { OosRef } from '../readers/lims.js';
import { CANCELLED, capasFor, QMS_OFF } from '../readers/qms.js';
import { assignable } from '../people.js';
import { INVESTIGATES, can, parseId, requirePermission, type SessionUser } from '../auth.js';
import { authenticateSigner, contentHash, sign, signBody, SignError } from '../signatures.js';
import {
  addSection, applyContext, CONCLUSION_REQUIRED, ended, checkClassification, classificationData, contextProblems, investigationContext, investigationData, investigationDraft, latestId, recomputeStep, reportData, targetDate, writeBatches, ownRows,
  type ClassificationData, type InvestigationData, type ReportData, type Step,
} from '../deviations.js';

const credentials = signBody.omit({ contentHash: true });
const investigateBody = z.object({ data: z.unknown(), signature: credentials });
const correctBody = z.object({ kind: z.enum(['report', 'classification', 'investigation']), data: z.unknown(), reason: z.string().trim().min(1).max(2000) });
const uploadBody = z.object({
  filename: z.string().trim().min(1).max(200),
  mime: z.enum(['application/pdf', 'image/png', 'image/jpeg']),
  dataBase64: z.string().min(1).max(14_000_000),
});
const reasonBody = z.object({ reason: z.string().trim().min(1).max(2000) });
// DV-10: QA's closure. "No CAPA" is allowed only for a minor deviation, with a reason pointing to the immediate action (DV-08).
// D-39: QA's final impact assessment at closure. The same three questions as the reporter's initial one (D-34),
// now answered yes or no ("not known" is not a final answer), with QA's written assessment.
const finalAnswer = (q: string) => z.enum(['yes', 'no'], { error: () => `Final impact: ${q} Answer yes or no.` });
export const finalImpactData = z.object({
  productQuality: finalAnswer('product quality affected?'),
  patientSafety: finalAnswer('patient safety at risk?'),
  otherBatches: finalAnswer('other batches affected?'),
  notes: z.string().trim().min(1, 'Final impact: write the final assessment.').max(3000),
}, { error: (issue) => (issue.code === 'invalid_type' && issue.input === undefined ? 'Give the final impact assessment.' : undefined) });
const closureData = z.object({
  summary: z.string().trim().min(1, 'Write the closure summary.').max(5000),
  disposition: z.string().trim().max(2000).default(''),
  noCapaReason: z.string().trim().max(2000).default(''),
  // S14 (D-33): a critical deviation whose CAPAs are all weak closes only with QA's reason.
  weakCapaJustification: z.string().trim().max(2000).default(''),
  finalImpact: finalImpactData,
}).superRefine((d, ctx) => {
  // D-39: an affected product or other batches must say what happens to the batches.
  if ((d.finalImpact.productQuality === 'yes' || d.finalImpact.otherBatches === 'yes') && !d.disposition) {
    ctx.addIssue({ code: 'custom', path: ['disposition'], message: 'Product quality or other batches are affected: write the batch disposition.' });
  }
});
const closeBody = z.object({ data: z.unknown(), signature: credentials });
const reopenBody = z.object({ reason: z.string().trim().min(1).max(2000), signature: credentials });

interface Header { id: number; planned: boolean; reporter_id: number; step: Step; classification: string | null; investigator_id: number | null }
const lockHeader = async (tx: Tx, id: number) =>
  (await tx<Header[]>`select id::int, planned, reporter_id::int, step, classification, investigator_id::int
    from deviations where id = ${id} for update`)[0];


const problems = (e: z.ZodError) => e.issues.map((i) => i.message);
const signFail = (reply: FastifyReply, e: unknown) => {
  if (e instanceof SignError) return reply.code(e.code === 'wrong_credentials' ? 401 : 409).send({ error: e.code });
  throw e;
};
const otherRows = (d: InvestigationData) => d.otherBatches.map((b) => ({ product: b.product, batch: b.batch, outcome: b.outcome, role: 'other' as const }));

export function investigationRoutes(app: FastifyInstance, sql: Sql, sources: Sources = {}) {
  // The investigator, or whoever holds deviations.qa.oversee, acts on an investigation; QA's oversee code is enough on
  // its own (it does not also need investigation.write: e2e finding of 15 November).
  const actor = { preHandler: requirePermission(...INVESTIGATES) };
  const closer = { preHandler: requirePermission('deviations.deviation.close') };
  const investigates = (user: SessionUser, d: Header) => d.investigator_id === user.id || can(user, 'deviations.qa.oversee');
  const signer = (user: SessionUser, proof: { proof: string }, id: number, meaning: 'investigation_complete' | 'closed' | 'reopened') =>
    authenticateSigner(sql, app.proofKey, user, proof, { objectType: 'deviation', objectId: id, meaning,
      needs: meaning === 'investigation_complete' ? INVESTIGATES : 'deviations.deviation.close' });

  // DV-04 to DV-07: the investigator (or QA) writes and signs the investigation in one step.
  app.post<{ Params: { id: string } }>('/api/deviations/:id/investigate', actor, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = investigateBody.safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request' });
    const data = investigationData.safeParse(body.data.data);
    if (!data.success) return reply.code(400).send({ error: 'invalid_request', problems: problems(data.error) });
    const user = req.user as SessionUser;
    try {
      const signed = await signer(user, body.data.signature, id, 'investigation_complete');
      return await sql.begin(async (tx) => {
        const d = await lockHeader(tx, id);
        if (!d) return reply.code(404).send({ error: 'not_found' });
        if (d.step !== 'investigation') return reply.code(409).send({ error: 'wrong_step' });
        if (!investigates(user, d)) return reply.code(403).send({ error: 'not_investigator' });
        if (await latestId(tx, id, 'investigation')) return reply.code(409).send({ error: 'already_investigated' });
        // D-33: the KT checklist for lab / OOS types and the fault tree for critical deviations.
        const ctx = applyContext(data.data, await investigationContext(tx, id));
        if (ctx.problems.length) return reply.code(400).send({ error: 'invalid_request', problems: ctx.problems });
        const content = ctx.data;
        const section = await addSection(tx, id, 'investigation', content, user.id);
        await writeBatches(tx, id, section.id, otherRows(content));
        // The signer submitted this content in the same request, so the hash shown is the hash of what was sent.
        const shown = contentHash('section', section.id, content);
        await sign(tx, { signer: signed, shownHash: shown, objectType: 'section', objectId: section.id, meaning: 'investigation_complete', content });
        await tx`update deviations set step = 'closure' where id = ${id}`;
        await audit(tx, { actorId: user.id, action: 'deviation.investigated', objectType: 'section', objectId: section.id, new: content });
        return { step: 'closure' };
      });
    } catch (e) {
      return signFail(reply, e);
    }
  });

  // S13: lists what is still missing, so the investigator sees it before being asked to sign. Writes nothing.
  app.post<{ Params: { id: string } }>('/api/deviations/:id/investigation/check', actor, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = z.object({ data: z.unknown() }).safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request' });
    const [exists] = await sql`select 1 from deviations where id = ${id}`;
    if (!exists) return reply.code(404).send({ error: 'not_found' });
    const data = investigationData.safeParse(body.data.data);
    const found = data.success ? [] : problems(data.error);
    found.push(...contextProblems((body.data.data ?? {}) as { kt?: unknown; faultTree?: unknown }, await investigationContext(sql, id)));
    return { problems: [...new Set(found)] };
  });

  // S13 (D-35): save the investigation form as a draft while investigating. A draft is a section version
  // (insert-only, audited) but is never signed and never moves the step; signing stores the checked investigation.
  app.post<{ Params: { id: string } }>('/api/deviations/:id/investigation/draft', actor, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = z.object({ data: investigationDraft }).safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request', problems: body.success ? [] : problems(body.error) });
    const user = req.user as SessionUser;
    return sql.begin(async (tx) => {
      const d = await lockHeader(tx, id);
      if (!d) return reply.code(404).send({ error: 'not_found' });
      if (d.step !== 'investigation' || (await latestId(tx, id, 'investigation'))) return reply.code(409).send({ error: 'wrong_step' });
      if (!investigates(user, d)) return reply.code(403).send({ error: 'not_investigator' });
      const prev = await latestId(tx, id, 'investigation_draft');
      const section = await addSection(tx, id, 'investigation_draft', body.data.data, user.id, prev ? 'Draft saved' : null);
      await audit(tx, { actorId: user.id, action: 'investigation.draft_saved', objectType: 'section', objectId: section.id });
      return { version: section.version };
    });
  });

  // Signs the latest investigation version again after a correction (DV-14, DV-16).
  app.post<{ Params: { id: string } }>('/api/deviations/:id/investigation/sign', actor, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = signBody.safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request' });
    const user = req.user as SessionUser;
    try {
      const signed = await signer(user, body.data, id, 'investigation_complete');
      return await sql.begin(async (tx) => {
        const d = await lockHeader(tx, id);
        if (!d) return reply.code(404).send({ error: 'not_found' });
        if (d.step !== 'investigation') return reply.code(409).send({ error: 'wrong_step' });
        if (!investigates(user, d)) return reply.code(403).send({ error: 'not_investigator' });
        const [s] = await tx<{ id: number; data: unknown }[]>`select id::int, data from latest_sections where deviation_id = ${id} and kind = 'investigation'`;
        if (!s) return reply.code(409).send({ error: 'wrong_step' });
        // The classification or type may have changed since the correction (D-33).
        const missingNow = contextProblems(s.data as InvestigationData, await investigationContext(tx, id));
        if (missingNow.length) return reply.code(409).send({ error: 'tools_missing', problems: [...missingNow, 'Correct the investigation to add them, then sign.'] });
        await sign(tx, { signer: signed, shownHash: body.data.contentHash, objectType: 'section', objectId: s.id, meaning: 'investigation_complete', content: s.data });
        const step = await recomputeStep(tx, d);
        await tx`update deviations set step = ${step} where id = ${id}`;
        return { step };
      });
    } catch (e) {
      return signFail(reply, e);
    }
  });

  // DV-14: a correction is a new version with a reason; the audit trail records who and when. Each kind needs the
  // code of the action it corrects (report, classify, investigation.write); checked per kind below.
  const corrector = { preHandler: requirePermission('deviations.deviation.report', 'deviations.deviation.classify', ...INVESTIGATES) };
  app.post<{ Params: { id: string } }>('/api/deviations/:id/correct', corrector, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = correctBody.safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request', problems: body.success ? [] : ['Give the reason for the correction.'] });
    const { kind, reason } = body.data;
    const schema = kind === 'report' ? reportData : kind === 'classification' ? classificationData : investigationData;
    const data = schema.safeParse(body.data.data);
    if (!data.success) return reply.code(400).send({ error: 'invalid_request', problems: problems(data.error) });
    const user = req.user as SessionUser;
    const oversee = can(user, 'deviations.qa.oversee');
    let pickedRoom: Room | null = null;
    if (kind === 'report') {
      // D-57: a newly picked batch is checked in its TrueBatch product; one picked before and kept is not read again.
      const [prev] = await sql<{ data: { areaId?: number; room?: string; products?: { product: string; batch: string; from?: BatchProduct | 'lims' }[]; oos?: OosRef } }[]>`
        select data from latest_sections where deviation_id = ${id} and kind = 'report'`;
      // D-60: the OOS of the report and its lot stay as read from LIMS when the deviation was filed; none is added later.
      const r = data.data as ReportData;
      if (r.oos && !prev?.data.oos) return reply.code(400).send({ error: 'invalid_request', problems: ['An OOS is picked only when the deviation is reported.'] });
      if (prev?.data.oos) {
        const lots = (prev.data.products ?? []).filter((p) => p.from === 'lims');
        // D-61: and so does its area (the QC laboratory area set on filing).
        Object.assign(r, { oos: prev.data.oos, areaId: prev.data.areaId, room: undefined, noBatch: false, products: [...lots, ...r.products.filter((p) => p.from !== 'lims')].slice(0, 20) });
      }
      const picks = await confirmPicks(sources, r.products, prev?.data.products ?? []);
      if (picks.length) return reply.code(400).send({ error: 'invalid_request', problems: picks });
      // DV-3, DV-4: a room or equipment newly picked is checked as on filing; an older area is kept when not changed.
      const prevData = prev?.data as { equipment?: string; equipmentName?: string; equipmentNotListed?: boolean } | undefined;
      const sameEquipment = (prevData?.equipment ?? '') === (r.equipment ?? '') && !r.equipmentNotListed;
      const place = await checkPlace(sources, sameEquipment ? { ...r, equipment: '' } : r, false);
      if ('problems' in place) return reply.code(400).send({ error: 'invalid_request', problems: place.problems });
      Object.assign(r, place.data, sameEquipment ? { equipment: r.equipment, ...(prevData?.equipmentName ? { equipmentName: prevData.equipmentName } : {}) } : {});
      if (!sameEquipment && !place.data.equipmentName) delete r.equipmentName;
      // A-1: an OOS report keeps the room it was filed in (as its area), unchecked again.
      if (prev?.data.oos) { if (prev.data.room) r.room = prev.data.room; else delete r.room; }
      pickedRoom = prev?.data.oos ? null : place.room;
    }
    const out = await sql.begin(async (tx) => {
      const d = await lockHeader(tx, id);
      if (!d) return { status: 404, error: 'not_found' };
      // A closed or rejected deviation is reopened first; it is never edited in place.
      if (ended(d.step)) return { status: 409, error: 'closed' };
      const before = await tx<{ id: number; data: unknown }[]>`select id::int, data from latest_sections where deviation_id = ${id} and kind = ${kind}`;
      if (!before[0]) return { status: 409, error: 'nothing_to_correct' };
      const allowed =
        kind === 'report' ? (d.reporter_id === user.id && can(user, 'deviations.deviation.report')) || oversee
        : kind === 'classification' ? can(user, 'deviations.deviation.classify') && d.reporter_id !== user.id
        : (d.investigator_id === user.id && can(user, 'deviations.investigation.write')) || oversee;
      if (!allowed) return { status: 403, error: 'forbidden' };
      let content: unknown = data.data;
      if (kind === 'investigation') {
        // D-33: the same tools as at signing (KT for lab / OOS types, fault tree when critical), stored as checked.
        const ctx = applyContext(data.data as InvestigationData, await investigationContext(tx, id));
        if (ctx.problems.length) return { status: 400, error: 'invalid_request', problems: ctx.problems };
        content = ctx.data;
      }
      if (kind === 'report' && (data.data as ReportData).planned !== d.planned) return { status: 400, error: 'invalid_request', problems: ['Planned or unplanned cannot be changed.'] };

      if (kind === 'report' && pickedRoom) {
        const areaId = await roomArea(tx, user.id, pickedRoom);
        if (!areaId) return { status: 400, error: 'invalid_request', problems: ['The area of this room was made inactive here. Ask your administrator.'] };
        (data.data as ReportData).areaId = areaId;
      }
      if (kind === 'report') {
        const [area] = await tx`select 1 from areas where id = ${(data.data as ReportData).areaId ?? 0} and active`;
        if (!area) return { status: 400, error: 'invalid_request', problems: ['Choose an area from the list.'] };
      }
      if (kind === 'classification') {
        // The same checks as the first classification (DV-03).
        const c = data.data as ClassificationData;
        const [type] = await tx`select 1 from deviation_types where id = ${c.typeId} and active`;
        const inv = await assignable(tx, app.people, c.investigatorId);
        if (!type || !inv) return { status: 400, error: 'invalid_request', problems: ['Choose a deviation type and an investigator from the lists.'] };
        const checked = await checkClassification(tx, id, c);
        if ('problem' in checked) return { status: 400, error: 'invalid_request', problems: [checked.problem] };
        content = checked.data;
      }
      const section = await addSection(tx, id, kind, content, user.id, reason);
      if (kind === 'report') {
        const r = data.data as ReportData;
        await writeBatches(tx, id, section.id, ownRows(r.products));
        // The approval of a planned deviation covers the report; a new classification version carries the renewed approval.
        const cls = await tx<{ data: unknown }[]>`select data from latest_sections where deviation_id = ${id} and kind = 'classification'`;
        if (d.planned && cls[0]) await addSection(tx, id, 'classification', cls[0].data, user.id, 'Report corrected: approval to be renewed');
      } else if (kind === 'classification') {
        const c = data.data as ClassificationData;
        const target = c.classification !== d.classification ? await targetDate(tx, id, c.classification) : null;
        await tx`update deviations set classification = ${c.classification}, investigator_id = ${c.investigatorId}
          ${target ? tx`, target_date = ${target}` : tx``} where id = ${id}`;
      } else {
        await writeBatches(tx, id, section.id, otherRows(content as InvestigationData));
      }
      const step = await recomputeStep(tx, { ...d, step: d.step });
      await tx`update deviations set step = ${step} where id = ${id}`;
      await audit(tx, { actorId: user.id, action: `deviation.${kind}_corrected`, objectType: 'section', objectId: section.id,
        old: before[0].data, new: content, reason });
      return { status: 200, step };
    });
    if (out.status !== 200) return reply.code(out.status).send(out);
    return { step: out.step };
  });

  // DV-08, DV-10, D-14: QA closes once the investigation is signed and CAPAs are raised (owner and due date),
  // or, for a minor deviation only, "no CAPA" is recorded with a reason. Open CAPAs do not block closure.
  app.post<{ Params: { id: string } }>('/api/deviations/:id/close', closer, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = closeBody.safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request' });
    const data = closureData.safeParse(body.data.data);
    if (!data.success) return reply.code(400).send({ error: 'invalid_request', problems: [...new Set(data.error.issues.map((i) => i.message))] });
    const user = req.user as SessionUser;
    // D-63: while the QMS is linked it owns CAPA. The CAPA rules below are checked once, here, against the QMS's
    // CAPAs for this deviation (a cancelled one does not count), with any old local CAPAs; not answering = refused.
    let qmsCapas: string[] | null = null;
    if (sources.qms) {
      const [h] = await sql<{ number: string }[]>`select number from deviations where id = ${id}`;
      if (!h) return reply.code(404).send({ error: 'not_found' });
      try {
        qmsCapas = (await capasFor(sources.qms, [h.number])).filter((c) => c.status !== CANCELLED).map((c) => c.capa_number);
      } catch {
        return reply.code(503).send({ error: 'qms_off', problems: [QMS_OFF] });
      }
    }
    try {
      const signed = await signer(user, body.data.signature, id, 'closed');
      return await sql.begin(async (tx) => {
        const d = await lockHeader(tx, id);
        if (!d) return reply.code(404).send({ error: 'not_found' });
        if (d.step !== 'closure') return reply.code(409).send({ error: 'wrong_step' });
        // D-33: if the deviation became critical or its type a lab / OOS type after the investigation was signed,
        // the investigation must first be corrected to add the fault tree or the KT checklist.
        const [inv] = await tx<{ data: InvestigationData }[]>`select data from latest_sections where deviation_id = ${id} and kind = 'investigation'`;
        const toolsNow = contextProblems(inv?.data ?? {}, await investigationContext(tx, id));
        // P-21: an investigation signed before P-19 (D-72) may have no conclusion; say so in plain words, not as a
        // classification or type change.
        const tools = toolsNow.filter((p) => p !== CONCLUSION_REQUIRED);
        if (toolsNow.length) return reply.code(409).send({ error: 'tools_missing', problems: [
          ...(tools.length < toolsNow.length ? ['The investigation has no conclusion: the investigator corrects the investigation, adds the conclusion and signs it again.'] : []),
          ...(tools.length ? [...tools, 'The classification or type changed after the investigation was signed: correct the investigation to add them.'] : [])] });
        const [count] = await tx<{ n: number }[]>`select count(*)::int as n from capas where deviation_id = ${id}`;
        const n = count!.n + (qmsCapas?.length ?? 0);
        if (n === 0 && d.classification !== 'minor') {
          return reply.code(409).send({ error: 'capa_required', problems: ['A major or critical deviation needs at least one CAPA before closure.'] });
        }
        if (n === 0 && !data.data.noCapaReason) {
          return reply.code(400).send({ error: 'invalid_request', problems: ['Raise a CAPA, or say why the immediate action was enough.'] });
        }
        const [w] = await tx<{ weak: boolean }[]>`
          select coalesce(bool_and(coalesce(v.data->>'strength', 'weak') = 'weak'), false) as weak
          from capas c join latest_capa_versions v on v.capa_id = c.id where c.deviation_id = ${id}`;
        // D-63: the QMS decides the strength of its own CAPAs; only local CAPAs alone are checked for it here.
        const allWeak = d.classification === 'critical' && n > 0 && !qmsCapas?.length && w!.weak;
        if (allWeak && !data.data.weakCapaJustification) {
          return reply.code(409).send({ error: 'weak_capas', problems: ['A critical deviation needs a strong or medium CAPA (mistake-proofing, interlock, automation, alarm), or QA must say why weak CAPAs (training, SOP revision) are enough.'] });
        }
        const content = { ...data.data, noCapaReason: n === 0 ? data.data.noCapaReason : '', weakCapaJustification: allWeak ? data.data.weakCapaJustification : '',
          // D-63: the QMS CAPAs this closure was checked against, kept with the signed closure.
          ...(qmsCapas ? { qmsCapas } : {}) };
        const section = await addSection(tx, id, 'closure', content, user.id, (await latestId(tx, id, 'closure')) ? 'closed again after reopening' : null);
        await sign(tx, { signer: signed, shownHash: contentHash('section', section.id, content), objectType: 'section', objectId: section.id, meaning: 'closed', content });
        await tx`update deviations set step = 'closed' where id = ${id}`;
        await audit(tx, { actorId: user.id, action: 'deviation.closed', objectType: 'section', objectId: section.id, new: { ...content, capas: n } });
        return { step: 'closed' };
      });
    } catch (e) {
      return signFail(reply, e);
    }
  });

  // DV-10: QA reopens a closed deviation with a reason and an e-signature, so it can be corrected; it is never edited while closed.
  app.post<{ Params: { id: string } }>('/api/deviations/:id/reopen', closer, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = reopenBody.safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request', problems: ['Give the reason for reopening.'] });
    const user = req.user as SessionUser;
    try {
      const signed = await signer(user, body.data.signature, id, 'reopened');
      return await sql.begin(async (tx) => {
        const d = await lockHeader(tx, id);
        if (!d) return reply.code(404).send({ error: 'not_found' });
        if (d.step !== 'closed') return reply.code(409).send({ error: 'wrong_step' });
        const content = { reopened: true, reason: body.data.reason };
        const section = await addSection(tx, id, 'closure', content, user.id, body.data.reason);
        await sign(tx, { signer: signed, shownHash: contentHash('section', section.id, content), objectType: 'section', objectId: section.id, meaning: 'reopened', content });
        const step = await recomputeStep(tx, { ...d, step: 'closure' });
        await tx`update deviations set step = ${step} where id = ${id}`;
        await audit(tx, { actorId: user.id, action: 'deviation.reopened', objectType: 'deviation', objectId: id, new: { step }, reason: body.data.reason });
        return { step };
      });
    } catch (e) {
      return signFail(reply, e);
    }
  });

  // Attachments: PDF or image files up to 10 MB, kept in the database with their SHA-256 (DV-21, DV-22).
  app.post<{ Params: { id: string } }>('/api/deviations/:id/attachments', { ...actor, bodyLimit: 15 * 1024 * 1024 }, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = uploadBody.safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request' });
    const bytes = Buffer.from(body.data.dataBase64, 'base64');
    if (bytes.length === 0 || bytes.length > 10 * 1024 * 1024) return reply.code(400).send({ error: 'invalid_request', problems: ['Files can be at most 10 MB.'] });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const out = await sql.begin(async (tx) => {
      const d = await lockHeader(tx, id);
      if (!d) return null;
      if (ended(d.step)) return 'closed' as const;
      const [a] = await tx<{ id: number }[]>`
        insert into attachments (deviation_id, filename, mime, size, sha256, data, uploaded_by)
        values (${id}, ${body.data.filename}, ${body.data.mime}, ${bytes.length}, ${sha256}, ${bytes}, ${req.user!.id}) returning id::int`;
      await audit(tx, { actorId: req.user!.id, action: 'attachment.added', objectType: 'deviation', objectId: id,
        new: { attachmentId: a!.id, filename: body.data.filename, size: bytes.length, sha256 } });
      return a!.id;
    });
    if (out === null) return reply.code(404).send({ error: 'not_found' });
    if (out === 'closed') return reply.code(409).send({ error: 'closed' });
    return reply.code(201).send({ id: out, sha256 });
  });

  app.get<{ Params: { id: string } }>('/api/attachments/:id', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    if (id === null) return reply.code(400).send({ error: 'invalid_request' });
    const [a] = await sql<{ filename: string; mime: string; data: Buffer }[]>`select filename, mime, data from attachments where id = ${id}`;
    if (!a) return reply.code(404).send({ error: 'not_found' });
    return reply.header('content-type', a.mime)
      .header('content-disposition', `attachment; filename="${a.filename.replace(/[^\w.\- ]/g, '_')}"`)
      .header('x-content-type-options', 'nosniff')
      .send(a.data);
  });

  // DV-14: withdrawing keeps the file; only the uploader or a holder of deviations.qa.oversee may withdraw, with a reason.
  app.post<{ Params: { id: string } }>('/api/attachments/:id/withdraw', actor, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = reasonBody.safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request' });
    const out = await sql.begin(async (tx) => {
      const [a] = await tx<{ deviation_id: number; uploaded_by: number; step: Step; withdrawn: boolean }[]>`
        select a.deviation_id::int, a.uploaded_by::int, d.step,
          exists (select 1 from attachment_withdrawals w where w.attachment_id = a.id) as withdrawn
        from attachments a join deviations d on d.id = a.deviation_id where a.id = ${id} for update of d`;
      if (!a) return 404;
      if (a.withdrawn || ended(a.step)) return 409;
      if (a.uploaded_by !== req.user!.id && !can(req.user!, 'deviations.qa.oversee')) return 403;
      await tx`insert into attachment_withdrawals (attachment_id, reason, withdrawn_by) values (${id}, ${body.data.reason}, ${req.user!.id})`;
      await audit(tx, { actorId: req.user!.id, action: 'attachment.withdrawn', objectType: 'deviation', objectId: a.deviation_id,
        new: { attachmentId: id }, reason: body.data.reason });
      return 200;
    });
    if (out !== 200) return reply.code(out).send({ error: out === 404 ? 'not_found' : out === 403 ? 'forbidden' : 'wrong_step' });
    return { ok: true };
  });
}

