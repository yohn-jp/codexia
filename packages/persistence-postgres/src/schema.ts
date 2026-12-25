import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { escapeIdentifier, escapeLiteral, Pool, type PoolClient, type PoolConfig } from 'pg';
import { containerDatabaseEndpoint, type PgschemaContainer, runPgschemaInContainer } from './pgschema-container.js';
import {
  applicationSchemas,
  directoryReader,
  type MigrationStep,
  packagedSchemaFingerprint,
  readMigrationSteps,
  schemaDirectory,
} from './schema-source.js';

export { packagedSchemaFingerprint } from './schema-source.js';

/*
 * Declarative schema convergence. pgschema owns diffing, ordering, initialization and the proof of convergence; an
 * installed database moves only through the release's ordered migration steps. This module integrates both:
 *
 *  - The physical database is the authority. A release binding (schema comment) is a receipt written last, after
 *    a zero-diff re-plan and the privilege settlement, so a lightweight reader (API startup, preflight) can
 *    recognise a converged database. It is removed before any change and never proves physical equality.
 *  - Initialization may apply partially. An unconverged database is never published.
 *  - Migration steps run in one transaction and are certified against the declarations before the receipt.
 */

const privilegeScript = fileURLToPath(new URL('../privileges/application-privileges.sql', import.meta.url));
const pgschema = fileURLToPath(new URL('../bin/pgschema', import.meta.url));
const roleName = /^[a-z][a-z0-9_]{0,62}$/u;
const fingerprintPattern = /^sha256:[a-f0-9]{64}$/u;
const lock = "SELECT pg_advisory_lock(hashtext('codexia.persistence.schema'))";
const unlock = "SELECT pg_advisory_unlock(hashtext('codexia.persistence.schema'))";
const run = promisify(execFile);
const boundPrefix = 'codexia-schema:';
// Replaces the receipt in the transaction that runs the migration steps: the only evidence that those steps committed.
// It names every step committed so far (names and SQL), so a corrected release that appends to them can continue.
const migratingPrefix = 'codexia-schema-migrating:';
// Only creation of ordinary relational objects, and the non-destructive addition of a column to a declared table, is
// ever approvable. A drop, a rewrite of an existing object or any other alter needs a new design decision.
const approvableTypes: ReadonlySet<string> = new Set(['table', 'table.index', 'table.constraint', 'table.trigger', 'function']);
const backupRoles = `DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'codexia_backup_api') THEN
    CREATE ROLE codexia_backup_api NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'codexia_backup_executor') THEN
    CREATE ROLE codexia_backup_executor NOLOGIN;
  END IF;
  IF EXISTS (
    SELECT FROM pg_roles
    WHERE rolname IN ('codexia_backup_api', 'codexia_backup_executor')
      AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
  ) OR EXISTS (
    SELECT FROM pg_auth_members
    WHERE member IN ('codexia_backup_api'::regrole, 'codexia_backup_executor'::regrole)
  ) THEN
    RAISE EXCEPTION 'Backup roles must be unprivileged and independent';
  END IF;
END $$;`;

export interface SchemaRoleOptions {
  readonly ownerRole?: string;
  /** Run pgschema inside this caller-owned disposable PostgreSQL container instead of the native binary. */
  readonly pgschemaContainer?: PgschemaContainer;
  /** When set, its privileges are reconciled before the convergence receipt is written. */
  readonly applicationRole?: string;
}

interface Step {
  readonly schema: string;
  readonly type: string;
  readonly operation: string;
  readonly path: string;
  readonly sql: string;
  readonly wait: boolean;
}

interface SchemaPlan {
  source_fingerprint?: { hash?: string };
  groups?: null | { steps?: { sql?: string; type?: string; operation?: string; path?: string; directive?: unknown }[] }[];
}

interface Planner {
  readonly client: PoolClient;
  readonly database: string;
  /** Disposable database that only validates the desired state; never the target. */
  readonly scratch: string;
  readonly directory: string;
  readonly owner?: string;
  readonly container?: PgschemaContainer;
}

interface SchemaStepPlan {
  readonly schema: string;
  readonly file: string;
  readonly steps: readonly Step[];
}

function requireRoleName(role: string): string {
  if (!roleName.test(role)) throw new Error('Invalid PostgreSQL role name');
  return role;
}

function poolFor(config: PoolConfig | string): Pool {
  return new Pool(typeof config === 'string' ? { connectionString: config } : config);
}

type Binding = { state: 'unbound' | 'bound' | 'migrating'; fingerprint?: string; digest?: string };

async function readBinding(client: PoolClient): Promise<Binding> {
  const result = await client.query<{ binding: string | null }>(
    "SELECT obj_description('public'::regnamespace, 'pg_namespace') AS binding",
  );
  const binding = result.rows[0]?.binding;
  if (binding == null || binding === 'standard public schema') return { state: 'unbound' };
  if (binding.startsWith(boundPrefix) && fingerprintPattern.test(binding.slice(boundPrefix.length))) {
    return { state: 'bound', fingerprint: binding.slice(boundPrefix.length) };
  }
  if (binding.startsWith(migratingPrefix) && fingerprintPattern.test(binding.slice(migratingPrefix.length))) {
    return { state: 'migrating', digest: binding.slice(migratingPrefix.length) };
  }
  throw new Error('Unrecognized PostgreSQL schema release binding');
}

async function setBinding(client: PoolClient, owner: string | undefined, fingerprint: string | null): Promise<void> {
  await client.query('BEGIN');
  try {
    if (owner) await client.query(`SET LOCAL ROLE ${requireRoleName(owner)}`);
    await client.query(`COMMENT ON SCHEMA public IS ${fingerprint === null ? 'NULL' : `'${boundPrefix}${fingerprint}'`}`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** Objects pgschema does not model, or that belong to no declared authority, are never adopted or deleted. */
async function requireNoForeignObjects(client: PoolClient): Promise<void> {
  const foreign = await client.query<{ present: boolean }>(
    `
    SELECT EXISTS (
      -- codexia_auth is the independent Better Auth authority and codexia_backup the independent operational journal.
      SELECT 1 FROM pg_namespace WHERE nspname <> ALL ($1::text[])
        AND nspname NOT IN ('public', 'pg_catalog', 'information_schema', 'codexia_auth', 'codexia_backup')
        AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp_%'
      -- Namespace dependencies also cover collations, operators, operator classes/families, conversions and text search objects.
      UNION ALL SELECT 1 FROM pg_depend d JOIN pg_namespace n ON n.oid = d.refobjid
        WHERE d.refclassid = 'pg_namespace'::regclass AND n.nspname = ANY ($1::text[])
          AND d.classid IN ('pg_collation'::regclass, 'pg_operator'::regclass, 'pg_opclass'::regclass, 'pg_opfamily'::regclass,
            'pg_conversion'::regclass, 'pg_ts_config'::regclass, 'pg_ts_dict'::regclass, 'pg_ts_parser'::regclass, 'pg_ts_template'::regclass)
      UNION ALL SELECT 1 FROM pg_event_trigger
      UNION ALL SELECT 1 FROM pg_publication
      UNION ALL SELECT 1 FROM pg_foreign_server
      UNION ALL SELECT 1 FROM pg_foreign_data_wrapper
      UNION ALL SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql'
      UNION ALL SELECT 1 FROM pg_largeobject_metadata
    ) AS present`,
    [applicationSchemas],
  );
  if (foreign.rows[0]?.present !== false) throw new Error('Initialization refuses untracked database objects');
}

/** An unconverged database never served the application: any row means it is not an interrupted initialization. */
async function requireNoApplicationData(client: PoolClient): Promise<void> {
  const tables = await client.query<{ statement: string }>(
    `SELECT format('SELECT EXISTS (SELECT 1 FROM %I.%I) AS present', n.nspname, c.relname) AS statement
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY ($1) AND c.relkind IN ('r', 'p')`,
    [applicationSchemas],
  );
  for (const { statement } of tables.rows) {
    if ((await client.query<{ present: boolean }>(statement)).rows[0]?.present !== false) {
      throw new Error('An unconverged database holding application data needs an approved maintenance plan');
    }
  }
}

/** pgschema inspects as the owner role and cannot see objects owned by anyone else, so require a single owner. */
async function requireSingleOwner(client: PoolClient, owner: string): Promise<void> {
  const foreign = await client.query(
    `
    SELECT 1 FROM (
      SELECT c.relowner AS owner, n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      UNION ALL SELECT p.proowner, n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      UNION ALL SELECT t.typowner, n.nspname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    ) objects WHERE nspname = ANY($1) AND owner <> $2::regrole LIMIT 1`,
    [applicationSchemas, requireRoleName(owner)],
  );
  if (foreign.rowCount) throw new Error('Application schema objects are not all owned by the schema owner role');
}

async function observeDatabase(client: PoolClient): Promise<string> {
  const database = (await client.query<{ name: string }>('SELECT current_database() AS name')).rows[0]?.name;
  if (!database) throw new Error('Cannot observe PostgreSQL target database');
  return database;
}

/** Report operation durations only when explicitly requested by a disposable test/benchmark. Never log SQL or credentials. */
function reportSchemaTiming(stage: 'scratch_create' | 'scratch_drop' | 'native_plan' | 'native_apply', started: number): void {
  if (process.env.CODEXIA_SCHEMA_PROFILE !== '1') return;
  process.stderr.write(`CODEXIA_SCHEMA_TIMING stage=${stage} duration_ms=${(performance.now() - started).toFixed(3)}\n`);
}

/**
 * pgschema validates the desired state in a database of its own. A disposable database keeps planning from
 * writing a temporary schema into the target. Only the database this run created is dropped; a crashed run may leave one
 * behind, which is left for the operator and never deleted automatically.
 */
async function withScratchDatabase<T>(
  client: PoolClient,
  database: string,
  owner: string | undefined,
  work: (scratch: string) => Promise<T>,
): Promise<T> {
  // A database name is never evidence of ownership: nothing that already exists is touched, only this run's own scratch database is removed.
  const prefix = `codexia_plan_${createHash('sha256').update(database).digest('hex').slice(0, 12)}_`;
  const scratch = prefix + randomUUID().replaceAll('-', '');
  const createStarted = performance.now();
  try {
    await client.query(`CREATE DATABASE ${scratch} TEMPLATE template0${owner ? ` OWNER ${requireRoleName(owner)}` : ''}`);
  } finally {
    reportSchemaTiming('scratch_create', createStarted);
  }
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await work(scratch) };
  } catch (error) {
    outcome = { ok: false, error };
  }
  const dropStarted = performance.now();
  try {
    await client.query(`DROP DATABASE ${scratch} WITH (FORCE)`);
  } catch (cleanupError) {
    // Never report success after a failed cleanup; preserve the original work failure if both fail.
    if (!outcome.ok) throw new AggregateError([outcome.error, cleanupError], 'Schema plan and disposable database cleanup both failed');
    throw new Error('Disposing the schema plan database failed', { cause: cleanupError });
  } finally {
    reportSchemaTiming('scratch_drop', dropStarted);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/** pgschema applies each schema in its own transaction; a plan is bound to the database state it was computed from. */
async function pgschemaCommand(
  planner: Planner,
  command: 'plan' | 'apply',
  schema: string,
  plan: string,
  target = planner.database,
): Promise<void> {
  // pg exposes resolved connection parameters on the connected client.
  // Credentials travel only in the child environment, never process arguments.
  const connection = planner.client as PoolClient & { host: string; port: number; user: string; password?: string; ssl?: unknown };
  if (!connection.host || !connection.user || !Number.isInteger(connection.port)) throw new Error('Invalid planner connection');
  if (connection.ssl) throw new Error('pgschema requires the protected local non-TLS database connection');
  const { container } = planner;
  const { host, port } = container ? containerDatabaseEndpoint : connection;
  const endpoint = [
    '--host',
    host,
    '--port',
    String(port),
    '--user',
    connection.user,
    '--db',
    target,
    '--sslmode',
    'disable',
    '--no-color',
  ];
  const scratch = [
    '--plan-host',
    host,
    '--plan-port',
    String(port),
    '--plan-user',
    connection.user,
    '--plan-db',
    planner.scratch,
    '--plan-sslmode',
    'disable',
  ];
  const args = ({ sqlFile, planPath }: { sqlFile: string; planPath: string }) =>
    command === 'plan'
      ? ['plan', ...endpoint, ...scratch, '--schema', schema, '--file', sqlFile, '--output-json', planPath]
      : ['apply', ...endpoint, '--schema', schema, '--plan', planPath, '--auto-approve', '--lock-timeout', '30s'];
  const env = {
    ...process.env,
    PGPASSWORD: connection.password ?? '',
    PGSCHEMA_PLAN_PASSWORD: connection.password ?? '',
    PGOPTIONS: planner.owner ? `-c role=${requireRoleName(planner.owner)}` : '',
  };
  const commandStarted = performance.now();
  try {
    if (container) {
      await runPgschemaInContainer(
        container,
        { directory: planner.directory, schema, planFile: plan, plan: command === 'plan' ? 'write' : 'read', args },
        env,
      );
    } else {
      const sqlFile = path.join(planner.directory, `${schema}.sql`);
      await run(pgschema, args({ sqlFile, planPath: plan }), { cwd: planner.directory, env, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
    }
  } catch (error) {
    const lines = String((error as { stderr?: unknown }).stderr ?? '')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
    const detail = lines.find(line => line.startsWith('Error:')) ?? lines.at(-1) ?? String((error as Error).message);
    throw new Error(`pgschema ${command} failed for ${schema}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
  } finally {
    reportSchemaTiming(command === 'plan' ? 'native_plan' : 'native_apply', commandStarted);
  }
}

async function readPlan(file: string, schema: string): Promise<SchemaStepPlan> {
  const plan = JSON.parse(await readFile(file, 'utf8')) as SchemaPlan;
  if (!/^[a-f0-9]{64}$/u.test(plan.source_fingerprint?.hash ?? '') || !(plan.groups === null || Array.isArray(plan.groups))) {
    throw new Error('Invalid pgschema plan');
  }
  const steps = (plan.groups ?? [])
    .flatMap(group => group.steps ?? [])
    .map(step => ({
      schema,
      type: String(step.type ?? ''),
      operation: String(step.operation ?? ''),
      path: String(step.path ?? ''),
      sql: String(step.sql ?? ''),
      // A wait directive is pgschema's read-only progress poll for a concurrent index build.
      wait: (step.directive as { type?: unknown } | undefined)?.type === 'wait',
    }));
  if ((plan.groups ?? []).some(group => (group.steps ?? []).some(step => step.directive && !(step.directive as { type?: unknown }).type))) {
    throw new Error('Invalid pgschema plan');
  }
  return { schema, file, steps };
}

async function planSchema(planner: Planner, schema: string, temporary: string, target = planner.database): Promise<SchemaStepPlan> {
  const file = path.join(temporary, `${schema}.json`);
  await pgschemaCommand(planner, 'plan', schema, file, target);
  return readPlan(file, schema);
}

async function planAll(
  planner: Planner,
  schemas: readonly string[],
  temporary: string,
  target = planner.database,
): Promise<SchemaStepPlan[]> {
  const plans: SchemaStepPlan[] = [];
  for (const schema of schemas) plans.push(await planSchema(planner, schema, temporary, target));
  return plans;
}

function stepsOf(plans: readonly SchemaStepPlan[]): Step[] {
  return plans.flatMap(plan => plan.steps);
}

/**
 * pgschema plans a declared new column as one `ALTER TABLE ... ADD COLUMN`. It is approvable unless it rewrites the
 * table (a generated or identity column, or a function or expression default) or carries more than that one statement.
 * A NOT NULL column without a default needs no check here: PostgreSQL refuses it on a populated table and the plan's
 * own transaction rolls back.
 */
function isAdditiveColumn(step: Step): boolean {
  const sql = step.sql.trim().replace(/;$/u, '');
  return (
    step.type === 'table.column' &&
    step.operation === 'create' &&
    /^ALTER TABLE \S+\s+ADD COLUMN /u.test(sql) &&
    !sql.includes(';') &&
    !/\b(?:GENERATED|AS IDENTITY)\b/iu.test(sql) &&
    !/\bDEFAULT\s+(?:[A-Za-z_][\w.]*\s*)?\(/iu.test(sql)
  );
}

/** A conservative allow-list: creation of known relational object types and additive columns. Never a drop or other alter. */
function requireApprovableSteps(steps: readonly Step[], extraTypes: readonly string[] = []): void {
  const unsafe = steps.find(
    step =>
      !step.wait &&
      !isAdditiveColumn(step) &&
      (step.operation !== 'create' || !(approvableTypes.has(step.type) || extraTypes.includes(step.type))),
  );
  if (unsafe)
    throw new Error(`pgschema plan contains an operation outside the additive policy: ${(`${unsafe.operation} ${unsafe.type}`).trim()}`);
}

async function requireZeroDiff(planner: Planner, temporary: string): Promise<void> {
  for (const plan of await planAll(planner, applicationSchemas, temporary)) {
    if (plan.steps.length > 0) throw new Error(`Physical schema drift detected in ${plan.schema}`);
  }
  const invalid = await planner.client.query('SELECT 1 FROM pg_index WHERE NOT indisvalid LIMIT 1');
  if (invalid.rowCount) throw new Error('Physical schema drift detected: invalid index');
}

async function createManagedSchemas(client: PoolClient, owner: string | undefined): Promise<void> {
  await client.query('BEGIN');
  try {
    if (owner) await client.query(`SET LOCAL ROLE ${requireRoleName(owner)}`);
    for (const schema of applicationSchemas.slice(1)) await client.query(`CREATE SCHEMA IF NOT EXISTS ${escapeIdentifier(schema)}`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/**
 * Initialize or re-prove the four application schemas of the packaged release.
 *  - converged (receipt for this release): proved by a zero-diff re-plan; physical drift is refused, never repaired.
 *  - another receipt: refused; an installed database moves only through applyPostgresMigration.
 *  - unconverged: an initialization or its interrupted rerun. Only the create plan of this release may run, and only
 *    while no application data exists and no foreign object is present.
 * The receipt is written only after a zero-diff re-plan and the privileges.
 */
export async function convergeApplication(
  config: PoolConfig | string,
  options: SchemaRoleOptions = {},
  directory = schemaDirectory,
): Promise<readonly string[]> {
  const target = await packagedSchemaFingerprint(directory);
  const owner = options.ownerRole === undefined ? undefined : requireRoleName(options.ownerRole);
  const pool = poolFor(config);
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-schema-'));
  try {
    const client = await pool.connect();
    try {
      await client.query(lock);
      const binding = await readBinding(client);
      const converged = binding.state === 'bound' && binding.fingerprint === target;
      if (binding.state === 'migrating') throw new Error('A migration is waiting for certification; resume it');
      if (binding.state === 'bound' && !converged) {
        throw new Error('Installed schema differs from certified target; an approved migration is required');
      }
      if (owner) await requireSingleOwner(client, owner);
      if (!converged) {
        await requireNoForeignObjects(client);
        await requireNoApplicationData(client);
      }
      const database = await observeDatabase(client);
      return await withScratchDatabase(client, database, owner, async scratch => {
        const planner: Planner = {
          client,
          database,
          scratch,
          directory,
          ...(owner ? { owner } : {}),
          ...(options.pgschemaContainer ? { container: options.pgschemaContainer } : {}),
        };
        if (converged) {
          await requireZeroDiff(planner, temporary);
          return [];
        }
        // Unmanaged content of any existing managed schema is refused before a missing namespace is created, so a
        // refusal changes nothing.
        const present = new Set(
          (
            await client.query<{ nspname: string }>('SELECT nspname FROM pg_namespace WHERE nspname = ANY($1)', [applicationSchemas])
          ).rows.map(row => row.nspname),
        );
        requireApprovableSteps(
          stepsOf(
            await planAll(
              planner,
              applicationSchemas.filter(schema => present.has(schema)),
              temporary,
            ),
          ),
        );
        await createManagedSchemas(client, owner);
        const plans = await planAll(planner, applicationSchemas, temporary);
        requireApprovableSteps(stepsOf(plans));
        const changing = plans.filter(plan => plan.steps.length > 0);
        for (const plan of changing) await pgschemaCommand(planner, 'apply', plan.schema, plan.file);
        await requireZeroDiff(planner, temporary);
        // The receipt is the last write: it is only issued once the effective privileges are settled as well.
        if (owner && options.applicationRole) await applyPrivileges(client, owner, options.applicationRole);
        await setBinding(client, owner, target);
        return changing.map(plan => plan.schema);
      });
    } finally {
      await client.query(unlock).catch(() => undefined);
      client.release();
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await pool.end();
  }
}

export function initializeFreshPostgresSchema(config: PoolConfig | string, options: SchemaRoleOptions = {}): Promise<readonly string[]> {
  return convergeApplication(config, options);
}

export interface PostgresMigration {
  readonly from: string;
  readonly target: string;
  /** The steps the database does not carry yet, in order. */
  readonly steps: readonly string[];
  /** Whether a pending step changes the Better Auth schema. */
  readonly auth: boolean;
  /** What the deployment approval binds: the ordered steps that will run and the release they lead to. */
  readonly digest: string;
  /** Every step of this release (names and SQL): where the database stands once the pending ones have committed. */
  readonly stepsDigest: string;
}

/** What the retained deployment journal records of an interrupted migration: its target release and all its steps. */
export interface HeldMigration {
  readonly fingerprint: string;
  readonly stepsDigest: string;
  /** The declarations and step list of that release, read from its own image. */
  readonly directory: string;
  /** Further proof of that release (the Better Auth catalog) while the database carries its receipt. */
  readonly verify?: () => Promise<void>;
}

interface MigrationRelease {
  readonly from: string;
  readonly target: string;
  readonly candidate: readonly MigrationStep[];
  /** How many of the candidate's steps the installed release carries. */
  readonly installed: number;
}

function sha256(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

function stepIdentity(steps: readonly MigrationStep[]): readonly unknown[] {
  return steps.map(step => [step.name, step.app ?? null, step.auth ?? null]);
}

async function readRelease(installedDirectory: string, directory: string): Promise<MigrationRelease> {
  const [installed, candidate, from, target] = await Promise.all([
    readMigrationSteps(directoryReader(installedDirectory)),
    readMigrationSteps(directoryReader(directory)),
    packagedSchemaFingerprint(installedDirectory),
    packagedSchemaFingerprint(directory),
  ]);
  const prefix = installed.every((step, index) => {
    const same = candidate[index];
    return same !== undefined && same.name === step.name && same.app === step.app && same.auth === step.auth;
  });
  if (!prefix) throw new Error('The installed migration steps are not the beginning of the candidate list');
  return { from, target, candidate, installed: installed.length };
}

/** The migration that remains when the database carries the first `position` steps of the candidate. */
function migrationFrom(release: MigrationRelease, position: number): PostgresMigration & { readonly pending: readonly MigrationStep[] } {
  const { from, target, candidate } = release;
  const pending = candidate.slice(position);
  return {
    from,
    target,
    steps: pending.map(step => step.name),
    auth: pending.some(step => step.auth !== undefined),
    digest: sha256([from, target, stepIdentity(pending)]),
    stepsDigest: sha256(stepIdentity(candidate)),
    pending,
  };
}

/** Which steps lead from the certified installed release to this one. Read-only and needs no database. */
export async function resolvePostgresMigration(installedDirectory: string, directory = schemaDirectory): Promise<PostgresMigration> {
  const release = await readRelease(installedDirectory, directory);
  const { pending: _, ...migration } = migrationFrom(release, release.installed);
  return migration;
}

async function provePhysical(
  client: PoolClient,
  database: string,
  owner: string | undefined,
  declarations: string,
  container: PgschemaContainer | undefined,
  temporary: string,
): Promise<void> {
  await withScratchDatabase(client, database, owner, scratch =>
    requireZeroDiff(
      {
        client,
        database,
        scratch,
        directory: declarations,
        ...(owner ? { owner } : {}),
        ...(container ? { container } : {}),
      },
      temporary,
    ),
  );
}

/**
 * How many candidate steps the database carries. Only the installed release's receipt, this release's receipt, the
 * migrating mark of committed steps, or the receipt of the interrupted release the journal records prove a position.
 */
function migrationPosition(binding: Binding, release: MigrationRelease, held: HeldMigration | undefined): number {
  const { from, target, candidate, installed } = release;
  const committed = (digest: string): number | undefined => {
    for (let count = installed + 1; count <= candidate.length; count += 1) {
      if (sha256(stepIdentity(candidate.slice(0, count))) === digest) return count;
    }
    return undefined;
  };
  let position: number | undefined;
  if (binding.state === 'migrating') position = committed(binding.digest ?? '');
  else if (binding.state === 'bound') {
    if (binding.fingerprint === from) position = installed;
    else if (binding.fingerprint === target) position = candidate.length;
    // An interrupted release certified before it was published; one that added no step left the installed position.
    else if (held && binding.fingerprint === held.fingerprint) {
      position = sha256(stepIdentity(candidate.slice(0, installed))) === held.stepsDigest ? installed : committed(held.stepsDigest);
    }
  }
  if (position === undefined) throw new Error('The database is neither the installed release nor this migration');
  return position;
}

/**
 * A receipt says which release was certified, not that the database still matches it. Before anything is added to a
 * database that carries the receipt of the installed or the interrupted release, that release is what must be proven.
 * No proof is due for the candidate's own receipt (certification compares it) or for committed, uncertified steps.
 */
async function certifiedRelease(
  binding: Binding,
  release: MigrationRelease,
  installed: { readonly directory: string; readonly verify?: (() => Promise<void>) | undefined },
  held: HeldMigration | undefined,
): Promise<{ readonly directory: string; readonly verify?: (() => Promise<void>) | undefined } | undefined> {
  if (binding.state !== 'bound' || binding.fingerprint === release.target) return undefined;
  if (binding.fingerprint === release.from) return installed;
  if (!held || binding.fingerprint !== held.fingerprint) return undefined;
  if ((await packagedSchemaFingerprint(held.directory)) !== held.fingerprint) {
    throw new Error('The interrupted release declarations do not match the journal record');
  }
  return held;
}

export interface PostgresMigrationPlanOptions extends SchemaRoleOptions {
  /** The declarations and step list of the certified installed release. */
  readonly installedDirectory: string;
  /** Proof that the Better Auth catalog is the installed release's; asked only while the database carries its receipt. */
  readonly verifyInstalled?: () => Promise<void>;
  /** The interrupted migration being resumed, from the retained deployment journal. */
  readonly held?: HeldMigration;
}

/**
 * Read-only for the target: prove where the database stands and resolve the steps still pending from there. After an
 * interrupted migration that is this release or a corrected one that appends to the committed steps.
 */
export async function planPostgresMigration(
  config: PoolConfig | string,
  options: PostgresMigrationPlanOptions,
  directory = schemaDirectory,
): Promise<PostgresMigration> {
  const release = await readRelease(options.installedDirectory, directory);
  const owner = options.ownerRole === undefined ? undefined : requireRoleName(options.ownerRole);
  const pool = poolFor(config);
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-schema-'));
  try {
    const client = await pool.connect();
    try {
      await client.query(lock);
      const binding = await readBinding(client);
      const { pending: _, ...migration } = migrationFrom(release, migrationPosition(binding, release, options.held));
      const installed = { directory: options.installedDirectory, verify: options.verifyInstalled };
      const certified = await certifiedRelease(binding, release, installed, options.held);
      if (certified) {
        if (owner) await requireSingleOwner(client, owner);
        const database = await observeDatabase(client);
        await provePhysical(client, database, owner, certified.directory, options.pgschemaContainer, temporary);
        await certified.verify?.();
      }
      return migration;
    } finally {
      await client.query(unlock).catch(() => undefined);
      client.release();
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await pool.end();
  }
}

export interface PostgresMigrationOptions extends SchemaRoleOptions {
  /** The declarations and step list of the certified installed release. */
  readonly installedDirectory: string;
  readonly digest: string;
  /** The interrupted migration being resumed, from the retained deployment journal. */
  readonly held?: HeldMigration;
  /** Required when a step carries Better Auth SQL. */
  readonly authRole?: string;
  /** Further certification of the migrated database (the Better Auth catalog) before the receipt is written. */
  readonly verify?: () => Promise<void>;
}

/**
 * Run all steps and leave the migrating mark in one transaction. Each step goes through PL/pgSQL EXECUTE, where
 * PostgreSQL refuses transaction commands, so a step cannot commit or split the transaction it runs in.
 */
async function runSteps(
  client: PoolClient,
  steps: readonly MigrationStep[],
  stepsDigest: string,
  options: PostgresMigrationOptions,
): Promise<void> {
  const owner = options.ownerRole === undefined ? undefined : requireRoleName(options.ownerRole);
  const parts = steps.flatMap(step => [
    ...(step.app === undefined ? [] : [{ sql: step.app, role: owner, schema: 'public' }]),
    ...(step.auth === undefined ? [] : [{ sql: step.auth, role: options.authRole, schema: 'codexia_auth' }]),
  ]);
  if (steps.some(step => step.auth !== undefined) && options.authRole === undefined) {
    throw new Error('The migration changes the auth schema and needs its role');
  }
  await client.query('BEGIN');
  try {
    if (owner) await client.query(`SET LOCAL ROLE ${owner}`);
    for (const part of parts) {
      await client.query(part.role === undefined ? 'RESET ROLE' : `SET LOCAL ROLE ${requireRoleName(part.role)}`);
      await client.query(`SET LOCAL search_path TO ${part.schema}`);
      await client.query(`DO ${escapeLiteral(`BEGIN EXECUTE ${escapeLiteral(part.sql)}; END`)}`);
    }
    await client.query(owner ? `SET LOCAL ROLE ${owner}` : 'RESET ROLE');
    await client.query(`COMMENT ON SCHEMA public IS ${escapeLiteral(`${migratingPrefix}${stepsDigest}`)}`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/**
 * Move an installed database to this release. The caller owns approval, the stopped writer and the pre-change backup.
 *  - installed receipt, or the receipt of the interrupted release: the physical state is proven equal to that release,
 *    then the steps it does not carry run in one transaction; a failure leaves the database as it was.
 *  - migrating mark: its steps committed uncertified, so only the steps this release appends to them run, in one
 *    transaction, before certification.
 *  - target receipt, or nothing pending: only certification.
 * Anything else, including no receipt at all, is no evidence that the steps ran and is refused unchanged. The pending
 * steps are recomputed from the database here and must be the approved ones.
 * The receipt is written after a zero diff against the declarations, the privileges and the caller's verification.
 */
export async function applyPostgresMigration(
  config: PoolConfig | string,
  options: PostgresMigrationOptions,
  directory = schemaDirectory,
): Promise<{ readonly applied: readonly string[] }> {
  const release = await readRelease(options.installedDirectory, directory);
  const owner = options.ownerRole === undefined ? undefined : requireRoleName(options.ownerRole);
  const pool = poolFor(config);
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-schema-'));
  try {
    const client = await pool.connect();
    try {
      await client.query(lock);
      const binding = await readBinding(client);
      const migration = migrationFrom(release, migrationPosition(binding, release, options.held));
      if (migration.digest !== options.digest) throw new Error('The migration does not match the approved digest');
      if (owner) await requireSingleOwner(client, owner);
      const database = await observeDatabase(client);
      const prove = (declarations: string) => provePhysical(client, database, owner, declarations, options.pgschemaContainer, temporary);
      const certified = await certifiedRelease(binding, release, { directory: options.installedDirectory }, options.held);
      if (certified) {
        await prove(certified.directory);
        await certified.verify?.();
      }
      if (migration.pending.length > 0) await runSteps(client, migration.pending, migration.stepsDigest, options);
      // From here a failure keeps the migrating mark (or the receipt the database already had).
      await client.query('RESET ROLE');
      await prove(directory);
      if (options.applicationRole && owner) await applyPrivileges(client, owner, options.applicationRole);
      await options.verify?.();
      await setBinding(client, owner, migration.target);
      return { applied: migration.steps };
    } finally {
      await client.query(unlock).catch(() => undefined);
      client.release(true);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await pool.end();
  }
}

/** Lightweight read-only check for runtime and preflight readers: the database claims to be converged to this release. */
export async function verifyPostgresSchema(config: PoolConfig | string): Promise<string> {
  const fingerprint = await packagedSchemaFingerprint();
  const pool = poolFor(config);
  try {
    const client = await pool.connect();
    try {
      const binding = await readBinding(client);
      if (binding.state !== 'bound' || binding.fingerprint !== fingerprint) {
        throw new Error('Installed schema differs from certified target');
      }
      return fingerprint;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

/** Administrator-side physical proof: a release receipt for this release and a zero pgschema diff for every schema. */
export async function assertPostgresSchemaConverged(config: PoolConfig | string, directory = schemaDirectory): Promise<string> {
  const fingerprint = await packagedSchemaFingerprint(directory);
  const pool = poolFor(config);
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-schema-'));
  try {
    const client = await pool.connect();
    try {
      await client.query(lock);
      const binding = await readBinding(client);
      if (binding.state !== 'bound' || binding.fingerprint !== fingerprint) {
        throw new Error('Installed schema differs from certified target');
      }
      const database = await observeDatabase(client);
      await withScratchDatabase(client, database, undefined, async scratch => {
        await requireZeroDiff({ client, database, scratch, directory }, temporary);
      });
      return fingerprint;
    } finally {
      await client.query(unlock).catch(() => undefined);
      client.release();
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await pool.end();
  }
}

export type SchemaObservation = 'pristine' | 'unconverged' | 'converged';

/** Read-only physical classification for bootstrap: nothing declared yet, an interrupted run, or converged to this release. */
export async function inspectPostgresSchema(config: PoolConfig | string): Promise<{ state: SchemaObservation; fingerprint: string }> {
  const fingerprint = await packagedSchemaFingerprint();
  const pool = poolFor(config);
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('codexia.persistence.schema'))");
      const binding = await readBinding(client);
      if (binding.state === 'bound') {
        if (binding.fingerprint !== fingerprint) throw new Error('Installed schema differs from certified target');
        await client.query('COMMIT');
        return { state: 'converged', fingerprint };
      }
      const present = await client.query<{ present: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY ($1)
           UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ANY ($1)
           UNION ALL SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = ANY ($1) AND t.typelem = 0
           UNION ALL SELECT 1 FROM pg_namespace WHERE nspname = ANY ($2)
         ) AS present`,
        [applicationSchemas, applicationSchemas.slice(1)],
      );
      await client.query('COMMIT');
      return { state: present.rows[0]?.present ? 'unconverged' : 'pristine', fingerprint };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

/**
 * Converge the separately administered operational backup namespace owned by the connecting administrator.
 * The declared desired state is the only description of its tables; roles and grants converge with it.
 */
const backupInitializing = 'codexia-backup:initializing';
const backupInitialized = 'codexia-backup:initialized';

export async function convergeBackupSchema(config: PoolConfig | string, directory = path.join(schemaDirectory, 'backup')): Promise<void> {
  const pool = poolFor(config);
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-schema-'));
  try {
    const client = await pool.connect();
    try {
      await client.query(lock);
      const database = await observeDatabase(client);
      const present =
        (await client.query<{ present: boolean }>("SELECT to_regnamespace('codexia_backup') IS NOT NULL AS present")).rows[0]?.present ===
        true;
      if (present) {
        const owned = await client.query(
          "SELECT 1 FROM pg_namespace WHERE nspname = 'codexia_backup' AND nspowner = current_user::regrole",
        );
        if (!owned.rowCount) throw new Error('The backup schema is not owned by the administrator');
      } else {
        await client.query('BEGIN');
        try {
          await client.query(backupRoles);
          await client.query('CREATE SCHEMA codexia_backup');
          // Created together with the namespace: an interrupted initialization stays identifiable until its last step.
          await client.query(`COMMENT ON SCHEMA codexia_backup IS '${backupInitializing}'`);
          await client.query('REVOKE ALL ON SCHEMA codexia_backup FROM PUBLIC');
          await client.query('GRANT USAGE ON SCHEMA codexia_backup TO codexia_backup_api, codexia_backup_executor');
          await client.query(`GRANT CONNECT ON DATABASE ${escapeIdentifier(database)} TO codexia_backup_api, codexia_backup_executor`);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      }
      // Only a namespace still carrying the initialization mark is an initialization (or its interrupted rerun, wherever
      // it stopped). Without the mark the journal is operating state: a lost table, the lost singleton or the loss of
      // every relation is data loss to stop on, never a create step to apply.
      const initializing =
        (await client.query("SELECT obj_description(to_regnamespace('codexia_backup'), 'pg_namespace') AS mark")).rows[0]?.mark ===
        backupInitializing;
      await withScratchDatabase(client, database, undefined, async scratch => {
        const planner: Planner = { client, database, scratch, directory };
        const plan = await planSchema(planner, 'codexia_backup', temporary);
        if (!initializing && plan.steps.some(step => step.type === 'table')) {
          throw new Error('Existing backup state lost objects of codexia_backup; stopped without change');
        }
        // The operational journal's grants converge with its tables; the application schemas' ACLs are separate.
        requireApprovableSteps(plan.steps, ['privilege', 'column_privilege']);
        if (plan.steps.length > 0) {
          await pgschemaCommand(planner, 'apply', 'codexia_backup', plan.file);
          // An applied plan must be re-observed. A zero-step plan already proved physical convergence
          // against the live catalog under the same lock; a second identical plan adds no proof.
          if ((await planSchema(planner, 'codexia_backup', temporary)).steps.length > 0) {
            throw new Error('Physical schema drift detected in codexia_backup');
          }
        }
      });
      if (initializing) await client.query('INSERT INTO codexia_backup.state DEFAULT VALUES ON CONFLICT DO NOTHING');
      const state = await client.query('SELECT singleton FROM codexia_backup.state WHERE singleton');
      if (state.rowCount !== 1) throw new Error('Backup state singleton is missing');
      // The last write: from here on a missing object is a loss, not an unfinished initialization.
      if (initializing) await client.query(`COMMENT ON SCHEMA codexia_backup IS '${backupInitialized}'`);
    } finally {
      await client.query(unlock).catch(() => undefined);
      client.release();
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await pool.end();
  }
}

async function applyPrivileges(client: PoolClient, ownerRole: string, applicationRole: string): Promise<void> {
  const script = await readFile(privilegeScript, 'utf8');
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('codexia.owner_role', $1, true), set_config('codexia.application_role', $2, true)", [
      requireRoleName(ownerRole),
      requireRoleName(applicationRole),
    ]);
    await client.query(script);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

export async function reconcilePostgresPrivileges(
  config: PoolConfig | string,
  { ownerRole, applicationRole }: { ownerRole: string; applicationRole: string },
): Promise<void> {
  const script = await readFile(privilegeScript, 'utf8');
  const pool = new Pool(typeof config === 'string' ? { connectionString: config } : config);
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('codexia.persistence.schema'))");
      await client.query("SELECT set_config('codexia.owner_role', $1, true), set_config('codexia.application_role', $2, true)", [
        requireRoleName(ownerRole),
        requireRoleName(applicationRole),
      ]);
      await client.query(script);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--fingerprint') {
    console.log(await packagedSchemaFingerprint());
    return;
  }
  const flags = ['--verify-fingerprint', '--assert-converged', '--reconcile-privileges'];
  if (args.length >= 1 && (!flags.includes(args[0]) || args.length !== 1)) {
    throw new Error('Usage: schema [--fingerprint | --verify-fingerprint | --assert-converged | --reconcile-privileges]');
  }
  const connectionString = process.env.CODEXIA_DATABASE_URL;
  if (!connectionString) throw new Error('CODEXIA_DATABASE_URL is required');
  if (args[0] === '--verify-fingerprint') {
    console.log(await verifyPostgresSchema(connectionString));
    return;
  }
  if (args[0] === '--assert-converged') {
    console.log(await assertPostgresSchemaConverged(connectionString));
    return;
  }
  const ownerRole = process.env.CODEXIA_DATABASE_OWNER_ROLE;
  const applicationRole = process.env.CODEXIA_DATABASE_APPLICATION_ROLE;
  if (args[0] === '--reconcile-privileges') {
    if (!ownerRole || !applicationRole) throw new Error('Database roles are required');
    await reconcilePostgresPrivileges(connectionString, { ownerRole, applicationRole });
    return;
  }
  await initializeFreshPostgresSchema(connectionString, ownerRole ? { ownerRole } : {});
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'PostgreSQL schema convergence failed');
    process.exitCode = 1;
  });
}
