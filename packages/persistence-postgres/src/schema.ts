import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { applicationSchemas, packagedSchemaFingerprint, schemaDirectory } from './schema-source.js';

export { packagedSchemaFingerprint } from './schema-source.js';

const privilegeScript = fileURLToPath(new URL('../privileges/application-privileges.sql', import.meta.url));
const pgschema = fileURLToPath(new URL('../bin/pgschema', import.meta.url));
const roleName = /^[a-z][a-z0-9_]{0,62}$/u;
const fingerprintPattern = /^sha256:[a-f0-9]{64}$/u;
const lock = "SELECT pg_advisory_lock(hashtext('codexia.persistence.schema'))";
const unlock = "SELECT pg_advisory_unlock(hashtext('codexia.persistence.schema'))";
const run = promisify(execFile);
const boundPrefix = 'codexia-schema:';
const initializingPrefix = 'codexia-schema-init:';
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
}

function requireRoleName(role: string): string {
  if (!roleName.test(role)) throw new Error('Invalid PostgreSQL role name');
  return role;
}

function quoteIdentifier(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

function poolFor(config: PoolConfig | string): Pool {
  return new Pool(typeof config === 'string' ? { connectionString: config } : config);
}

type Binding = { state: 'unbound' | 'initializing' | 'bound'; fingerprint?: string };

async function readBinding(client: PoolClient): Promise<Binding> {
  const result = await client.query<{ binding: string | null }>(
    "SELECT obj_description('public'::regnamespace, 'pg_namespace') AS binding",
  );
  const binding = result.rows[0]?.binding;
  if (binding == null || binding === 'standard public schema') return { state: 'unbound' };
  for (const [state, prefix] of [
    ['bound', boundPrefix],
    ['initializing', initializingPrefix],
  ] as const) {
    if (binding.startsWith(prefix) && fingerprintPattern.test(binding.slice(prefix.length))) {
      return { state, fingerprint: binding.slice(prefix.length) };
    }
  }
  throw new Error('Unrecognized PostgreSQL schema release binding');
}

/** An unbound database must contain nothing except what the declarative sources then create. */
async function requirePristine(client: PoolClient): Promise<void> {
  const namespace = await client.query<{ valid: boolean }>("SELECT current_schema() = 'public' AS valid");
  if (!namespace.rows[0]?.valid) throw new Error('Fresh initialization requires the public schema');
  const untracked = await client.query<{ present: boolean }>(`
    SELECT EXISTS (
      -- codexia_auth belongs to the independent Better Auth authority, which verifies it separately.
      SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public', 'pg_catalog', 'information_schema', 'codexia_auth')
        AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp_%'
      UNION ALL SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'
      UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'
      UNION ALL SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public'
      -- Namespace dependencies also cover collations, operators, operator
      -- classes/families, conversions and text-search objects.
      UNION ALL SELECT 1 FROM pg_depend d JOIN pg_namespace n ON n.oid = d.refobjid
        WHERE d.refclassid = 'pg_namespace'::regclass AND n.nspname = 'public'
      UNION ALL SELECT 1 FROM pg_event_trigger
      UNION ALL SELECT 1 FROM pg_publication
      UNION ALL SELECT 1 FROM pg_foreign_server
      UNION ALL SELECT 1 FROM pg_foreign_data_wrapper
      UNION ALL SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql'
      UNION ALL SELECT 1 FROM pg_largeobject_metadata
    ) AS present
  `);
  if (untracked.rows[0]?.present !== false) throw new Error('Fresh initialization refuses untracked database objects');
}

export async function inspectFreshPostgresSchema(config: PoolConfig | string): Promise<{ pristine: boolean; fingerprint: string }> {
  const fingerprint = await packagedSchemaFingerprint();
  const pool = poolFor(config);
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('codexia.persistence.schema'))");
      const binding = await readBinding(client);
      if (binding.state !== 'unbound' && binding.fingerprint !== fingerprint) {
        throw new Error('Installed schema differs from certified target');
      }
      // An interrupted initialization has no release binding yet; running it again resumes it.
      if (binding.state === 'unbound') await requirePristine(client);
      await client.query('COMMIT');
      return { pristine: binding.state !== 'bound', fingerprint };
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

/** Runtime-readable release binding. Physical equality is proven by `assertPostgresSchemaConverged`. */
export async function verifyPostgresSchema(config: PoolConfig | string): Promise<string> {
  const fingerprint = await packagedSchemaFingerprint();
  const pool = poolFor(config);
  try {
    const client = await pool.connect();
    try {
      const binding = await readBinding(client);
      if (binding.state !== 'bound' || binding.fingerprint !== fingerprint)
        throw new Error('Installed schema differs from certified target');
      return fingerprint;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

interface PlanStep {
  type?: string;
  operation?: string;
  directive?: unknown;
}
interface SchemaPlan {
  source_fingerprint?: { hash?: string };
  groups?: null | { steps?: PlanStep[] }[];
}
interface Planner {
  client: PoolClient;
  database: string;
  directory: string;
  owner?: string;
}

/** pgschema owns diffing, DDL generation, ordering, transactions and the plan/state fingerprint. */
async function pgschemaCommand(planner: Planner, command: 'plan' | 'apply', schema: string, plan: string): Promise<void> {
  // pg exposes resolved connection parameters on the connected client.
  // Credentials travel only in the child environment, never process arguments.
  const connection = planner.client as PoolClient & { host: string; port: number; user: string; password?: string; ssl?: unknown };
  if (!connection.host || !connection.user || !Number.isInteger(connection.port)) throw new Error('Invalid planner connection');
  if (connection.ssl) throw new Error('pgschema requires the protected local non-TLS database connection');
  const endpoint = [
    '--host',
    connection.host,
    '--port',
    String(connection.port),
    '--user',
    connection.user,
    '--db',
    planner.database,
    '--sslmode',
    'disable',
    '--no-color',
  ];
  // The desired state is validated in a temporary schema of the target database itself.
  const scratch = [
    '--plan-host',
    connection.host,
    '--plan-port',
    String(connection.port),
    '--plan-user',
    connection.user,
    '--plan-db',
    planner.database,
    '--plan-sslmode',
    'disable',
  ];
  const args =
    command === 'plan'
      ? [
          'plan',
          ...endpoint,
          ...scratch,
          '--schema',
          schema,
          '--file',
          path.join(planner.directory, schema + '.sql'),
          '--output-json',
          plan,
        ]
      : ['apply', ...endpoint, '--schema', schema, '--plan', plan, '--auto-approve', '--lock-timeout', '30s'];
  const env = {
    ...process.env,
    PGPASSWORD: connection.password ?? '',
    PGSCHEMA_PLAN_PASSWORD: connection.password ?? '',
    PGOPTIONS: planner.owner ? '-c role=' + requireRoleName(planner.owner) : '',
  };
  try {
    await run(pgschema, args, { cwd: planner.directory, env, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    const detail =
      String((error as { stderr?: unknown }).stderr ?? '')
        .split('\n')
        .find(line => line.startsWith('Error:')) ?? '';
    throw new Error('pgschema ' + command + ' failed for ' + schema + (detail ? ': ' + detail.slice(0, 300) : ''));
  }
}

/** Plan one schema. Additive mode refuses every non-create operation, including drops of unmanaged objects. */
async function planSchema(planner: Planner, schema: string, temporary: string, additive: boolean): Promise<string | null> {
  const file = path.join(temporary, schema + '.json');
  await pgschemaCommand(planner, 'plan', schema, file);
  const plan = JSON.parse(await readFile(file, 'utf8')) as SchemaPlan;
  if (!/^[a-f0-9]{64}$/u.test(plan.source_fingerprint?.hash ?? '') || !(plan.groups === null || Array.isArray(plan.groups)))
    throw new Error('Invalid pgschema plan');
  const steps = (plan.groups ?? []).flatMap(group => group.steps ?? []);
  // A wait directive is pgschema's read-only progress poll for a concurrent index build.
  const unsafe = steps.find(
    step => step.operation !== 'create' || (step.directive && (step.directive as { type?: unknown }).type !== 'wait'),
  );
  if (additive && unsafe) {
    throw new Error('pgschema plan contains an operation outside the additive policy: ' + (unsafe.type ?? 'unknown'));
  }
  return steps.length === 0 ? null : file;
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

async function applyPlans(planner: Planner, schemas: readonly string[], additive: boolean): Promise<string[]> {
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-schema-'));
  try {
    const plans: [string, string][] = [];
    for (const schema of schemas) {
      const file = await planSchema(planner, schema, temporary, additive);
      if (file) plans.push([schema, file]);
    }
    // Native apply refuses a plan whose database fingerprint changed after planning.
    for (const [schema, file] of plans) await pgschemaCommand(planner, 'apply', schema, file);
    return plans.map(([schema]) => schema);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function setBinding(client: PoolClient, owner: string | undefined, binding: string): Promise<void> {
  await client.query('BEGIN');
  try {
    if (owner) await client.query('SET LOCAL ROLE ' + requireRoleName(owner));
    await client.query("COMMENT ON SCHEMA public IS '" + binding + "'");
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/**
 * Converge the four application schemas. Fresh initialization requires a pristine
 * database, records its start, and may be resumed after an interrupted run; the
 * release binding is written only after every schema has converged.
 */
export async function convergeApplication(
  config: PoolConfig | string,
  options: SchemaRoleOptions,
  expectedPrior?: string,
  expectedTarget?: string,
  directory = schemaDirectory,
): Promise<readonly string[]> {
  const fingerprint = await packagedSchemaFingerprint(directory);
  if (expectedTarget !== undefined && (!fingerprintPattern.test(expectedPrior ?? '') || expectedTarget !== fingerprint)) {
    throw new Error('Packaged schema differs from certified target');
  }
  const pool = poolFor(config);
  try {
    const client = await pool.connect();
    try {
      await client.query(lock);
      const binding = await readBinding(client);
      const maintenance = expectedPrior !== undefined;
      if (maintenance) {
        if (binding.state !== 'bound' || (binding.fingerprint !== expectedPrior && binding.fingerprint !== fingerprint)) {
          throw new Error('Installed schema differs from certified prior state');
        }
        if (binding.fingerprint === fingerprint) return [];
      } else if (binding.state === 'bound') {
        if (binding.fingerprint !== fingerprint) throw new Error('Installed schema differs from certified target');
        return [];
      } else if (binding.state === 'initializing') {
        if (binding.fingerprint !== fingerprint) throw new Error('Interrupted initialization differs from certified target');
      } else {
        await requirePristine(client);
        await client.query('BEGIN');
        try {
          if (options.ownerRole) await client.query('SET LOCAL ROLE ' + requireRoleName(options.ownerRole));
          for (const schema of applicationSchemas.slice(1)) await client.query('CREATE SCHEMA ' + quoteIdentifier(schema));
          await client.query("COMMENT ON SCHEMA public IS '" + initializingPrefix + fingerprint + "'");
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      }
      if (options.ownerRole) await requireSingleOwner(client, options.ownerRole);
      const planner = { client, database: await observeDatabase(client), directory, owner: options.ownerRole };
      const changed = await applyPlans(planner, applicationSchemas, maintenance);
      await setBinding(client, options.ownerRole, boundPrefix + fingerprint);
      return changed;
    } finally {
      await client.query(unlock).catch(() => undefined);
      client.release();
    }
  } finally {
    await pool.end();
  }
}

/** Administrator-side physical check: the bound release and a zero pgschema diff for every schema. */
export async function assertPostgresSchemaConverged(config: PoolConfig | string, directory = schemaDirectory): Promise<string> {
  const fingerprint = await packagedSchemaFingerprint(directory);
  const pool = poolFor(config);
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-schema-'));
  try {
    const client = await pool.connect();
    try {
      await client.query(lock);
      const binding = await readBinding(client);
      if (binding.state !== 'bound' || binding.fingerprint !== fingerprint)
        throw new Error('Installed schema differs from certified target');
      const planner = { client, database: await observeDatabase(client), directory };
      for (const schema of applicationSchemas) {
        if (await planSchema(planner, schema, temporary, false)) throw new Error('Physical schema drift detected in ' + schema);
      }
      const invalid = await client.query('SELECT 1 FROM pg_index WHERE NOT indisvalid LIMIT 1');
      if (invalid.rowCount) throw new Error('Physical schema drift detected: invalid index');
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

export function initializeFreshPostgresSchema(config: PoolConfig | string, options: SchemaRoleOptions = {}): Promise<readonly string[]> {
  return convergeApplication(config, options);
}

export function migratePostgresDatabase(config: PoolConfig | string, options: SchemaRoleOptions = {}): Promise<readonly string[]> {
  return initializeFreshPostgresSchema(config, options);
}

export function migratePostgresAdditiveSchema(
  config: PoolConfig | string,
  expectedPriorFingerprint: string,
  expectedTargetFingerprint: string,
  options: SchemaRoleOptions = {},
): Promise<readonly string[]> {
  return convergeApplication(config, options, expectedPriorFingerprint, expectedTargetFingerprint);
}

/** Converge the separately administered operational backup namespace owned by the connecting administrator. */
export async function convergeBackupSchema(config: PoolConfig | string): Promise<void> {
  const pool = poolFor(config);
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-schema-'));
  try {
    const client = await pool.connect();
    try {
      await client.query(lock);
      const database = await observeDatabase(client);
      const fresh =
        (await client.query<{ present: boolean }>("SELECT to_regnamespace('codexia_backup') IS NOT NULL AS present")).rows[0]?.present ===
        false;
      if (fresh) {
        await client.query('BEGIN');
        try {
          await client.query(backupRoles);
          await client.query('CREATE SCHEMA codexia_backup');
          await client.query('REVOKE ALL ON SCHEMA codexia_backup FROM PUBLIC');
          await client.query('GRANT USAGE ON SCHEMA codexia_backup TO codexia_backup_api, codexia_backup_executor');
          await client.query('GRANT CONNECT ON DATABASE ' + quoteIdentifier(database) + ' TO codexia_backup_api, codexia_backup_executor');
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      }
      const planner = { client, database, directory: path.join(schemaDirectory, 'backup') };
      await applyPlans(planner, ['codexia_backup'], true);
      await client.query('INSERT INTO codexia_backup.state DEFAULT VALUES ON CONFLICT DO NOTHING');
      const state = await client.query('SELECT singleton FROM codexia_backup.state WHERE singleton');
      if (state.rowCount !== 1) throw new Error('Backup state singleton is missing');
    } finally {
      await client.query(unlock).catch(() => undefined);
      client.release();
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await pool.end();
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
  if (
    args.length > 1 ||
    (args.length === 1 && !['--verify-fingerprint', '--assert-converged', '--reconcile-privileges'].includes(args[0]))
  ) {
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
  if (args[0] === '--reconcile-privileges') {
    const applicationRole = process.env.CODEXIA_DATABASE_APPLICATION_ROLE;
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
