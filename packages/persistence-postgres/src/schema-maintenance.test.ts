import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, type TestContext, test } from 'node:test';
import { Pool } from 'pg';
import {
  assertPostgresSchemaConverged,
  convergeBackupSchema,
  initializeFreshPostgresSchema,
  inspectPostgresSchema,
  verifyPostgresSchema,
} from './schema.js';
import { applicationSchemas, packagedSchemaFingerprint, schemaDirectory } from './schema-source.js';

function requiredDatabaseUrl(): string {
  const value = process.env.CODEXIA_TEST_DATABASE_URL;
  if (!value) throw new Error('CODEXIA_TEST_DATABASE_URL is required');
  return value;
}

const connectionString = requiredDatabaseUrl();
const admin = new Pool({ connectionString });
after(async () => {
  await admin.end();
});

interface Fixture {
  url: string;
  pool: Pool;
  owner: string;
  directory: string;
}

// One database converged through the production path serves as the template of every test that merely needs a
// converged starting point. The dedicated initialization tests still run the real path on their own databases.
const templateSuffix = randomUUID().replaceAll('-', '').slice(0, 20);
const templateDatabase = `codexia_schema_tpl_${templateSuffix}`;
const templateOwner = `codexia_owner_tpl_${templateSuffix}`;
let templateReady: Promise<void> | undefined;
function convergedTemplate(): Promise<void> {
  templateReady ??= (async () => {
    await admin.query(`CREATE ROLE ${templateOwner} NOLOGIN`);
    await admin.query(`CREATE DATABASE ${templateDatabase} OWNER ${templateOwner}`);
    const url = new URL(connectionString);
    url.pathname = `/${templateDatabase}`;
    await initializeFreshPostgresSchema(url.toString(), { ownerRole: templateOwner });
  })();
  return templateReady;
}
after(async () => {
  if (!templateReady) return;
  await templateReady.catch(() => undefined);
  await admin.query(`DROP DATABASE IF EXISTS ${templateDatabase}`).catch(() => undefined);
  await admin.query(`DROP OWNED BY ${templateOwner}`).catch(() => undefined);
  await admin.query(`DROP ROLE IF EXISTS ${templateOwner}`).catch(() => undefined);
});

/** A disposable database owned by a NOLOGIN role, the production ownership model. */
async function fixture(t: TestContext, converged = false): Promise<Fixture> {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 20);
  const database = `codexia_schema_${suffix}`;
  const owner = converged ? templateOwner : `codexia_owner_${suffix}`;
  if (converged) {
    await convergedTemplate();
    await admin.query(`CREATE DATABASE ${database} TEMPLATE ${templateDatabase} OWNER ${owner}`);
  } else {
    await admin.query(`CREATE ROLE ${owner} NOLOGIN`);
    await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
  }
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  const pool = new Pool({ connectionString: url.toString() });
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-schema-test-'));
  await cp(schemaDirectory, directory, { recursive: true });
  t.after(async () => {
    await pool.end();
    // Plain DROP never kills a connection that is still closing, which would surface as an uncaught client error.
    for (let attempt = 0; ; attempt++) {
      try {
        await admin.query(`DROP DATABASE ${database}`);
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== '55006' || attempt >= 100) throw error;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    if (!converged) {
      await admin.query(`DROP OWNED BY ${owner}`).catch(() => undefined);
      await admin.query(`DROP ROLE ${owner}`);
    }
    await rm(directory, { recursive: true, force: true });
  });
  return { url: url.toString(), pool, owner, directory };
}

async function asOwner(pool: Pool, owner: string, sql: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`SET ROLE ${owner}`);
    await client.query(sql);
  } finally {
    client.release(true);
  }
}

async function binding(pool: Pool): Promise<string> {
  return (await pool.query("SELECT obj_description('public'::regnamespace, 'pg_namespace') AS binding")).rows[0].binding;
}

test('an empty database converges to the declared schemas owned by the NOLOGIN owner and replans to zero', async t => {
  const { url, pool, owner } = await fixture(t);
  assert.equal((await inspectPostgresSchema(url)).state, 'pristine');
  const changed = await initializeFreshPostgresSchema(url, { ownerRole: owner });
  assert.deepEqual(changed, [...applicationSchemas]);
  const owners = await pool.query(
    `SELECT DISTINCT pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'S', 'i')`,
    [applicationSchemas],
  );
  assert.deepEqual(owners.rows, [{ owner }]);
  assert.equal(await binding(pool), `codexia-schema:${await packagedSchemaFingerprint()}`);
  assert.equal(await assertPostgresSchemaConverged(url), await packagedSchemaFingerprint());
  assert.deepEqual(await initializeFreshPostgresSchema(url, { ownerRole: owner }), []);
  assert.equal((await inspectPostgresSchema(url)).state, 'converged');
  // Planning and applying use disposable databases only; the target keeps no scratch schema and no scratch database remains.
  assert.deepEqual((await pool.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'pgschema%'")).rows, []);
  // Other test files plan concurrently; only this target's scratch databases are accounted for.
  const { createHash } = await import('node:crypto');
  const mine = `codexia_plan_${createHash('sha256').update(new URL(url).pathname.slice(1)).digest('hex').slice(0, 12)}_%`;
  assert.deepEqual((await admin.query('SELECT datname FROM pg_database WHERE datname LIKE $1', [mine])).rows, []);
});

test('physical drift is detected and refused, never adopted or repaired, even when the release binding still matches', async t => {
  const { url, pool, owner } = await fixture(t, true);
  assert.equal((await inspectPostgresSchema(url)).state, 'converged');
  await assertPostgresSchemaConverged(url);
  await pool.query('ALTER TABLE public.project ADD COLUMN rogue integer');
  await assert.rejects(assertPostgresSchemaConverged(url), /Physical schema drift detected in public/);
  await assert.rejects(initializeFreshPostgresSchema(url, { ownerRole: owner }), /Physical schema drift detected in public/);
  await pool.query('ALTER TABLE public.project DROP COLUMN rogue');
  await assertPostgresSchemaConverged(url);
  await asOwner(pool, owner, 'CREATE TABLE codexia_activity.rogue (value text)');
  await assert.rejects(assertPostgresSchemaConverged(url), /Physical schema drift detected in codexia_activity/);
  await pool.query('DROP TABLE codexia_activity.rogue');
  // A table lost after convergence is a drift too: it is not silently recreated as if it were an approved change.
  await pool.query('DROP TABLE codexia_speaker_state.evaluation');
  await assert.rejects(initializeFreshPostgresSchema(url, { ownerRole: owner }), /Physical schema drift detected in codexia_speaker_state/);
  assert.equal((await pool.query("SELECT to_regclass('codexia_speaker_state.evaluation') AS t")).rows[0].t, null);
});

test('an unmanaged database is neither initialized nor adopted', async t => {
  const { url, pool, owner } = await fixture(t);
  await pool.query(`CREATE SCHEMA unmanaged AUTHORIZATION ${owner}`);
  await assert.rejects(initializeFreshPostgresSchema(url, { ownerRole: owner }), /untracked database objects/);
  await pool.query('DROP SCHEMA unmanaged');
  // An unmanaged table in a managed schema is a destructive plan, not a rerun of an initialization.
  await asOwner(pool, owner, 'CREATE TABLE public.foreign_table (id uuid PRIMARY KEY)');
  const physical = async () =>
    (await pool.query("SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' ORDER BY 1"))
      .rows;
  const before = await physical();
  await assert.rejects(initializeFreshPostgresSchema(url, { ownerRole: owner }), /outside the additive policy: drop/);
  assert.deepEqual(await physical(), before, 'a refusal creates no namespace');
  assert.equal(await binding(pool), 'standard public schema');
  assert.equal((await pool.query("SELECT to_regclass('public.foreign_table') IS NOT NULL AS present")).rows[0].present, true);
  await pool.query('DROP TABLE public.foreign_table');
  await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  await assert.rejects(initializeFreshPostgresSchema(url, { ownerRole: owner }), /untracked database objects|not all owned/);
  await pool.query('DROP EXTENSION pg_trgm');
  assert.equal((await initializeFreshPostgresSchema(url, { ownerRole: owner })).length, applicationSchemas.length);
});

test('an interrupted initialization resumes only as the same release, only without application data, and binds after convergence', async t => {
  const { url, pool, owner } = await fixture(t, true);
  // Interrupted after two schemas: unbound, the last schema missing.
  await pool.query('DROP SCHEMA codexia_speaker_state CASCADE');
  await pool.query('COMMENT ON SCHEMA public IS NULL');
  await assert.rejects(verifyPostgresSchema(url), /differs from certified target/);
  assert.equal((await inspectPostgresSchema(url)).state, 'unconverged');
  await assert.rejects(assertPostgresSchemaConverged(url), /differs from certified target/);
  assert.deepEqual(await initializeFreshPostgresSchema(url, { ownerRole: owner }), ['codexia_speaker_state']);
  assert.equal(await verifyPostgresSchema(url), await packagedSchemaFingerprint());
  assert.equal(await assertPostgresSchemaConverged(url), await packagedSchemaFingerprint());

  // Application data means it already served: an unconverged database is then left untouched.
  await pool.query("INSERT INTO public.project (id, title) VALUES ($1, 'served')", [randomUUID()]);
  await pool.query('DROP SCHEMA codexia_speaker_state CASCADE');
  await pool.query('COMMENT ON SCHEMA public IS NULL');
  await assert.rejects(initializeFreshPostgresSchema(url, { ownerRole: owner }), /needs an approved maintenance plan/);
  assert.equal((await pool.query("SELECT to_regnamespace('codexia_speaker_state') IS NULL AS missing")).rows[0].missing, true);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM public.project')).rows[0].n, 1);
});

test('concurrent initialization is serialized and applies exactly once', async t => {
  const { url, owner } = await fixture(t);
  const results = await Promise.all([1, 2, 3].map(() => initializeFreshPostgresSchema(url, { ownerRole: owner })));
  assert.equal(results.filter(changed => changed.length > 0).length, 1);
  assert.equal(await assertPostgresSchemaConverged(url), await packagedSchemaFingerprint());
});

test('an unknown database that merely shares the scratch prefix is never deleted', async t => {
  const { url, owner } = await fixture(t);
  const target = new URL(url).pathname.slice(1);
  const { createHash } = await import('node:crypto');
  const unknown = `codexia_plan_${createHash('sha256').update(target).digest('hex').slice(0, 12)}_unknown`;
  await admin.query(`CREATE DATABASE ${unknown}`);
  t.after(() => admin.query(`DROP DATABASE IF EXISTS ${unknown}`));
  await initializeFreshPostgresSchema(url, { ownerRole: owner });
  assert.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [unknown])).rowCount, 1);
});

test('the operational backup schema converges natively, keeps its singleton and refuses non-additive drift', async t => {
  const { url, pool } = await fixture(t);
  await convergeBackupSchema(url);
  await convergeBackupSchema(url);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM codexia_backup.state')).rows[0].n, 1);
  assert.equal(
    (await pool.query("SELECT pg_get_userbyid(nspowner) = current_user AS owned FROM pg_namespace WHERE nspname = 'codexia_backup'"))
      .rows[0].owned,
    true,
  );
  await pool.query('ALTER TABLE codexia_backup.runs ADD COLUMN rogue integer');
  await assert.rejects(convergeBackupSchema(url), /outside the additive policy/);
});

test('operating backup state that lost a table, its singleton or every relation is refused unchanged', async t => {
  const { url, pool } = await fixture(t);
  await convergeBackupSchema(url);
  assert.equal(
    (await pool.query("SELECT obj_description('codexia_backup'::regnamespace, 'pg_namespace') AS mark")).rows[0].mark,
    'codexia-backup:initialized',
  );
  await pool.query('DROP TABLE codexia_backup.credentials CASCADE');
  await assert.rejects(convergeBackupSchema(url), /lost objects of codexia_backup/);
  assert.equal((await pool.query("SELECT to_regclass('codexia_backup.credentials') AS t")).rows[0].t, null);
  // The singleton is not silently recreated either.
  await pool.query('DELETE FROM codexia_backup.state');
  await assert.rejects(convergeBackupSchema(url), /lost objects|singleton/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM codexia_backup.state')).rows[0].n, 0);
});

test('a namespace that lost every relation is lost state, not an initialization', async t => {
  const { url, pool } = await fixture(t);
  await convergeBackupSchema(url);
  await pool.query('DROP SCHEMA codexia_backup CASCADE');
  await pool.query('CREATE SCHEMA codexia_backup');
  await assert.rejects(convergeBackupSchema(url), /lost objects of codexia_backup|singleton/);
  assert.equal(
    (await pool.query("SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'codexia_backup'::regnamespace")).rows[0].n,
    0,
  );
});

test('a backup initialization interrupted right after the DDL and before the singleton resumes', async t => {
  const { url, pool } = await fixture(t);
  await convergeBackupSchema(url);
  // The state of an interruption after the DDL: every table exists, the singleton does not, the mark is still set.
  await pool.query('DELETE FROM codexia_backup.state');
  await pool.query("COMMENT ON SCHEMA codexia_backup IS 'codexia-backup:initializing'");
  await convergeBackupSchema(url);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM codexia_backup.state')).rows[0].n, 1);
  assert.equal(
    (await pool.query("SELECT obj_description('codexia_backup'::regnamespace, 'pg_namespace') AS mark")).rows[0].mark,
    'codexia-backup:initialized',
  );
  // Interrupted before any table existed.
  await pool.query('DROP SCHEMA codexia_backup CASCADE');
  await pool.query('CREATE SCHEMA codexia_backup');
  await pool.query("COMMENT ON SCHEMA codexia_backup IS 'codexia-backup:initializing'");
  await convergeBackupSchema(url);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM codexia_backup.state')).rows[0].n, 1);
});

test('the convergence receipt is not issued while privileges are unsettled', async t => {
  const { url, pool, owner } = await fixture(t);
  await assert.rejects(initializeFreshPostgresSchema(url, { ownerRole: owner, applicationRole: 'codexia_missing_role' }));
  assert.equal(await binding(pool), 'standard public schema');
  assert.equal((await inspectPostgresSchema(url)).state, 'unconverged');
  await assert.rejects(verifyPostgresSchema(url));
});

test('an unknown object in an existing managed schema refuses initialization before any missing namespace is created', async t => {
  const { url, pool, owner } = await fixture(t);
  await pool.query(`CREATE SCHEMA codexia_activity AUTHORIZATION ${owner}`);
  await asOwner(pool, owner, 'CREATE TABLE codexia_activity.foreign_table (id uuid PRIMARY KEY)');
  const physical = async () =>
    (await pool.query("SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' ORDER BY 1"))
      .rows;
  const before = await physical();
  await assert.rejects(initializeFreshPostgresSchema(url, { ownerRole: owner }), /outside the additive policy: drop/);
  assert.deepEqual(await physical(), before, 'no managed namespace was created by the refusal');
});
