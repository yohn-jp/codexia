import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { initializeFreshPostgresSchema, reconcilePostgresPrivileges } from './schema.js';

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required for PostgreSQL integration tests');

const suffix = randomBytes(4).toString('hex');
const database = `codexia_priv_${suffix}`;
const owner = `codexia_priv_owner_${suffix}`;
const application = `codexia_priv_app_${suffix}`;
const outsider = `codexia_priv_other_${suffix}`;
const password = randomBytes(16).toString('hex');
const admin = new Pool({ connectionString });
let administratorUrl: string;
let applicationPool: Pool;
let outsiderPool: Pool;
let adminDatabase: Pool;

function urlFor(user: string | undefined, name: string): string {
  const url = new URL(connectionString as string);
  url.pathname = `/${name}`;
  if (user) {
    url.username = user;
    url.password = password;
  }
  return url.toString();
}

async function denied(pool: Pool, sql: string): Promise<string> {
  try {
    await pool.query(sql);
  } catch (error) {
    return (error as { code?: string }).code ?? 'unknown';
  }
  throw new Error(`Expected the database to reject: ${sql}`);
}

before(async () => {
  await admin.query(`CREATE ROLE ${owner} NOLOGIN NOINHERIT`);
  await admin.query(`CREATE ROLE ${application} LOGIN NOINHERIT PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE ${outsider} LOGIN NOINHERIT PASSWORD '${password}'`);
  await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
  administratorUrl = urlFor(undefined, database);
  await initializeFreshPostgresSchema(administratorUrl, { ownerRole: owner });
  await reconcilePostgresPrivileges(administratorUrl, { ownerRole: owner, applicationRole: application });
  adminDatabase = new Pool({ connectionString: administratorUrl });
  applicationPool = new Pool({ connectionString: urlFor(application, database) });
  outsiderPool = new Pool({ connectionString: urlFor(outsider, database) });
  for (const pool of [adminDatabase, applicationPool, outsiderPool]) pool.on('error', () => undefined);
});

after(async () => {
  await Promise.all([applicationPool?.end(), outsiderPool?.end(), adminDatabase?.end()]);
  // Wait for the closed pools to disconnect from PostgreSQL before dropping the database.
  await admin.query(`DROP DATABASE IF EXISTS ${database}`);
  await admin.query(`DROP ROLE IF EXISTS ${outsider}`);
  await admin.query(`DROP ROLE IF EXISTS ${application}`);
  await admin.query(`DROP ROLE IF EXISTS ${owner}`);
  await admin.end();
});

test('the NOLOGIN owner owns the database, schemas, tables and trigger functions', async () => {
  const roles = (await admin.query('SELECT rolcanlogin, rolinherit, rolsuper FROM pg_roles WHERE rolname = $1', [owner])).rows[0];
  assert.deepEqual(roles, { rolcanlogin: false, rolinherit: false, rolsuper: false });
  const nonOwned = await adminDatabase.query(
    `SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('public','codexia_job_history','codexia_activity','codexia_speaker_state')
       AND c.relkind IN ('r','p','S','v','m') AND pg_get_userbyid(c.relowner) <> $1`,
    [owner],
  );
  assert.deepEqual(nonOwned.rows, []);
  const databaseOwner = await admin.query('SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1', [database]);
  assert.equal(databaseOwner.rows[0].owner, owner);
  const schemas = await adminDatabase.query(
    "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'codexia_%' AND pg_get_userbyid(nspowner) <> $1",
    [owner],
  );
  assert.deepEqual(schemas.rows, []);
  const functionOwner = await adminDatabase.query(
    "SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname = 'reject_document_revision_mutation'",
  );
  assert.equal(functionOwner.rows[0].owner, owner);
});

test('the application login performs normal reads and writes in every domain', async () => {
  const binding = await applicationPool.query("SELECT obj_description('public'::regnamespace, 'pg_namespace') AS binding");
  assert.match(binding.rows[0].binding, /^codexia-schema:sha256:[a-f0-9]{64};app:sha256:[a-f0-9]{64};[a-z0-9,-]*$/u);
  await applicationPool.query(
    `INSERT INTO codexia_job_history.job (id, kind, owner_key, project_key, type, status, progress, created_at, updated_at)
     VALUES ('job-1','domain',repeat('a',64),repeat('b',64),'speaker-eval','queued',0,now(),now())`,
  );
  await applicationPool.query("UPDATE codexia_job_history.job SET progress = 0.5 WHERE id = 'job-1'");
  await applicationPool.query(
    `INSERT INTO codexia_activity.cursor (owner_key, project_id, device_type, scene_id, updated_at)
     VALUES (repeat('a',64),'project','desktop','scene',now())`,
  );
  await applicationPool.query(
    `INSERT INTO codexia_speaker_state.rule_gate (project_id, project_version, engine_identity, identity, gate)
     VALUES ('project',1,repeat('c',64),'{}','{}')`,
  );
  await applicationPool.query(`INSERT INTO project (id, title) VALUES ('00000000-0000-4000-8000-000000000001', 'Privilege test')`);
  await applicationPool.query("DELETE FROM codexia_job_history.job WHERE id = 'job-1'");
});

test('[TEST-DATA-002-003] [TEST-DATA-004-002] the application login cannot change structure, ownership, grants or immutable rows or schema release binding', async () => {
  for (const sql of [
    'CREATE TABLE public.intruder (id int)',
    'CREATE TABLE codexia_job_history.intruder (id int)',
    'CREATE SCHEMA intruder',
    'ALTER TABLE codexia_job_history.job ADD COLUMN intruder int',
    'DROP TABLE codexia_activity.cursor',
    'ALTER TABLE codexia_speaker_state.rule_gate DISABLE TRIGGER ALL',
    'ALTER TABLE public.document_revision DISABLE TRIGGER document_revision_immutable',
    'TRUNCATE codexia_job_history.job',
    'TRUNCATE public.project CASCADE',
    `GRANT ${owner} TO ${application}`,
    `SET ROLE ${owner}`,
    `SET ROLE ${outsider}`,
    'DELETE FROM public.document_revision',
    "UPDATE public.document_revision SET markdown = ''",
    "UPDATE public.edit_operation SET client_id = 'tampered'",
    'DELETE FROM public.edit_operation',
    'DELETE FROM public.project_operation_audit',
    "UPDATE public.project_operation_audit SET actor_id = 'tampered'",
    "COMMENT ON SCHEMA public IS 'tampered'",
    `ALTER DATABASE ${database} OWNER TO ${application}`,
  ]) {
    assert.equal(await denied(applicationPool, sql), '42501', sql);
  }
  // Without a grant option PostgreSQL only warns, so prove that nothing was granted.
  await applicationPool.query(`GRANT ALL ON codexia_job_history.job TO ${outsider}`);
  assert.equal(await denied(outsiderPool, 'SELECT 1 FROM codexia_job_history.job'), '42501');
  const privileges = (
    await adminDatabase.query(
      `SELECT has_database_privilege($1, current_database(), 'CREATE') AS create_database,
              has_schema_privilege($1, 'public', 'CREATE') AS create_public,
              has_schema_privilege($1, 'codexia_activity', 'CREATE') AS create_activity,
              has_table_privilege($1, 'public.document_revision', 'DELETE') AS delete_revision,
              has_table_privilege($1, 'public.document_revision', 'TRUNCATE') AS truncate_revision,
              pg_has_role($1, $2, 'USAGE') AS owner_membership`,
      [application, owner],
    )
  ).rows[0];
  assert.deepEqual(privileges, {
    create_database: false,
    create_public: false,
    create_activity: false,
    delete_revision: false,
    truncate_revision: false,
    owner_membership: false,
  });
});

test('[TEST-DATA-002-004] confirmed edit receipts accept INSERT and SELECT but never UPDATE or DELETE', async () => {
  await applicationPool.query('SELECT count(*) FROM public.edit_operation');
  // INSERT is permitted: the foreign key rejects the fabricated row (23503), not a privilege check (42501).
  assert.equal(
    await denied(
      applicationPool,
      `INSERT INTO public.edit_operation (project_id, idempotency_key, operation_type, document_id, new_revision_id, request_sha256, change_desc, client_id, response_document)
       VALUES ('00000000-0000-4000-8000-0000000000ff', 'k', 'document.save', '00000000-0000-4000-8000-0000000000fe',
               '00000000-0000-4000-8000-0000000000fd', repeat('a', 64), '{}', 'c', '{}')`,
    ),
    '23503',
  );
});

test('another login receives no access to any application domain', async () => {
  for (const sql of [
    'SELECT 1 FROM public.project',
    'SELECT 1 FROM codexia_job_history.job',
    'SELECT 1 FROM codexia_activity.cursor',
    'SELECT 1 FROM codexia_speaker_state.rule_gate',
    "INSERT INTO codexia_job_history.job (id) VALUES ('x')",
    'CREATE TABLE public.intruder (id int)',
  ]) {
    assert.equal(await denied(outsiderPool, sql), '42501', sql);
  }
});

test('reconciliation is idempotent and converges application-owned objects to the owner', async () => {
  await adminDatabase.query(`ALTER TABLE codexia_activity.cursor OWNER TO ${application}`);
  await reconcilePostgresPrivileges(administratorUrl, { ownerRole: owner, applicationRole: application });
  await reconcilePostgresPrivileges(administratorUrl, { ownerRole: owner, applicationRole: application });
  const converged = await adminDatabase.query(
    "SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = 'codexia_activity.cursor'::regclass",
  );
  assert.equal(converged.rows[0].owner, owner);
  await applicationPool.query('SELECT 1 FROM codexia_activity.cursor');
});

test('reconciliation refuses an owner that can log in or an application role that is a member', async () => {
  await assert.rejects(reconcilePostgresPrivileges(administratorUrl, { ownerRole: application, applicationRole: outsider }));
  await assert.rejects(reconcilePostgresPrivileges(administratorUrl, { ownerRole: 'Bad Role', applicationRole: application }));
});
