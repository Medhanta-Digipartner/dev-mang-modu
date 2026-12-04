import type { Sources } from './fetch.js';
import { findEquipment, findRoom, MASTER_DATA_OFF, type Equipment, type Room } from './masterdata.js';

// DV-3, DV-4 (4 Dec 2026): where it happened and on what, picked, not typed. The room comes from core's master data
// (its local area "RM-104 Compression" is made on filing); the equipment from master data, or from LEAD (the Logbook)
// when master data is not linked. Equipment not in the list is typed only with the explicit "not in the list" tick.
// Without either link (Deviations sold alone) areas are the local list and equipment is typed, as before.

export const PICK_ROOM = 'Choose the room from the list.';
export const PICK_EQUIPMENT = 'Pick the equipment from the list, or tick "Not in the list" and type it.';

type Place = { room?: string; equipment?: string; equipmentName?: string; equipmentNotListed?: boolean; oos?: unknown; areaId?: number };
const cut = (e: unknown) => ['42501', '28000'].includes((e as { code?: string }).code ?? '');

/** The equipment of the list with this code (master data, else LEAD), undefined when no list is linked. */
async function listedEquipment(sources: Sources, code: string): Promise<Equipment | null | undefined> {
  if (sources.masterData) return findEquipment(sources.masterData, code);
  if (sources.logbook) {
    const src = sources.logbook;
    const rows = await src.sql.begin('read only', async (tx) => {
      await tx`set local statement_timeout = '10s'`;
      return tx<{ code: string; name: string; kind: string; location: string | null }[]>`
        select code, name, kind, location from ${tx(`${src.schema}.equipment_v1`)} where upper(code) = ${code.trim().toUpperCase()} limit 1`;
    });
    const r = rows[0];
    return r ? { code: r.code, name: r.name, kind: r.kind === 'instrument' ? 'instrument' : 'equipment', room: r.location } : null;
  }
  return undefined;
}

/**
 * Checks the picked room and equipment once, on saving. `requireRoom`: a new report (not an OOS) on an installation
 * with master data must name its room. Returns the problems, or the room to file in and the report fields to store.
 */
export async function checkPlace<T extends Place>(sources: Sources, d: T, requireRoom: boolean):
  Promise<{ problems: string[] } | { room: Room | null; data: T }> {
  const out = { ...d };
  let room: Room | null = null;
  try {
    if (d.room) {
      if (!sources.masterData) return { problems: ['Rooms come from master data, which is not linked here. Choose an area from the list.'] };
      room = await findRoom(sources.masterData, d.room);
      if (!room) return { problems: [`${d.room} is not an active room in master data. ${PICK_ROOM}`] };
      out.room = room.code;
    } else if (requireRoom && sources.masterData && !d.oos) {
      return { problems: [PICK_ROOM] };
    }
    const code = (d.equipment ?? '').trim();
    // The name is stored only as read from the list, never as sent.
    delete out.equipmentName;
    if (code && !d.equipmentNotListed) {
      const e = await listedEquipment(sources, code);
      if (e === null) return { problems: [`${code} is not in the equipment list. ${PICK_EQUIPMENT}`] };
      if (e) Object.assign(out, { equipment: e.code, equipmentName: e.name });
    }
  } catch (e) {
    return { problems: [cut(e) ? MASTER_DATA_OFF : 'The room and equipment lists could not be read now. Try again in a few minutes.'] };
  }
  return { room, data: out };
}
