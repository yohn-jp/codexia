import { randomBytes, randomUUID } from 'node:crypto';
import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { getCurrentAdapter } from '@better-auth/core/context';
import { oauthProviderAuthServerMetadata } from '@better-auth/oauth-provider';
import { CHANGE_OPERATION_EFFECTS, type ProjectDelegations, projectDelegationsSchema } from '@codexia/contracts';
import { createRuntimePostgresPool } from '@codexia/persistence-postgres';
import { betterAuth } from 'better-auth';
import { fromNodeHeaders } from 'better-auth/node';
import type { CredentialRevocation } from './auth-credentials.js';
import { CODEXIA_AUTH_SCHEMA } from './auth-schema.js';
import { codexiaAuthMethodsPlugin, setupProvisioningSessionPlugin } from './better-auth/auth-plugins.js';
import { assertBetterAuthClientRegistrations } from './better-auth/client-registry.js';
import {
  type BetterAuthBootstrapRegistration,
  type BetterAuthRuntimeConfig,
  resolveRuntimeConfiguration,
} from './better-auth/configuration.js';
import { revokeSessionCredentials } from './better-auth/grants.js';
import { createLockedAuthHandler, withOAuthGrantMutationLock } from './better-auth/mutation-lock.js';
import { createOAuthProviderPlugin } from './better-auth/oauth-provider.js';
import {
  issuePasskeyBootstrapGrant,
  issuePasskeyOwnerRecoveryGrant,
  type PasskeyOwnerRecoveryGrant,
} from './better-auth/owner-recovery.js';
import { createPasskeyManagementGuard, createPasskeyPlugin } from './better-auth/passkey.js';
import { resolveAuthRuntimeMode } from './better-auth/runtime-policy.js';
import { createSessionOperations } from './better-auth/session.js';
import {
  isMcpClientPermitted,
  listMcpClientGrants,
  mcpClientManagement,
  readMcpClientDelegations,
  readMcpClientRevision,
} from './mcp-clients.js';
import { createMcpEventAccess } from './mcp-events.js';
import { hasPermission, mayCoauthor, permittedProjectIds } from './member-access.js';
import { findMemberMcpGrant, isActiveMember, memberManagement } from './members.js';
import {
  activeOwnerOidcRecord,
  createOwnerSsoPlugin,
  OWNER_OIDC_PROVIDER_KEY,
  type OwnerOidcOptions,
  ownerOidcManagement,
  parseOidcAllowedOrigins,
  readOwnerOidc,
} from './owner-oidc.js';
import { createOwnerOidcHandler } from './owner-oidc-handler.js';
import { ownerSecurity } from './owner-security.js';

export {
  assertBetterAuthClientRegistrations,
  type BetterAuthClientRegistry,
} from './better-auth/client-registry.js';
export type { BetterAuthRuntimeConfig } from './better-auth/configuration.js';

export const CODEXIA_IOS_REDIRECT_URI = 'jp.yohn.codexia:/oauth2redirect';

/** Composition root: validates the configuration, selects the runtime mode once, and wires the maintained plugins. */
export function createBetterAuthRuntime(config: BetterAuthRuntimeConfig, bootstrap?: BetterAuthBootstrapRegistration) {
  const { publicOrigin, passkeyRpId, issuer, audience, mcpResource, clientSecretStorageKey } = resolveRuntimeConfiguration(config);
  const mode = resolveAuthRuntimeMode(config, bootstrap);
  const normalOwnerId = mode.kind === 'normal-owner' ? mode.ownerId : undefined;
  const credentialRevocationListeners = new Set<(revocation: CredentialRevocation) => void>();
  const publishCredentialRevocation = (revocation: CredentialRevocation): void => {
    for (const listener of credentialRevocationListeners) {
      try {
        listener(revocation);
      } catch {
        // Stream cleanup must not make a completed authentication database mutation fail.
      }
    }
  };
  const pool = createRuntimePostgresPool({
    connectionString: config.databaseUrl,
    options: `-c search_path=${CODEXIA_AUTH_SCHEMA}${config.readOnlyDatabase ? ' -c default_transaction_read_only=on' : ''}`,
  });
  const allowedOrigins = parseOidcAllowedOrigins(config.oidcAllowedOrigins ?? [], config.allowInsecureLoopbackForTests);
  const redirectURI = new URL(`/api/auth/sso/callback/${OWNER_OIDC_PROVIDER_KEY}`, publicOrigin).toString();
  let authReference: unknown;
  const reservedClientIds = [...config.ownerClientIds, config.oauthIntrospectionClientId];
  const ownerOidc: OwnerOidcOptions = {
    publicOrigin: publicOrigin.origin,
    redirectURI,
    ownerId: normalOwnerId,
    allowedOrigins,
    allowInsecureLoopbackForTests: config.allowInsecureLoopbackForTests === true,
    digestKey: config.authSecret,
    api: () => (authReference as { api: ReturnType<OwnerOidcOptions['api']> }).api,
    ...(config.memberAccess
      ? {
          memberAccess: config.memberAccess,
          onMemberDenied: async ({ issuer, accountId }) => {
            // Only identity values reach the audit; never a token, code or claim set.
            await pool.query(
              `INSERT INTO codexia_auth.member_audit (id, actor_id, user_id, operation, detail, created_at)
               VALUES ($1, 'anonymous', NULL, 'member.sign-in.denied', $2, now())`,
              [randomUUID(), JSON.stringify({ issuer, subject: accountId })],
            );
          },
        }
      : {}),
  };
  // Cloudflare Tunnel sets this header at the production ingress; an unresolved client IP uses a shared per-path rate limit bucket.
  const ipAddress = { ipAddressHeaders: ['cf-connecting-ip'] };
  const auth = betterAuth({
    database: pool,
    baseURL: issuer,
    // Discovery and token requests may reach the approved providers only; no other request trusts them.
    trustedOrigins: async request =>
      !request || /\/(codexia\/owner-security\/oidc|sso|sign-in\/sso)(\/|$)/u.test(new URL(request.url).pathname) ? allowedOrigins : [],
    secret: config.authSecret,
    disabledPaths: ['/oauth2/get-consent', '/oauth2/get-consents', '/oauth2/update-consent', '/oauth2/delete-consent'],
    account: { accountLinking: { enabled: false } },
    // A serving runtime mints Better Auth sessions for the configured owner only.
    ...(normalOwnerId
      ? {
          databaseHooks: {
            session: {
              create: {
                before: async (session, hookContext) =>
                  session.userId === normalOwnerId ||
                  (config.memberAccess &&
                    hookContext &&
                    (await isActiveMember(await getCurrentAdapter(hookContext.context.adapter), config.memberAccess, session.userId)))
                    ? { data: session }
                    : false,
              },
              delete: {
                before: async (session, hookContext) => {
                  // Recovery already revokes the owner's grants before deleting sessions outside an endpoint.
                  if (!hookContext) return;
                  await revokeSessionCredentials(await getCurrentAdapter(hookContext.context.adapter), session.id);
                },
                after: async session => publishCredentialRevocation({ kind: 'session', sessionId: session.id }),
              },
            },
          },
        }
      : {}),
    ...(mode.kind === 'setup-only'
      ? {
          logger: { disabled: true },
          advanced: { ipAddress, cookiePrefix: 'codexia-setup', defaultCookieAttributes: { sameSite: 'strict' } },
          session: { expiresIn: 10 * 60, disableSessionRefresh: true },
        }
      : {
          advanced: {
            ipAddress,
            useSecureCookies: false,
            defaultCookieAttributes: { secure: publicOrigin.protocol === 'https:' },
            cookies: {
              session_token: {
                name: publicOrigin.protocol === 'https:' ? '__Host-codexia.session_token' : 'codexia.session_token',
              },
            },
          },
          // Read-side Session admission must not delete an expired row outside the OAuth writer lock.
          session: { cookieCache: { enabled: false }, deferSessionRefresh: true },
        }),
    hooks: {
      before: createPasskeyManagementGuard(mode, config.ownerSubject),
    },
    plugins: [
      codexiaAuthMethodsPlugin(Boolean(bootstrap?.ownerSetup || config.installOwnerSetupSchema), database =>
        activeOwnerOidcRecord(database, allowedOrigins),
      ),
      ownerOidcManagement(ownerOidc),
      mcpClientManagement({
        publicOrigin: publicOrigin.origin,
        issuer,
        ownerId: normalOwnerId,
        reservedClientIds,
        ...(config.existingProjectIds ? { existingProjectIds: config.existingProjectIds } : {}),
        onRevoked: grantId => publishCredentialRevocation({ kind: 'oauth-grant', oauthGrantId: grantId }),
      }),
      memberManagement({
        publicOrigin: publicOrigin.origin,
        issuer,
        ownerId: normalOwnerId,
        digestKey: config.authSecret,
        access: config.memberAccess,
        ...(config.existingProjectIds ? { existingProjectIds: config.existingProjectIds } : {}),
        activeProvider: async adapter => {
          const { signInRef, active } = await readOwnerOidc(adapter, allowedOrigins);
          return signInRef && active ? { providerId: signInRef, issuer: active.issuer } : undefined;
        },
        onRevoked: publishCredentialRevocation,
        api: () => (authReference as { api: ReturnType<OwnerOidcOptions['api']> }).api,
      }),
      createOwnerSsoPlugin(ownerOidc),
      setupProvisioningSessionPlugin(() => bootstrap?.setupProvisioningOwner?.()),
      ...(normalOwnerId
        ? [
            ownerSecurity({
              origin: publicOrigin.origin,
              ownerId: normalOwnerId,
              members: config.memberAccess,
              oauthClientIds: async database => [
                ...config.ownerClientIds,
                ...(await listMcpClientGrants(database)).map(grant => grant.clientId),
              ],
              managedOidcStatus: async database => (await readOwnerOidc(database, allowedOrigins)).status,
            }),
          ]
        : []),
      createPasskeyPlugin({ mode, config, bootstrap, pool, rpId: passkeyRpId, origin: publicOrigin.origin }),
      createOAuthProviderPlugin({
        audience,
        mcpResource,
        clientSecretStorageKey,
        introspectionClientSecret: config.oauthIntrospectionClientSecret,
        bootstrap,
      }),
      ...(normalOwnerId
        ? [
            cimd({
              fetchClientMetadataResource:
                (config.allowInsecureLoopbackForTests && config.fetchMetadataForTests) || fetchClientMetadataResource,
              metadataProfile: 'mcp-2026-07-28',
              isMetadataDocumentUrlAllowed: async (clientId, context): Promise<boolean> =>
                context !== undefined && isMcpClientPermitted(context.context.adapter, clientId),
              originBoundFields: ['redirect_uris', 'post_logout_redirect_uris'],
            }),
          ]
        : []),
    ],
  });
  authReference = auth;
  const sessions = createSessionOperations(auth, {
    ownerSubject: config.ownerSubject,
    origin: publicOrigin.origin,
    authSecret: config.authSecret,
    audience,
    mcpResource,
    isMcpClientPermitted,
    isActiveMember: userId => activeMember(userId),
    hasMcpDelegation: async (userId, clientId) => (await findMemberMcpGrant((await auth.$context).adapter, userId, clientId)) !== null,
  });
  async function activeMember(userId: string): Promise<boolean> {
    return config.memberAccess ? isActiveMember((await auth.$context).adapter, config.memberAccess, userId) : false;
  }
  /** The member's delegation, bounded by its current assignment; undefined when it may not use this client. */
  async function memberDelegation(userId: string, clientId: string) {
    const adapter = (await auth.$context).adapter;
    if (!config.memberAccess || !(await isActiveMember(adapter, config.memberAccess, userId))) return undefined;
    if ((await readMcpClientDelegations(adapter, clientId, mcpResource)) === undefined) return undefined;
    const grant = await findMemberMcpGrant(adapter, userId, clientId);
    if (!grant) return undefined;
    const access = await config.memberAccess.read(userId);
    if (!access) return undefined;
    const readable = new Set(permittedProjectIds(access));
    const delegations = Object.fromEntries(
      Object.entries(projectDelegationsSchema.parse(grant.delegations))
        .filter(([id]) => readable.has(id))
        .map(([id, value]) => [
          id,
          {
            compute: value.compute,
            effects: Object.fromEntries(
              CHANGE_OPERATION_EFFECTS.map(effect => [
                effect,
                !hasPermission(access, id, 'propose')
                  ? 'deny'
                  : value.effects[effect] === 'apply' &&
                      (!mayCoauthor(access, id) || (effect === 'project-settings' && !hasPermission(access, id, 'manage')))
                    ? 'propose'
                    : value.effects[effect],
              ]),
            ) as typeof value.effects,
          },
        ]),
    ) as ProjectDelegations;
    return { grant, access, delegations };
  }
  return {
    auth,
    pool,
    async createPasskeyBootstrapGrant(): Promise<string> {
      if (!config.passkeyBootstrap) throw new Error('Passkey first-owner enrollment is not configured');
      return issuePasskeyBootstrapGrant(await auth.$context, pool);
    },
    async createPasskeyOwnerRecoveryGrant(): Promise<PasskeyOwnerRecoveryGrant> {
      const ownerId = config.ownerSubject;
      if (!ownerId || config.passkeyBootstrap) throw new Error('Recovery requires the configured existing owner');
      return issuePasskeyOwnerRecoveryGrant(await auth.$context, pool, ownerId);
    },
    async assertRegisteredClients(
      ownerSubject = config.ownerSubject ?? '',
      expectedRedirectUris?: Readonly<Record<string, readonly string[]>>,
    ): Promise<void> {
      const context = await auth.$context;
      await assertBetterAuthClientRegistrations(
        {
          audience,
          mcpResource,
          ownerSubject,
          ownerClientIds: config.ownerClientIds,
          introspectionClientId: config.oauthIntrospectionClientId,
          expectedRedirectUris,
        },
        {
          async getOwner(ownerSubject) {
            return context.adapter.findOne({ model: 'user', where: [{ field: 'id', value: ownerSubject }] });
          },
          async getClient(clientId) {
            return context.adapter.findOne({ model: 'oauthClient', where: [{ field: 'clientId', value: clientId }] });
          },
          async getClientResources(clientId) {
            return context.adapter.findMany({ model: 'oauthClientResource', where: [{ field: 'clientId', value: clientId }] });
          },
        },
      );
    },
    async verifyIntrospectionCredentials(): Promise<void> {
      const result = await auth.api.oauth2Introspect({
        body: {
          token: randomBytes(32).toString('base64url'),
          client_id: config.oauthIntrospectionClientId,
          client_secret: config.oauthIntrospectionClientSecret,
        },
      });
      if (result.active !== false) throw new Error('Unable to verify Better Auth introspection credentials');
    },
    issuer,
    audience,
    mcpResource,
    toHeaders: fromNodeHeaders,
    handler: createOwnerOidcHandler(
      issuer,
      async () => activeOwnerOidcRecord((await auth.$context).adapter, allowedOrigins),
      createLockedAuthHandler(auth, issuer, mode.kind === 'normal-owner', {
        introspectAccessToken: async token =>
          auth.api.oauth2Introspect({
            body: {
              token,
              token_type_hint: 'access_token',
              client_id: config.oauthIntrospectionClientId,
              client_secret: config.oauthIntrospectionClientSecret,
            },
          }),
        onCredentialRevocation: publishCredentialRevocation,
      }),
    ),
    subscribeCredentialRevocations(listener: (revocation: CredentialRevocation) => void): () => void {
      credentialRevocationListeners.add(listener);
      return () => credentialRevocationListeners.delete(listener);
    },
    authorizationServerMetadata: oauthProviderAuthServerMetadata(auth),
    ...sessions,
    isOwnerClient(clientId: string): boolean {
      return config.ownerClientIds.includes(clientId);
    },
    /** The stored assignment read on every MCP request; a read failure is the caller's to report. */
    async mcpClientDelegations(clientId: string, userId?: string): Promise<ProjectDelegations | undefined> {
      if (userId !== undefined && userId !== config.ownerSubject) return (await memberDelegation(userId, clientId))?.delegations;
      return readMcpClientDelegations((await auth.$context).adapter, clientId, mcpResource);
    },
    isActiveMember: activeMember,
    async withCoauthorGrant<T>(
      clientId: string,
      projectId: string,
      action: (revision: number | undefined) => Promise<T>,
      userId?: string,
    ): Promise<T> {
      return withOAuthGrantMutationLock(issuer, async () => {
        const adapter = (await auth.$context).adapter;
        const delegations =
          userId === undefined || userId === config.ownerSubject
            ? await readMcpClientDelegations(adapter, clientId, mcpResource)
            : (await memberDelegation(userId, clientId))?.delegations;
        return action(delegations?.[projectId] ? await readMcpClientRevision(adapter) : undefined);
      });
    },
    mcpEventAccess(ownerSubject: string) {
      return createMcpEventAccess({
        context: () => auth.$context,
        secretKey: clientSecretStorageKey,
        audience: mcpResource,
        ownerSubject,
        memberProjectIds: async (userId, clientId) => {
          const delegations = (await memberDelegation(userId, clientId))?.delegations;
          return delegations ? Object.keys(delegations) : undefined;
        },
      });
    },
    async introspectAccessToken(token: string) {
      return auth.api.oauth2Introspect({
        body: {
          token,
          token_type_hint: 'access_token',
          client_id: config.oauthIntrospectionClientId,
          client_secret: config.oauthIntrospectionClientSecret,
        },
      });
    },
  };
}
