import { createHmac, randomBytes } from 'node:crypto';
import { getCurrentAuthContext } from '@better-auth/core/context';
import { sso } from '@better-auth/sso';
import { createAuthEndpoint, getAuthoritativeSessionFromCtx } from 'better-auth/api';
import { z } from 'zod';
import { reject, requireOwner } from './owner-security.js';

// Owner-managed upstream OIDC (docs/architecture/OWNER-OIDC-MANAGEMENT-CONTRACT.sdoc).
// Better Auth SSO owns discovery, the code flow, token verification and the account; Codexia owns the selection.

export const OWNER_OIDC_PROVIDER_KEY = 'codexia-owner-oidc';
const PATH = '/codexia/owner-security/oidc';
const STATE_MODEL = 'ownerOidcState';
const STATE_ID = 'owner-oidc';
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
  readonly operationDigest?: string | null;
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
}

export interface OwnerOidcOptions {
  readonly publicOrigin: string;
  readonly redirectURI: string;
  /** Absent outside the normal owner runtime; the plugin then only contributes its schema. */
  readonly ownerId: string | undefined;
  readonly allowedOrigins: readonly string[];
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

/** The record ordinary sign-in may use. */
export async function activeOwnerOidcRecord(database: unknown): Promise<string | undefined> {
  const state = await readState(database as Database);
  return state.disabled ? undefined : (state.activeRef ?? undefined);
}

async function findRecord(database: Database, ref: string | null | undefined): Promise<ProviderRecord | null> {
  if (!ref) return null;
  return database.findOne<ProviderRecord>({ model: 'ssoProvider', where: [{ field: 'providerId', value: ref }] });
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
  const state = await readState(database);
  const describe = async (ref: string | null | undefined) => {
    const record = await findRecord(database, ref);
    if (!record) return null;
    const config = JSON.parse(record.oidcConfig ?? '{}') as { clientId?: string };
    const displayName = new URL(record.issuer).hostname;
    return { issuer: record.issuer, clientId: config.clientId ?? '', displayName, verified: state.verifiedRef === record.providerId };
  };
  const active = await describe(state.activeRef);
  const candidate = await describe(state.candidateRef);
  return {
    status:
      options.allowedOrigins.length === 0
        ? ('unavailable' as const)
        : candidate
          ? candidate.verified
            ? ('verified' as const)
            : ('staged' as const)
          : active
            ? state.disabled
              ? ('disabled' as const)
              : ('active' as const)
            : ('unconfigured' as const),
    revision: state.revision,
    allowedOrigins: [...options.allowedOrigins],
    callbackURL: options.redirectURI,
    active,
    candidate,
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
    const replay = state.operationId === body.operationId;
    if (replay && state.operationDigest !== operationDigest) reject('CONFLICT', 'OWNER_OIDC_OPERATION_REUSED');
    if (!replay && state.revision !== body.revision) reject('PRECONDITION_FAILED', 'OWNER_OIDC_REVISION_CHANGED');
    return { database, state, session, replay, receipt: { operationId: body.operationId, operationDigest } };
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
      const { database, state, replay, receipt } = await admit(ctx, 'stage');
      if (replay) return ctx.json(await summarize(database, options));
      const { issuer, clientId, clientSecret } = ctx.body;
      const allowed = (value: unknown) => typeof value === 'string' && options.allowedOrigins.includes(new URL(value).origin);
      if (!allowed(issuer)) reject('BAD_REQUEST', 'OWNER_OIDC_ISSUER_NOT_ALLOWED');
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
        const config = JSON.parse(record?.oidcConfig ?? '{}') as Record<string, unknown>;
        const endpoints = ['discoveryEndpoint', 'authorizationEndpoint', 'tokenEndpoint', 'jwksEndpoint'].map(key => config[key]);
        if (config.userInfoEndpoint) endpoints.push(config.userInfoEndpoint);
        if (record?.issuer !== issuer || !endpoints.every(allowed)) reject('BAD_REQUEST', 'OWNER_OIDC_ENDPOINT_NOT_ALLOWED');
        await writeState(database, state, {
          ...receipt,
          candidateRef: providerId,
          verifiedRef: null,
          linkRef: null,
          linkState: null,
          lastCheckedAt: new Date(),
        });
      } catch (error) {
        await removeRecord(database, providerId);
        throw error;
      }
      if (state.candidateRef) await removeRecord(database, state.candidateRef);
      return ctx.json(await summarize(database, options));
    }),

    ownerOidcLink: createAuthEndpoint(link.path, link.config, async ctx => {
      const { database, state, session, replay, receipt } = await admit(ctx, 'link');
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
      await writeState(database, state, {
        ...receipt,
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
      const { database, state, replay, receipt } = await admit(ctx, 'activate');
      if (replay) return ctx.json(await summarize(database, options));
      const target = verificationTarget(state);
      if (!target || state.verifiedRef !== target) reject('CONFLICT', 'OWNER_OIDC_NOT_VERIFIED');
      await writeState(database, state, { ...receipt, activeRef: target, disabled: false, candidateRef: null, verifiedRef: null });
      if (state.activeRef && state.activeRef !== target) await removeRecord(database, state.activeRef);
      return ctx.json(await summarize(database, options));
    }),

    ownerOidcDisable: createAuthEndpoint(disable.path, disable.config, async ctx => {
      const { database, state, replay, receipt } = await admit(ctx, 'disable');
      if (replay) return ctx.json(await summarize(database, options));
      if (!state.activeRef || state.disabled) reject('CONFLICT', 'OWNER_OIDC_NOT_ACTIVE');
      await writeState(database, state, { ...receipt, disabled: true, verifiedRef: null, linkRef: null, linkState: null });
      return ctx.json(await summarize(database, options));
    }),

    ownerOidcRemove: createAuthEndpoint(remove.path, remove.config, async ctx => {
      const { database, state, replay, receipt } = await admit(ctx, 'remove');
      if (replay) return ctx.json(await summarize(database, options));
      const { target } = ctx.body;
      const ref = target === 'candidate' ? state.candidateRef : state.activeRef;
      if (!ref) reject('NOT_FOUND', 'OWNER_OIDC_NOT_FOUND');
      if (target === 'active' && !state.disabled) reject('CONFLICT', 'OWNER_OIDC_DISABLE_FIRST');
      if ((await database.count({ model: 'passkey', where: [{ field: 'userId', value: options.ownerId }] })) < 1) {
        reject('CONFLICT', 'OWNER_OIDC_LAST_SIGN_IN_METHOD');
      }
      await writeState(database, state, {
        ...receipt,
        ...(target === 'candidate' ? { candidateRef: null } : { activeRef: null, disabled: false }),
        verifiedRef: null,
        linkRef: null,
        linkState: null,
      });
      await removeRecord(database, ref);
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
          operationDigest: { type: 'string', required: false, fieldName: 'operation_digest' },
        },
      },
    } as const,
    endpoints: options.ownerId ? managementEndpoints({ ...options, ownerId: options.ownerId }) : {},
  };
}

/** Better Auth SSO restricted to the single owner and to the Codexia-selected records. */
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
      if (input.providerId === state.activeRef && !state.disabled) {
        const linked = await database.findOne<{ userId: string; accountId: string }>({
          model: 'account',
          where: [
            { field: 'providerId', value: input.providerId },
            { field: 'accountId', value: input.accountKey.accountId },
          ],
        });
        return linked?.userId === ownerId ? accept : denied;
      }
      // Owner enrollment: the same owner session, candidate revision and Better Auth OIDC state, consumed once
      // in the transaction that links the account.
      const ctx = (await getCurrentAuthContext()) as unknown as Parameters<typeof getAuthoritativeSessionFromCtx>[0];
      const callbackState: unknown = ctx.query?.state;
      const session = await getAuthoritativeSessionFromCtx(ctx);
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
