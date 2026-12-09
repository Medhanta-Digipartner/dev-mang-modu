import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type Sql } from '../server/db.js';
import { MIGRATIONS_DIR } from '../db/migrate.js';
import { loadConfig } from '../server/config.js';
import { APP_ROLE, freshDb, TEST_DATABASE_URL, type TestDb } from './helpers.js';
import { BATCH_PRODUCTS, linkSetting, type BatchProduct } from '../server/readers/products.js';

// D-42 (slice 1): the Deviations migrations on a Medhanta platform database. test/platform/database.sql is a copy of
// the platform's db/server/database.sql (maglesT/databsee aa81e20). As on the platform, each migration runs in its own
// transaction as the database's owner role (NOLOGIN, no superuser, cannot create roles), and init runs again before
// later migrations, so its default grants are back by then.

const DB = `devplat_${process.pid}`;
const OWNER = `${DB}_owner`;
const fixture = (name: string) =>
  readFileSync(path.join(import.meta.dirname, 'platform', name), 'utf8')
    .replaceAll(':"owner"', `"${OWNER}"`).replaceAll(":'owner'", `'${OWNER}'`)
    .replaceAll(':"app"', `"${APP_ROLE}"`).replaceAll(":'app'", `'${APP_ROLE}'`)
    .replaceAll(':"db"', `"${DB}"`).replaceAll(":'db'", `'${DB}'`);
// database.sql has its own begin/commit; the test runs its body in one transaction instead.
const init = () => su.begin((tx) => tx.unsafe(fixture('database.sql').replace(/^(begin|commit);$/gm, '')));

const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
// What a platform install of the live Deviations runs at once; later migrations come with later applies.
const FIRST_INSTALL = files.filter((f) => f < '0011');

let admin: Sql;
let su: Sql;
let standalone: TestDb;

async function migrateAsOwner(names: string[]) {
  for (const f of names)
    await su.begin(async (tx) => {
      await tx.unsafe(`set local role ${OWNER}`);
      await tx.unsafe(readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
    });
}

/** Every right the app login holds on the tables, views, columns and sequences of one schema, by object name. */
async function appRights(q: Sql, schema: string) {
  const rows = await q<{ r: string }[]>`
    select c.relname || ' ' || a.privilege_type as r
    from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a
    where n.nspname = ${schema} and c.relkind in ('r', 'v', 'S') and a.grantee = ${APP_ROLE}::regrole
    union all
    select c.relname || '.' || t.attname || ' ' || a.privilege_type
    from pg_attribute t join pg_class c on c.oid = t.attrelid join pg_namespace n on n.oid = c.relnamespace, aclexplode(t.attacl) a
    where n.nspname = ${schema} and t.attacl is not null and a.grantee = ${APP_ROLE}::regrole
    order by 1`;
  return rows.map((x) => x.r).filter((r) => !r.startsWith('schema_migrations '));
}

const columns = (q: Sql, schema: string, view = 'capa_v1') => q<{ name: string; type: string }[]>`
  select a.attname as name, format_type(a.atttypid, a.atttypmod) as type
  from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = ${schema} and c.relname = ${view} and a.attnum > 0 and not a.attisdropped order by a.attnum`;

beforeAll(async () => {
  admin = connect(TEST_DATABASE_URL.replace(/\/[^/]+$/, '/postgres'));
  await admin.unsafe(`drop database if exists ${DB}`);
  // What the platform's db/server/cluster.sql does for one database (the app role exists from the global setup).
  await admin.unsafe(`do $$ begin if not exists (select from pg_roles where rolname = '${OWNER}') then create role ${OWNER} nologin; end if; end $$`);
  await admin.unsafe(`create database ${DB} owner ${OWNER}`);
  await admin.unsafe(`revoke all on database ${DB} from public`);
  await admin.unsafe(`grant connect, temporary on database ${DB} to ${APP_ROLE}`);
  su = connect(TEST_DATABASE_URL.replace(/\/[^/]+$/, `/${DB}`));
  await init();
  await migrateAsOwner(FIRST_INSTALL);
  await init();                // a later apply runs init again
  await migrateAsOwner(files.filter((f) => !FIRST_INSTALL.includes(f)));
  standalone = await freshDb();
}, 60_000);

afterAll(async () => {
  await standalone?.close();
  await su?.end();
  await admin?.unsafe(`drop database if exists ${DB}`);
  await admin?.unsafe(`drop role if exists ${OWNER}`);
  await admin?.end();
});

describe('Deviations on a platform database (D-42)', () => {
  it('DV-14 DV-15 the app login has exactly the rights of a standalone installation, so records and the audit trail stay insert-only', async () => {
    const schema = (await standalone.owner<{ s: string }[]>`select current_schema() as s`)[0]!.s;
    const platform = await appRights(su, 'public');
    expect(platform.length).toBeGreaterThan(20);
    expect(platform).toEqual(await appRights(standalone.owner, schema));
    for (const t of ['audit_log', 'sections', 'signatures', 'capa_versions'])
      for (const p of ['UPDATE', 'DELETE']) expect(platform).not.toContain(`${t} ${p}`);
    expect(platform).not.toContain('audit_log INSERT');   // the platform default would have granted every column
  });

  it('DV-15 the app login cannot change an audit row or a signature on the platform database', async () => {
    const app = connect(TEST_DATABASE_URL.replace(/\/[^/]+$/, `/${DB}`), { role: APP_ROLE });
    const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);
    expect(await code(app`update audit_log set action = 'x'`)).toBe('42501');
    expect(await code(app`delete from signatures`)).toBe('42501');
    await app.end();
  });

  it('DV-08 report.capa_v1 for the ASSURE link: same name, version and columns on the platform as standalone', async () => {
    const schema = (await standalone.owner<{ s: string }[]>`select current_schema() as s`)[0]!.s;
    const platform = await columns(su, 'report');
    expect(platform.map((c) => c.name)).toEqual(['number', 'status', 'due_date', 'deviation_number', 'description', 'source', 'read_at', 'data_as_of',
      'effectiveness_mode', 'effectiveness_due', 'effectiveness_checked_at', 'effectiveness_result', 'effectiveness_note', 'verified_by', 'verified_at', 'closed_by', 'closed_at', 'original_due_date', 'due_date_extensions']);   // D-71: effectiveness and closure for the auditor
    expect(platform).toEqual(await columns(standalone.owner, `${schema}_report`));
    // The platform's link switch can grant it: a published view in schema report, named <name>_v<n>.
    expect((await su`select 1 from pg_views where schemaname = 'report' and viewname = 'capa_v1'`).length).toBe(1);
  });

  it('DV-11 report.deviation_v1 for the batch record links: same name, version and columns on the platform as standalone', async () => {
    const schema = (await standalone.owner<{ s: string }[]>`select current_schema() as s`)[0]!.s;
    const platform = await columns(su, 'report', 'deviation_v1');
    expect(platform.map((c) => c.name)).toEqual(['number', 'status', 'classification', 'opened_at', 'closed_at',
      'product', 'batch', 'batch_norm', 'outcome', 'read_at', 'data_as_of', 'title', 'source_ref',   // title, source_ref: D-50
      'equipment_code', 'equipment_name', 'equipment_not_listed']);   // D-74
    expect(platform).toEqual(await columns(standalone.owner, `${schema}_report`, 'deviation_v1'));
    expect((await su`select 1 from pg_views where schemaname = 'report' and viewname = 'deviation_v1'`).length).toBe(1);
  });

  it('DV-11 report.deviation_detail_v1 for the auditor (D-71): one row per deviation, same columns on the platform as standalone', async () => {
    const schema = (await standalone.owner<{ s: string }[]>`select current_schema() as s`)[0]!.s;
    const platform = await columns(su, 'report', 'deviation_detail_v1');
    expect(platform.map((c) => c.name)).toEqual(['number', 'planned', 'classification', 'status', 'title', 'opened_at', 'event_at',
      'target_date', 'original_target_date', 'extensions', 'investigator', 'impact_assessment', 'root_cause', 'root_cause_category',
      'investigation_signed_by', 'investigation_signed_at', 'final_impact', 'classified_by', 'classified_at', 'approved_by', 'approved_at',
      'closed_by', 'closed_at', 'capa_numbers', 'qms_capa_numbers', 'source_ref', 'read_at', 'data_as_of',
      'root_cause_methods', 'five_whys', 'most_likely_cause', 'human_error', 'human_error_justification', 'other_batches', 'no_other_batches_reason', 'conclusion',
      'initial_impact', 'final_other_batches_affected', 'closure_summary', 'batch_disposition', 'no_capa_reason', 'weak_capa_justification',
      'raised_by', 'raised_at', 'raised_by_employee_id', 'classified_by_employee_id', 'investigator_employee_id', 'investigation_signed_by_employee_id',
      'approved_by_employee_id', 'closed_by_employee_id', 'equipment_code', 'equipment_name', 'equipment_not_listed']);   // D-74
    expect(platform).toEqual(await columns(standalone.owner, `${schema}_report`, 'deviation_detail_v1'));
    expect((await su`select 1 from pg_views where schemaname = 'report' and viewname = 'deviation_detail_v1'`).length).toBe(1);
  });

  it('DV-15 on the platform the app reads its own database from DEVIATIONS_DATABASE_URL, and the Logbook from LOGBOOK_DATABASE_URL', () => {
    const url = 'postgres://deviations_app:pw@db:5432/deviations';
    const env = { DEVIATIONS_DATABASE_URL: url, LOGBOOK_DATABASE_URL: 'postgres://deviations_app:pw@db:5432/logbook',
      OIDC_ISSUER: 'https://site.test/oidc', OIDC_CLIENT_SECRET: 'x', OIDC_REDIRECT_URI: 'https://deviations.site.test/cb',
      IDENTITY_DATABASE_URL: 'postgres://deviations_app:pw@db:5432/identity' };
    expect(loadConfig(env).DATABASE_URL).toBe(url);
    expect(loadConfig(env).DB_APP_ROLE).toBeUndefined();
    expect(loadConfig(env).LOGBOOK_REPORT_URL).toBe('postgres://deviations_app:pw@db:5432/logbook');
    // D-56: Batchwright is retired: a link to it left in the environment is not read.
    expect(Object.keys(loadConfig({ ...env, EBMR_DATABASE_URL: 'postgres://deviations_app:pw@db:5432/ebmr' })).filter((k) => /EBMR|BATCHWRIGHT/.test(k))).toEqual([]);
    expect(loadConfig(env).OIDC_CLIENT_ID).toBe('deviations');
    expect(loadConfig({ ...env, DATABASE_URL: 'postgres://x:y@h/standalone' }).DATABASE_URL).toBe('postgres://x:y@h/standalone');
    expect(loadConfig({ ...env, DATABASE_URL: '', LOGBOOK_REPORT_URL: ' ' })).toMatchObject({ DATABASE_URL: url, LOGBOOK_REPORT_URL: env.LOGBOOK_DATABASE_URL });
    // Linked to TrueBatch Tablets Packing (D-53): apply names the link by Packing's database, truebatch_packing.
    expect(loadConfig(env).TRUEBATCH_PACKING_DATABASE_URL).toBeUndefined();
    const packing = 'postgres://deviations_app:pw@db:5432/truebatch_packing';
    expect(loadConfig({ ...env, TRUEBATCH_PACKING_DATABASE_URL: packing }).TRUEBATCH_PACKING_DATABASE_URL).toBe(packing);
    // And to TrueBatch Injectables (D-54), by its database truebatch_injectables.
    expect(loadConfig(env).TRUEBATCH_INJECTABLES_DATABASE_URL).toBeUndefined();
    const injectables = 'postgres://deviations_app:pw@db:5432/truebatch_injectables';
    expect(loadConfig({ ...env, TRUEBATCH_INJECTABLES_DATABASE_URL: injectables }).TRUEBATCH_INJECTABLES_DATABASE_URL).toBe(injectables);
    // And to TrueBatch Injectables Packing (D-55), by its database truebatch_injectables_packing.
    expect(loadConfig(env).TRUEBATCH_INJECTABLES_PACKING_DATABASE_URL).toBeUndefined();
    const injPacking = 'postgres://deviations_app:pw@db:5432/truebatch_injectables_packing';
    expect(loadConfig({ ...env, TRUEBATCH_INJECTABLES_PACKING_DATABASE_URL: injPacking }).TRUEBATCH_INJECTABLES_PACKING_DATABASE_URL).toBe(injPacking);
    // D-59: and to every product of the one list, by its database (<KEY>_DATABASE_URL); absent or empty = off.
    for (const p of BATCH_PRODUCTS) {
      const key = linkSetting(p);
      expect(loadConfig(env)[key]).toBeUndefined();
      expect(loadConfig({ ...env, [key]: ' ' })[key]).toBeUndefined();
      expect(loadConfig({ ...env, [key]: `postgres://deviations_app:pw@db:5432/${p}` })[key]).toBe(`postgres://deviations_app:pw@db:5432/${p}`);
    }
    expect(['truebatch_capsules', 'truebatch_capsules_packing', 'truebatch_liquids', 'truebatch_liquids_packing', 'truebatch_api'].map((p) => linkSetting(p as BatchProduct)))
      .toEqual(['TRUEBATCH_CAPSULES_DATABASE_URL', 'TRUEBATCH_CAPSULES_PACKING_DATABASE_URL', 'TRUEBATCH_LIQUIDS_DATABASE_URL', 'TRUEBATCH_LIQUIDS_PACKING_DATABASE_URL', 'TRUEBATCH_API_DATABASE_URL']);
  });
});
