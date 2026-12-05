import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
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
const bindingPrefix = 'codexia-schema:';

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

async function readBinding(client: PoolClient): Promise<string | null> {
  const result = await client.query<{ binding: string | null }>(
    "SELECT obj_description('public'::regnamespace, 'pg_namespace') AS binding",
  );
  const binding = result.rows[0]?.binding;
  if (binding == null || binding === 'standard public schema') return null;
  if (!binding.startsWith(bindingPrefix) || !fingerprintPattern.test(binding.slice(bindingPrefix.length))) {
    throw new Error('Unrecognized PostgreSQL schema release binding');
  }
  return binding.slice(bindingPrefix.length);
}

async function requirePristine(client: PoolClient): Promise<void> {
  const namespace = await client.query<{ valid: boolean }>("SELECT current_schema() = 'public' AS valid");
  if (!namespace.rows[0]?.valid) throw new Error('Fresh initialization requires the public schema');
  const untracked = await client.query<{ present: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public', 'pg_catalog', 'information_schema')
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

async function inspectFresh(client: PoolClient, fingerprint: string): Promise<boolean> {
  const binding = await readBinding(client);
  if (binding !== null) {
    if (binding !== fingerprint) throw new Error('Installed schema differs from certified target');
    return false;
  }
  await requirePristine(client);
  return true;
}

export async function inspectFreshPostgresSchema(config: PoolConfig | string): Promise<{ pristine: boolean; fingerprint: string }> {
  const fingerprint = await packagedSchemaFingerprint();
  const pool = poolFor(config);
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('codexia.persistence.schema'))");
      const pristine = await inspectFresh(client, fingerprint);
      await client.query('COMMIT');
      return { pristine, fingerprint };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  } finally { await pool.end(); }
}

/** Release binding, not a migration history. Read-only, including for the runtime role. */
export async function verifyPostgresSchema(config: PoolConfig | string): Promise<string> {
  const fingerprint = await packagedSchemaFingerprint();
  const pool = poolFor(config);
  try {
    const client = await pool.connect();
    try {
      if (await readBinding(client) !== fingerprint) throw new Error('Installed schema differs from certified target');
      return fingerprint;
    } finally { client.release(); }
  } finally { await pool.end(); }
}

interface PlanStep { sql: string; type?: string; operation?: string; directive?: unknown }
interface SchemaPlan { source_fingerprint?: { hash?: string }; groups?: { steps?: PlanStep[] }[] }

function requireAdditivePlan(plan: SchemaPlan, backup: boolean): string[] {
  if (!/^[a-f0-9]{64}$/u.test(plan.source_fingerprint?.hash ?? '') || !Array.isArray(plan.groups)) {
    throw new Error('Invalid pgschema plan');
  }
  const ddl: string[] = [];
  for (const group of plan.groups) {
    if (!Array.isArray(group.steps)) throw new Error('Invalid pgschema execution group');
    for (const step of group.steps) {
      // Fail closed for rewrites, destructive operations, unknown metadata,
      // transaction-external operations, and ACL changes outside the backup owner.
      if (step.directive || step.operation !== 'create' || typeof step.sql !== 'string' ||
          !(/^(?:CREATE (?:TABLE|(?:UNIQUE )?INDEX|(?:OR REPLACE )?FUNCTION|(?:OR REPLACE )?TRIGGER|SEQUENCE|TYPE|VIEW)\b|ALTER TABLE\s+.+?\s+ADD (?:COLUMN|CONSTRAINT)\b)/isu.test(step.sql) ||
            (backup && ['privilege', 'column_privilege'].includes(step.type ?? '') && /^GRANT\s/u.test(step.sql))) ||
          /\bCONCURRENTLY\b/u.test(step.sql)) {
        throw new Error('pgschema plan contains an operation outside the atomic additive policy: ' + (step.type ?? 'unknown'));
      }
      ddl.push(step.sql);
    }
  }
  return ddl;
}

async function planSchema(client: PoolClient, target: string, scratch: string, schema: string, directory: string): Promise<string[]> {
  // pg exposes resolved connection parameters on the connected client.
  // Credentials travel only in the child environment, never process arguments.
  const connection = client as PoolClient & { host: string; port: number; user: string; password?: string; ssl?: unknown };
  if (!connection.host || !connection.user || !Number.isInteger(connection.port)) throw new Error('Invalid planner connection');
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-schema-'));
  try {
    const output = path.join(temporary, 'plan.json');
    const endpoint = ['--host', connection.host, '--port', String(connection.port), '--user', connection.user];
    const planEndpoint = ['--plan-host', connection.host, '--plan-port', String(connection.port), '--plan-user', connection.user];
    if (connection.ssl) throw new Error('pgschema planning requires the protected local non-TLS database connection');
    const sslmode = 'disable';
    const env = {
      ...process.env,
      PGPASSWORD: connection.password ?? '',
      PGSCHEMA_PLAN_PASSWORD: connection.password ?? '',
    };
    await run(pgschema, ['plan', ...endpoint, '--db', target, '--sslmode', sslmode,
      '--schema', schema, '--file', path.join(directory, schema + '.sql'),
      ...planEndpoint, '--plan-db', scratch, '--plan-sslmode', sslmode, '--output-json', output], {
      cwd: directory, env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    }).catch(() => { throw new Error('pgschema failed to generate the declarative schema plan'); });
    return requireAdditivePlan(JSON.parse(await readFile(output, 'utf8')) as SchemaPlan, schema === 'codexia_backup');
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

export async function convergeApplication(config: PoolConfig | string, options: SchemaRoleOptions,
  expectedPrior?: string, expectedTarget?: string, directory = schemaDirectory): Promise<readonly string[]> {
  const fingerprint = await packagedSchemaFingerprint(directory);
  if (expectedTarget !== undefined && (!fingerprintPattern.test(expectedPrior ?? '') || expectedTarget !== fingerprint)) {
    throw new Error('Packaged schema differs from certified target');
  }
  const pool = poolFor(config);
  try {
    const client = await pool.connect();
    try {
      await client.query(lock);
      const installed = await readBinding(client);
      const fresh = installed === null;
      if (expectedPrior === undefined) {
        if (!await inspectFresh(client, fingerprint)) return [];
      } else {
        if (fresh || (installed !== expectedPrior && installed !== fingerprint)) {
          throw new Error('Installed schema differs from certified prior state');
        }
        if (installed === fingerprint) return [];
      }
      const database = (await client.query<{ name: string }>('SELECT current_database() AS name')).rows[0]?.name;
      if (!database) throw new Error('Cannot observe PostgreSQL target database');
      const scratch = 'codexia_schema_plan_' + randomUUID().replaceAll('-', '');
      await client.query('CREATE DATABASE ' + quoteIdentifier(scratch) + ' TEMPLATE template0');
      try {
        await client.query('REVOKE CONNECT ON DATABASE ' + quoteIdentifier(scratch) + ' FROM PUBLIC');
        // The source of a fresh plan is an empty isolated DB with the same
        // namespaces. The target is pristine, checked under the advisory lock.
        if (fresh) {
          const connection = client as PoolClient & { host: string; port: number; user: string; password?: string; ssl?: PoolConfig['ssl'] };
          const scratchPool = new Pool({ host: connection.host, port: connection.port, user: connection.user,
            password: connection.password, ssl: connection.ssl, database: scratch });
          try {
            for (const schema of applicationSchemas.slice(1)) await scratchPool.query('CREATE SCHEMA ' + quoteIdentifier(schema));
          } finally { await scratchPool.end(); }
        }
        const plans = [];
        for (const schema of applicationSchemas) {
          plans.push({ schema, statements: await planSchema(client, fresh ? scratch : database, scratch, schema, directory) });
        }
        await client.query('BEGIN');
        try {
          if (options.ownerRole) await client.query('SET LOCAL ROLE ' + requireRoleName(options.ownerRole));
          if (fresh) {
            for (const schema of applicationSchemas.slice(1)) await client.query('CREATE SCHEMA ' + quoteIdentifier(schema));
          }
          for (const { schema, statements } of plans) {
            await client.query('SET LOCAL search_path TO ' + quoteIdentifier(schema) + ', pg_catalog');
            for (const statement of statements) await client.query(statement);
          }
          await client.query('RESET ROLE');
          // The exact desired state and its release binding become visible in
          // the same transaction. The binding is protected by schema ownership.
          await client.query("COMMENT ON SCHEMA public IS '" + bindingPrefix + fingerprint + "'");
          await client.query('COMMIT');
          return plans.filter(plan => plan.statements.length > 0).map(plan => plan.schema);
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      } finally { await client.query('DROP DATABASE ' + quoteIdentifier(scratch)); }
    } finally {
      await client.query(unlock).catch(() => undefined);
      client.release();
    }
  } finally { await pool.end(); }
}

export function initializeFreshPostgresSchema(config: PoolConfig | string, options: SchemaRoleOptions = {}): Promise<readonly string[]> {
  return convergeApplication(config, options);
}

export function migratePostgresDatabase(config: PoolConfig | string, options: SchemaRoleOptions = {}): Promise<readonly string[]> {
  return initializeFreshPostgresSchema(config, options);
}

export function migratePostgresAdditiveSchema(config: PoolConfig | string, expectedPriorFingerprint: string,
  expectedTargetFingerprint: string, options: SchemaRoleOptions = {}): Promise<readonly string[]> {
  return convergeApplication(config, options, expectedPriorFingerprint, expectedTargetFingerprint);
}

/** Converge the separately administered operational backup namespace. */
export async function convergeBackupSchema(config: PoolConfig | string): Promise<void> {
  const pool = poolFor(config);
  try {
    const client = await pool.connect();
    try {
      await client.query(lock);
      const database = (await client.query<{ name: string }>('SELECT current_database() AS name')).rows[0]?.name;
      if (!database) throw new Error('Cannot observe PostgreSQL target database');
      const fresh = (await client.query<{ present: boolean }>("SELECT to_regnamespace('codexia_backup') IS NOT NULL AS present")).rows[0]?.present === false;
      if (fresh) await client.query(`DO $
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
END $;`);
      const scratch = 'codexia_schema_plan_' + randomUUID().replaceAll('-', '');
      await client.query('CREATE DATABASE ' + quoteIdentifier(scratch) + ' TEMPLATE template0');
      try {
        await client.query('REVOKE CONNECT ON DATABASE ' + quoteIdentifier(scratch) + ' FROM PUBLIC');
        if (fresh) {
          const connection = client as PoolClient & { host: string; port: number; user: string; password?: string };
          const scratchPool = new Pool({ host: connection.host, port: connection.port, user: connection.user,
            password: connection.password, database: scratch });
          try { await scratchPool.query('CREATE SCHEMA codexia_backup'); }
          finally { await scratchPool.end(); }
        }
        const statements = await planSchema(client, fresh ? scratch : database, scratch, 'codexia_backup', path.join(schemaDirectory, 'backup'));
        await client.query('BEGIN');
        try {
          if (fresh) {
            await client.query('CREATE SCHEMA codexia_backup');
            await client.query('REVOKE ALL ON SCHEMA codexia_backup FROM PUBLIC');
            await client.query('GRANT USAGE ON SCHEMA codexia_backup TO codexia_backup_api, codexia_backup_executor');
            await client.query('GRANT CONNECT ON DATABASE ' + quoteIdentifier(database) + ' TO codexia_backup_api, codexia_backup_executor');
          }
          await client.query('SET LOCAL search_path TO codexia_backup, pg_catalog');
          for (const statement of statements) await client.query(statement);
          if (fresh) await client.query('INSERT INTO codexia_backup.state DEFAULT VALUES');
          const state = await client.query('SELECT singleton FROM codexia_backup.state WHERE singleton');
          if (state.rowCount !== 1) throw new Error('Backup state singleton is missing');
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      } finally { await client.query('DROP DATABASE ' + quoteIdentifier(scratch)); }
    } finally {
      await client.query(unlock).catch(() => undefined);
      client.release();
    }
  } finally { await pool.end(); }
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
  if (args.length > 1 || (args.length === 1 && !['--verify-fingerprint', '--reconcile-privileges'].includes(args[0]))) {
    throw new Error('Usage: schema [--fingerprint | --verify-fingerprint | --reconcile-privileges]');
  }
  const connectionString = process.env.CODEXIA_DATABASE_URL;
  if (!connectionString) throw new Error('CODEXIA_DATABASE_URL is required');
  if (args[0] === '--verify-fingerprint') {
    console.log(await verifyPostgresSchema(connectionString));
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
