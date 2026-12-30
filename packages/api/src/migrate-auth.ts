import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { CODEXIA_AUTH_SCHEMA, verifyAuthSchema } from './auth-schema.js';
import { type BetterAuthRuntimeConfig, createBetterAuthRuntime } from './better-auth.js';
import { readCodexiaEnvironment } from './environment.js';
import { migrateOwnerSetupConstraints, ownerSetupTableExists } from './owner-setup-store.js';

import { readQueryAsset } from './query-assets.js';

const SQL_MIGRATE_BETTER_AUTH_SELECT_PG_TABLES = readQueryAsset('migrate-auth/migrate-better-auth-select-pg-tables');
const SQL_CREATE_AUTH_SCHEMA = readQueryAsset('migrate-auth/create-auth-schema');
const SQL_ASSERT_AUTH_MIGRATION_DATABASE_IDENTITY = readQueryAsset('migrate-auth/assert-auth-migration-database-identity');

export const CODEXIA_AUTH_RUNTIME_ROLE = 'codexia_auth_runtime';

function requiredSetting(suffix: string): string {
  const value = readCodexiaEnvironment(suffix)?.trim();
  if (!value) throw new Error(`CODEXIA_${suffix} is required for Better Auth migrations`);
  return value;
}

function csvSetting(suffix: string): string[] {
  return [
    ...new Set(
      requiredSetting(suffix)
        .split(',')
        .map(value => value.trim())
        .filter(Boolean),
    ),
  ];
}

export function readBetterAuthMigrationConfig(requireOwner = true): BetterAuthRuntimeConfig {
  const passkeyBootstrapOwnerId = readCodexiaEnvironment('AUTH_PASSKEY_BOOTSTRAP_OWNER_ID')?.trim();
  const passkeyBootstrapOwnerEmail = readCodexiaEnvironment('AUTH_PASSKEY_BOOTSTRAP_OWNER_EMAIL')?.trim();
  const passkeyBootstrapOwnerName = readCodexiaEnvironment('AUTH_PASSKEY_BOOTSTRAP_OWNER_NAME')?.trim();
  const bootstrapFields = [passkeyBootstrapOwnerId, passkeyBootstrapOwnerEmail, passkeyBootstrapOwnerName];
  if (bootstrapFields.some(Boolean) && bootstrapFields.some(value => !value)) {
    throw new Error(
      'Passkey bootstrap requires AUTH_PASSKEY_BOOTSTRAP_OWNER_ID, AUTH_PASSKEY_BOOTSTRAP_OWNER_EMAIL, and AUTH_PASSKEY_BOOTSTRAP_OWNER_NAME together',
    );
  }
  const passkeyBootstrap =
    passkeyBootstrapOwnerId && passkeyBootstrapOwnerEmail && passkeyBootstrapOwnerName
      ? {
          ownerId: passkeyBootstrapOwnerId,
          ownerEmail: passkeyBootstrapOwnerEmail,
          ownerName: passkeyBootstrapOwnerName,
        }
      : undefined;
  const configuredOwner = readCodexiaEnvironment('OAUTH_OWNER_SUBJECT')?.trim();
  const apiAudience = readCodexiaEnvironment('API_AUDIENCE');
  if (requireOwner && !passkeyBootstrap && !configuredOwner) requiredSetting('OAUTH_OWNER_SUBJECT');
  return {
    databaseUrl: requiredSetting('AUTH_DATABASE_URL'),
    publicOrigin: requiredSetting('PUBLIC_ORIGIN'),
    authSecret: requiredSetting('AUTH_SECRET'),
    oauthIntrospectionClientId: requiredSetting('OAUTH_INTROSPECTION_CLIENT_ID'),
    oauthIntrospectionClientSecret: requiredSetting('OAUTH_INTROSPECTION_CLIENT_SECRET'),
    ...(configuredOwner ? { ownerSubject: configuredOwner } : {}),
    ownerClientIds: csvSetting('OAUTH_OWNER_CLIENT_IDS'),
    ...(apiAudience ? { apiAudience } : {}),
    oidcAllowedOrigins: (readCodexiaEnvironment('OIDC_ALLOWED_ORIGINS') ?? '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean),
    ...(passkeyBootstrap ? { passkeyBootstrap } : {}),
  };
}

export function requireExplicitApply(args: readonly string[]): void {
  if (args.length !== 1 || args[0] !== '--apply') {
    throw new Error('Refusing to change the auth schema without the explicit --apply flag');
  }
}

export async function assertAuthMigrationDatabaseIdentity(pool: Pool): Promise<void> {
  const result = await pool.query<{ schema_name: string | null; role_name: string; owns_schema: boolean }>(
    SQL_ASSERT_AUTH_MIGRATION_DATABASE_IDENTITY,
    [CODEXIA_AUTH_SCHEMA],
  );
  const identity = result.rows[0];
  if (identity?.schema_name !== CODEXIA_AUTH_SCHEMA || identity.role_name !== CODEXIA_AUTH_RUNTIME_ROLE || !identity.owns_schema) {
    throw new Error(
      `Auth migration requires role ${CODEXIA_AUTH_RUNTIME_ROLE} to own ${CODEXIA_AUTH_SCHEMA} and use it as current_schema()`,
    );
  }
}

async function applyAuthModel(runtime: ReturnType<typeof createBetterAuthRuntime>, ownerSetup: boolean): Promise<void> {
  await (await runtime.auth.$context).runMigrations();
  if (ownerSetup) await migrateOwnerSetupConstraints(runtime.pool);
}

/** Materialize the same canonical auth model exclusively in this planner's private database. */
export async function materializeBetterAuthSchema(databaseUrl: string, ownerSetup: boolean): Promise<void> {
  const database = new URL(databaseUrl).pathname.slice(1);
  if (!/^codexia_plan_[a-f0-9]{12}_[a-f0-9]{32}$/u.test(database)) throw new Error('Invalid private schema plan database');
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    // This is a freshly created run-owned database, never an existing auth installation.
    await pool.query(SQL_CREATE_AUTH_SCHEMA);
  } finally {
    await pool.end();
  }
  const runtime = createBetterAuthRuntime({
    databaseUrl,
    publicOrigin: 'https://schema.invalid',
    authSecret: 'codexia-schema-materialization-only-not-a-credential',
    oauthIntrospectionClientId: 'schema-introspection',
    oauthIntrospectionClientSecret: 'schema-fixture-only',
    ownerClientIds: ['schema-owner-client'],
    ownerSubject: 'schema-owner',
    installOwnerSetupSchema: ownerSetup,
  });
  try {
    await applyAuthModel(runtime, ownerSetup);
    await verifyAuthSchema(runtime.pool, ownerSetup);
  } finally {
    await runtime.pool.end();
  }
}

export async function migrateBetterAuth(config = readBetterAuthMigrationConfig()): Promise<void> {
  const runtime = createBetterAuthRuntime(config);
  try {
    await assertAuthMigrationDatabaseIdentity(runtime.pool);
    if (config.installOwnerSetupSchema && !(await ownerSetupTableExists(runtime.pool))) {
      const data = await runtime.pool.query<{ pristine: boolean }>(SQL_MIGRATE_BETTER_AUTH_SELECT_PG_TABLES, [CODEXIA_AUTH_SCHEMA]);
      if (!data.rows[0]?.pristine) throw new Error('Setup-only cannot replace an existing auth installation');
    }
    await applyAuthModel(runtime, config.installOwnerSetupSchema === true);
  } finally {
    await runtime.pool.end();
  }
}

async function main(): Promise<void> {
  requireExplicitApply(process.argv.slice(2));
  const installOwnerSetupSchema = readCodexiaEnvironment('AUTH_MODE') === 'setup-only';
  const config = readBetterAuthMigrationConfig(!installOwnerSetupSchema);
  if (installOwnerSetupSchema && (config.ownerSubject || config.passkeyBootstrap)) {
    throw new Error('The setup-only auth migration requires a fresh install');
  }
  await migrateBetterAuth({ ...config, installOwnerSetupSchema });
  process.stdout.write(`Better Auth PostgreSQL migrations completed for schema ${CODEXIA_AUTH_SCHEMA}.\n`);
}

if (process.argv[1] && existsSync(process.argv[1]) && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch(() => {
    process.stderr.write('Better Auth migration failed; configuration or database details are redacted.\n');
    process.exitCode = 1;
  });
}
