import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, type TestContext, test } from 'node:test';
import { delegationPreset } from '@codexia/contracts';
import { Pool } from 'pg';
import { packagedSchemaTemplate } from '../tests/schema-template.js';
import {
  applyPostgresMigration,
  assertPostgresSchemaConverged,
  convergeApplication,
  type HeldMigration,
  planPostgresMigration,
} from './schema.js';
import { packagedSchemaFingerprint, schemaDirectory } from './schema-source.js';

function requiredDatabaseUrl(): string {
  const value = process.env.CODEXIA_TEST_DATABASE_URL;
  if (!value) throw new Error('CODEXIA_TEST_DATABASE_URL is required');
  return value;
}

const connectionString = requiredDatabaseUrl();
const admin = new Pool({ connectionString });
const template = packagedSchemaTemplate(admin, connectionString);
after(async () => {
  try {
    await template.close();
  } finally {
    await admin.end();
  }
});

async function release(t: TestContext, base = schemaDirectory): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(base, directory, { recursive: true });
  return directory;
}

/** A later release: the same declarations plus `declare`, reached by one appended step. */
async function nextRelease(
  t: TestContext,
  base: string,
  step: { name: string; app?: string; auth?: string },
  declare?: (publicSql: string) => string,
): Promise<string> {
  const directory = await release(t, base);
  const list = path.join(directory, 'migrations/steps.json');
  await writeFile(list, JSON.stringify([...JSON.parse(await readFile(list, 'utf8')), { id: step.name, epoch: 18, destructive: false }]));
  if (step.app !== undefined) await writeFile(path.join(directory, `migrations/${step.name}.sql`), step.app);
  if (step.auth !== undefined) await writeFile(path.join(directory, `migrations/${step.name}.auth.sql`), step.auth);
  if (declare) {
    const file = path.join(directory, 'public.sql');
    await writeFile(file, declare(await readFile(file, 'utf8')));
  }
  return directory;
}

/** A database installed from `directory`, by default the packaged release, which `release(t)` copies unchanged. */
async function installed(t: TestContext, directory = schemaDirectory) {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 20);
  const database = `codexia_migration_${suffix}`;
  const packaged = directory === schemaDirectory;
  const owner = packaged ? template.owner : `codexia_owner_${suffix}`;
  const authRole = `codexia_auth_${suffix}`;
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  if (packaged) {
    await template.clone(database);
  } else {
    // Historical declarations must be installed from their own release.
    await admin.query(`CREATE ROLE ${owner} NOLOGIN`);
    await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
  }
  const pool = new Pool({ connectionString: url.toString() });
  // pool.end() resolves before the server drops the sockets; the forced database drop then terminates them.
  pool.on('error', () => undefined);
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    if (!packaged) await admin.query(`DROP ROLE ${owner}`);
    await admin.query(`DROP ROLE IF EXISTS ${authRole}`);
  });
  if (!packaged) await convergeApplication(url.toString(), { ownerRole: owner }, directory);
  await admin.query(`CREATE ROLE ${authRole} NOLOGIN`);
  await pool.query(`CREATE SCHEMA codexia_auth AUTHORIZATION ${authRole}`);
  const projectId = randomUUID();
  await pool.query("INSERT INTO public.project (id, title) VALUES ($1, 'kept')", [projectId]);
  const receipt = async () =>
    (await pool.query("SELECT obj_description('public'::regnamespace, 'pg_namespace') AS binding")).rows[0].binding as string | null;
  const title = async () => (await pool.query('SELECT title FROM public.project WHERE id = $1', [projectId])).rows[0].title as string;
  const plan = async (from: string, to: string, held?: HeldMigration) =>
    planPostgresMigration(
      url.toString(),
      {
        ...((await receipt())?.includes(';') && !held
          ? {}
          : { installed: { fingerprint: await packagedSchemaFingerprint(from), apiEpoch: 15 } }),
        ownerRole: owner,
        authRole,
        ...(held ? { held } : {}),
      },
      to,
    );
  const migrate = async (from: string, to: string, verify?: () => Promise<void>, held?: HeldMigration) =>
    applyPostgresMigration(
      url.toString(),
      {
        ...((await receipt())?.includes(';') && !held
          ? {}
          : { installed: { fingerprint: await packagedSchemaFingerprint(from), apiEpoch: 15 } }),
        digest: (await plan(from, to, held)).digest,
        ownerRole: owner,
        authRole,
        ...(held ? { held } : {}),
        ...(verify ? { verify } : {}),
      },
      to,
    );
  return { url: url.toString(), pool, owner, authRole, receipt, title, plan, migrate };
}

const probeTable = 'CREATE TABLE migration_probe (title text NOT NULL);';
const declareProbe = (sql: string) => `${sql}\n${probeTable}\nCREATE INDEX migration_probe_title_idx ON migration_probe(title);\n`;

async function declaration(t: TestContext, base: string, change: (sql: string) => string, file = 'public.sql'): Promise<string> {
  const directory = await release(t, base);
  const target = path.join(directory, file);
  await writeFile(target, change(await readFile(target, 'utf8')));
  return directory;
}

test('the live catalog generates DDL across schemas without a migration file; approval is bound to the actual plan', async t => {
  const first = await release(t);
  const second = await declaration(t, first, declareProbe);
  const third = await declaration(t, second, sql => `${sql}\nCREATE TABLE another_probe (value text);\n`, 'codexia_activity.sql');
  const db = await installed(t, first);
  const before = await db.receipt();
  const plan = await db.plan(first, third);
  assert.notEqual(plan.stepsDigest, (await db.plan(first, second)).stepsDigest);
  assert.deepEqual(plan.steps, ['public', 'codexia_activity']);
  assert.equal(plan.destructive, false);
  assert.equal(await db.receipt(), before);
  assert.equal((await db.pool.query("SELECT to_regclass('public.migration_probe')")).rows[0].to_regclass, null);
  await assert.rejects(
    applyPostgresMigration(
      db.url,
      {
        installed: { fingerprint: await packagedSchemaFingerprint(first), apiEpoch: 15 },
        ownerRole: db.owner,
        digest: `sha256:${'0'.repeat(64)}`,
      },
      third,
    ),
  );
  assert.deepEqual(await db.migrate(first, third), { applied: ['public', 'codexia_activity'] });
  assert.equal(await db.title(), 'kept');
  await assertPostgresSchemaConverged(db.url, third);
  assert.deepEqual(await db.migrate(first, third), { applied: [] });
  assert.equal((await db.receipt())?.split(';')[0], `codexia-schema:${await packagedSchemaFingerprint(third)}`);
  // The application receipt precedes the Auth setup. Promote it only after the same candidate proves the full catalog.
  const authProbe = `SET ROLE ${db.authRole}; CREATE TABLE codexia_auth.auth_probe (id integer PRIMARY KEY); RESET ROLE;`;
  await db.pool.query(authProbe);
  const materializeAuth = async (database: string) => {
    const url = new URL(db.url);
    url.pathname = `/${database}`;
    const pool = new Pool({ connectionString: url.toString() });
    try {
      await pool.query(`CREATE SCHEMA codexia_auth AUTHORIZATION ${db.authRole}; ${authProbe}`);
    } finally {
      await pool.end();
    }
  };
  const options = { ownerRole: db.owner, authRole: db.authRole, materializeAuth };
  const fullPlan = await planPostgresMigration(db.url, options, third);
  assert.deepEqual(fullPlan.steps, []);
  assert.equal(fullPlan.receiptRequired, true);
  await applyPostgresMigration(db.url, { ...options, digest: fullPlan.digest }, third);
  assert.match((await db.receipt()) ?? '', /;full:sha256:[a-f0-9]{64};/u);
  assert.equal((await planPostgresMigration(db.url, options, third)).receiptRequired, false);
  await db.pool.query(`COMMENT ON SCHEMA public IS 'codexia-schema:${await packagedSchemaFingerprint(third)}'`);
  const legacyReceipt = await planPostgresMigration(db.url, options, third);
  assert.deepEqual(legacyReceipt.steps, []);
  assert.equal(legacyReceipt.receiptRequired, true);
  await applyPostgresMigration(db.url, { ...options, digest: legacyReceipt.digest }, third);
  assert.equal((await planPostgresMigration(db.url, options, third)).receiptRequired, false);

  await db.pool.query('DROP TABLE codexia_auth.auth_probe');
  const later = await declaration(t, third, sql => `${sql}\nCREATE TABLE later_probe (id int);\n`);
  await assert.rejects(planPostgresMigration(db.url, options, later));
});

test('existing data-only semantics execute once even with a zero structural diff; interrupted certification resumes from the receipt', async t => {
  const first = await release(t);
  const second = await nextRelease(t, first, { name: 'retitle', app: "UPDATE project SET title = title || '-converted';" });
  const db = await installed(t, first);
  const plan = await db.plan(first, second);
  assert.deepEqual(plan.steps, ['retitle']);
  const failedVerification = new Error('auth catalog differs');
  await assert.rejects(
    db.migrate(first, second, () => Promise.reject(failedVerification)),
    error => error === failedVerification,
  );
  assert.equal((await db.receipt())?.split(';')[0], `codexia-schema-migrating:${plan.stepsDigest}`);
  assert.equal(await db.title(), 'kept-converted');
  assert.deepEqual(await db.migrate(first, second), { applied: [] });
  assert.equal(await db.title(), 'kept-converted');
});

test('an interrupted certified release can continue with remaining DDL, but unverified ownership and physical drift are refused', async t => {
  const first = await release(t);
  const second = await declaration(t, first, declareProbe);
  const third = await declaration(t, second, sql => `${sql}\nCREATE TABLE migration_later (value text);\n`);
  const db = await installed(t, first);
  const { stepsDigest } = await db.plan(first, second);
  await db.migrate(first, second);
  const held = { fingerprint: await packagedSchemaFingerprint(second), stepsDigest, apiEpoch: 17 };
  const original = await packagedSchemaFingerprint(first);
  const sameTarget = await db.plan(first, second, held);
  assert.equal(sameTarget.from, original);
  assert.deepEqual(sameTarget.steps, []);
  assert.equal((await db.plan(first, third, held)).from, original);
  const saved = await db.receipt();
  assert(saved);
  await db.pool.query(`COMMENT ON SCHEMA public IS '${saved.replace(held.fingerprint, `sha256:${'e'.repeat(64)}`)}'`);
  await assert.rejects(db.plan(first, third, held));
  await db.pool.query(`COMMENT ON SCHEMA public IS '${saved}'`);

  assert.deepEqual((await db.plan(first, third)).steps, ['public']);
  await db.pool.query('ALTER TABLE public.project ADD COLUMN rogue integer');
  await assert.rejects(db.plan(first, third, held));
  await db.pool.query('ALTER TABLE public.project DROP COLUMN rogue');
  await db.pool.query("INSERT INTO public.migration_probe(title) VALUES ('preserved')");
  await db.pool.query('DROP INDEX public.migration_probe_title_idx');
  assert.deepEqual(await db.migrate(first, third, undefined, held), { applied: ['public'] });
  assert.equal(
    (await db.pool.query("SELECT to_regclass('public.migration_probe_title_idx') IS NOT NULL AS present")).rows[0].present,
    true,
  );
  assert.equal((await db.pool.query('SELECT title FROM public.migration_probe')).rows[0].title, 'preserved');
  assert.equal(await db.title(), 'kept');
  // A currently certified data-bearing object cannot be recovered by creating an empty replacement.
  await db.pool.query('ALTER TABLE public.migration_probe DROP COLUMN title');
  await assert.rejects(db.plan(third, third));
  await db.pool.query('DROP TABLE public.migration_probe');
  await assert.rejects(db.plan(third, third));
});

test('destructive inferred DDL and a failed atomic semantic transform never change the installed database', async t => {
  const first = await release(t);
  const second = await declaration(t, first, sql => sql.replace(/ {2}settings jsonb[^\n]*,?\n/u, ''));
  const db = await installed(t, first);
  await assert.rejects(db.plan(first, second));
  const before = await db.receipt();
  for (const control of ['SELECT 1 / 0;', 'COMMIT;', 'ROLLBACK;']) {
    const bad = await nextRelease(t, first, { name: 'failure', app: `UPDATE project SET title = 'lost'; ${control}` }, declareProbe);
    await assert.rejects(db.migrate(first, bad));
    assert.equal(await db.title(), 'kept');
    assert.equal(await db.receipt(), before);
    assert.equal((await db.pool.query("SELECT to_regclass('public.migration_probe')")).rows[0].to_regclass, null);
  }
  await db.pool.query('COMMENT ON SCHEMA public IS NULL');
  await assert.rejects(db.plan(first, second));
});

test('legacy MCP project grants and historic audit retain their exact semantics; missing member tables are generated directly', async t => {
  const target = await release(t);
  const previous = await release(t, target);
  const list = path.join(previous, 'migrations/steps.json');
  // The old release carries historical IDs but does not have a new semantic-ledger entry or member DDL.
  const steps = JSON.parse(await readFile(list, 'utf8')) as { id: string }[];
  await writeFile(list, JSON.stringify(steps.filter(step => step.id !== 'mcp-project-delegation').map(step => step.id)));
  const previousPublic = path.join(previous, 'public.sql');
  const [beforeMembers] = (await readFile(previousPublic, 'utf8')).split('-- Codexia business authorization of additional users');
  await writeFile(previousPublic, beforeMembers ?? '');
  const db = await installed(t, previous);
  await db.pool.query(`COMMENT ON SCHEMA public IS 'codexia-schema:${await packagedSchemaFingerprint(previous)}'`);
  // Small fixture of the real pre-members catalog: no intermediate structural migration is executed by the candidate.
  const common = 'project_ids jsonb NOT NULL, coauthor_project_ids jsonb NOT NULL';
  await db.pool.query(`SET ROLE ${db.authRole}; SET search_path=codexia_auth;
    CREATE TABLE mcp_client_grant (id text PRIMARY KEY, ${common});
    CREATE TABLE mcp_client_audit (id text PRIMARY KEY, client_id text NOT NULL, operation text NOT NULL, ${common}, created_at timestamptz NOT NULL);
    CREATE TABLE "oauthResource" (identifier text PRIMARY KEY); INSERT INTO "oauthResource" VALUES ('https://example.test/mcp'),('https://example.test/api');
    CREATE TABLE "oauthClient" ("clientId" text, "clientDiscoveryId" text, "tokenEndpointAuthMethod" text);
    CREATE TABLE "oauthClientResource" ("clientId" text, "resourceId" text);
    INSERT INTO "oauthClient" VALUES ('introspection', NULL, 'client_secret_post');
    INSERT INTO "oauthClientResource" VALUES ('introspection', 'https://example.test/api');
    RESET ROLE; RESET search_path;`);
  const a = randomUUID(),
    b = randomUUID(),
    old = [JSON.stringify([a, b]), JSON.stringify([b])];
  await db.pool.query("INSERT INTO codexia_auth.mcp_client_grant VALUES('client',$1::jsonb,$2::jsonb)", old);
  await db.pool.query("INSERT INTO codexia_auth.mcp_client_audit VALUES('audit','client','set',$1::jsonb,$2::jsonb,now())", old);
  await assert.rejects(db.plan(previous, target));
  await db.pool.query(`INSERT INTO codexia_auth."oauthClientResource" VALUES ('introspection', 'https://example.test/mcp')`);
  const plan = await db.plan(previous, target);
  assert.equal(plan.destructive, true);
  assert.deepEqual(await db.migrate(previous, target), { applied: ['mcp-project-delegation', 'public'] });
  for (const table of ['mcp_client_grant', 'mcp_client_audit'])
    assert.deepEqual((await db.pool.query(`SELECT delegations FROM codexia_auth.${table}`)).rows, [
      { delegations: { [a]: delegationPreset('propose'), [b]: delegationPreset('apply') } },
    ]);
  assert.equal(await db.title(), 'kept');
  await assertPostgresSchemaConverged(db.url, target);
  assert.deepEqual(await db.migrate(previous, target), { applied: [] });
});
