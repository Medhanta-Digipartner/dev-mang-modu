import { describe, expect, it } from 'vitest';
import { actionWords, oosRoomArea, oosWhat, pickedWords, plantDateTime, plantDay, reportFroms, valueWords } from '../server/words.js';

// Display round 20 Nov 2026: one date style, plain words in history lines.
describe('words on screens and PDFs', () => {
  it('display round 1201: screens and PDFs alike "20 Nov 2026, 21:21 IST", always with the year', () => {
    const now = new Date('2026-11-21T10:00:00Z');
    expect(plantDateTime('2026-11-20T15:51:30Z', false, now)).toBe('20 Nov 2026, 21:21 IST');
    expect(plantDateTime('2025-11-20T15:51:30Z', false, now)).toBe('20 Nov 2025, 21:21 IST');
    expect(valueWords({ eventAt: '2026-11-20T15:51:00Z' }, '', false)).toBe('Event time: 20 Nov 2026, 21:21 IST');
    expect(plantDateTime('2026-11-29T19:09:00Z')).toBe('30 Nov 2026, 00:39 IST');     // midnight hour is 00, never 12 am
    expect(plantDateTime('2026-09-04T03:35:00Z')).toBe('4 Sep 2026, 09:05 IST');      // Sep, never Sept; no leading zero
    expect(plantDateTime(new Date('2026-12-31T18:30:00Z'))).toBe('1 Jan 2027, 00:00 IST');   // UTC 18:30 rolls to the next IST day
    expect(plantDateTime('2026-12-01')).toBe('1 Dec 2026');                          // a calendar date: no zone shift
    expect(plantDay('2026-12-01')).toBe('1 Dec 2026');
    expect(plantDateTime('')).toBe('—');
  });

  it('PDFs: always "20 Nov 2026, 21:21 IST"; calendar dates "20 Nov 2026" (24-hour, plant time)', () => {
    expect(plantDateTime('2026-11-20T15:51:30Z')).toBe('20 Nov 2026, 21:21 IST');
    expect(plantDateTime('2026-11-19T19:00:00Z')).toBe('20 Nov 2026, 00:30 IST');
    expect(plantDay('2026-09-02')).toBe('2 Sep 2026');
    expect(plantDay('2026-11-20T20:00:00Z')).toBe('21 Nov 2026');
    expect(plantDateTime(null)).toBe('—');
  });

  it('a cancelled report\'s history has no raw keys or JSON', () => {
    expect(actionWords('signed.cancelled')).toBe('Signed: Cancelled: not a deviation');
    expect(actionWords('deviation.cancelled')).toBe('Cancelled by QA: not a deviation');
    expect(actionWords('something_new.done')).toBe('Something new done');
    expect(valueWords({ step: 'classification' })).toBe('Status: Awaiting classification');
    expect(valueWords({ targetDate: '2026-11-21' })).toBe('Target date: 21 Nov 2026');
    expect(valueWords({ signatureId: 1234, automatic: true })).toBe('Signature: 1234; Automatic: yes');
    expect(valueWords({ eventAt: '2026-11-20T15:51:00Z', rows: 1200 })).toBe('Event time: 20 Nov 2026, 21:21 IST; Rows: 1,200');
  });

  it('an EM OOS names its point, room and batch, not a lot', () => {
    const em = { itemKind: 'ROOM', itemCode: 'RM-207', itemName: 'Aseptic filling room', lot: 'RM207-CP1', test: 'Contact plate' };
    expect(oosWhat({ ...em, point: 'RM207-CP1', room: 'RM-207', batch: 'TI260016' })).toBe('Contact plate, point RM207-CP1, room RM-207, taken during batch TI260016');
    // A view without the 0031 columns: the lot_number is the point, the room is the item.
    expect(oosWhat(em)).toBe('Contact plate, point RM207-CP1, room RM-207');
    expect(oosRoomArea(em)).toBe('RM-207 Aseptic filling room');
    expect(oosWhat({ itemKind: 'PRODUCT', itemCode: 'P1', itemName: 'Tablet', lot: 'L1', test: 'Assay' })).toBe('Assay of P1 Tablet, lot L1');
    expect(oosRoomArea({ itemKind: 'PRODUCT', itemCode: 'P1' })).toBeNull();
  });
});

describe('titles stored at the limit', () => {
  it('shows … when the stored title was cut, nothing otherwise', async () => {
    const { titleText } = await import('../server/words.js');
    expect(titleText('Short title')).toBe('Short title');
    expect(titleText('x'.repeat(200))).toBe(`${'x'.repeat(200)}…`);
  });
  it('R7-14: the picked batch check names where the batches came from', () => {
    expect(pickedWords(reportFroms({ products: [{ product: 'FG-1', batch: 'TB1', from: 'truebatch' }] }))).toBe('picked from the batch record (checked automatically)');
    expect(pickedWords(reportFroms({ products: [{ product: 'EXC-1', batch: 'E26-1', from: 'lims' }] }))).toBe('picked from the QLIMS/MMS lot (checked automatically)');
    expect(pickedWords(['lims', 'truebatch_packing', 'ops'])).toBe('picked from the QLIMS/MMS lot and the batch record and Operations (checked automatically)');
    expect(pickedWords(reportFroms(undefined))).toBe('picked from the batch record (checked automatically)');
  });
});
