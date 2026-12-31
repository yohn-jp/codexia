import { createHash } from 'node:crypto';
import type { GenericEndpointContext } from '@better-auth/core';
import { APIError, createAuthEndpoint, createAuthMiddleware, getAuthoritativeSessionFromCtx } from 'better-auth/api';
import { z } from 'zod';
import { revokeClientCredentials } from './better-auth/grants.js';
import { httpContract } from './http-contract.js';
import type { MemberAccessStore } from './member-access.js';
import { isActiveMember } from './member-access.js';
import type { OwnerOidcStatus } from './owner-oidc.js';

const OWNER_FRESH_AGE_MS = 5 * 60 * 1000;
const NO_STORE = { 'cache-control': 'no-store' };
const protectedPaths = new Set([
  '/list-sessions',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/passkey/list-user-passkeys',
  '/passkey/generate-register-options',
  '/passkey/verify-registration',
  '/passkey/update-passkey',
  '/passkey/delete-passkey',
]);
const freshPaths = new Set([
  '/revoke-other-sessions',
  '/passkey/generate-register-options',
  '/passkey/verify-registration',
  '/passkey/update-passkey',
  '/passkey/delete-passkey',
]);

interface OwnerSecurityPolicyOptions {
  readonly origin: string;
  readonly ownerId: string;
  /** Set when additional users are configured; only then may a non-owner session consent. */
  readonly members?: MemberAccessStore | undefined;
}

interface OwnerSecurityOptions extends OwnerSecurityPolicyOptions {
  /** Owner clients plus the currently permitted MCP clients. */
  readonly oauthClientIds: (database: unknown) => Promise<readonly string[]>;
  readonly managedOidcStatus: (database: unknown) => Promise<OwnerOidcStatus>;
}

interface OAuthClient {
  readonly clientId: string;
  readonly name?: string | null;
  readonly scopes?: string[] | null;
  readonly redirectUris: string[];
  readonly disabled?: boolean;
}

export interface OAuthConsent {
  readonly id: string;
  readonly clientId: string;
  readonly scopes: string[];
  readonly updatedAt: Date;
  readonly referenceId?: string | null;
  readonly resources?: string[] | null;
  readonly requestedUserInfoClaims?: string[] | null;
}

export function reject(
  status: 'BAD_REQUEST' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' | 'PRECONDITION_FAILED',
  code: string,
): never {
  throw new APIError(status, { code, message: code }, NO_STORE);
}

function ownerPasskeySessionId(sessionId: string): string {
  return `codexia:owner-passkey-session:v1:${sessionId}`;
}

/** Check the proof tied to the current authoritative session, irrespective of the transport. */
export async function hasOwnerPasskeySession(
  internalAdapter: Pick<GenericEndpointContext['context']['internalAdapter'], 'findVerificationValue'>,
  sessionId: string,
  userId: string,
): Promise<boolean> {
  const proof = await internalAdapter.findVerificationValue(ownerPasskeySessionId(sessionId));
  return Boolean(proof && proof.value === userId && proof.expiresAt.getTime() > Date.now());
}

/** The successful Passkey ceremony is tied to the new authoritative Session, not to the user's last login. */
export async function recordOwnerPasskeySession(
  internalAdapter: GenericEndpointContext['context']['internalAdapter'],
  session: { id: string; userId: string; createdAt: Date },
): Promise<void> {
  await internalAdapter.createVerificationValue({
    identifier: ownerPasskeySessionId(session.id),
    value: session.userId,
    expiresAt: new Date(session.createdAt.getTime() + OWNER_FRESH_AGE_MS),
  });
}

/** The single owner re-authentication window. A future-dated session is never fresh. */
export function isOwnerSessionFresh(createdAt: Date | string | number, now = Date.now()): boolean {
  const age = now - new Date(createdAt).getTime();
  return age >= 0 && age < OWNER_FRESH_AGE_MS;
}

// The OAuth Provider may write the same timestamp to multiple distinct consent revisions.
export function consentRevision(consent: OAuthConsent): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        consent.id,
        consent.clientId,
        consent.scopes,
        consent.updatedAt.toISOString(),
        consent.referenceId ?? null,
        consent.resources ?? null,
        consent.requestedUserInfoClaims ?? null,
      ]),
    )
    .digest('base64url');
}

export async function requireOwner(
  ctx: GenericEndpointContext,
  options: OwnerSecurityPolicyOptions,
  { write = false, fresh = false }: { write?: boolean; fresh?: boolean | 'passkey' } = {},
) {
  ctx.setHeader('cache-control', 'no-store');
  const origin = ctx.headers?.get('origin');
  const fetchSite = ctx.headers?.get('sec-fetch-site');
  if (
    (write && origin !== options.origin) ||
    (origin && origin !== options.origin) ||
    (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')
  ) {
    reject('FORBIDDEN', 'OWNER_SECURITY_ORIGIN_DENIED');
  }
  if (ctx.headers?.has('authorization')) reject('FORBIDDEN', 'OWNER_SECURITY_COOKIE_REQUIRED');
  if (!ctx.headers?.has('cookie')) reject('UNAUTHORIZED', 'OWNER_SECURITY_SESSION_REQUIRED');
  const result = await getAuthoritativeSessionFromCtx(ctx);
  if (!result) reject('UNAUTHORIZED', 'OWNER_SECURITY_SESSION_REQUIRED');
  if (result.user.id !== options.ownerId) reject('FORBIDDEN', 'OWNER_SECURITY_OWNER_REQUIRED');
  if (fresh && !isOwnerSessionFresh(result.session.createdAt)) reject('FORBIDDEN', 'OWNER_SECURITY_REAUTH_REQUIRED');
  if (fresh === 'passkey' && !(await hasOwnerPasskeySession(ctx.context.internalAdapter, result.session.id, result.user.id)))
    reject('FORBIDDEN', 'OWNER_SECURITY_REAUTH_REQUIRED');
  return result;
}

/** Attach these maintained-path guards only to the normal owner runtime. */
export function ownerSecurityPolicy(options: OwnerSecurityPolicyOptions) {
  return {
    id: 'codexia-owner-security',
    hooks: {
      before: [
        {
          // Consent is limited to the owner and active members; any other session never reaches the provider's grant.
          matcher: (ctx: { path?: string }) => ctx.path === '/oauth2/consent',
          handler: createAuthMiddleware(async ctx => {
            const result = await getAuthoritativeSessionFromCtx(ctx);
            if (!result) reject('UNAUTHORIZED', 'OWNER_SECURITY_SESSION_REQUIRED');
            if (
              result.user.id !== options.ownerId &&
              !(options.members && (await isActiveMember(ctx.context.adapter, options.members, result.user.id)))
            )
              reject('FORBIDDEN', 'OWNER_SECURITY_OWNER_REQUIRED');
          }),
        },
        {
          matcher: (ctx: { path?: string }) => Boolean(ctx.path && protectedPaths.has(ctx.path)),
          handler: createAuthMiddleware(async ctx => {
            const path = ctx.path;
            const { user, session } = await requireOwner(ctx, options, {
              write: ctx.method === 'POST',
              fresh: Boolean(path && freshPaths.has(path)),
            });
            if (path === '/revoke-sessions') reject('FORBIDDEN', 'OWNER_SECURITY_CURRENT_SESSION');
            if (path === '/revoke-session') {
              const token = ctx.body?.token;
              if (token === session.token) reject('FORBIDDEN', 'OWNER_SECURITY_CURRENT_SESSION');
              // Only another session needs a fresh owner; ending one's own session is sign-out, which never does.
              if (!isOwnerSessionFresh(session.createdAt)) reject('FORBIDDEN', 'OWNER_SECURITY_REAUTH_REQUIRED');
              const target = typeof token === 'string' && (await ctx.context.internalAdapter.findSession(token));
              if (!target || target.session.userId !== user.id) reject('NOT_FOUND', 'OWNER_SECURITY_SESSION_NOT_FOUND');
            }
            if (path === '/revoke-other-sessions') {
              // The Provider lists at most its adapter default page. Revoke every other active Session through
              // its existing deletion hooks while the normal auth writer lock is held; never delete the current one.
              const where = [
                { field: 'userId', value: user.id },
                { field: 'id', operator: 'ne' as const, value: session.id },
                { field: 'expiresAt', operator: 'gt' as const, value: new Date() },
              ];
              const adapter = ctx.context.adapter;
              let remaining = await adapter.count({ model: 'session', where });
              while (remaining > 0) {
                const rows = await adapter.findMany<{ token: string }>({ model: 'session', where, limit: 100 });
                // A failure must not release the writer lock while a sibling deletion is still running.
                for (const row of rows) await ctx.context.internalAdapter.deleteSession(row.token);
                const observed = await adapter.count({ model: 'session', where });
                if (observed >= remaining)
                  throw new APIError(
                    'INTERNAL_SERVER_ERROR',
                    { code: 'OWNER_SECURITY_SESSION_REVOCATION_UNCONFIRMED', message: 'Session revocation could not be confirmed' },
                    NO_STORE,
                  );
                remaining = observed;
              }
            }
            // Keep the surrounding runtime deletion lock while adding this policy.
            if (
              path === '/passkey/delete-passkey' &&
              (await ctx.context.adapter.count({
                model: 'passkey',
                where: [{ field: 'userId', value: user.id }],
              })) <= 1
            )
              reject('FORBIDDEN', 'OWNER_SECURITY_LAST_PASSKEY');
          }),
        },
      ],
    },
  };
}

/** Owner-only identity lookup and scoped OAuth consent withdrawal. */
export function ownerSecurity(options: OwnerSecurityOptions) {
  const consentAdmission = httpContract.routes.find(route => route.operationId === 'owner_security_revoke_consent_post')?.admission;
  if (consentAdmission?.kind !== 'auth' || consentAdmission.reauth !== 'fresh')
    throw new Error('Owner consent revocation admission is missing');
  return {
    ...ownerSecurityPolicy(options),
    endpoints: {
      ownerSecurityIdentity: createAuthEndpoint('/codexia/owner-security/identity', { method: 'GET', requireHeaders: true }, async ctx => {
        const { user } = await requireOwner(ctx, options);
        const adapter = ctx.context.adapter;
        const clientIds = new Set(await options.oauthClientIds(adapter));
        const clients =
          clientIds.size === 0
            ? []
            : await adapter.findMany<OAuthClient>({
                model: 'oauthClient',
                where: [{ field: 'clientId', operator: 'in', value: [...clientIds] }],
              });
        const consents = await adapter.findMany<OAuthConsent>({
          model: 'oauthConsent',
          where: [{ field: 'userId', value: user.id }],
        });
        const registered = new Set(clients.map(({ clientId }) => clientId));
        return ctx.json({
          provider: await options.managedOidcStatus(adapter),
          clients: clients.map(({ clientId, name, scopes, redirectUris, disabled }) => ({
            clientId,
            name: name ?? clientId,
            scopes: scopes ?? [],
            redirectUris,
            disabled: disabled === true,
          })),
          consents: consents
            .filter(({ clientId }) => registered.has(clientId))
            .map(consent => ({
              id: consent.id,
              clientId: consent.clientId,
              scopes: consent.scopes,
              updatedAt: consent.updatedAt,
              revision: consentRevision(consent),
            })),
        });
      }),
      ownerSecurityRevokeConsent: createAuthEndpoint(
        '/codexia/owner-security/revoke-consent',
        {
          method: 'POST',
          requireHeaders: true,
          body: z.strictObject({
            id: z.string().min(1),
            clientId: z.string().min(1),
            scopes: z.array(z.string().min(1)).min(1),
            revision: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
          }),
        },
        async ctx => {
          const { user } = await requireOwner(ctx, options, { write: true, fresh: consentAdmission.reauth === 'fresh' });
          const { id, clientId, scopes, revision } = ctx.body;
          const adapter = ctx.context.adapter;
          if (!(await options.oauthClientIds(adapter)).includes(clientId)) reject('NOT_FOUND', 'OWNER_SECURITY_CONSENT_NOT_FOUND');
          const where = [
            { field: 'id', value: id },
            { field: 'clientId', value: clientId },
            { field: 'userId', value: user.id },
          ];
          const consent = await adapter.findOne<OAuthConsent>({ model: 'oauthConsent', where });
          if (!consent) reject('NOT_FOUND', 'OWNER_SECURITY_CONSENT_NOT_FOUND');
          const selectedScopes = new Set(scopes);
          if (
            selectedScopes.size !== scopes.length ||
            consent.scopes.length !== scopes.length ||
            !consent.scopes.every(scope => selectedScopes.has(scope)) ||
            consentRevision(consent) !== revision
          ) {
            reject('CONFLICT', 'OWNER_SECURITY_CONSENT_CHANGED');
          }
          // Better Auth's PostgreSQL/Kysely schema stores string arrays in JSONB.
          // Its where-clause transformer does not serialize string[] values as its writer does.
          const storedArray = (value: string[] | null | undefined) =>
            value == null ? null : adapter.id === 'kysely' ? JSON.stringify(value) : value;
          const consentRevisionWhere = [
            ...where,
            { field: 'updatedAt', value: consent.updatedAt },
            { field: 'scopes', value: storedArray(consent.scopes) },
            { field: 'referenceId', value: consent.referenceId ?? null },
            { field: 'resources', value: storedArray(consent.resources) },
            { field: 'requestedUserInfoClaims', value: storedArray(consent.requestedUserInfoClaims) },
          ];
          await adapter.transaction(async transaction => {
            // Claim the exact selected revision before touching any token family.
            // PostgreSQL/Kysely rolls back the provider-owned writes if cleanup fails.
            const deleted = await transaction.deleteMany({ model: 'oauthConsent', where: consentRevisionWhere });
            if (deleted !== 1) reject('CONFLICT', 'OWNER_SECURITY_CONSENT_CHANGED');

            await revokeClientCredentials(transaction, clientId, user.id);
          });
          return ctx.json({ consentRemoved: true, grantRevoked: true });
        },
      ),
    },
  };
}
