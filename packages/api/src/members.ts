import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { GenericEndpointContext } from '@better-auth/core';
import { CHANGE_OPERATION_EFFECTS, type ProjectDelegations, projectDelegationsSchema, sameDelegations } from '@codexia/contracts';
import { APIError, createAuthEndpoint, getAuthoritativeSessionFromCtx } from 'better-auth/api';
import { z } from 'zod';
import { type CredentialRevocation, oauthGrantId } from './auth-credentials.js';
import { revokeClientCredentials } from './better-auth/grants.js';
import { withMemberMutationLock, withSessionWithdrawalLock } from './better-auth/mutation-lock.js';
import { advanceMcpClientRevision, listMcpClientGrants } from './mcp-clients.js';
import { hasPermission, MEMBER_PERMISSIONS, type MemberAccessStore, mayCoauthor, permittedProjectIds } from './member-access.js';
import { reject, requireOwner } from './owner-security.js';

// Additional users (docs/architecture/OWNER-OIDC-MANAGEMENT-CONTRACT.sdoc). Better Auth owns identities, sessions and
// tokens; this module owns invitations and suspension, and the application database owns what a user may do.

const MEMBER_MODEL = 'member';
const INVITATION_MODEL = 'memberInvitation';
export const MEMBER_MCP_GRANT_MODEL = 'memberMcpGrant';
const AUDIT_MODEL = 'memberAudit';
export const MEMBERS_PATH = '/codexia/owner-security/members';
export const MEMBER_MCP_PATH = '/codexia/member/mcp-clients';
export const INVITATION_START_PATH = '/codexia/invitation/start';
const DEFAULT_INVITATION_HOURS = 72;

type Adapter = GenericEndpointContext['context']['adapter'];
type Reader = Pick<Adapter, 'findOne' | 'findMany'>;
type Writer = Parameters<Parameters<Adapter['transaction']>[0]>[0];

export interface MemberRecord {
  readonly id: string;
  readonly issuer: string;
  readonly subject: string;
  readonly createdAt: Date;
}

interface InvitationRecord {
  readonly id: string;
  readonly digest: string;
  readonly issuer: string;
  readonly email?: string | null;
  readonly subject?: string | null;
  readonly expiresAt: Date;
  readonly createdAt: Date;
  readonly consumedAt?: Date | null;
  readonly revokedAt?: Date | null;
  readonly userId?: string | null;
  readonly linkState?: string | null;
}

export interface MemberMcpGrant {
  readonly id: string;
  readonly userId: string;
  readonly clientId: string;
  readonly delegations: ProjectDelegations;
}

export function memberMcpGrantId(userId: string, clientId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([userId, clientId]))
    .digest('base64url');
}

export async function findMember(adapter: unknown, userId: string): Promise<MemberRecord | null> {
  return (adapter as Reader).findOne<MemberRecord>({ model: MEMBER_MODEL, where: [{ field: 'id', value: userId }] });
}

/**
 * The identity is in the authentication database; whether it is suspended is read from the application database, the
 * only place that records it. A read failure throws, so it never admits.
 */
export async function isActiveMember(adapter: unknown, access: MemberAccessStore, userId: string): Promise<boolean> {
  return (await findMember(adapter, userId)) !== null && (await access.read(userId))?.active !== false;
}

export async function findMemberMcpGrant(adapter: unknown, userId: string, clientId: string): Promise<MemberMcpGrant | null> {
  return (adapter as Reader).findOne<MemberMcpGrant>({
    model: MEMBER_MCP_GRANT_MODEL,
    where: [{ field: 'id', value: memberMcpGrantId(userId, clientId) }],
  });
}

async function audit(writer: Pick<Adapter, 'create'>, actorId: string, userId: string | null, operation: string, detail: object = {}) {
  await writer.create({
    model: AUDIT_MODEL,
    data: { actorId, userId, operation, detail: JSON.stringify(detail), createdAt: new Date() },
  });
}

function verifiedEmail(claims: Record<string, unknown>): string | undefined {
  const { email, email_verified: verified } = claims;
  return typeof email === 'string' && verified === true ? email.trim().toLowerCase() : undefined;
}

export interface MemberSignInInput {
  readonly providerId: string;
  readonly accountKey: { readonly issuer: string; readonly accountId: string };
  readonly providerUser: { readonly email: string; readonly name?: string };
  readonly providerClaims: Record<string, unknown>;
}

export interface MemberSignInContext {
  readonly digestKey: string;
  /** Holds the only record of suspension. */
  readonly access: MemberAccessStore;
  /** Never admitted through this path. */
  readonly ownerId: string;
  /** Callback state of the running transaction; an invitation is bound to it when the sign-in starts. */
  readonly callbackState: string | undefined;
  /** The user already bound to this provider record and subject. */
  readonly linkedUserId: string | undefined;
}

export function stateDigest(digestKey: string, state: string): string {
  return createHmac('sha256', digestKey)
    .update(JSON.stringify(['invitation-state', state]))
    .digest('base64url');
}

/**
 * The only path that admits a non-owner identity. Runs inside the SSO account transaction, so user creation, member
 * record, invitation consumption and account link commit or roll back together. Returns the user to link.
 */
export async function resolveMemberUser(
  transaction: unknown,
  input: MemberSignInInput,
  context: MemberSignInContext,
): Promise<string | undefined> {
  const database = transaction as Writer;
  const { issuer, accountId: subject } = input.accountKey;
  if (context.linkedUserId === context.ownerId) return undefined;
  if (context.linkedUserId) {
    const member = await findMember(database, context.linkedUserId);
    if (member?.issuer !== issuer || member.subject !== subject) return undefined;
    return (await context.access.read(member.id))?.active !== false ? member.id : undefined;
  }
  // The same verified identity after a provider client rotation. A suspended identity is never re-admitted.
  const existing = await database.findOne<MemberRecord>({
    model: MEMBER_MODEL,
    where: [
      { field: 'issuer', value: issuer },
      { field: 'subject', value: subject },
    ],
  });
  if (existing) return (await context.access.read(existing.id))?.active !== false ? existing.id : undefined;
  if (!context.callbackState) return undefined;
  const invitation = await database.findOne<InvitationRecord>({
    model: INVITATION_MODEL,
    where: [{ field: 'linkState', value: stateDigest(context.digestKey, context.callbackState) }],
  });
  if (
    !invitation ||
    invitation.consumedAt ||
    invitation.revokedAt ||
    invitation.expiresAt.getTime() <= Date.now() ||
    invitation.issuer !== issuer
  )
    return undefined;
  if (invitation.subject ? invitation.subject !== subject : verifiedEmail(input.providerClaims) !== invitation.email) return undefined;
  const email = input.providerUser.email.toLowerCase();
  const taken = await database.findOne<{ id: string }>({ model: 'user', where: [{ field: 'email', value: email }] });
  const now = new Date();
  // Email is display data only. An address held by another identity never joins the two.
  const user = await database.create<Record<string, unknown>, { id: string }>({
    model: 'user',
    data: {
      name: input.providerUser.name || email,
      email: taken ? `${randomUUID()}@member.invalid` : email,
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
    },
  });
  await database.create({
    model: MEMBER_MODEL,
    data: { id: user.id, issuer, subject, createdAt: now },
    forceAllowId: true,
  });
  const consumed = await database.updateMany({
    model: INVITATION_MODEL,
    where: [
      { field: 'id', value: invitation.id },
      { field: 'linkState', value: invitation.linkState ?? '' },
    ],
    update: { consumedAt: now, userId: user.id, linkState: null },
  });
  // A concurrent consumer changed the row; throwing rolls the whole account transaction back.
  if (consumed !== 1) throw new Error('Invitation was consumed concurrently');
  await audit(database, user.id, user.id, 'member.join', { invitationId: invitation.id, issuer });
  return user.id;
}

/** Ends every credential of one user. Suspension also removes consent so nothing can be silently refreshed. */
async function revokeUserCredentials(transaction: Writer, userId: string): Promise<void> {
  await revokeClientCredentials(transaction, undefined, userId);
  await transaction.deleteMany({ model: 'oauthConsent', where: [{ field: 'userId', value: userId }] });
  await transaction.deleteMany({ model: 'session', where: [{ field: 'userId', value: userId }] });
}

export interface MemberManagementOptions {
  readonly publicOrigin: string;
  readonly issuer: string;
  /** Absent outside the normal owner runtime; the plugin then only contributes its schema. */
  readonly ownerId: string | undefined;
  readonly digestKey: string;
  readonly access: MemberAccessStore | undefined;
  readonly existingProjectIds?: (ids: readonly string[]) => Promise<readonly string[]>;
  readonly activeProvider: (adapter: unknown) => Promise<{ providerId: string; issuer: string } | undefined>;
  readonly onRevoked: (revocation: CredentialRevocation) => void;
  readonly api: () => {
    signInSSO(input: {
      body: Record<string, unknown>;
      headers: Headers;
      returnHeaders: true;
    }): Promise<{ headers: Headers; response: { url: string } }>;
  };
}

const projectGrants = z
  .array(
    z.strictObject({
      projectId: z.string().uuid(),
      permissions: z.array(z.enum(MEMBER_PERMISSIONS)).min(1).max(MEMBER_PERMISSIONS.length),
    }),
  )
  .max(500);

function managementEndpoints(options: MemberManagementOptions & { ownerId: string; access: MemberAccessStore }) {
  const { access, ownerId } = options;
  const policy = { origin: options.publicOrigin, ownerId };
  const write = (ctx: GenericEndpointContext) => requireOwner(ctx, policy, { write: true, fresh: true });
  const userId = z.string().min(1).max(255);

  async function summarize(adapter: Adapter) {
    const [members, invitations, assignments] = await Promise.all([
      adapter.findMany<MemberRecord>({ model: MEMBER_MODEL, limit: 1000 }),
      adapter.findMany<InvitationRecord>({ model: INVITATION_MODEL, limit: 1000 }),
      access.list(),
    ]);
    const users = members.length
      ? await adapter.findMany<{ id: string; name: string; email: string }>({
          model: 'user',
          where: [{ field: 'id', operator: 'in', value: members.map(member => member.id) }],
          limit: 1000,
        })
      : [];
    const byUser = new Map(users.map(user => [user.id, user]));
    const byAccess = new Map(assignments.map(entry => [entry.userId, entry]));
    return {
      members: members.map(member => {
        const held = byAccess.get(member.id);
        return {
          userId: member.id,
          name: byUser.get(member.id)?.name ?? '',
          email: byUser.get(member.id)?.email ?? '',
          issuer: member.issuer,
          subject: member.subject,
          active: held?.active ?? true,
          createProjects: held?.createProjects ?? false,
          projects: [...(held?.projects ?? [])].map(([projectId, permissions]) => ({ projectId, permissions: [...permissions] })),
        };
      }),
      invitations: invitations
        .filter(invitation => !invitation.consumedAt && !invitation.revokedAt && invitation.expiresAt.getTime() > Date.now())
        .map(({ id, issuer, email, subject, expiresAt }) => ({
          invitationId: id,
          issuer,
          email: email ?? null,
          subject: subject ?? null,
          expiresAt,
        })),
    };
  }

  async function requireMember(adapter: Adapter, id: string): Promise<MemberRecord> {
    const member = await findMember(adapter, id);
    if (!member) reject('NOT_FOUND', 'MEMBER_NOT_FOUND');
    return member;
  }

  return {
    membersGet: createAuthEndpoint(MEMBERS_PATH, { method: 'GET', requireHeaders: true }, async ctx => {
      await requireOwner(ctx, policy);
      return ctx.json(await summarize(ctx.context.adapter));
    }),

    memberInvite: createAuthEndpoint(
      `${MEMBERS_PATH}/invite`,
      {
        method: 'POST',
        requireHeaders: true,
        body: z.strictObject({
          email: z.string().email().max(320).optional(),
          subject: z.string().min(1).max(255).optional(),
          expiresInHours: z.number().int().min(1).max(720).optional(),
        }),
      },
      async ctx => {
        await write(ctx);
        const { body } = ctx;
        if (Boolean(body.email) === Boolean(body.subject)) reject('BAD_REQUEST', 'MEMBER_INVITATION_TARGET_REQUIRED');
        const adapter = ctx.context.adapter;
        const provider = await options.activeProvider(adapter);
        if (!provider) reject('CONFLICT', 'MEMBER_INVITATION_PROVIDER_REQUIRED');
        if (body.subject) {
          const known = await adapter.findOne<MemberRecord>({
            model: MEMBER_MODEL,
            where: [
              { field: 'issuer', value: provider.issuer },
              { field: 'subject', value: body.subject },
            ],
          });
          if (known) reject('CONFLICT', 'MEMBER_ALREADY_EXISTS');
        }
        const token = randomBytes(32).toString('base64url');
        const invitationId = randomUUID();
        const expiresAt = new Date(Date.now() + (body.expiresInHours ?? DEFAULT_INVITATION_HOURS) * 3_600_000);
        await adapter.transaction(async transaction => {
          await transaction.create({
            model: INVITATION_MODEL,
            data: {
              id: invitationId,
              digest: createHash('sha256').update(token).digest('hex'),
              issuer: provider.issuer,
              email: body.email?.toLowerCase() ?? null,
              subject: body.subject ?? null,
              expiresAt,
              createdAt: new Date(),
            },
            forceAllowId: true,
          });
          await audit(transaction, ownerId, null, 'invitation.create', { invitationId, issuer: provider.issuer });
        });
        // The fragment never reaches a server log. The token is shown once and stored only as a digest.
        const url = new URL('/oauth/login', options.publicOrigin);
        url.hash = `invitation=${token}`;
        return ctx.json({ invitationId, url: url.toString(), expiresAt });
      },
    ),

    memberInvitationRevoke: createAuthEndpoint(
      `${MEMBERS_PATH}/invitation-revoke`,
      { method: 'POST', requireHeaders: true, body: z.strictObject({ invitationId: z.string().min(1).max(64) }) },
      async ctx => {
        await write(ctx);
        const { invitationId } = ctx.body;
        await ctx.context.adapter.transaction(async transaction => {
          const changed = await transaction.updateMany({
            model: INVITATION_MODEL,
            where: [{ field: 'id', value: invitationId }],
            update: { revokedAt: new Date(), linkState: null },
          });
          if (!changed) reject('NOT_FOUND', 'MEMBER_INVITATION_NOT_FOUND');
          await audit(transaction, ownerId, null, 'invitation.revoke', { invitationId });
        });
        return ctx.json(await summarize(ctx.context.adapter));
      },
    ),

    memberAccessSet: createAuthEndpoint(
      `${MEMBERS_PATH}/access`,
      {
        method: 'POST',
        requireHeaders: true,
        body: z.strictObject({ userId, createProjects: z.boolean(), projects: projectGrants }),
      },
      async ctx => {
        await write(ctx);
        const { body } = ctx;
        const adapter = ctx.context.adapter;
        await requireMember(adapter, body.userId);
        const grants = body.projects.map(({ projectId, permissions }) => ({
          projectId,
          permissions: MEMBER_PERMISSIONS.filter(permission => permissions.includes(permission)),
        }));
        const ids = grants.map(grant => grant.projectId);
        if (new Set(ids).size !== ids.length || grants.some(grant => !grant.permissions.includes('read')))
          reject('BAD_REQUEST', 'MEMBER_ACCESS_INVALID');
        if (!options.existingProjectIds) throw new APIError('SERVICE_UNAVAILABLE', { code: 'MEMBER_PROJECTS_UNAVAILABLE' });
        const existing = new Set(await options.existingProjectIds(ids));
        if (ids.some(id => !existing.has(id))) reject('BAD_REQUEST', 'MEMBER_ACCESS_INVALID');
        await withMemberMutationLock(body.userId, () =>
          withSessionWithdrawalLock(options.issuer, async () => {
            // Withdraw the earlier MCP credentials before changing the business assignment; a partial failure never
            // expands an existing token. Do not sign out the user's human sessions.
            await adapter.transaction(async transaction => {
              const clients = await transaction.findMany<MemberMcpGrant>({
                model: MEMBER_MCP_GRANT_MODEL,
                where: [{ field: 'userId', value: body.userId }],
                limit: 1000,
              });
              if (clients.length) await advanceMcpClientRevision(transaction);
              for (const { clientId } of clients) {
                await transaction.deleteMany({
                  model: 'oauthConsent',
                  where: [
                    { field: 'userId', value: body.userId },
                    { field: 'clientId', value: clientId },
                  ],
                });
                await revokeClientCredentials(transaction, clientId, body.userId);
              }
            });
            await access.assign(body.userId, body.createProjects, grants);
            await audit(adapter, ownerId, body.userId, 'member.access', { createProjects: body.createProjects, projects: grants });
          }),
        );
        // Long-running streams and calls admitted under the earlier assignment stop now.
        options.onRevoked({ kind: 'member', memberUserId: body.userId });
        return ctx.json(await summarize(adapter));
      },
    ),

    memberStatusSet: createAuthEndpoint(
      `${MEMBERS_PATH}/status`,
      { method: 'POST', requireHeaders: true, body: z.strictObject({ userId, active: z.boolean() }) },
      async ctx => {
        await write(ctx);
        const { body } = ctx;
        const adapter = ctx.context.adapter;
        await requireMember(adapter, body.userId);
        // Order keeps every partial failure denying: the application database denies before and allows after. The denial
        // and the stream cut come before the locks, so neither a long request nor a slow provider postpones them.
        if (!body.active) {
          await access.setActive(body.userId, false);
          options.onRevoked({ kind: 'member', memberUserId: body.userId });
        }
        const apply = async () => {
          if (!body.active) await access.setActive(body.userId, false);
          // Both directions withdraw every credential first, so an interrupted suspension revives nothing on enable.
          await adapter.transaction(async transaction => {
            await revokeUserCredentials(transaction, body.userId);
            await audit(transaction, ownerId, body.userId, body.active ? 'member.enable' : 'member.suspend');
          });
          if (body.active) await access.setActive(body.userId, true);
        };
        await withMemberMutationLock(body.userId, () => withSessionWithdrawalLock(options.issuer, apply));
        options.onRevoked({ kind: 'member', memberUserId: body.userId });
        return ctx.json(await summarize(adapter));
      },
    ),

    memberSessionsRevoke: createAuthEndpoint(
      `${MEMBERS_PATH}/revoke-sessions`,
      { method: 'POST', requireHeaders: true, body: z.strictObject({ userId }) },
      async ctx => {
        await write(ctx);
        const { body } = ctx;
        const adapter = ctx.context.adapter;
        await requireMember(adapter, body.userId);
        // Streams and running calls end at once; the sessions themselves go after a change already under way.
        options.onRevoked({ kind: 'member', memberUserId: body.userId });
        await withMemberMutationLock(body.userId, () =>
          withSessionWithdrawalLock(options.issuer, () =>
            adapter.transaction(async transaction => {
              await revokeUserCredentials(transaction, body.userId);
              await audit(transaction, ownerId, body.userId, 'member.revoke-sessions');
            }),
          ),
        );
        options.onRevoked({ kind: 'member', memberUserId: body.userId });
        return ctx.json(await summarize(adapter));
      },
    ),
  };
}

/** A member manages only its own delegation, and only to clients the owner has already registered. */
function memberMcpEndpoints(options: MemberManagementOptions & { access: MemberAccessStore }) {
  const { access } = options;

  async function requireActiveMember(ctx: GenericEndpointContext, write: boolean) {
    const origin = ctx.headers?.get('origin');
    const fetchSite = ctx.headers?.get('sec-fetch-site');
    ctx.setHeader('cache-control', 'no-store');
    if (
      (write && origin !== options.publicOrigin) ||
      (origin && origin !== options.publicOrigin) ||
      (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') ||
      ctx.headers?.has('authorization')
    )
      reject('FORBIDDEN', 'MEMBER_ORIGIN_DENIED');
    const result = await getAuthoritativeSessionFromCtx(ctx);
    if (!result) reject('UNAUTHORIZED', 'MEMBER_SESSION_REQUIRED');
    if (!(await isActiveMember(ctx.context.adapter, access, result.user.id))) reject('FORBIDDEN', 'MEMBER_REQUIRED');
    return result.user.id;
  }

  async function summarize(adapter: Adapter, userId: string) {
    const [registered, own] = await Promise.all([
      listMcpClientGrants(adapter),
      adapter.findMany<MemberMcpGrant>({ model: MEMBER_MCP_GRANT_MODEL, where: [{ field: 'userId', value: userId }], limit: 1000 }),
    ]);
    return {
      availableClientIds: registered.map(grant => grant.clientId),
      clients: own.map(({ clientId, delegations }) => ({ clientId, delegations })),
    };
  }

  const revoked = (userId: string, clientId: string) =>
    options.onRevoked({ kind: 'oauth-grant', oauthGrantId: oauthGrantId(options.issuer, userId, clientId) });
  const clientId = z.string().min(1).max(2048);

  async function removeDelegation(transaction: Writer, userId: string, client: string) {
    await transaction.deleteMany({
      model: MEMBER_MCP_GRANT_MODEL,
      where: [{ field: 'id', value: memberMcpGrantId(userId, client) }],
    });
    await transaction.deleteMany({
      model: 'oauthConsent',
      where: [
        { field: 'clientId', value: client },
        { field: 'userId', value: userId },
      ],
    });
    await revokeClientCredentials(transaction, client, userId);
  }

  return {
    memberMcpGet: createAuthEndpoint(MEMBER_MCP_PATH, { method: 'GET', requireHeaders: true }, async ctx => {
      const userId = await requireActiveMember(ctx, false);
      return ctx.json(await summarize(ctx.context.adapter, userId));
    }),

    memberMcpSet: createAuthEndpoint(
      `${MEMBER_MCP_PATH}/set`,
      {
        method: 'POST',
        requireHeaders: true,
        body: z.strictObject({ clientId, delegations: projectDelegationsSchema }),
      },
      async ctx => {
        const userId = await requireActiveMember(ctx, true);
        const { body } = ctx;
        const adapter = ctx.context.adapter;
        if (!(await listMcpClientGrants(adapter)).some(grant => grant.clientId === body.clientId))
          reject('NOT_FOUND', 'MCP_CLIENT_NOT_FOUND');
        const held = await access.read(userId);
        const readable = new Set(held ? permittedProjectIds(held) : []);
        if (
          !held ||
          Object.entries(body.delegations).some(
            ([id, delegation]) =>
              !readable.has(id) ||
              CHANGE_OPERATION_EFFECTS.some(effect => {
                const mode = delegation.effects[effect];
                return (
                  mode !== 'deny' &&
                  (!hasPermission(held, id, 'propose') ||
                    (mode === 'apply' && (!mayCoauthor(held, id) || (effect === 'project-settings' && !hasPermission(held, id, 'manage')))))
                );
              }),
          )
        )
          reject('BAD_REQUEST', 'MCP_CLIENT_PROJECTS_INVALID');
        const previous = await findMemberMcpGrant(adapter, userId, body.clientId);
        if (previous && sameDelegations(previous.delegations, body.delegations)) return ctx.json(await summarize(adapter, userId));
        await adapter.transaction(async transaction => {
          // Any change of the delegation ends the earlier consent, so no issued token keeps the earlier mode.
          await advanceMcpClientRevision(transaction);
          await removeDelegation(transaction, userId, body.clientId);
          await transaction.create({
            model: MEMBER_MCP_GRANT_MODEL,
            data: {
              id: memberMcpGrantId(userId, body.clientId),
              userId,
              clientId: body.clientId,
              delegations: body.delegations,
            },
            forceAllowId: true,
          });
          await audit(transaction, userId, userId, 'mcp.set', { clientId: body.clientId, delegations: body.delegations });
        });
        revoked(userId, body.clientId);
        return ctx.json(await summarize(adapter, userId));
      },
    ),

    memberMcpRemove: createAuthEndpoint(
      `${MEMBER_MCP_PATH}/remove`,
      { method: 'POST', requireHeaders: true, body: z.strictObject({ clientId }) },
      async ctx => {
        const userId = await requireActiveMember(ctx, true);
        const adapter = ctx.context.adapter;
        await adapter.transaction(async transaction => {
          await advanceMcpClientRevision(transaction);
          await removeDelegation(transaction, userId, ctx.body.clientId);
          await audit(transaction, userId, userId, 'mcp.remove', { clientId: ctx.body.clientId });
        });
        revoked(userId, ctx.body.clientId);
        return ctx.json(await summarize(adapter, userId));
      },
    ),
  };
}

function invitationStartEndpoint(options: MemberManagementOptions) {
  return createAuthEndpoint(
    INVITATION_START_PATH,
    { method: 'POST', requireHeaders: true, body: z.strictObject({ token: z.string().min(1).max(128) }) },
    async ctx => {
      ctx.setHeader('cache-control', 'no-store');
      if (ctx.headers?.get('origin') !== options.publicOrigin) reject('FORBIDDEN', 'MEMBER_ORIGIN_DENIED');
      const adapter = ctx.context.adapter;
      const invitation = await adapter.findOne<InvitationRecord>({
        model: INVITATION_MODEL,
        where: [{ field: 'digest', value: createHash('sha256').update(ctx.body.token).digest('hex') }],
      });
      const provider = await options.activeProvider(adapter);
      if (
        !invitation ||
        invitation.consumedAt ||
        invitation.revokedAt ||
        invitation.expiresAt.getTime() <= Date.now() ||
        provider?.issuer !== invitation.issuer
      )
        reject('NOT_FOUND', 'MEMBER_INVITATION_UNAVAILABLE');
      const home = new URL('/', options.publicOrigin).toString();
      const started = await options.api().signInSSO({
        headers: ctx.headers as Headers,
        body: { providerId: provider.providerId, callbackURL: home, errorCallbackURL: new URL('/oauth/login', home).toString() },
        returnHeaders: true,
      });
      const state = new URL(started.response.url).searchParams.get('state');
      if (!state) reject('CONFLICT', 'OWNER_OIDC_STATE_MISSING');
      await adapter.updateMany({
        model: INVITATION_MODEL,
        where: [{ field: 'id', value: invitation.id }],
        update: { linkState: stateDigest(options.digestKey, state) },
      });
      const headers = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' });
      for (const cookie of started.headers.getSetCookie()) headers.append('set-cookie', cookie);
      return new Response(JSON.stringify({ url: started.response.url }), { headers });
    },
  );
}

/** Schema of additional users and, in the normal owner runtime, their invitation and management operations. */
export function memberManagement(options: MemberManagementOptions) {
  const { ownerId, access } = options;
  const string = (fieldName?: string, required = true) => ({ type: 'string' as const, required, ...(fieldName ? { fieldName } : {}) });
  const date = (fieldName: string, required = true) => ({ type: 'date' as const, required, fieldName });
  return {
    id: 'codexia-members',
    schema: {
      [MEMBER_MODEL]: {
        modelName: 'member',
        fields: {
          issuer: string(),
          subject: string(),
          createdAt: date('created_at'),
        },
      },
      [INVITATION_MODEL]: {
        modelName: 'member_invitation',
        fields: {
          digest: { ...string(), unique: true },
          issuer: string(),
          email: string(undefined, false),
          subject: string(undefined, false),
          expiresAt: date('expires_at'),
          createdAt: date('created_at'),
          consumedAt: date('consumed_at', false),
          revokedAt: date('revoked_at', false),
          userId: string('user_id', false),
          linkState: string('link_state', false),
        },
      },
      [MEMBER_MCP_GRANT_MODEL]: {
        modelName: 'member_mcp_grant',
        fields: {
          userId: string('user_id'),
          clientId: string('client_id'),
          delegations: { type: 'json', required: true },
        },
      },
      [AUDIT_MODEL]: {
        modelName: 'member_audit',
        fields: {
          actorId: string('actor_id'),
          userId: string('user_id', false),
          operation: string(),
          detail: string(),
          createdAt: date('created_at'),
        },
      },
    } as const,
    ...(ownerId && access
      ? {
          rateLimit: [{ pathMatcher: (path: string) => path === INVITATION_START_PATH, window: 60, max: 10 }],
          endpoints: {
            ...managementEndpoints({ ...options, ownerId, access }),
            ...memberMcpEndpoints({ ...options, access }),
            invitationStart: invitationStartEndpoint(options),
          },
        }
      : { endpoints: {} }),
  };
}
