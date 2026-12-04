import type { Sql, Tx } from '../db.js';
import { audit } from '../audit.js';
import type { Source } from './logbook.js';

// DV-3, DV-4, DV-5 (4 Dec 2026): core's master data (database master_data, schema report), read-only through its own
// link MASTER_DATA_DATABASE_URL (written by the platform's apply only while the link is on; absent = off, as when
// Deviations is sold alone). Rooms are the report form's areas, equipment and instruments its equipment list, and
// product names are shown beside the product codes the batches carry (and found by the search).
// Views (core migration 0001 and later): room_v1, equipment_v1, instrument_v1, product_v1 (code, name, active, ...).
export const MASTER_DATA_VIEWS = ['room_v1', 'equipment_v1', 'instrument_v1', 'product_v1'];
export const MASTER_DATA_OFF = 'Connection to master data is off. Ask your administrator.';

export interface Room { code: string; name: string; area: string | null }
export interface Equipment { code: string; name: string; kind: 'equipment' | 'instrument'; room: string | null }

async function read<T>(src: Source, f: (tx: Tx, view: (name: string) => string) => Promise<T>): Promise<T> {
  return (await src.sql.begin('read only', async (tx) => {
    await tx`set local statement_timeout = '10s'`;
    return f(tx, (name) => `${src.schema}.${name}`);
  })) as T;
}

/** The active rooms, by code. */
export const listRooms = (src: Source) => read(src, (tx, v) => tx<Room[]>`
  select code, name, nullif(trim(area), '') as area from ${tx(v('room_v1'))} where active order by code`);

/** The active equipment and instruments, by code. */
export const listEquipment = (src: Source) => read(src, (tx, v) => tx<Equipment[]>`
  select code, name, 'equipment' as kind, room_code as room from ${tx(v('equipment_v1'))} where active
  union all
  select code, name, 'instrument' as kind, room_code as room from ${tx(v('instrument_v1'))} where active
  order by code`);

/** One active room by its code, or null. */
export const findRoom = async (src: Source, code: string) =>
  (await read(src, (tx, v) => tx<Room[]>`select code, name, nullif(trim(area), '') as area from ${tx(v('room_v1'))} where active and upper(code) = ${code.trim().toUpperCase()}`))[0] ?? null;

/** One active piece of equipment or instrument by its code, or null. */
export const findEquipment = async (src: Source, code: string) =>
  (await read(src, (tx, v) => tx<Equipment[]>`
    select code, name, 'equipment' as kind, room_code as room from ${tx(v('equipment_v1'))} where active and upper(code) = ${code.trim().toUpperCase()}
    union all
    select code, name, 'instrument' as kind, room_code as room from ${tx(v('instrument_v1'))} where active and upper(code) = ${code.trim().toUpperCase()}`))[0] ?? null;

/** Product code -> name for these codes (retired products too: an old record keeps its name). */
export async function productNames(src: Source | undefined, codes: string[], log: (m: string) => void = () => {}): Promise<Map<string, string>> {
  const want = [...new Set(codes.map((c) => c.trim().toUpperCase()).filter(Boolean))];
  if (!src || !want.length) return new Map();
  try {
    const rows = await read(src, (tx, v) => tx<{ code: string; name: string }[]>`
      select code, name from ${tx(v('product_v1'))} where upper(code) = any(${want})`);
    return new Map(rows.map((r) => [r.code.toUpperCase(), r.name]));
  } catch (e) {
    log(`master data product read failed: ${e instanceof Error ? e.message : String(e)}`);
    return new Map();
  }
}

/** The product codes whose name contains the search text (search by product name). */
export async function productCodesNamed(src: Source | undefined, q: string, log: (m: string) => void = () => {}): Promise<string[]> {
  if (!src || q.trim().length < 2) return [];
  const like = `%${q.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  try {
    return (await read(src, (tx, v) => tx<{ code: string }[]>`select code from ${tx(v('product_v1'))} where name ilike ${like} limit 200`)).map((r) => r.code);
  } catch (e) {
    log(`master data product search failed: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

/** "Example tablets 10 mg (FG-EX-10)": the name with the code; the code alone when the name is not known. */
export const productLabel = (code: string, names: Map<string, string>) => {
  const name = names.get(code.trim().toUpperCase());
  return name && name !== code ? `${name} (${code})` : code;
};

/**
 * DV-3: the local area of a master-data room ("RM-104 Compression"), made the first time it is picked (audited
 * 'area.created', automatic), as the room of an EM OOS is (D-61). An area already named with the room code is used.
 * Null when that area was made inactive here.
 */
export async function roomArea(tx: Tx | Sql, userId: number, room: Room): Promise<number | null> {
  const esc = room.code.replace(/[\\%_]/g, (m) => `\\${m}`);
  const [known] = await tx<{ id: number; active: boolean }[]>`
    select id::int, active from areas where name = ${room.code} or name ilike ${esc + ' %'} order by active desc, id limit 1`;
  if (known) return known.active ? known.id : null;
  const name = `${room.code} ${room.name}`.trim().slice(0, 200);
  const [made] = await tx<{ id: number }[]>`insert into areas (name) values (${name}) on conflict (name) do nothing returning id::int`;
  if (made) await audit(tx as Tx, { actorId: userId, action: 'area.created', objectType: 'area', objectId: made.id, new: { name, automatic: true, room: room.code } });
  const [a] = await tx<{ id: number }[]>`select id::int from areas where name = ${name} and active`;
  return a?.id ?? null;
}
