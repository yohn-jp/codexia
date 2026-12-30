import { isCimdClientIdUrlCandidate, validateClientIdUrl } from '@better-auth/cimd';
import type { GenericEndpointContext } from '@better-auth/core';
import { type ProjectDelegations, projectDelegationsSchema, sameDelegations } from '@codexia/contracts';
import { APIError, createAuthEndpoint, createAuthMiddleware } from 'better-auth/api';
import { z } from 'zod';
import { oauthGrantId } from './auth-credentials.js';
import { isApprovedMcpClientRecord } from './better-auth/client-registry.js';
import { revokeClientCredentials } from './better-auth/grants.js';
import { reject, requireOwner } from './owner-security.js';

// Owner-managed MCP client permissions (docs/architecture/MCP-OAUTH.sdoc). These rows are the only authority.

export const MCP_CLIENTS_PATH = '/codexia/owner-security/mcp-clients';
const GRANT_MODEL = 'mcpClientGrant';
export const MEMBER_MCP_GRANT_MODEL = 'memberMcpGrant';
const STATE_MODEL = 'mcpClientState';
const AUDIT_MODEL = 'mcpClientAudit';
const STATE_ID = 'mcp-clients';

type Adapter = GenericEndpointContext['context']['adapter'];
type TransactionAdapter = Parameters<Parameters<Adapter['transaction']>[0]>[0];
type Reader = Pick<Adapter, 'findOne' | 'findMany'>;

interface GrantRecord {
  readonly id: string;
  readonly delegations: ProjectDelegations;
}

export interface McpClientOptions {
  readonly publicOrigin: string;
  readonly issuer: string;
  /** Absent outside the normal owner runtime; the plugin then only contributes its schema. */
  readonly ownerId: string | undefined;
  /** Client IDs that must never become MCP clients. */
  readonly reservedClientIds: readonly string[];
  /** The application database is not visible to Better Auth; absent means no project can be verified. */
  readonly existingProjectIds?: (ids: readonly string[]) => Promise<readonly string[]>;
  readonly onRevoked: (oauthGrantId: string) => void;
}

export async function listMcpClientGrants(adapter: unknown): Promise<{ clientId: string; delegations: ProjectDelegations }[]> {
  // The default adapter page is bounded; one owner's client list is read in full.
  const rows = await (adapter as Reader).findMany<GrantRecord>({ model: GRANT_MODEL, limit: 1000 });
  return rows.map(({ id, delegations }) => ({ clientId: id, delegations })).sort((a, b) => a.clientId.localeCompare(b.clientId));
}

async function findGrant(adapter: unknown, clientId: string): Promise<GrantRecord | null> {
  return (adapter as Reader).findOne<GrantRecord>({ model: GRANT_MODEL, where: [{ field: 'id', value: clientId }] });
}

/** Whether the owner currently permits this client at all. Never cached. */
export async function isMcpClientPermitted(adapter: unknown, clientId: string): Promise<boolean> {
  return (await findGrant(adapter, clientId)) !== null;
}

/** The projects a client may reach now: a stored permission plus a conforming provider registration. */
export async function readMcpClientDelegations(
  adapter: unknown,
  clientId: string,
  audience: string,
): Promise<ProjectDelegations | undefined> {
  const grant = await findGrant(adapter, clientId);
  if (!grant) return undefined;
  const reader = adapter as Reader;
  const where = [{ field: 'clientId', value: clientId }];
  const client = await reader.findOne<Record<string, unknown>>({ model: 'oauthClient', where });
  if (!client) return undefined;
  const resources = await reader.findMany<{ resourceId?: unknown }>({ model: 'oauthClientResource', where });
  return isApprovedMcpClientRecord(client) && resources.some(resource => resource.resourceId === audience)
    ? projectDelegationsSchema.parse(grant.delegations)
    : undefined;
}

/** Compare-and-swap on the list revision. The first write creates the single state row. */
async function advanceRevision(transaction: TransactionAdapter, expected: number): Promise<void> {
  const changed = () => reject('PRECONDITION_FAILED', 'MCP_CLIENTS_REVISION_CHANGED');
  if (expected === 0) {
    try {
      await transaction.create({ model: STATE_MODEL, data: { id: STATE_ID, revision: 1 }, forceAllowId: true });
    } catch {
      changed();
    }
    return;
  }
  const updated = await transaction.updateMany({
    model: STATE_MODEL,
    where: [
      { field: 'id', value: STATE_ID },
      { field: 'revision', value: expected },
    ],
    update: { revision: expected + 1 },
  });
  if (updated !== 1) changed();
}

/** Member delegation changes have the same audit generation as Owner delegation changes. Caller holds the grant lock. */
export async function advanceMcpClientRevision(transaction: TransactionAdapter): Promise<void> {
  await advanceRevision(transaction, await readRevision(transaction as Adapter));
}

/** The revision a coauthor grant is stamped with. */
export async function readMcpClientRevision(adapter: unknown): Promise<number> {
  return readRevision(adapter as Adapter);
}

async function readRevision(adapter: Adapter): Promise<number> {
  const state = await adapter.findOne<{ revision: number }>({ model: STATE_MODEL, where: [{ field: 'id', value: STATE_ID }] });
  return state?.revision ?? 0;
}

async function summarize(adapter: Adapter) {
  return { revision: await readRevision(adapter), clients: await listMcpClientGrants(adapter) };
}

function assertPermittableClientId(clientId: string, reserved: readonly string[]): void {
  if (
    clientId !== clientId.trim() ||
    !clientId.startsWith('https://') ||
    !isCimdClientIdUrlCandidate(clientId) ||
    validateClientIdUrl(clientId) !== null ||
    reserved.includes(clientId)
  ) {
    reject('BAD_REQUEST', 'MCP_CLIENT_ID_INVALID');
  }
}

/** The sorted assignment, only when every ID is unique and names an existing project. */
async function verifiedProjectIds(options: McpClientOptions, requested: readonly string[]): Promise<string[]> {
  const projectIds = [...requested].sort();
  if (new Set(projectIds).size !== projectIds.length) reject('BAD_REQUEST', 'MCP_CLIENT_PROJECTS_INVALID');
  if (!options.existingProjectIds) throw new APIError('SERVICE_UNAVAILABLE', { code: 'MCP_CLIENT_PROJECTS_UNAVAILABLE' });
  const existing = new Set(await options.existingProjectIds(projectIds));
  if (projectIds.some(id => !existing.has(id))) reject('BAD_REQUEST', 'MCP_CLIENT_PROJECTS_INVALID');
  return projectIds;
}

async function storeGrant(transaction: TransactionAdapter, grant: GrantRecord, exists: boolean): Promise<void> {
  const { id, delegations } = grant;
  if (exists) await transaction.updateMany({ model: GRANT_MODEL, where: [{ field: 'id', value: id }], update: { delegations } });
  else await transaction.create({ model: GRANT_MODEL, data: { id, delegations }, forceAllowId: true });
}

async function recordAudit(
  transaction: TransactionAdapter,
  clientId: string,
  operation: 'set' | 'remove',
  delegations: ProjectDelegations,
): Promise<void> {
  await transaction.create({ model: AUDIT_MODEL, data: { clientId, operation, delegations, createdAt: new Date() } });
}

function managementEndpoints(options: McpClientOptions & { ownerId: string }) {
  const policy = { origin: options.publicOrigin, ownerId: options.ownerId };
  const revoked = (clientId: string, userId = options.ownerId) => options.onRevoked(oauthGrantId(options.issuer, userId, clientId));
  const clientId = z.string().min(1).max(2048);
  const revision = z.number().int().min(0);
  const mutation = { method: 'POST' as const, requireHeaders: true };

  async function assertExpected(ctx: GenericEndpointContext, expected: number): Promise<void> {
    if ((await readRevision(ctx.context.adapter)) !== expected) reject('PRECONDITION_FAILED', 'MCP_CLIENTS_REVISION_CHANGED');
  }

  return {
    mcpClientsGet: createAuthEndpoint(MCP_CLIENTS_PATH, { method: 'GET', requireHeaders: true }, async ctx => {
      await requireOwner(ctx, policy);
      return ctx.json(await summarize(ctx.context.adapter));
    }),

    mcpClientsSet: createAuthEndpoint(
      `${MCP_CLIENTS_PATH}/set`,
      {
        ...mutation,
        body: z.strictObject({
          clientId,
          delegations: projectDelegationsSchema,
          revision,
        }),
      },
      async ctx => {
        await requireOwner(ctx, policy, { write: true, fresh: 'passkey' });
        const { body } = ctx;
        await assertExpected(ctx, body.revision);
        assertPermittableClientId(body.clientId, options.reservedClientIds);
        await verifiedProjectIds(options, Object.keys(body.delegations));
        const previous = await findGrant(ctx.context.adapter, body.clientId);
        if (previous && sameDelegations(previous.delegations, body.delegations)) return ctx.json(await summarize(ctx.context.adapter));
        await ctx.context.adapter.transaction(async transaction => {
          await advanceRevision(transaction, body.revision);
          await storeGrant(transaction, { id: body.clientId, delegations: body.delegations }, previous !== null);
          await recordAudit(transaction, body.clientId, 'set', body.delegations);
          await transaction.deleteMany({
            model: 'oauthConsent',
            where: [
              { field: 'clientId', value: body.clientId },
              { field: 'userId', value: options.ownerId },
            ],
          });
          await revokeClientCredentials(transaction, body.clientId, options.ownerId);
        });
        revoked(body.clientId);
        return ctx.json(await summarize(ctx.context.adapter));
      },
    ),

    mcpClientsRemove: createAuthEndpoint(
      `${MCP_CLIENTS_PATH}/remove`,
      { ...mutation, body: z.strictObject({ clientId, revision }) },
      async ctx => {
        await requireOwner(ctx, policy, { write: true, fresh: 'passkey' });
        const { body } = ctx;
        await assertExpected(ctx, body.revision);
        const previous = await findGrant(ctx.context.adapter, body.clientId);
        if (!previous) reject('NOT_FOUND', 'MCP_CLIENT_NOT_FOUND');
        const subjects = await ctx.context.adapter.transaction(async transaction => {
          await advanceRevision(transaction, body.revision);
          const affected = new Set([options.ownerId]);
          const where = [{ field: 'clientId', value: body.clientId }];
          let after: string | undefined;
          for (;;) {
            const grants = await transaction.findMany<{ id: string; userId: string }>({
              model: MEMBER_MCP_GRANT_MODEL,
              where: [...where, ...(after ? [{ field: 'id', operator: 'gt' as const, value: after }] : [])],
              sortBy: { field: 'id', direction: 'asc' },
              limit: 100,
            });
            for (const grant of grants) affected.add(grant.userId);
            if (grants.length < 100) break;
            after = grants.at(-1)?.id;
          }
          await transaction.deleteMany({ model: MEMBER_MCP_GRANT_MODEL, where });
          await transaction.deleteMany({ model: GRANT_MODEL, where: [{ field: 'id', value: body.clientId }] });
          await transaction.deleteMany({ model: 'oauthConsent', where });
          await revokeClientCredentials(transaction, body.clientId);
          await recordAudit(transaction, body.clientId, 'remove', previous.delegations);
          return [...affected];
        });
        for (const userId of subjects) revoked(body.clientId, userId);
        return ctx.json(await summarize(ctx.context.adapter));
      },
    ),
  };
}

function requestedClientId(ctx: { body?: unknown; query?: unknown }): string | undefined {
  const body = ctx.body as { client_id?: unknown; oauth_query?: unknown } | undefined;
  const query = ctx.query as { client_id?: unknown } | undefined;
  if (typeof body?.oauth_query === 'string') return new URLSearchParams(body.oauth_query).get('client_id') ?? undefined;
  const value = body?.client_id ?? query?.client_id;
  return typeof value === 'string' ? value : undefined;
}

/** The stored permission schema and, in the normal owner runtime, its management operations. */
export function mcpClientManagement(options: McpClientOptions) {
  const ownerId = options.ownerId;
  return {
    id: 'codexia-mcp-client-management',
    schema: {
      [GRANT_MODEL]: {
        modelName: 'mcp_client_grant',
        fields: {
          delegations: { type: 'json', required: true },
        },
      },
      [STATE_MODEL]: { modelName: 'mcp_client_state', fields: { revision: { type: 'number', required: true } } },
      [AUDIT_MODEL]: {
        modelName: 'mcp_client_audit',
        fields: {
          clientId: { type: 'string', required: true, fieldName: 'client_id' },
          operation: { type: 'string', required: true },
          delegations: { type: 'json', required: true },
          createdAt: { type: 'date', required: true, fieldName: 'created_at' },
        },
      },
    } as const,
    hooks: {
      before: ownerId
        ? [
            {
              // The provider keeps serving an already discovered client, so every grant step re-reads the permission.
              matcher: (context: { path?: string }) =>
                context.path === '/oauth2/authorize' || context.path === '/oauth2/consent' || context.path === '/oauth2/token',
              handler: createAuthMiddleware(async ctx => {
                const clientId = requestedClientId(ctx);
                if (!clientId || !isCimdClientIdUrlCandidate(clientId)) return;
                if (!(await isMcpClientPermitted(ctx.context.adapter, clientId))) {
                  throw new APIError('BAD_REQUEST', { error: 'invalid_client', error_description: 'client is not permitted' });
                }
              }),
            },
          ]
        : [],
    },
    endpoints: ownerId ? managementEndpoints({ ...options, ownerId }) : {},
  };
}
