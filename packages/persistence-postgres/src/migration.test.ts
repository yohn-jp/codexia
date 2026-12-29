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
  resolvePostgresMigration,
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
  await writeFile(list, JSON.stringify([...(JSON.parse(await readFile(list, 'utf8')) as string[]), step.name]));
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
  const plan = (from: string, to: string, held?: HeldMigration) =>
    planPostgresMigration(url.toString(), { installedDirectory: from, ownerRole: owner, ...(held ? { held } : {}) }, to);
  const migrate = async (from: string, to: string, verify?: () => Promise<void>, held?: HeldMigration) =>
    applyPostgresMigration(
      url.toString(),
      {
        installedDirectory: from,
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
const addProbe = {
  name: 'add-probe',
  app: `${probeTable}\nINSERT INTO migration_probe SELECT title FROM project;`,
};
const declareProbe = (sql: string) => `${sql}\n${probeTable}\n`;

test('steps of several releases run in order in one pass, keeping and converting data and running auth SQL as its role', async t => {
  const first = await release(t);
  const second = await nextRelease(t, first, addProbe, declareProbe);
  const third = await nextRelease(t, second, {
    name: 'retitle',
    app: "UPDATE migration_probe SET title = title || ' twice'; UPDATE project SET title = 'converted';",
    auth: 'CREATE TABLE migration_auth_probe (value text);',
  });
  const db = await installed(t);
  assert.deepEqual((await resolvePostgresMigration(first, third)).steps, ['add-probe', 'retitle']);
  assert.deepEqual(await db.migrate(first, third), { applied: ['add-probe', 'retitle'] });
  assert.equal(await db.title(), 'converted');
  assert.deepEqual((await db.pool.query('SELECT title FROM migration_probe')).rows, [{ title: 'kept twice' }]);
  const authOwner = await db.pool.query("SELECT tableowner FROM pg_tables WHERE schemaname = 'codexia_auth'");
  assert.deepEqual(authOwner.rows, [{ tableowner: db.authRole }]);
  assert.equal(await db.receipt(), `codexia-schema:${await packagedSchemaFingerprint(third)}`);
  await assertPostgresSchemaConverged(db.url, third);
  // A certified release is only re-proven; its steps never run again.
  assert.deepEqual(await db.migrate(first, third), { applied: [] });
});

test('the packaged step adds the cursor Revision column and keeps the recorded positions', async t => {
  const target = await release(t);
  const targetList = path.join(target, 'migrations/steps.json');
  const steps = JSON.parse(await readFile(targetList, 'utf8')) as string[];
  const index = steps.indexOf('recent-activity-base-revision');
  assert.ok(index >= 0);
  await writeFile(targetList, JSON.stringify(steps.slice(0, index + 1)));
  const targetPublic = path.join(target, 'public.sql');
  await writeFile(targetPublic, withoutProjectAudit(await readFile(targetPublic, 'utf8')));
  const previous = await release(t, target);
  const list = path.join(previous, 'migrations/steps.json');
  await writeFile(list, JSON.stringify(steps.slice(0, index)));
  await rm(path.join(previous, 'migrations/recent-activity-base-revision.sql'));
  const activity = path.join(previous, 'codexia_activity.sql');
  await writeFile(activity, (await readFile(activity, 'utf8')).replace('  base_revision_id uuid,\n', ''));
  const db = await installed(t, previous);
  await db.pool.query(
    `INSERT INTO codexia_activity.cursor (owner_key, project_id, device_type, scene_id, sentence_offset, updated_at)
     VALUES ($1, 'kept-project', 'desktop', 'kept-scene', 7, now())`,
    ['0'.repeat(64)],
  );
  assert.deepEqual(await db.migrate(previous, target), { applied: ['recent-activity-base-revision'] });
  const rows = await db.pool.query('SELECT scene_id, sentence_offset::int, base_revision_id FROM codexia_activity.cursor');
  assert.deepEqual(rows.rows, [{ scene_id: 'kept-scene', sentence_offset: 7, base_revision_id: null }]);
  await assertPostgresSchemaConverged(db.url, target);
});

test('the coauthor migration defaults every existing client to proposal mode and retains its previous audit', async t => {
  const target = await release(t);
  const targetList = path.join(target, 'migrations/steps.json');
  const steps = JSON.parse(await readFile(targetList, 'utf8')) as string[];
  const index = steps.indexOf('mcp-coauthor-mode');
  assert.ok(index >= 0);
  await writeFile(targetList, JSON.stringify(steps.slice(0, index + 1)));
  const targetPublic = path.join(target, 'public.sql');
  await writeFile(targetPublic, withoutProjectAudit(await readFile(targetPublic, 'utf8')));
  const previous = await release(t, target);
  await writeFile(path.join(previous, 'migrations/steps.json'), JSON.stringify(steps.slice(0, index)));
  const db = await installed(t, previous);
  const oldSchema = await readFile(path.join(previous, 'migrations/mcp-client-permissions.auth.sql'), 'utf8');
  await db.pool.query(`SET ROLE ${db.authRole}; SET search_path=codexia_auth; ${oldSchema} RESET ROLE; RESET search_path;`);
  await db.pool.query("INSERT INTO codexia_auth.mcp_client_grant (id, project_ids) VALUES ('client', $1::jsonb)", [
    JSON.stringify(['project']),
  ]);
  await db.pool.query(
    "INSERT INTO codexia_auth.mcp_client_audit (id, client_id, operation, project_ids, created_at) VALUES ('audit', 'client', 'set', $1::jsonb, now())",
    [JSON.stringify(['project'])],
  );
  assert.deepEqual(await db.migrate(previous, target), { applied: ['mcp-coauthor-mode'] });
  assert.deepEqual((await db.pool.query('SELECT project_ids, coauthor_project_ids FROM codexia_auth.mcp_client_grant')).rows, [
    { project_ids: ['project'], coauthor_project_ids: [] },
  ]);
  assert.deepEqual((await db.pool.query('SELECT project_ids, coauthor_project_ids FROM codexia_auth.mcp_client_audit')).rows, [
    { project_ids: ['project'], coauthor_project_ids: [] },
  ]);
  assert.deepEqual(await db.migrate(previous, target), { applied: [] });
});

test('the project delegation migration preserves both modes and the historical grant audit', async t => {
  const target = await release(t);
  const previous = await release(t, target);
  const list = path.join(previous, 'migrations/steps.json');
  const steps = JSON.parse(await readFile(list, 'utf8')) as string[];
  assert.equal(steps.pop(), 'mcp-project-delegation');
  await writeFile(list, JSON.stringify(steps));
  await rm(path.join(previous, 'migrations/mcp-project-delegation.auth.sql'));
  const db = await installed(t, previous);
  const legacy = await Promise.all(
    ['mcp-client-permissions', 'mcp-coauthor-mode', 'project-member'].map(name =>
      readFile(path.join(previous, `migrations/${name}.auth.sql`), 'utf8'),
    ),
  );
  await db.pool.query(`SET ROLE ${db.authRole}; SET search_path=codexia_auth; ${legacy.join('\n')} RESET ROLE; RESET search_path;`);
  const a = randomUUID(),
    b = randomUUID();
  const old = [JSON.stringify([a, b]), JSON.stringify([b])];
  await db.pool.query(
    "INSERT INTO codexia_auth.mcp_client_grant(id,project_ids,coauthor_project_ids) VALUES('client',$1::jsonb,$2::jsonb)",
    old,
  );
  await db.pool.query(
    "INSERT INTO codexia_auth.member_mcp_grant(id,user_id,client_id,project_ids,coauthor_project_ids) VALUES('member','user','client',$1::jsonb,$2::jsonb)",
    old,
  );
  await db.pool.query(
    "INSERT INTO codexia_auth.mcp_client_audit(id,client_id,operation,project_ids,coauthor_project_ids,created_at) VALUES('audit','client','set',$1::jsonb,$2::jsonb,now())",
    old,
  );
  assert.deepEqual(await db.migrate(previous, target), { applied: ['mcp-project-delegation'] });
  for (const table of ['mcp_client_grant', 'member_mcp_grant', 'mcp_client_audit'])
    assert.deepEqual((await db.pool.query(`SELECT delegations FROM codexia_auth.${table}`)).rows, [
      { delegations: { [a]: delegationPreset('propose'), [b]: delegationPreset('apply') } },
    ]);
  // The epoch-15 release predates member creation. Both packaged steps must lead to the same schema in one pass.
  const older = await release(t, previous);
  const olderList = path.join(older, 'migrations/steps.json');
  assert.equal(steps.pop(), 'project-member');
  await writeFile(olderList, JSON.stringify(steps));
  for (const name of ['project-member.sql', 'project-member.auth.sql']) await rm(path.join(older, 'migrations', name));
  const olderPublic = path.join(older, 'public.sql');
  const [beforeMembers] = (await readFile(olderPublic, 'utf8')).split('-- Codexia business authorization of additional users');
  await writeFile(olderPublic, beforeMembers ?? '');
  const from15 = await installed(t, older);
  await from15.pool.query(
    `SET ROLE ${from15.authRole}; SET search_path=codexia_auth; ${legacy.slice(0, 2).join('\n')} RESET ROLE; RESET search_path;`,
  );
  await from15.pool.query(
    "INSERT INTO codexia_auth.mcp_client_grant(id,project_ids,coauthor_project_ids) VALUES('client',$1::jsonb,$2::jsonb)",
    old,
  );
  assert.deepEqual(await from15.migrate(older, target), { applied: ['project-member', 'mcp-project-delegation'] });
  assert.deepEqual((await from15.pool.query('SELECT delegations FROM codexia_auth.mcp_client_grant')).rows, [
    { delegations: { [a]: delegationPreset('propose'), [b]: delegationPreset('apply') } },
  ]);
  assert.equal(await from15.title(), 'kept');
  assert.deepEqual(await from15.migrate(older, target), { applied: [] });
});

test('a failing step leaves the installed release and its receipt unchanged', async t => {
  const first = await release(t);
  const broken = await nextRelease(t, first, { name: 'broken', app: `${addProbe.app}\nSELECT 1 / 0;` }, declareProbe);
  const db = await installed(t);
  await assert.rejects(db.migrate(first, broken), /division by zero/);
  assert.equal(await db.receipt(), `codexia-schema:${await packagedSchemaFingerprint(first)}`);
  await assertPostgresSchemaConverged(db.url, first);
});

test('after a commit that was not certified only certification runs again', async t => {
  const first = await release(t);
  const second = await nextRelease(t, first, addProbe, declareProbe);
  const db = await installed(t);
  await assert.rejects(
    db.migrate(first, second, () => Promise.reject(new Error('auth catalog differs'))),
    /auth catalog differs/,
  );
  assert.equal(await db.receipt(), `codexia-schema-migrating:${(await resolvePostgresMigration(first, second)).stepsDigest}`);
  assert.deepEqual(await db.migrate(first, second), { applied: [] });
  assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM migration_probe')).rows[0].n, 1);
  assert.equal(await db.receipt(), `codexia-schema:${await packagedSchemaFingerprint(second)}`);
});

test('a corrected release continues after the committed steps of an uncertified one', async t => {
  const first = await release(t);
  // The step leaves out a declared table, so certification refuses the committed result.
  const faulty = await nextRelease(t, first, addProbe, sql => `${declareProbe(sql)}\nCREATE TABLE migration_later (value text);\n`);
  const corrected = await nextRelease(t, faulty, { name: 'add-later', app: 'CREATE TABLE migration_later (value text);' });
  const rewritten = await release(t, corrected);
  await writeFile(path.join(rewritten, 'migrations/add-probe.sql'), probeTable);
  const db = await installed(t);
  await assert.rejects(db.migrate(first, faulty), /Physical schema drift/);
  await assert.rejects(db.plan(first, rewritten), /neither the installed release nor this migration/);
  assert.deepEqual(await db.migrate(first, corrected), { applied: ['add-later'] });
  assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM migration_probe')).rows[0].n, 1);
  assert.equal(await db.receipt(), `codexia-schema:${await packagedSchemaFingerprint(corrected)}`);
});

test('a corrected release continues from a certified but unpublished one only with the journal record', async t => {
  const first = await release(t);
  const second = await nextRelease(t, first, addProbe, declareProbe);
  const third = await nextRelease(t, second, { name: 'retitle', app: "UPDATE project SET title = 'converted';" });
  const db = await installed(t);
  await db.migrate(first, second);
  const held = {
    fingerprint: await packagedSchemaFingerprint(second),
    stepsDigest: (await resolvePostgresMigration(first, second)).stepsDigest,
    directory: second,
  };
  await assert.rejects(db.plan(first, third), /neither the installed release nor this migration/);
  await assert.rejects(
    db.plan(first, third, { ...held, stepsDigest: `sha256:${'0'.repeat(64)}` }),
    /neither the installed release nor this migration/,
  );
  assert.deepEqual(await db.migrate(first, third, undefined, held), { applied: ['retitle'] });
  assert.equal(await db.title(), 'converted');
});

test('a certified but unpublished release is proven physically before the residual steps run on it', async t => {
  const first = await release(t);
  const second = await nextRelease(t, first, addProbe, declareProbe);
  const third = await nextRelease(t, second, { name: 'retitle', app: "UPDATE project SET title = 'converted';" });
  const db = await installed(t);
  await db.migrate(first, second);
  const certified = await db.receipt();
  const held = {
    fingerprint: await packagedSchemaFingerprint(second),
    stepsDigest: (await resolvePostgresMigration(first, second)).stepsDigest,
    directory: second,
  };
  const { digest } = await db.plan(first, third, held);
  const apply = (record: HeldMigration) =>
    applyPostgresMigration(db.url, { installedDirectory: first, ownerRole: db.owner, digest, held: record }, third);
  await assert.rejects(apply({ ...held, directory: first }), /do not match the journal record/);
  await assert.rejects(apply({ ...held, verify: () => Promise.reject(new Error('auth catalog differs')) }), /auth catalog differs/);
  await db.pool.query('ALTER TABLE public.project ADD COLUMN rogue integer');
  await assert.rejects(db.plan(first, third, held), /Physical schema drift/);
  await assert.rejects(apply(held), /Physical schema drift/);
  assert.equal(await db.title(), 'kept');
  assert.equal(await db.receipt(), certified);
});

test('a release without steps still has the installed release proven while planning', async t => {
  const first = await release(t);
  const reworded = await release(t, first);
  const file = path.join(reworded, 'public.sql');
  await writeFile(file, `${await readFile(file, 'utf8')}\n-- reworded\n`);
  const db = await installed(t);
  const plan = (verifyInstalled?: () => Promise<void>) =>
    planPostgresMigration(
      db.url,
      { installedDirectory: first, ownerRole: db.owner, ...(verifyInstalled ? { verifyInstalled } : {}) },
      reworded,
    );
  await assert.rejects(
    plan(() => Promise.reject(new Error('auth catalog differs'))),
    /auth catalog differs/,
  );
  assert.deepEqual((await plan()).steps, []);
  await db.pool.query('ALTER TABLE public.project ADD COLUMN rogue integer');
  await assert.rejects(plan(), /Physical schema drift/);
  assert.equal(await db.receipt(), `codexia-schema:${await packagedSchemaFingerprint(first)}`);
});

test('declarations returning to an earlier form still run their steps', async t => {
  const first = await release(t);
  const second = await nextRelease(t, first, addProbe, declareProbe);
  const third = await nextRelease(t, second, { name: 'drop-probe', app: 'DROP TABLE migration_probe;' }, sql =>
    sql.replace(`\n${probeTable}\n`, ''),
  );
  assert.notEqual(await packagedSchemaFingerprint(third), await packagedSchemaFingerprint(first));
  const db = await installed(t);
  assert.deepEqual(await db.migrate(first, third), { applied: ['add-probe', 'drop-probe'] });
  await assertPostgresSchemaConverged(db.url, third);
});

test('an unapproved digest, a diverged step list, physical drift and a missing step are refused without change', async t => {
  const first = await release(t);
  const second = await nextRelease(t, first, addProbe, declareProbe);
  const other = await nextRelease(t, first, { name: 'other', app: 'SELECT 1;' });
  const incomplete = await nextRelease(t, first, { name: 'empty', app: 'SELECT 1;' }, declareProbe);
  const db = await installed(t);
  await assert.rejects(
    applyPostgresMigration(db.url, { installedDirectory: first, digest: `sha256:${'0'.repeat(64)}` }, second),
    /approved digest/,
  );
  await assert.rejects(resolvePostgresMigration(other, second), /not the beginning/);
  // The declarations changed but the step does not produce them: nothing is certified.
  await assert.rejects(db.migrate(first, incomplete), /Physical schema drift/);
  assert.match((await db.receipt()) ?? '', /^codexia-schema-migrating:/);
  await assert.rejects(db.migrate(first, second), /neither the installed release nor this migration/);
  const drifted = await installed(t);
  await drifted.pool.query('ALTER TABLE public.project ADD COLUMN rogue integer');
  await assert.rejects(drifted.migrate(first, second), /Physical schema drift/);
  assert.equal(await drifted.receipt(), `codexia-schema:${await packagedSchemaFingerprint(first)}`);
});

test('a step cannot end the transaction it runs in', async t => {
  const first = await release(t);
  const db = await installed(t);
  const before = await db.receipt();
  for (const control of ['COMMIT; SELECT 1 / 0;', 'ROLLBACK;', 'DO $$ BEGIN COMMIT; END $$;']) {
    const second = await nextRelease(t, first, { name: 'split', app: `UPDATE project SET title = 'lost'; ${control}` });
    await assert.rejects(db.migrate(first, second), /transaction/);
    assert.equal(await db.title(), 'kept');
    assert.equal(await db.receipt(), before);
  }
});

test('a missing receipt is no proof that a data migration ran', async t => {
  const first = await release(t);
  const second = await nextRelease(t, first, { name: 'retitle', app: "UPDATE project SET title = 'converted';" });
  const db = await installed(t);
  await db.pool.query('COMMENT ON SCHEMA public IS NULL');
  await assert.rejects(db.migrate(first, second), /neither the installed release nor this migration/);
  assert.equal(await db.title(), 'kept');
  assert.equal(await db.receipt(), null);
});

test('planning proves the installed release without changing it, and accepts only the same steps after an interruption', async t => {
  const first = await release(t);
  const second = await nextRelease(t, first, addProbe, declareProbe);
  const db = await installed(t);
  const before = await db.receipt();
  let authChecks = 0;
  const plan = () =>
    planPostgresMigration(
      db.url,
      {
        installedDirectory: first,
        ownerRole: db.owner,
        verifyInstalled: async () => {
          authChecks += 1;
        },
      },
      second,
    );
  assert.deepEqual(await plan(), await resolvePostgresMigration(first, second));
  assert.equal(authChecks, 1);
  assert.equal(await db.receipt(), before);
  await assert.rejects(convergeApplication(db.url, { ownerRole: db.owner }, second), /approved migration is required/);
  // Committed but uncertified steps: the installed proof no longer applies, and the approved digest is unchanged.
  await assert.rejects(
    db.migrate(first, second, () => Promise.reject(new Error('interrupted'))),
    /interrupted/,
  );
  // Nothing is left to run, so only certification remains to be approved.
  const resumed = await plan();
  assert.deepEqual(resumed.steps, []);
  assert.equal(resumed.stepsDigest, (await resolvePostgresMigration(first, second)).stepsDigest);
  assert.equal(authChecks, 1);
});

test('planning refuses a database that drifted from the installed release', async t => {
  const first = await release(t);
  const second = await nextRelease(t, first, addProbe, declareProbe);
  const db = await installed(t);
  await db.pool.query('ALTER TABLE public.project DROP COLUMN settings');
  await assert.rejects(planPostgresMigration(db.url, { installedDirectory: first, ownerRole: db.owner }, second), /drift/i);
});

test('the project audit migration keeps historical edit receipts without inventing actor provenance', async t => {
  // Later steps only change the auth schema, so this release pair ends at the audit step.
  const withoutStep = async (directory: string, name: string, files: readonly string[]) => {
    const list = path.join(directory, 'migrations/steps.json');
    const steps = JSON.parse(await readFile(list, 'utf8')) as string[];
    assert.equal(steps.at(-1), name);
    await writeFile(list, JSON.stringify(steps.slice(0, -1)));
    for (const file of files) await rm(path.join(directory, 'migrations', file));
  };
  const audited = await release(t);
  await withoutStep(audited, 'mcp-project-delegation', ['mcp-project-delegation.auth.sql']);
  await withoutStep(audited, 'project-member', ['project-member.sql', 'project-member.auth.sql']);
  // The member tables are appended after the audit table.
  const auditedPublic = path.join(audited, 'public.sql');
  const [beforeMembers] = (await readFile(auditedPublic, 'utf8')).split('-- Codexia business authorization of additional users');
  await writeFile(auditedPublic, beforeMembers ?? '');
  await withoutStep(audited, 'mcp-resource-identifier', ['mcp-resource-identifier.auth.sql']);
  const previous = await release(t, audited);
  await withoutStep(previous, 'project-operation-audit', ['project-operation-audit.sql']);
  const file = path.join(previous, 'public.sql');
  const sql = await readFile(file, 'utf8');
  await writeFile(file, withoutProjectAudit(sql));
  const db = await installed(t, previous);
  const projectId = (await db.pool.query('SELECT id FROM project')).rows[0].id as string;
  const documentId = randomUUID(),
    revisionId = randomUUID();
  await db.pool.query("INSERT INTO document(project_id,id,kind,title,order_key) VALUES ($1,$2,'scene','kept','1')", [
    projectId,
    documentId,
  ]);
  await db.pool.query(
    "INSERT INTO document_revision(project_id,document_id,id,markdown,sha256,author_id) VALUES ($1,$2,$3,'body',repeat('a',64),'old-owner')",
    [projectId, documentId, revisionId],
  );
  await db.pool.query(
    "INSERT INTO edit_operation(project_id,idempotency_key,operation_type,document_id,new_revision_id,request_sha256,change_desc,client_id,response_document) VALUES ($1,'kept','document.create',$2,$3,repeat('b',64),'{}','untrusted','{}')",
    [projectId, documentId, revisionId],
  );
  assert.deepEqual(await db.migrate(previous, audited), { applied: ['project-operation-audit'] });
  assert.deepEqual(
    (await db.pool.query('SELECT idempotency_key,audit_actor_id,before_project_version,after_project_version FROM edit_operation')).rows,
    [{ idempotency_key: 'kept', audit_actor_id: null, before_project_version: null, after_project_version: null }],
  );
  assert.equal((await db.pool.query('SELECT count(*)::int AS count FROM project_operation_audit')).rows[0].count, 0);
  await assertPostgresSchemaConverged(db.url, audited);
});
function withoutProjectAudit(sql: string): string {
  return sql
    .replace('  audit_actor_id text CHECK (length(btrim(audit_actor_id)) > 0),\n', '')
    .replace('  before_project_version integer CHECK (before_project_version > 0),\n', '')
    .replace('  after_project_version integer CHECK (after_project_version > before_project_version),\n', '')
    .replace(/\nCREATE TABLE project_operation_audit \([\s\S]*?CREATE INDEX project_operation_audit_page_idx[^;]*;\n/u, '\n');
}
