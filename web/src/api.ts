import { plantDateTime, plantDay } from '../../server/words.js';
import { serverNow } from './clock.js';
import { sessionEnded } from './session.js';
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
    // Validation problems listed by the server, shown to the user.
    public problems: string[] = [],
  ) {
    super(message ?? code);
  }
}

// background: polls that must not keep an idle session alive (server checks this header).
export async function api<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: object, background = false): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      ...(background ? { 'x-background-poll': '1' } : {}),
    },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  // P-12: an ended session shows the sign-in screen (session.ts).
  if (res.status === 401) sessionEnded();
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'error', data.message, data.problems ?? []);
  return data as T;
}

export interface Me {
  id: number;
  username: string;
  fullName: string;
  // This product's permission codes from core (D-43); the server checks them on every action.
  permissions: string[];
}

// Whether the signed-in person holds a code (the server decides; this only hides buttons they could not use).
export const can = (me: Me, code: string) => me.permissions.includes(code);

// PL-05 (D-43): opens the window where core asks for the password again; resolves with core's signing proof.
export function getSignProof(meaning: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const w = window.open(`/sign?meanings=${meaning}`, 'medhanta-sign', 'width=480,height=640');
    if (!w) return reject(new Error('Allow pop-up windows for this site to sign.'));
    let settled = false;
    const done = (fn: () => void) => { if (settled) return; settled = true; window.removeEventListener('message', onMessage); clearInterval(timer); fn(); };
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin || e.source !== w) return;
      const m = e.data as { signProof?: string; signError?: string };
      if (m.signProof) done(() => resolve(m.signProof!));
      else if (m.signError) done(() => reject(new Error(m.signError)));
    };
    window.addEventListener('message', onMessage);
    // The sign window posts the proof and then closes itself: a closed window is "cancelled" only if no proof arrives
    // shortly after (the message can land just after the window is seen closed).
    const timer = setInterval(() => {
      if (w.closed) { clearInterval(timer); setTimeout(() => done(() => reject(new Error('Signing was cancelled.'))), 1500); }
    }, 500);
  });
}

export interface Alert {
  id: number;
  kind: string;
  message: string;
  createdAt: string;
}

export interface AuditRow {
  id: number;
  at: string;
  actor: string | null;
  actorUsername: string | null;
  subject: string | null;
  action: string;
  objectType: string;
  objectId: string | null;
  oldValue: unknown;
  newValue: unknown;
  reason: string | null;
  // DV-7: the deviation or CAPA number of the row.
  record?: string | null;
}

// DV-16: times are shown in plant time with the zone label.
export function plantTime(iso: string | null): string {
  return plantDateTime(iso, false);
}

// DV-16: the meaning of each signature, in words.
export const MEANING_LABEL: Record<string, string> = {
  approved: 'Approved (planned deviation may proceed)',
  rejected: 'Rejected',
  investigation_complete: 'Investigation complete',
  verified: 'Verified',
  closed: 'Closed',
  reopened: 'Reopened',
  cancelled: 'Cancelled: not a deviation',
  classified: 'Classified',
};

export type Step = 'classification' | 'approval' | 'investigation' | 'closure' | 'closed' | 'rejected' | 'cancelled';
// What the step means and who acts next, in plain words.
export const STEP_LABEL: Record<Step, string> = {
  classification: 'Awaiting classification',
  approval: 'Awaiting approval',
  investigation: 'Investigation',
  closure: 'Awaiting closure',
  closed: 'Closed',
  rejected: 'Rejected',
  cancelled: 'Cancelled by QA: not a deviation',
};
export const STEP_CHIP: Record<Step, string> = {
  classification: 'chip-warn',
  approval: 'chip-warn',
  investigation: 'chip-info',
  closure: 'chip-info',
  closed: 'chip-ok',
  rejected: 'chip',
  cancelled: 'chip',
};
export const CLASS_LABEL: Record<string, string> = { minor: 'Minor', major: 'Major', critical: 'Critical' };

export interface NamedItem { id: number; name: string; active: boolean }
export interface Settings { siteName: string; targetDaysMinor: number; targetDaysMajor: number; targetDaysCritical: number }

export interface DeviationItem {
  id: number;
  number: string;
  planned: boolean;
  step: Step;
  classification: string | null;
  targetDate: string | null;
  overdue: boolean;
  reportedAt: string;
  title: string;
  area: string | null;
  reporter: string;
  investigator: string | null;
  batches: string;
  waitingForMe: boolean;
  openCapas: number;
}

export interface SectionVersion {
  id: number;
  kind: 'report' | 'classification' | 'investigation' | 'investigation_draft' | 'closure' | 'target_date' | 'cancellation';
  version: number;
  data: Record<string, unknown>;
  savedAt: string;
  savedBy: string;
  reason: string | null;
  latest: boolean;
}

export interface Deviation {
  // S14: the type is a lab / OOS type, so the investigation needs the KT checklist.
  labOos: boolean;
  // DV-11: a minor deviation needs fewer investigation tools.
  minor?: boolean;
  id: number;
  number: string;
  planned: boolean;
  step: Step;
  classification: string | null;
  targetDate: string | null;
  overdue: boolean;
  reportedAt: string;
  reporterId: number;
  reporter: string;
  investigatorId: number | null;
  investigator: string | null;
  area: string | null;
  sections: SectionVersion[];
  signatures: { id: number; sectionId: number; printedName: string; meaning: string; signedAt: string }[];
  // typed: the report's batch was typed by hand (true) or picked from a TrueBatch product (false); null before D-57.
  batches: { role: 'own' | 'other'; product: string; batch: string; outcome: string | null; typed?: boolean | null; productName?: string | null; productLabel?: string }[];
  history: { id: number; at: string; actor: string | null; action: string; oldValue: unknown; newValue: unknown; reason: string | null }[];
  approvalHash: string | null;
  investigationHash: string | null;
  openCapas: number;
  attachments: { id: number; filename: string; mime: string; size: number; sha256: string; uploadedAt: string; uploadedBy: string; uploaderId: number; withdrawnReason: string | null; withdrawnAt: string | null }[];
}

// A datetime-local value in the browser's own zone (default: the server's now).
export function localInputValue(d: Date = serverNow()): string {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

// A plain date (YYYY-MM-DD) in words.
export function plantDate(d: string | null): string {
  return plantDay(d);
}

export type CapaStep = 'open' | 'done' | 'check' | 'closed';
export const CAPA_STEP_LABEL: Record<CapaStep, string> = { open: 'Open', done: 'Done · awaiting QA', check: 'Effectiveness check due', closed: 'Closed' };
export const CAPA_STEP_CHIP: Record<CapaStep, string> = { open: 'chip-info', done: 'chip-warn', check: 'chip-warn', closed: 'chip-ok' };
export const SOURCE_LABEL: Record<string, string> = { deviation: 'Deviation', audit: 'Internal audit', complaint: 'Complaint', other: 'Other' };

export interface CapaItem {
  id: number;
  number: string;
  source: string;
  deviationId: number | null;
  deviationNumber: string | null;
  sourceRef: string;
  step: CapaStep;
  dueDate: string;
  checkDue: string | null;
  overdue: boolean;
  owner: string;
  type: 'corrective' | 'preventive';
  description: string;
  // S14: strong / medium / weak; CAPAs raised before S14 have none.
  strength: string | null;
  waitingForMe: boolean;
}

export interface Capa extends Omit<CapaItem, 'type' | 'description' | 'waitingForMe'> {
  ownerId: number;
  raisedBy: string;
  raisedAt: string;
  versions: { id: number; version: number; action: string; data: Record<string, unknown>; savedAt: string; savedBy: string; reason: string | null }[];
  signatures: { id: number; versionId: number; printedName: string; meaning: string; signedAt: string }[];
  history: { id: number; at: string; actor: string | null; action: string; reason: string | null }[];
}

// D-63: a CAPA of the QMS (its capa_v1), read-only here while the QMS owns CAPA.
export interface QmsCapa {
  capa_number: string; title: string; status: string; status_text: string; source_kind: string; source_ref: string | null;
  owner_name: string | null; due_date: string | null; closed_at: string | null; effective: boolean | null; data_as_of: string | null;
  // AS-5: the CAPA due date and the effectiveness due date apart, and the plan's owner (null from an older ASSURE view).
  capa_due_date?: string | null; effectiveness_due_date?: string | null; plan_owner_name?: string | null;
}
/** AS-5: the CAPA's own due date and its owner from the plan; the older columns when ASSURE does not publish them. */
export const qmsCapaDue = (c: QmsCapa) => c.capa_due_date ?? c.due_date;
export const qmsCapaOwner = (c: QmsCapa) => c.plan_owner_name ?? c.owner_name;
/** linked: the QMS owns CAPA (no local CAPA is raised); off: linked but not answering now (note says so). */
export interface QmsCapas { linked: boolean; off: boolean; note: string | null; newCapaUrl: string | null; capas: QmsCapa[] }
export const QMS_CLOSED = ['closed', 'cancelled'];
