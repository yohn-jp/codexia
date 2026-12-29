import { createHmac, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { getCurrentAuthContext } from '@better-auth/core/context';
import { isPublicRoutableHost } from '@better-auth/core/utils/host';
import { getAuthStateVerificationIdentifier } from '@better-auth/core/utils/state';
import { sso } from '@better-auth/sso';
import { createAuthEndpoint, createAuthMiddleware, getAuthoritativeSessionFromCtx } from 'better-auth/api';
import { z } from 'zod';
import type { MemberAccessStore } from './member-access.js';
import { resolveMemberUser } from './members.js';
import { reject, requireOwner } from './owner-security.js';

// Owner-managed upstream OIDC (docs/architecture/OWNER-OIDC-MANAGEMENT-CONTRACT.sdoc).
// Better Auth SSO owns discovery, the code flow, token verification and the account; Codexia owns the selection.

export const OWNER_OIDC_PROVIDER_KEY = 'codexia-owner-oidc';
const PATH = '/codexia/owner-security/oidc';
const STATE_MODEL = 'ownerOidcState';
const STATE_ID = 'owner-oidc';
const OPERATION_MODEL = 'ownerOidcOperation';
const LINK_LIFETIME_MS = 5 * 60 * 1000;

interface OidcState {
  readonly id: string;
  readonly revision: number;
  readonly activeRef?: string | null;
  readonly disabled: boolean;
  readonly candidateRef?: string | null;
  readonly verifiedRef?: string | null;
  readonly lastCheckedAt?: Date | null;
  readonly linkRef?: string | null;
  readonly linkState?: string | null;
  readonly linkSessionId?: string | null;
  readonly linkExpiresAt?: Date | null;
  readonly operationId?: string | null;
}

interface ProviderRecord {
  readonly providerId: string;
  readonly issuer: string;
  readonly oidcConfig: string | null;
}

/** The part of the Better Auth database adapter this module uses. */
interface Database {
  findOne<T>(input: { model: string; where: { field: string; value: string | number }[] }): Promise<T | null>;
  create(input: { model: string; data: Record<string, unknown>; forceAllowId?: boolean }): Promise<unknown>;
  count(input: { model: string; where: { field: string; value: string }[] }): Promise<number>;
  updateMany(input: {
    model: string;
    where: { field: string; value: string | number }[];
    update: Record<string, unknown>;
  }): Promise<number>;
  deleteMany(input: { model: string; where: { field: string; value: string }[] }): Promise<number>;
  transaction<T>(callback: (database: Database) => Promise<T>): Promise<T>;
}

export interface OwnerOidcOptions {
  /** Present when additional users are admitted; holds their suspension. */
  readonly memberAccess?: MemberAccessStore | undefined;
  /** Records a refused sign-in outside the account transaction, which may be rolled back. */
  readonly onMemberDenied?: (identity: { readonly issuer: string; readonly accountId: string }) => Promise<void>;
  readonly publicOrigin: string;
  readonly redirectURI: string;
  /** Absent outside the normal owner runtime; the plugin then only contributes its schema. */
  readonly ownerId: string | undefined;
  readonly allowedOrigins: readonly string[];
  readonly allowInsecureLoopbackForTests: boolean;
  readonly digestKey: string;
  /** Late-bound official endpoints of the runtime that owns this plugin. */
  readonly api: () => {
    registerSSOProvider(input: { body: Record<string, unknown>; headers: Headers }): Promise<unknown>;
    signInSSO(input: {
      body: Record<string, unknown>;
      headers: Headers;
      returnHeaders: true;
    }): Promise<{ headers: Headers; response: { url: string } }>;
  };
}

/** Exact HTTPS origins the operator approves for owner-registered identity providers. */
export function parseOidcAllowedOrigins(values: readonly string[], allowInsecureLoopbackForTests = false): string[] {
  return [
    ...new Set(
      values.map(value => {
        const url = new URL(value);
        const testLoopback =
          allowInsecureLoopbackForTests && process.env.NODE_ENV === 'test' && ['127.0.0.1', 'localhost'].includes(url.hostname);
        if ((url.protocol !== 'https:' && !testLoopback) || url.origin !== value.replace(/\/$/u, '')) {
          throw new Error('CODEXIA_OIDC_ALLOWED_ORIGINS must list HTTPS origins without path, query, fragment, or credentials');
        }
        return url.origin;
      }),
    ),
  ];
}

async function readState(database: Database): Promise<OidcState> {
  return (
    (await database.findOne<OidcState>({ model: STATE_MODEL, where: [{ field: 'id', value: STATE_ID }] })) ?? {
      id: STATE_ID,
      revision: 0,
      disabled: false,
    }
  );
}

/** The record awaiting owner verification: a staged candidate, else a disabled selection being re-enabled. */
function verificationTarget(state: OidcState): string | undefined {
  return state.candidateRef ?? (state.disabled ? (state.activeRef ?? undefined) : undefined);
}

async function findRecord(database: Database, ref: string | null | undefined): Promise<ProviderRecord | null> {
  if (!ref) return null;
  return database.findOne<ProviderRecord>({ model: 'ssoProvider', where: [{ field: 'providerId', value: ref }] });
}

/** Every URL the server or the browser is sent to for one record. */
function destinations(record: ProviderRecord): string[] {
  const config = JSON.parse(record.oidcConfig ?? '{}') as Record<string, unknown>;
  const endpoints = ['discoveryEndpoint', 'authorizationEndpoint', 'tokenEndpoint', 'jwksEndpoint', 'userInfoEndpoint'];
  return [record.issuer, ...endpoints.map(key => config[key]).filter(value => typeof value === 'string')];
}

/** Whether every destination is still inside the operator's current allow list. */
function approved(record: ProviderRecord, allowedOrigins: readonly string[]): boolean {
  return destinations(record).every(url => allowedOrigins.includes(URL.parse(url)?.origin ?? ''));
}

/** The runtime egress restriction. The operator allow list never exempts a private destination. */
async function routable(url: string, allowInsecureLoopbackForTests: boolean): Promise<boolean> {
  const host = new URL(url).hostname.replace(/^\[|\]$/gu, '');
  if (allowInsecureLoopbackForTests && process.env.NODE_ENV === 'test' && ['127.0.0.1', 'localhost'].includes(host)) return true;
  if (!isPublicRoutableHost(host)) return false;
  if (isIP(host)) return true;
  const addresses = await lookup(host, { all: true }).catch(() => []);
  return addresses.length > 0 && addresses.every(({ address }) => isPublicRoutableHost(address));
}

async function reachable(record: ProviderRecord, options: OwnerOidcOptions): Promise<boolean> {
  if (!approved(record, options.allowedOrigins)) return false;
  const results = await Promise.all(destinations(record).map(url => routable(url, options.allowInsecureLoopbackForTests)));
  return results.every(Boolean);
}

export type OwnerOidcStatus = 'unavailable' | 'unconfigured' | 'staged' | 'verified' | 'active' | 'disabled';

/** The one reading of the managed selection, shared by management, identity and sign-in availability. */
export async function readOwnerOidc(adapter: unknown, allowedOrigins: readonly string[]) {
  const database = adapter as Database;
  const state = await readState(database);
  const active = await findRecord(database, state.activeRef);
  const candidate = await findRecord(database, state.candidateRef);
  const usable = (record: ProviderRecord | null) => record !== null && approved(record, allowedOrigins);
  let status: OwnerOidcStatus = 'unavailable';
  if (allowedOrigins.length > 0) {
    if (usable(candidate)) status = state.verifiedRef === state.candidateRef ? 'verified' : 'staged';
    else if (usable(active)) status = state.disabled ? 'disabled' : 'active';
    else if (!active && !candidate) status = 'unconfigured';
  }
  const signInRef = !state.disabled && usable(active) ? (state.activeRef ?? undefined) : undefined;
  return { state, active, candidate, status, signInRef };
}

/** The record ordinary sign-in may use. */
export async function activeOwnerOidcRecord(adapter: unknown, allowedOrigins: readonly string[]): Promise<string | undefined> {
  return (await readOwnerOidc(adapter, allowedOrigins)).signInRef;
}

async function removeRecord(database: Database, ref: string): Promise<void> {
  await database.deleteMany({ model: 'account', where: [{ field: 'providerId', value: ref }] });
  await database.deleteMany({ model: 'ssoProvider', where: [{ field: 'providerId', value: ref }] });
}

/** Compare-and-swap on the management revision. The first write creates the single state row. */
async function writeState(database: Database, current: OidcState, update: Record<string, unknown>): Promise<void> {
  if (current.revision === 0) {
    try {
      await database.create({
        model: STATE_MODEL,
        data: { id: STATE_ID, disabled: false, ...update, revision: 1 },
        forceAllowId: true,
      });
    } catch {
      reject('PRECONDITION_FAILED', 'OWNER_OIDC_REVISION_CHANGED');
    }
    return;
  }
  const changed = await database.updateMany({
    model: STATE_MODEL,
    where: [
      { field: 'id', value: STATE_ID },
      { field: 'revision', value: current.revision },
    ],
    update: { ...update, revision: current.revision + 1 },
  });
  if (changed !== 1) reject('PRECONDITION_FAILED', 'OWNER_OIDC_REVISION_CHANGED');
}

async function summarize(database: Database, options: OwnerOidcOptions) {
  const { state, active, candidate, status } = await readOwnerOidc(database, options.allowedOrigins);
  const describe = (record: ProviderRecord | null) => {
    if (!record) return null;
    const config = JSON.parse(record.oidcConfig ?? '{}') as { clientId?: string };
    const displayName = new URL(record.issuer).hostname;
    return { issuer: record.issuer, clientId: config.clientId ?? '', displayName, verified: state.verifiedRef === record.providerId };
  };
  return {
    status,
    revision: state.revision,
    allowedOrigins: [...options.allowedOrigins],
    callbackURL: options.redirectURI,
    active: describe(active),
    candidate: describe(candidate),
    disabled: state.disabled,
    lastCheckedAt: state.lastCheckedAt ?? null,
    operationId: state.operationId ?? null,
  };
}

const command = {
  operationId: z.string().uuid(),
  revision: z.number().int().min(0),
};

function managementEndpoints(options: OwnerOidcOptions & { ownerId: string }) {
  const policy = { origin: options.publicOrigin, ownerId: options.ownerId };
  const digest = (name: string, body: unknown) =>
    createHmac('sha256', options.digestKey)
      .update(JSON.stringify([name, body]))
      .digest('base64url');

  const mutation = <T extends z.ZodRawShape>(name: 'stage' | 'link' | 'activate' | 'disable' | 'remove', shape: T) =>
    ({
      path: `${PATH}/${name}` as const,
      config: { method: 'POST' as const, requireHeaders: true, body: z.strictObject({ ...command, ...shape }) },
    }) as const;

  /** Authorize, resolve an operation replay, and check the expected revision. */
  async function admit(ctx: Parameters<typeof requireOwner>[0], name: string) {
    const { session } = await requireOwner(ctx, policy, { write: true, fresh: true });
    const database = ctx.context.adapter as unknown as Database;
    const body = ctx.body as { operationId: string; revision: number };
    const state = await readState(database);
    const operationDigest = digest(name, body);
    const previous = await database.findOne<{ digest: string }>({
      model: OPERATION_MODEL,
      where: [{ field: 'id', value: body.operationId }],
    });
    const replay = previous !== null;
    if (previous && previous.digest !== operationDigest) reject('CONFLICT', 'OWNER_OIDC_OPERATION_REUSED');
    if (!replay && state.revision !== body.revision) reject('PRECONDITION_FAILED', 'OWNER_OIDC_REVISION_CHANGED');
    return { database, state, session, replay, receipt: { operationId: body.operationId, operationDigest } };
  }

  /** The state change, its operation identity and any record removal commit or roll back together. */
  async function commit(
    { database, state, receipt }: Awaited<ReturnType<typeof admit>>,
    update: Record<string, unknown>,
    obsoleteRef?: string | null,
  ) {
    await database.transaction(async transaction => {
      await writeState(transaction, state, { ...update, operationId: receipt.operationId });
      await transaction.create({
        model: OPERATION_MODEL,
        data: { id: receipt.operationId, digest: receipt.operationDigest, createdAt: new Date() },
        forceAllowId: true,
      });
      if (obsoleteRef) await removeRecord(transaction, obsoleteRef);
    });
  }

  const stage = mutation('stage', {
    issuer: z.string().url(),
    clientId: z.string().min(1).max(512),
    clientSecret: z.string().min(16).max(1024),
  });
  const link = mutation('link', {});
  const activate = mutation('activate', {});
  const disable = mutation('disable', {});
  const remove = mutation('remove', { target: z.enum(['candidate', 'active']) });

  return {
    ownerOidcGet: createAuthEndpoint(PATH, { method: 'GET', requireHeaders: true }, async ctx => {
      await requireOwner(ctx, policy);
      return ctx.json(await summarize(ctx.context.adapter as unknown as Database, options));
    }),

    ownerOidcStage: createAuthEndpoint(stage.path, stage.config, async ctx => {
      const admission = await admit(ctx, 'stage');
      const { database, state, replay } = admission;
      if (replay) return ctx.json(await summarize(database, options));
      const { issuer, clientId, clientSecret } = ctx.body;
      const allowed = (value: unknown) => typeof value === 'string' && options.allowedOrigins.includes(new URL(value).origin);
      if (!allowed(issuer) || !(await routable(issuer, options.allowInsecureLoopbackForTests))) {
        reject('BAD_REQUEST', 'OWNER_OIDC_ISSUER_NOT_ALLOWED');
      }
      const providerId = `${OWNER_OIDC_PROVIDER_KEY}-${randomBytes(12).toString('hex')}`;
      try {
        await options.api().registerSSOProvider({
          headers: ctx.headers as Headers,
          body: {
            providerId,
            issuer,
            domain: new URL(options.publicOrigin).hostname,
            oidcConfig: { clientId, clientSecret, pkce: true, scopes: ['openid', 'email', 'profile'] },
          },
        });
      } catch {
        reject('BAD_REQUEST', 'OWNER_OIDC_DISCOVERY_FAILED');
      }
      try {
        const record = await findRecord(database, providerId);
        if (record?.issuer !== issuer || !(await reachable(record, options))) {
          reject('BAD_REQUEST', 'OWNER_OIDC_ENDPOINT_NOT_ALLOWED');
        }
        await commit(
          admission,
          {
            candidateRef: providerId,
            verifiedRef: null,
            linkRef: null,
            linkState: null,
            lastCheckedAt: new Date(),
          },
          state.candidateRef,
        );
      } catch (error) {
        await removeRecord(database, providerId);
        throw error;
      }
      return ctx.json(await summarize(database, options));
    }),

    ownerOidcLink: createAuthEndpoint(link.path, link.config, async ctx => {
      const admission = await admit(ctx, 'link');
      const { state, session, replay } = admission;
      // A retried start must not open a second authentication transaction.
      if (replay) return ctx.json({ url: null });
      const target = verificationTarget(state);
      if (!target) reject('CONFLICT', 'OWNER_OIDC_NOTHING_TO_VERIFY');
      const returnTo = new URL('/console/identity', options.publicOrigin).toString();
      const started = await options.api().signInSSO({
        headers: ctx.headers as Headers,
        body: { providerId: target, callbackURL: returnTo, errorCallbackURL: returnTo },
        returnHeaders: true,
      });
      const callbackState = new URL(started.response.url).searchParams.get('state');
      if (!callbackState) reject('CONFLICT', 'OWNER_OIDC_STATE_MISSING');
      await commit(admission, {
        verifiedRef: null,
        linkRef: target,
        linkState: digest('state', callbackState),
        linkSessionId: session.id,
        linkExpiresAt: new Date(Date.now() + LINK_LIFETIME_MS),
      });
      // Carry the maintained state cookie to the browser that will receive the callback.
      const headers = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' });
      for (const cookie of started.headers.getSetCookie()) headers.append('set-cookie', cookie);
      return new Response(JSON.stringify({ url: started.response.url }), { headers });
    }),

    ownerOidcActivate: createAuthEndpoint(activate.path, activate.config, async ctx => {
      const admission = await admit(ctx, 'activate');
      const { database, state, replay } = admission;
      if (replay) return ctx.json(await summarize(database, options));
      const target = verificationTarget(state);
      if (!target || state.verifiedRef !== target) reject('CONFLICT', 'OWNER_OIDC_NOT_VERIFIED');
      // Approval may have been withdrawn since verification; an unusable record must not replace the current one.
      const record = await findRecord(database, target);
      if (!record || !(await reachable(record, options))) reject('FORBIDDEN', 'OWNER_OIDC_DESTINATION_NOT_ALLOWED');
      const replaced = state.activeRef === target ? null : state.activeRef;
      await commit(admission, { activeRef: target, disabled: false, candidateRef: null, verifiedRef: null }, replaced);
      return ctx.json(await summarize(database, options));
    }),

    ownerOidcDisable: createAuthEndpoint(disable.path, disable.config, async ctx => {
      const admission = await admit(ctx, 'disable');
      const { database, state, replay } = admission;
      if (replay) return ctx.json(await summarize(database, options));
      if (!state.activeRef || state.disabled) reject('CONFLICT', 'OWNER_OIDC_NOT_ACTIVE');
      await commit(admission, { disabled: true, verifiedRef: null, linkRef: null, linkState: null });
      return ctx.json(await summarize(database, options));
    }),

    ownerOidcRemove: createAuthEndpoint(remove.path, remove.config, async ctx => {
      const admission = await admit(ctx, 'remove');
      const { database, state, replay } = admission;
      if (replay) return ctx.json(await summarize(database, options));
      const { target } = ctx.body;
      const ref = target === 'candidate' ? state.candidateRef : state.activeRef;
      if (!ref) reject('NOT_FOUND', 'OWNER_OIDC_NOT_FOUND');
      if (target === 'active' && !state.disabled) reject('CONFLICT', 'OWNER_OIDC_DISABLE_FIRST');
      if ((await database.count({ model: 'passkey', where: [{ field: 'userId', value: options.ownerId }] })) < 1) {
        reject('CONFLICT', 'OWNER_OIDC_LAST_SIGN_IN_METHOD');
      }
      await commit(
        admission,
        {
          ...(target === 'candidate' ? { candidateRef: null } : { activeRef: null, disabled: false }),
          verifiedRef: null,
          linkRef: null,
          linkState: null,
        },
        ref,
      );
      return ctx.json(await summarize(database, options));
    }),
  };
}

/** The managed selection state and, in the normal owner runtime, its six management operations. */
export function ownerOidcManagement(options: OwnerOidcOptions) {
  return {
    id: 'codexia-owner-oidc-management',
    schema: {
      [STATE_MODEL]: {
        modelName: 'owner_oidc_state',
        fields: {
          revision: { type: 'number', required: true },
          activeRef: { type: 'string', required: false, fieldName: 'active_ref' },
          disabled: { type: 'boolean', required: true },
          candidateRef: { type: 'string', required: false, fieldName: 'candidate_ref' },
          verifiedRef: { type: 'string', required: false, fieldName: 'verified_ref' },
          lastCheckedAt: { type: 'date', required: false, fieldName: 'last_checked_at' },
          linkRef: { type: 'string', required: false, fieldName: 'link_ref' },
          linkState: { type: 'string', required: false, fieldName: 'link_state' },
          linkSessionId: { type: 'string', required: false, fieldName: 'link_session_id' },
          linkExpiresAt: { type: 'date', required: false, fieldName: 'link_expires_at' },
          operationId: { type: 'string', required: false, fieldName: 'operation_id' },
        },
      },
      [OPERATION_MODEL]: {
        modelName: 'owner_oidc_operation',
        fields: {
          digest: { type: 'string', required: true },
          createdAt: { type: 'date', required: true, fieldName: 'created_at' },
        },
      },
    } as const,
    hooks: {
      before: [
        {
          // Sign-in, owner verification and the callback all re-check the operator's current limits.
          matcher: (context: { path?: string }) => context.path === '/sign-in/sso' || context.path === '/sso/callback',
          handler: createAuthMiddleware(async ctx => {
            let providerId: unknown = (ctx.body as { providerId?: unknown } | undefined)?.providerId;
            if (ctx.path === '/sso/callback') {
              const callbackState: unknown = ctx.query?.state;
              const stored =
                typeof callbackState === 'string'
                  ? await ctx.context.internalAdapter.findVerificationValue(getAuthStateVerificationIdentifier(callbackState))
                  : null;
              providerId = stored
                ? (JSON.parse(stored.value) as { serverContext?: { ssoProviderReference?: { providerId?: unknown } } }).serverContext
                    ?.ssoProviderReference?.providerId
                : undefined;
            }
            if (typeof providerId !== 'string') return;
            const record = await findRecord(ctx.context.adapter as unknown as Database, providerId);
            if (record && !(await reachable(record, options))) reject('FORBIDDEN', 'OWNER_OIDC_DESTINATION_NOT_ALLOWED');
          }),
        },
      ],
    },
    endpoints: options.ownerId ? managementEndpoints({ ...options, ownerId: options.ownerId }) : {},
  };
}

/** Better Auth SSO restricted to the owner, invited members and the Codexia-selected records. */
export function createOwnerSsoPlugin(options: OwnerOidcOptions) {
  return sso({
    redirectURI: options.redirectURI,
    disableImplicitSignUp: true,
    providersLimit: user => (user.id === options.ownerId ? 10 : 0),
    // Records change only through the management operations above.
    guardProviderMutation: () => {
      throw new Error('Owner OIDC records are managed by Codexia');
    },
    async resolveUser(input, { database: transaction }) {
      const denied = { action: 'reject', code: 'OWNER_OIDC_IDENTITY_DENIED' } as const;
      const ownerId = options.ownerId;
      if (!ownerId || input.protocol !== 'oidc') return denied;
      const database = transaction as unknown as Database;
      const state = await readState(database);
      const record = await findRecord(database, input.providerId);
      if (!record || input.accountKey.issuer !== record.issuer) return denied;
      const accept = { action: 'link', userId: ownerId, profile: 'preserve' } as const;
      const callbackContext = (await getCurrentAuthContext()) as unknown as Parameters<typeof getAuthoritativeSessionFromCtx>[0];
      const callbackState: unknown = callbackContext.query?.state;
      // Ordinary sign-in through the active record: the bound owner, an existing member, or an invited identity.
      if (input.providerId === state.activeRef && !state.disabled) {
        const linked = await database.findOne<{ userId: string }>({
          model: 'account',
          where: [
            { field: 'providerId', value: input.providerId },
            { field: 'accountId', value: input.accountKey.accountId },
          ],
        });
        if (linked?.userId === ownerId) return accept;
        const userId =
          options.memberAccess &&
          (await resolveMemberUser(database, input, {
            access: options.memberAccess,
            digestKey: options.digestKey,
            ownerId,
            callbackState: typeof callbackState === 'string' ? callbackState : undefined,
            linkedUserId: linked?.userId,
          }));
        if (userId) return { action: 'link', userId, profile: 'preserve' };
        await options.onMemberDenied?.(input.accountKey);
        return denied;
      }
      // Re-verifying a record must yield the identity already bound to it; a second subject is never added.
      const bound = await database.findOne<{ accountId: string }>({
        model: 'account',
        where: [
          { field: 'providerId', value: input.providerId },
          { field: 'userId', value: ownerId },
        ],
      });
      if (bound && bound.accountId !== input.accountKey.accountId) return denied;
      // Owner enrollment: the same owner session, candidate revision and Better Auth OIDC state, consumed once
      // in the transaction that links the account.
      const session = await getAuthoritativeSessionFromCtx(callbackContext);
      if (
        verificationTarget(state) !== input.providerId ||
        state.linkRef !== input.providerId ||
        typeof callbackState !== 'string' ||
        state.linkState !==
          createHmac('sha256', options.digestKey)
            .update(JSON.stringify(['state', callbackState]))
            .digest('base64url') ||
        !state.linkExpiresAt ||
        state.linkExpiresAt.getTime() <= Date.now() ||
        session?.user.id !== ownerId ||
        session.session.id !== state.linkSessionId
      ) {
        return denied;
      }
      const consumed = await database.updateMany({
        model: STATE_MODEL,
        where: [
          { field: 'id', value: STATE_ID },
          { field: 'revision', value: state.revision },
        ],
        update: {
          revision: state.revision + 1,
          verifiedRef: input.providerId,
          linkRef: null,
          linkState: null,
          linkSessionId: null,
          lastCheckedAt: new Date(),
        },
      });
      return consumed === 1 ? accept : denied;
    },
  });
}
