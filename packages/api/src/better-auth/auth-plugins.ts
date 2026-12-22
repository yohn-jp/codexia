import { createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { ownerSetupSchema } from '../owner-setup-store.js';

export function codexiaAuthMethodsPlugin(
  oidcConfigured: boolean,
  ownerSetupEnabled: boolean,
  managedOidcActive: (adapter: unknown) => Promise<unknown>,
) {
  return {
    id: 'codexia-auth-methods',
    schema: {
      ...(ownerSetupEnabled ? { ownerSetup: ownerSetupSchema } : {}),
      passkeyRecoveryAudit: {
        modelName: 'passkey_recovery_audit',
        fields: {
          ownerId: { type: 'string', required: true, fieldName: 'owner_id' },
          sessionsRevoked: { type: 'number', required: true, fieldName: 'sessions_revoked' },
          accessGrantsRevoked: { type: 'number', required: true, fieldName: 'access_grants_revoked' },
          refreshGrantsRevoked: { type: 'number', required: true, fieldName: 'refresh_grants_revoked' },
          recordedAt: { type: 'date', required: true, fieldName: 'recorded_at' },
          grantExpiresAt: { type: 'date', required: true, fieldName: 'grant_expires_at' },
        },
      },
    } as const,
    endpoints: {
      authMethods: createAuthEndpoint('/codexia/auth-methods', { method: 'GET' }, async ctx => {
        return ctx.json({
          passkey: true,
          upstreamOidc: oidcConfigured,
          managedOidc: Boolean(await managedOidcActive(ctx.context.adapter)),
        });
      }),
    },
  };
}

export function setupProvisioningSessionPlugin(provisioningOwner: () => string | undefined) {
  return {
    id: 'codexia-setup-provisioning',
    endpoints: {
      setupProvisioningSession: createAuthEndpoint(
        '/codexia/setup-internal-session',
        {
          method: 'POST',
          metadata: { SERVER_ONLY: true },
        },
        async ctx => {
          const ownerId = provisioningOwner();
          const user = ownerId && (await ctx.context.internalAdapter.findUserById(ownerId));
          if (!user) throw new Error('No enrolled setup owner is approved for client provisioning');
          const session = await ctx.context.internalAdapter.createSession(user.id);
          if (!session) throw new Error('Could not start the setup provisioning session');
          await setSessionCookie(ctx, { user, session });
          return ctx.json({ token: session.token });
        },
      ),
    },
  };
}
