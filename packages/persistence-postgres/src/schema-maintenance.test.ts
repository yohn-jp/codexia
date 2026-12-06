import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import {
  assertPostgresSchemaConverged,
  convergeApplication,
  convergeBackupSchema,
  initializeFreshPostgresSchema,
  inspectFreshPostgresSchema,
  verifyPostgresSchema,
} from './schema.js';
import { applicationSchemas, packagedSchemaFingerprint, schemaDirectory } from './schema-source.js';

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required');
const admin = new Pool({ connectionString });
const run = promisify(execFile);
const pgschema = fileURLToPath(new URL('../bin/pgschema', import.meta.url));
after(async () => {
  await admin.end();
});

interface Fixture {
  url: string;
  pool: Pool;
  owner: string;
  directory: string;
}

/** A disposable database owned by a NOLOGIN role, the production ownership model. */
async function fixture(t: TestContext): Promise<Fixture> {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 20);
  const database = 'codexia_schema_' + suffix;
  const owner = 'codexia_owner_' + suffix;
  await admin.query(`CREATE ROLE ${owner} NOLOGIN`);
  await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
  const url = new URL(connectionString!);
  url.pathname = '/' + database;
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
    await admin.query(`DROP OWNED BY ${owner}`).catch(() => undefined);
    await admin.query(`DROP ROLE ${owner}`);
    await rm(directory, { recursive: true, force: true });
  });
  return { url: url.toString(), pool, owner, directory };
}

async function binding(pool: Pool): Promise<string> {
  return (await pool.query("SELECT obj_description('public'::regnamespace, 'pg_namespace') AS binding")).rows[0].binding;
}

async function appendTo(directory: string, name: string, sql: string, base?: string): Promise<string> {
  const file = path.join(directory, name);
  await writeFile(file, (base ?? (await readFile(file, 'utf8'))) + '\n' + sql + '\n');
  return packagedSchemaFingerprint(directory);
}

test('an empty database converges to the declared schemas owned by the NOLOGIN owner and replans to zero', async t => {
  const { url, pool, owner } = await fixture(t);
  const changed = await initializeFreshPostgresSchema(url, { ownerRole: owner });
  assert.deepEqual(changed, [...applicationSchemas]);
  const owners = await pool.query(
    `SELECT DISTINCT pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'S', 'i')`,
    [applicationSchemas],
  );
  assert.deepEqual(owners.rows, [{ owner }]);
  assert.equal(await binding(pool), 'codexia-schema:' + (await packagedSchemaFingerprint()));
  assert.equal(await assertPostgresSchemaConverged(url), await packagedSchemaFingerprint());
  assert.deepEqual(await initializeFreshPostgresSchema(url, { ownerRole: owner }), []);
});

test('physical drift is detected even when the release binding still matches', async t => {
  const { url, pool, owner } = await fixture(t);
  await initializeFreshPostgresSchema(url, { ownerRole: owner });
  await assertPostgresSchemaConverged(url);
  await pool.query('ALTER TABLE public.project ADD COLUMN rogue integer');
  await assert.rejects(assertPostgresSchemaConverged(url), /Physical schema drift detected in public/);
  await pool.query('ALTER TABLE public.project DROP COLUMN rogue');
  await assertPostgresSchemaConverged(url);
  await pool.query('CREATE TABLE codexia_activity.rogue (value text)');
  await assert.rejects(assertPostgresSchemaConverged(url), /Physical schema drift detected in codexia_activity/);
  await pool.query('DROP TABLE codexia_activity.rogue');
  await pool.query('ALTER TABLE public.project DROP CONSTRAINT project_title_check');
  await assert.rejects(assertPostgresSchemaConverged(url), /drift/);
  await pool.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'public.document_parent_order_idx'::regclass");
  await assert.rejects(assertPostgresSchemaConverged(url), /drift/);
  assert.equal(await verifyPostgresSchema(url), await packagedSchemaFingerprint());
});

test('certified additive changes keep existing data; destructive, rewriting and unknown plans are refused', async t => {
  const { url, pool, owner, directory } = await fixture(t);
  const prior = await packagedSchemaFingerprint();
  await initializeFreshPostgresSchema(url, { ownerRole: owner });
  const projectId = randomUUID();
  await pool.query("INSERT INTO public.project (id, title) VALUES ($1, 'preserved')", [projectId]);
  // Existing tables are extended in their declaration, never by ALTER statements.
  const source = path.join(directory, 'public.sql');
  const declared = (await readFile(source, 'utf8')).replace(
    'settings jsonb NOT NULL DEFAULT',
    'note text,\n  settings jsonb NOT NULL DEFAULT',
  );
  const certified = await appendTo(
    directory,
    'public.sql',
    'CREATE INDEX project_title_note_idx ON project (title, note);\nCREATE TABLE maintenance_probe (value text NOT NULL);',
    declared,
  );
  await assert.rejects(convergeApplication(url, { ownerRole: owner }, prior, prior, directory), /differs from certified target/);
  await assert.rejects(convergeApplication(url, { ownerRole: owner }, certified, certified, directory), /differs from certified prior/);
  assert.deepEqual(await convergeApplication(url, { ownerRole: owner }, prior, certified, directory), ['public']);
  assert.equal(await binding(pool), 'codexia-schema:' + certified);
  assert.deepEqual((await pool.query('SELECT id, title, note FROM public.project')).rows, [
    { id: projectId, title: 'preserved', note: null },
  ]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'project_title_note_idx'")).rows[0].n, 1);
  assert.deepEqual(await convergeApplication(url, { ownerRole: owner }, prior, certified, directory), []);
  assert.equal(await assertPostgresSchemaConverged(url, directory), certified);

  // A target that removes objects, or rewrites one in place, is not an additive release and changes nothing.
  const removal = await packagedSchemaFingerprint();
  await assert.rejects(convergeApplication(url, { ownerRole: owner }, certified, removal), /outside the additive policy/);
  const rewrite = await mkdtemp(path.join(tmpdir(), 'codexia-schema-rewrite-'));
  t.after(() => rm(rewrite, { recursive: true, force: true }));
  await cp(directory, rewrite, { recursive: true });
  const rewritten = (await readFile(source, 'utf8')).replace('document revisions are immutable', 'document revisions are frozen');
  await writeFile(path.join(rewrite, 'public.sql'), rewritten);
  await assert.rejects(
    convergeApplication(url, { ownerRole: owner }, certified, await packagedSchemaFingerprint(rewrite), rewrite),
    /outside the additive policy: function/,
  );
  assert.equal(await binding(pool), 'codexia-schema:' + certified);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM public.project')).rows[0].n, 1);
});

test('a database with unmanaged objects is neither initialized nor adopted', async t => {
  const { url, pool, owner } = await fixture(t);
  await pool.query('CREATE SCHEMA unmanaged');
  await assert.rejects(initializeFreshPostgresSchema(url, { ownerRole: owner }), /untracked database objects/);
  await pool.query('DROP SCHEMA unmanaged');
  await pool.query('CREATE TABLE public.project (id uuid PRIMARY KEY)');
  await assert.rejects(initializeFreshPostgresSchema(url, { ownerRole: owner }), /untracked database objects/);
  assert.equal(await binding(pool), 'standard public schema');
  await pool.query('DROP TABLE public.project');
});

test('an interrupted initialization is resumable only by the same release and binds after convergence', async t => {
  const { url, pool, owner, directory } = await fixture(t);
  const broken = await mkdtemp(path.join(tmpdir(), 'codexia-schema-broken-'));
  t.after(() => rm(broken, { recursive: true, force: true }));
  await cp(schemaDirectory, broken, { recursive: true });
  await writeFile(path.join(broken, 'codexia_speaker_state.sql'), 'CREATE TABLE broken (value nonexistent_type);\n');
  await assert.rejects(initializeFreshPostgresSchemaFrom(url, owner, broken), /pgschema plan failed for codexia_speaker_state/);
  assert.match(await binding(pool), /^codexia-schema-init:sha256:[a-f0-9]{64}$/u);
  await assert.rejects(verifyPostgresSchema(url), /differs from certified target/);
  await assert.rejects(
    initializeFreshPostgresSchema(url, { ownerRole: owner }),
    /Interrupted initialization differs from certified target/,
  );
  await assert.rejects(inspectFreshPostgresSchema(url), /differs from certified target/);

  // The same release resumes from a partly applied state, as a killed run would leave it.
  const resumed = await fixture(t);
  const fingerprint = await packagedSchemaFingerprint();
  await resumed.pool.query(`SET ROLE ${resumed.owner}; ${applicationSchemas
    .slice(1)
    .map(name => `CREATE SCHEMA ${name};`)
    .join(' ')}
    COMMENT ON SCHEMA public IS 'codexia-schema-init:${fingerprint}'`);
  const target = new URL(resumed.url);
  const user = decodeURIComponent(target.username);
  const password = decodeURIComponent(target.password);
  const endpoint = [target.hostname, target.port || '5432'];
  await run(
    pgschema,
    [
      'apply',
      '--host',
      endpoint[0],
      '--port',
      endpoint[1],
      '--user',
      user,
      '--db',
      target.pathname.slice(1),
      '--sslmode',
      'disable',
      '--schema',
      'public',
      '--file',
      path.join(directory, 'public.sql'),
      '--plan-host',
      endpoint[0],
      '--plan-port',
      endpoint[1],
      '--plan-user',
      user,
      '--plan-db',
      target.pathname.slice(1),
      '--plan-sslmode',
      'disable',
      '--auto-approve',
    ],
    {
      cwd: directory,
      env: { ...process.env, PGPASSWORD: password, PGSCHEMA_PLAN_PASSWORD: password, PGOPTIONS: '-c role=' + resumed.owner },
    },
  );
  assert.deepEqual(await inspectFreshPostgresSchema(resumed.url), { pristine: true, fingerprint });
  assert.deepEqual(await initializeFreshPostgresSchema(resumed.url, { ownerRole: resumed.owner }), applicationSchemas.slice(1));
  assert.equal(await binding(resumed.pool), 'codexia-schema:' + fingerprint);
  assert.equal(await assertPostgresSchemaConverged(resumed.url), fingerprint);
});

function initializeFreshPostgresSchemaFrom(url: string, owner: string, directory: string): Promise<readonly string[]> {
  return convergeApplication(url, { ownerRole: owner }, undefined, undefined, directory);
}

test('concurrent initialization is serialized and applies exactly once', async t => {
  const { url, owner } = await fixture(t);
  const results = await Promise.all([1, 2, 3].map(() => initializeFreshPostgresSchema(url, { ownerRole: owner })));
  assert.equal(results.filter(changed => changed.length > 0).length, 1);
  assert.equal(await assertPostgresSchemaConverged(url), await packagedSchemaFingerprint());
});

test('pgschema refuses to apply a plan after the database changed', async t => {
  const { url, pool, owner } = await fixture(t);
  await initializeFreshPostgresSchema(url, { ownerRole: owner });
  const target = new URL(url);
  const flags = [
    '--host',
    target.hostname,
    '--port',
    target.port || '5432',
    '--user',
    decodeURIComponent(target.username),
    '--db',
    target.pathname.slice(1),
    '--sslmode',
    'disable',
    '--no-color',
    '--schema',
    'codexia_job_history',
  ];
  const env = { ...process.env, PGPASSWORD: decodeURIComponent(target.password), PGOPTIONS: '-c role=' + owner };
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-schema-stale-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const desired = path.join(directory, 'desired.sql');
  await writeFile(
    desired,
    (await readFile(path.join(schemaDirectory, 'codexia_job_history.sql'), 'utf8')) + '\nCREATE TABLE planned (value text);\n',
  );
  const plan = path.join(directory, 'plan.json');
  await run(
    pgschema,
    [
      'plan',
      ...flags,
      '--file',
      desired,
      '--plan-host',
      target.hostname,
      '--plan-port',
      target.port || '5432',
      '--plan-user',
      decodeURIComponent(target.username),
      '--plan-db',
      target.pathname.slice(1),
      '--plan-sslmode',
      'disable',
      '--plan-password',
      decodeURIComponent(target.password),
      '--output-json',
      plan,
    ],
    { cwd: schemaDirectory, env },
  );
  await pool.query(
    `CREATE TABLE codexia_job_history.concurrent (value text); ALTER TABLE codexia_job_history.concurrent OWNER TO ${owner}`,
  );
  await assert.rejects(
    run(pgschema, ['apply', ...flags.filter(flag => flag !== '--no-color'), '--plan', plan, '--auto-approve'], { env }),
    (error: { stderr?: string }) => /fingerprint mismatch/u.test(error.stderr ?? ''),
  );
  assert.equal((await pool.query("SELECT to_regclass('codexia_job_history.planned') AS t")).rows[0].t, null);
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
