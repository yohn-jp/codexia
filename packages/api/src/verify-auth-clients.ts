import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { authSchemaFingerprint, verifyAuthSchema } from './auth-schema.js';
import { CODEXIA_IOS_REDIRECT_URI, createBetterAuthRuntime } from './better-auth.js';
import { assertAuthMigrationDatabaseIdentity, readBetterAuthMigrationConfig } from './migrate-auth.js';
import { installedSetupOwner } from './owner-setup-store.js';

export async function verifyBetterAuthClientRegistrations(expectedAuthCatalogSha256?: string): Promise<void> {
  if (expectedAuthCatalogSha256 !== undefined && !/^sha256:[a-f0-9]{64}$/u.test(expectedAuthCatalogSha256)) {
    throw new Error('Invalid expected Auth catalog fingerprint');
  }
  const config = readBetterAuthMigrationConfig();
  const runtime = createBetterAuthRuntime({ ...config, readOnlyDatabase: true });
  try {
    await assertAuthMigrationDatabaseIdentity(runtime.pool);
    if (expectedAuthCatalogSha256 === undefined) {
      await verifyAuthSchema(runtime.pool);
    } else if ((await authSchemaFingerprint(runtime.pool)) !== expectedAuthCatalogSha256) {
      throw new Error('Auth catalog differs from the reviewed source observation');
    }
    await installedSetupOwner(runtime.pool, config.ownerSubject);
    const [iosClientId] = config.ownerClientIds;
    if (!iosClientId || config.ownerClientIds.length !== 1) {
      throw new Error('The reviewed iOS client is missing');
    }
    const redirects = {
      [iosClientId]: [CODEXIA_IOS_REDIRECT_URI],
      [config.oauthIntrospectionClientId]: [new URL('/oauth/introspection', runtime.audience).href],
    };
    await runtime.assertRegisteredClients(config.ownerSubject, redirects);
    // With a supplied source catalog this runs before the schema migration. The introspection endpoint refuses a catalog that
    // lacks the candidate's columns, so only the current schema can exercise it; the API verifies it again when it starts.
    if (expectedAuthCatalogSha256 === undefined) await runtime.verifyIntrospectionCredentials();
    process.stdout.write('Better Auth schema, public clients and introspection client verified.\n');
  } finally {
    await runtime.pool.end();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0) await verifyBetterAuthClientRegistrations();
  else if (args.length === 2 && args[0] === '--expected-auth-catalog-sha256' && args[1]) {
    // The protected deployment engine supplies the source catalog bound to its approved plan.
    await verifyBetterAuthClientRegistrations(args[1]);
  } else {
    throw new Error('Unexpected Auth verification arguments');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch(() => {
    process.stderr.write('Better Auth client verification failed; configuration and database details are redacted.\n');
    process.exitCode = 1;
  });
}
