// Disposable lifecycle fixture: seeds the already enrolled owner and its reviewed OAuth clients.
// Production owners are enrolled only through browser setup. The issued session stands in for their sign-in.
import { AsyncLocalStorage } from 'node:async_hooks';

const dist = '/app/node_modules/@codexia/api/dist/';
const { migrateBetterAuth, readBetterAuthMigrationConfig } = await import(`${dist}migrate-auth.js`);
const { createBetterAuthRuntime } = await import(`${dist}better-auth.js`);
const { provisionSetupOAuthClients } = await import(`${dist}setup-oauth-clients.js`);

const identity = { email: 'codexia-fixture-owner@example.test', name: 'Codexia Fixture Owner' };
const config = readBetterAuthMigrationConfig(true);
const ownerId = config.ownerSubject;
const [iosClientId] = config.ownerClientIds;
// The canonical Better Auth migration creates the user/account/session schema before any owner row exists.
const recoveryFixture = process.argv.includes('--enrolled-owner');
await migrateBetterAuth({ ...config, ...(recoveryFixture ? { installOwnerSetupSchema: true } : {}) });
const registrationId = new AsyncLocalStorage();
const provisioningOwner = new AsyncLocalStorage();
const runtime = createBetterAuthRuntime(config, {
  setupProvisioningOwner: () => provisioningOwner.getStore(),
  nextClientId() {
    const id = registrationId.getStore();
    if (!id) throw new Error('Client registration must select an approved client');
    return id;
  },
});
try {
  const context = await runtime.auth.$context;
  if (!(await context.internalAdapter.findUserById(ownerId))) {
    await context.internalAdapter.createUser(
      { id: ownerId, name: identity.name, email: identity.email, emailVerified: true },
      { method: 'fixture' },
    );
  }
  if (recoveryFixture) {
    // The app restore fixture needs a real enrolled-owner schema and persisted Passkey.
    // The public key is a synthetic fixture value, not proof of a browser ceremony.
    await context.adapter.create({
      model: 'passkey',
      data: {
        userId: ownerId,
        credentialID: 'Zml4dHVyZS1yZXN0b3Jl',
        publicKey: 'Zml4dHVyZQ==',
        counter: 0,
        deviceType: 'singleDevice',
        backedUp: false,
        createdAt: new Date(),
      },
    });
    await runtime.pool.query(
      `INSERT INTO owner_setup
      (id, grant_id, grant_digest, issued_at, expires_at, consumed_at, owner_id)
      VALUES ('first-owner', 'fixture-restore-enrollment', repeat('a', 64), now() - interval '1 hour',
        now() + interval '1 hour', now(), $1)`,
      [ownerId],
    );
  }
  const session = await provisioningOwner.run(ownerId, () => runtime.auth.api.setupProvisioningSession({ returnHeaders: true }));
  const sessionCookie = session.headers
    .getSetCookie()
    .map(value => value.split(';')[0])
    .join('; ');
  try {
    await provisionSetupOAuthClients(
      runtime,
      registrationId,
      new Headers({ cookie: sessionCookie, origin: config.publicOrigin }),
      ownerId,
      { ios: iosClientId, introspection: config.oauthIntrospectionClientId },
      false,
    );
  } finally {
    // The enrolled-owner restore fixture keeps no session; the auth fixtures sign in with this one.
    if (recoveryFixture) await context.internalAdapter.deleteSession(session.response.token);
  }
  process.stdout.write(
    `${JSON.stringify({
      ownerSubject: ownerId,
      iosClientId,
      introspectionClientId: config.oauthIntrospectionClientId,
      ...(recoveryFixture ? {} : { sessionCookie }),
    })}\n`,
  );
} finally {
  await runtime.pool.end();
}
