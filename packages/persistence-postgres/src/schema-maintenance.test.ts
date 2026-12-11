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
  inspectPostgresSchema,
  planPostgresSchemaChange,
  savedPlanDigest,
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

// One database converged through the production path serves as the template of every test that merely needs a
// converged starting point. The dedicated initialization tests still run the real path on their own databases.
const templateSuffix = randomUUID().replaceAll('-', '').slice(0, 20);
const templateDatabase = 'codexia_schema_tpl_' + templateSuffix;
const templateOwner = 'codexia_owner_tpl_' + templateSuffix;
let templateReady: Promise<void> | undefined;
function convergedTemplate(): Promise<void> {
  templateReady ??= (async () => {
    await admin.query(`CREATE ROLE ${templateOwner} NOLOGIN`);
    await admin.query(`CREATE DATABASE ${templateDatabase} OWNER ${templateOwner}`);
    const url = new URL(connectionString!);
    url.pathname = '/' + templateDatabase;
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
  const database = 'codexia_schema_' + suffix;
  const owner = converged ? templateOwner : 'codexia_owner_' + suffix;
  if (converged) {
    await convergedTemplate();
    await admin.query(`CREATE DATABASE ${database} TEMPLATE ${templateDatabase} OWNER ${owner}`);
  } else {
    await admin.query(`CREATE ROLE ${owner} NOLOGIN`);
    await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
  }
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

async function appendTo(directory: string, name: string, sql: string, base?: string): Promise<string> {
  const file = path.join(directory, name);
  await writeFile(file, (base ?? (await readFile(file, 'utf8'))) + '\n' + sql + '\n');
  return packagedSchemaFingerprint(directory);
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
  assert.equal(await binding(pool), 'codexia-schema:' + (await packagedSchemaFingerprint()));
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

async function certifiedPrior(t: TestContext, mutate: (directory: string) => Promise<void>) {
  const context = await fixture(t, true);
  const prior = await mkdtemp(path.join(tmpdir(), 'codexia-schema-prior-'));
  const planned = await mkdtemp(path.join(tmpdir(), 'codexia-schema-plans-'));
  t.after(() => Promise.all([rm(prior, { recursive: true, force: true }), rm(planned, { recursive: true, force: true })]));
  await cp(schemaDirectory, prior, { recursive: true });
  const projectId = randomUUID();
  await context.pool.query("INSERT INTO public.project (id, title) VALUES ($1, 'preserved')", [projectId]);
  await mutate(context.directory);
  const out = path.join(planned, 'plans');
  return {
    ...context,
    prior,
    priorFingerprint: await packagedSchemaFingerprint(prior),
    projectId,
    out,
    target: await packagedSchemaFingerprint(context.directory),
    plan: () =>
      planPostgresSchemaChange(
        context.url,
        { ownerRole: context.owner, outputDirectory: path.join(planned, 'p' + randomUUID()), priorDirectory: prior },
        context.directory,
      ),
  };
}

test('a saved native plan bound to a digest applies as saved and keeps data; changed, unbound, destructive and rewriting plans are refused', async t => {
  const { url, pool, owner, directory, priorFingerprint, projectId, target, plan } = await certifiedPrior(t, async dir => {
    await appendTo(
      dir,
      'public.sql',
      'CREATE INDEX project_title_idx ON project (title);\nCREATE TABLE maintenance_probe (value text NOT NULL);',
    );
  });
  // Normal initialization never executes a different release's DDL.
  await assert.rejects(convergeApplication(url, { ownerRole: owner }, directory), /approved schema plan is required/);
  const saved = await plan();
  assert.equal(saved.from, priorFingerprint);
  assert.equal(saved.target, target);
  assert.deepEqual(
    saved.changes.filter(change => change.steps > 0).map(change => change.schema),
    ['public'],
  );
  assert.match(saved.digest, /^sha256:[a-f0-9]{64}$/u);
  assert.equal(await binding(pool), 'codexia-schema:' + priorFingerprint, 'planning changes nothing');
  assert.equal((await pool.query("SELECT to_regclass('public.maintenance_probe') AS t")).rows[0].t, null);
  assert.deepEqual((await pool.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'pgschema%'")).rows, []);
  // The approval binds the digest: a different digest or an edited plan file is refused before anything runs.
  await assert.rejects(
    convergeApplication(url, { ownerRole: owner, planDirectory: saved.directory, planDigest: 'sha256:' + '0'.repeat(64) }, directory),
    /does not match the approved digest/,
  );
  const file = path.join(saved.directory, 'public.json');
  const original = await readFile(file, 'utf8');
  await writeFile(file, original.replace('maintenance_probe', 'maintenance_prob2'));
  await assert.rejects(
    convergeApplication(url, { ownerRole: owner, planDirectory: saved.directory, planDigest: saved.digest }, directory),
    /does not match the approved digest/,
  );
  await writeFile(file, original);
  assert.deepEqual(
    await convergeApplication(url, { ownerRole: owner, planDirectory: saved.directory, planDigest: saved.digest }, directory),
    ['public'],
  );
  assert.equal(await binding(pool), 'codexia-schema:' + target);
  assert.deepEqual((await pool.query('SELECT id, title FROM public.project')).rows, [{ id: projectId, title: 'preserved' }]);
  assert.equal(await assertPostgresSchemaConverged(url, directory), target);
  // Applying the same saved plan again is a no-op on a converged database.
  assert.deepEqual(
    await convergeApplication(url, { ownerRole: owner, planDirectory: saved.directory, planDigest: saved.digest }, directory),
    [],
  );

  // A release that removes objects, or rewrites one in place, is not approvable and changes nothing.
  const outside = await mkdtemp(path.join(tmpdir(), 'codexia-schema-out-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await assert.rejects(
    planPostgresSchemaChange(url, { ownerRole: owner, outputDirectory: path.join(outside, 'a'), priorDirectory: directory }),
    /outside the additive policy/,
  );
  const rewrite = await mkdtemp(path.join(tmpdir(), 'codexia-schema-rewrite-'));
  t.after(() => rm(rewrite, { recursive: true, force: true }));
  await cp(directory, rewrite, { recursive: true });
  const source = await readFile(path.join(rewrite, 'public.sql'), 'utf8');
  await writeFile(path.join(rewrite, 'public.sql'), source.replace('document revisions are immutable', 'document revisions are frozen'));
  await assert.rejects(
    planPostgresSchemaChange(url, { ownerRole: owner, outputDirectory: path.join(outside, 'b'), priorDirectory: directory }, rewrite),
    /outside the additive policy/,
  );
  assert.equal(await binding(pool), 'codexia-schema:' + target);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM public.project')).rows[0].n, 1);
});

test('a part-applied change without any release binding plans only its residual and converges; lost prior structure is refused', async t => {
  const { url, pool, owner, directory, priorFingerprint, target, plan } = await certifiedPrior(t, async dir => {
    await appendTo(dir, 'public.sql', 'CREATE TABLE maintenance_probe (value text NOT NULL);');
    await appendTo(dir, 'codexia_job_history.sql', 'CREATE TABLE history_probe (value text NOT NULL);');
  });
  // What an interruption leaves: the first schema applied, the receipt already removed, the second schema untouched.
  const applied = await pool.connect();
  try {
    await applied.query(`SET ROLE ${owner}`);
    await applied.query('CREATE TABLE public.maintenance_probe (value text NOT NULL)');
    await applied.query('COMMENT ON SCHEMA public IS NULL');
  } finally {
    await applied.query('RESET ROLE').catch(() => undefined);
    applied.release();
  }
  const saved = await plan();
  assert.equal(saved.from, priorFingerprint);
  assert.equal(saved.target, target);
  assert.deepEqual(
    saved.changes.filter(change => change.steps > 0).map(change => change.schema),
    ['codexia_job_history'],
  );
  assert.deepEqual(
    await convergeApplication(url, { ownerRole: owner, planDirectory: saved.directory, planDigest: saved.digest }, directory),
    ['codexia_job_history'],
  );
  assert.equal(await binding(pool), 'codexia-schema:' + target);
  assert.equal(await assertPostgresSchemaConverged(url, directory), target);

  // The same unbound state with a lost prior table is lost structure, never an approved addition.
  const lost = await certifiedPrior(t, async dir => {
    await appendTo(dir, 'public.sql', 'CREATE TABLE maintenance_probe (value text NOT NULL);');
    await appendTo(dir, 'codexia_job_history.sql', 'CREATE TABLE history_probe (value text NOT NULL);');
  });
  await lost.pool.query('COMMENT ON SCHEMA public IS NULL');
  await lost.pool.query('DROP TABLE public.project CASCADE');
  await assert.rejects(lost.plan(), /differs from the certified prior release/);
});

test('a plan refused for another digest leaves the prior release receipt and physical proof untouched', async t => {
  const { url, pool, owner, directory, prior, priorFingerprint, plan } = await certifiedPrior(t, async dir => {
    await appendTo(dir, 'public.sql', 'CREATE TABLE maintenance_probe (value text NOT NULL);');
    await appendTo(dir, 'codexia_job_history.sql', 'CREATE TABLE history_probe (value text NOT NULL);');
  });
  const saved = await plan();
  const before = await binding(pool);
  await assert.rejects(
    convergeApplication(url, { ownerRole: owner, planDirectory: saved.directory, planDigest: 'sha256:' + '0'.repeat(64) }, directory),
    /does not match the approved digest/,
  );
  assert.equal(await binding(pool), before);
  assert.equal((await inspectPostgresSchema(url)).state, 'converged');
  // The proof the deployment reads from the prior release image: its own declarations show no diff.
  assert.equal(await assertPostgresSchemaConverged(url, prior), priorFingerprint);
  assert.equal((await pool.query("SELECT to_regclass('public.maintenance_probe') AS t")).rows[0].t, null);
});

test('lost structure of the certified prior release is reported, never planned as an approved addition', async t => {
  const { url, pool, plan } = await certifiedPrior(t, async dir => {
    await appendTo(dir, 'public.sql', 'CREATE TABLE maintenance_probe (value text NOT NULL);');
  });
  await pool.query('DROP TABLE public.project CASCADE');
  await assert.rejects(plan(), /differs from the certified prior release \(.*\); stopped without change/);
  assert.equal((await pool.query("SELECT to_regclass('public.project') AS t")).rows[0].t, null);
});

test('a plan saved before the database changed is refused natively and needs a new plan', async t => {
  const { url, pool, owner, directory, plan } = await certifiedPrior(t, async dir => {
    await appendTo(dir, 'public.sql', 'CREATE TABLE maintenance_probe (value text NOT NULL);');
  });
  const saved = await plan();
  await asOwner(pool, owner, 'CREATE TABLE public.interleaved (id integer)');
  await assert.rejects(
    convergeApplication(url, { ownerRole: owner, planDirectory: saved.directory, planDigest: saved.digest }, directory),
    /pgschema apply failed/,
  );
  // The receipt was removed before the attempt, so the database is unconverged until a new approved plan completes it.
  assert.equal((await inspectPostgresSchema(url)).state, 'unconverged');
  await assert.rejects(verifyPostgresSchema(url), /differs from certified target/);
});

test('an interrupted maintenance change is unconverged and a fresh plan, not the stale one, completes it', async t => {
  const { url, pool, owner, directory, target, plan } = await certifiedPrior(t, async dir => {
    await appendTo(dir, 'codexia_activity.sql', 'CREATE TABLE maintenance_probe (value text NOT NULL);');
    await appendTo(dir, 'codexia_speaker_state.sql', 'CREATE TABLE maintenance_probe (value text NOT NULL);');
  });
  const first = await plan();
  assert.deepEqual(
    first.changes
      .filter(change => change.steps > 0)
      .map(change => change.schema)
      .sort(),
    ['codexia_activity', 'codexia_speaker_state'],
  );
  // The first schema was applied and the second was not: the old receipt must not survive as a normal state.
  await asOwner(pool, owner, 'CREATE TABLE codexia_activity.maintenance_probe (value text NOT NULL)');
  await pool.query('COMMENT ON SCHEMA public IS NULL');
  await assert.rejects(verifyPostgresSchema(url), /differs from certified target/);
  assert.equal((await inspectPostgresSchema(url)).state, 'unconverged');
  await assert.rejects(
    convergeApplication(url, { ownerRole: owner, planDirectory: first.directory, planDigest: first.digest }, directory),
    /pgschema apply failed/,
  );
  const second = await plan();
  assert.deepEqual(
    second.changes.filter(change => change.steps > 0).map(change => change.schema),
    ['codexia_speaker_state'],
  );
  assert.notEqual(second.digest, first.digest);
  assert.deepEqual(
    await convergeApplication(url, { ownerRole: owner, planDirectory: second.directory, planDigest: second.digest }, directory),
    ['codexia_speaker_state'],
  );
  assert.equal(await binding(pool), 'codexia-schema:' + target);
  assert.equal(await assertPostgresSchemaConverged(url, directory), target);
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

test('re-planning an unchanged change keeps the approved files and the digest, although every plan is time-stamped', async t => {
  const { url, owner, directory, prior } = await certifiedPrior(t, async dir => {
    await appendTo(dir, 'public.sql', 'CREATE TABLE maintenance_probe (value text NOT NULL);');
  });
  const out = await mkdtemp(path.join(tmpdir(), 'codexia-schema-kept-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const planAgain = () => planPostgresSchemaChange(url, { ownerRole: owner, outputDirectory: out, priorDirectory: prior }, directory);
  const first = await planAgain();
  const file = path.join(out, 'public.json');
  const approved = await readFile(file, 'utf8');
  await new Promise(resolve => setTimeout(resolve, 1100));
  const second = await planAgain();
  assert.equal(second.digest, first.digest);
  assert.equal(await readFile(file, 'utf8'), approved, 'the approved file is kept, not replaced');
  assert.equal(await savedPlanDigest(out), first.digest);
  await appendTo(directory, 'public.sql', 'CREATE TABLE maintenance_second (value text NOT NULL);');
  const changed = await planAgain();
  assert.notEqual(changed.digest, first.digest, 'a changed plan needs a new approval');
});

test('a source change without a physical difference plans zero steps and only updates the receipt after verification', async t => {
  const { url, pool, owner, directory, prior, target } = await certifiedPrior(t, async dir => {
    await appendTo(dir, 'public.sql', '-- comment only: no physical difference');
  });
  const out = await mkdtemp(path.join(tmpdir(), 'codexia-schema-zero-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const saved = await planPostgresSchemaChange(url, { ownerRole: owner, outputDirectory: out, priorDirectory: prior }, directory);
  assert.equal(
    saved.changes.reduce((total, change) => total + change.steps, 0),
    0,
  );
  assert.deepEqual(await convergeApplication(url, { ownerRole: owner, planDirectory: out, planDigest: saved.digest }, directory), []);
  assert.equal(await binding(pool), 'codexia-schema:' + target);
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

const projectTail = 'updated_at timestamptz NOT NULL DEFAULT clock_timestamp()\n);';
async function declareProjectColumn(directory: string, column: string): Promise<void> {
  const file = path.join(directory, 'public.sql');
  await writeFile(
    file,
    (await readFile(file, 'utf8')).replace(projectTail, 'updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),\n  ' + column + '\n);'),
  );
}

test('a declared new column and its constraints are an approved non-destructive addition that keeps data; table rewrites and lost prior columns are refused', async t => {
  const { url, pool, owner, directory, projectId, target, plan } = await certifiedPrior(t, dir =>
    declareProjectColumn(dir, 'extra bigint CHECK (extra IS NULL OR extra BETWEEN 1 AND 99),\n  CHECK ((extra IS NULL) = (version = 1))'),
  );
  const saved = await plan();
  assert.deepEqual(
    saved.changes.filter(change => change.steps > 0).map(change => change.schema),
    ['public'],
  );
  assert.equal((await pool.query("SELECT to_regclass('public.project') AS t")).rows[0].t, 'project');
  assert.deepEqual(
    await convergeApplication(url, { ownerRole: owner, planDirectory: saved.directory, planDigest: saved.digest }, directory),
    ['public'],
  );
  assert.equal(await binding(pool), 'codexia-schema:' + target);
  assert.deepEqual((await pool.query('SELECT id, title, extra FROM public.project')).rows, [
    { id: projectId, title: 'preserved', extra: null },
  ]);
  assert.equal(await assertPostgresSchemaConverged(url, directory), target);
  // The added constraints are enforced from now on.
  await assert.rejects(asOwner(pool, owner, 'UPDATE public.project SET extra = 100'), /extra_check|violates check constraint/);

  // A column whose default rewrites the table, or a generated column, is not approvable.
  for (const column of ['extra timestamptz DEFAULT clock_timestamp()', 'extra bigint GENERATED ALWAYS AS (version + 1) STORED']) {
    const refused = await certifiedPrior(t, dir => declareProjectColumn(dir, column));
    await assert.rejects(refused.plan(), /outside the additive policy: create table\.column/);
    assert.equal(
      (await refused.pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'project' AND column_name = 'extra'"))
        .rowCount,
      0,
    );
  }
  // A lost column of the certified prior release is lost structure, never an approved addition.
  const lost = await certifiedPrior(t, dir => declareProjectColumn(dir, 'extra bigint'));
  await lost.pool.query('ALTER TABLE public.project DROP COLUMN settings');
  await assert.rejects(lost.plan(), /differs from the certified prior release/);
});
