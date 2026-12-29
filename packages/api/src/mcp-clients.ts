import { isCimdClientIdUrlCandidate, validateClientIdUrl } from '@better-auth/cimd';
import type { GenericEndpointContext } from '@better-auth/core';
import { APIError, createAuthEndpoint, createAuthMiddleware } from 'better-auth/api';
import { z } from 'zod';
import { oauthGrantId } from './auth-credentials.js';
import { isApprovedMcpClientRecord } from './better-auth/client-registry.js';
import { revokeClientCredentials } from './better-auth/grants.js';
import { reject, requireOwner } from './owner-security.js';

// Owner-managed MCP client permissions (docs/architecture/MCP-OAUTH.sdoc). These rows are the only authority.

export const MCP_CLIENTS_PATH = '/codexia/owner-security/mcp-clients';
const GRANT_MODEL = 'mcpClientGrant';
const STATE_MODEL = 'mcpClientState';
const AUDIT_MODEL = 'mcpClientAudit';
const STATE_ID = 'mcp-clients';

type Adapter = GenericEndpointContext['context']['adapter'];
type TransactionAdapter = Parameters<Parameters<Adapter['transaction']>[0]>[0];
type Reader = Pick<Adapter, 'findOne' | 'findMany'>;

interface GrantRecord {
  readonly id: string;
  readonly projectIds: string[];
  readonly coauthorProjectIds: string[];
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

export async function listMcpClientGrants(
  adapter: unknown,
): Promise<{ clientId: string; projectIds: string[]; coauthorProjectIds: string[] }[]> {
  // The default adapter page is bounded; one owner's client list is read in full.
  const rows = await (adapter as Reader).findMany<GrantRecord>({ model: GRANT_MODEL, limit: 1000 });
  return rows
    .map(({ id, projectIds, coauthorProjectIds }) => ({ clientId: id, projectIds, coauthorProjectIds }))
    .sort((a, b) => a.clientId.localeCompare(b.clientId));
}

async function findGrant(adapter: unknown, clientId: string): Promise<GrantRecord | null> {
  return (adapter as Reader).findOne<GrantRecord>({ model: GRANT_MODEL, where: [{ field: 'id', value: clientId }] });
}

/** Whether the owner currently permits this client at all. Never cached. */
export async function isMcpClientPermitted(adapter: unknown, clientId: string): Promise<boolean> {
  return (await findGrant(adapter, clientId)) !== null;
}

/** The projects a client may reach now: a stored permission plus a conforming provider registration. */
export async function readMcpClientProjects(adapter: unknown, clientId: string, audience: string): Promise<readonly string[] | undefined> {
  const grant = await findGrant(adapter, clientId);
  if (!grant) return undefined;
  const reader = adapter as Reader;
  const where = [{ field: 'clientId', value: clientId }];
  const client = await reader.findOne<Record<string, unknown>>({ model: 'oauthClient', where });
  if (!client) return undefined;
  const resources = await reader.findMany<{ resourceId?: unknown }>({ model: 'oauthClientResource', where });
  return isApprovedMcpClientRecord(client) && resources.some(resource => resource.resourceId === audience) ? grant.projectIds : undefined;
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

export async function readCoauthorGrant(adapter: unknown, clientId: string, projectId: string): Promise<number | undefined> {
  const grant = await findGrant(adapter, clientId);
  if (!grant?.projectIds.includes(projectId) || !grant.coauthorProjectIds.includes(projectId)) return undefined;
  return readRevision(adapter as Adapter);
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
  const { id, projectIds, coauthorProjectIds } = grant;
  if (exists)
    await transaction.updateMany({ model: GRANT_MODEL, where: [{ field: 'id', value: id }], update: { projectIds, coauthorProjectIds } });
  else await transaction.create({ model: GRANT_MODEL, data: { id, projectIds, coauthorProjectIds }, forceAllowId: true });
}

/** Moves every consent of the client past its current revision, even within the same millisecond. */
async function advanceConsentRevisions(transaction: TransactionAdapter, clientId: string): Promise<void> {
  const where = [{ field: 'clientId', value: clientId }];
  const consents = await transaction.findMany<{ updatedAt: Date }>({ model: 'oauthConsent', where });
  const updatedAt = new Date(Math.max(Date.now(), ...consents.map(consent => new Date(consent.updatedAt).getTime() + 1)));
  await transaction.updateMany({ model: 'oauthConsent', where, update: { updatedAt } });
}

async function recordAudit(
  transaction: TransactionAdapter,
  clientId: string,
  operation: 'set' | 'remove',
  projectIds: readonly string[],
  coauthorProjectIds: readonly string[],
): Promise<void> {
  await transaction.create({ model: AUDIT_MODEL, data: { clientId, operation, projectIds, coauthorProjectIds, createdAt: new Date() } });
}

function managementEndpoints(options: McpClientOptions & { ownerId: string }) {
  const policy = { origin: options.publicOrigin, ownerId: options.ownerId };
  const revoked = (clientId: string) => options.onRevoked(oauthGrantId(options.issuer, options.ownerId, clientId));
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
          projectIds: z.array(z.string().uuid()).min(1).max(200),
          coauthorProjectIds: z.array(z.string().uuid()).max(200).optional(),
          revision,
        }),
      },
      async ctx => {
        await requireOwner(ctx, policy, { write: true, fresh: true });
        const { body } = ctx;
        await assertExpected(ctx, body.revision);
        assertPermittableClientId(body.clientId, options.reservedClientIds);
        const projectIds = await verifiedProjectIds(options, body.projectIds);
        const coauthorProjectIds = [...(body.coauthorProjectIds ?? [])].sort();
        if (new Set(coauthorProjectIds).size !== coauthorProjectIds.length || coauthorProjectIds.some(id => !projectIds.includes(id))) {
          reject('BAD_REQUEST', 'MCP_CLIENT_PROJECTS_INVALID');
        }
        const previous = await findGrant(ctx.context.adapter, body.clientId);
        const modeChanged = JSON.stringify(previous?.coauthorProjectIds ?? []) !== JSON.stringify(coauthorProjectIds);
        const withdrawn = previous?.projectIds.some(id => !projectIds.includes(id)) ?? false;
        await ctx.context.adapter.transaction(async transaction => {
          await advanceRevision(transaction, body.revision);
          await storeGrant(transaction, { id: body.clientId, projectIds, coauthorProjectIds }, previous !== null);
          await recordAudit(transaction, body.clientId, 'set', projectIds, coauthorProjectIds);
          // A new consent revision ends, permanently, what was bound to the earlier one (MCP event subscriptions).
          if (modeChanged) {
            await transaction.deleteMany({ model: 'oauthConsent', where: [{ field: 'clientId', value: body.clientId }] });
            await revokeClientCredentials(transaction, body.clientId);
          } else if (withdrawn) await advanceConsentRevisions(transaction, body.clientId);
        });
        // Long-running work admitted for a withdrawn project stops now; the next request reads the new assignment.
        if (withdrawn || modeChanged) revoked(body.clientId);
        return ctx.json(await summarize(ctx.context.adapter));
      },
    ),

    mcpClientsRemove: createAuthEndpoint(
      `${MCP_CLIENTS_PATH}/remove`,
      { ...mutation, body: z.strictObject({ clientId, revision }) },
      async ctx => {
        await requireOwner(ctx, policy, { write: true, fresh: true });
        const { body } = ctx;
        await assertExpected(ctx, body.revision);
        const previous = await findGrant(ctx.context.adapter, body.clientId);
        if (!previous) reject('NOT_FOUND', 'MCP_CLIENT_NOT_FOUND');
        await ctx.context.adapter.transaction(async transaction => {
          await advanceRevision(transaction, body.revision);
          await transaction.deleteMany({ model: GRANT_MODEL, where: [{ field: 'id', value: body.clientId }] });
          await transaction.deleteMany({ model: 'oauthConsent', where: [{ field: 'clientId', value: body.clientId }] });
          await revokeClientCredentials(transaction, body.clientId);
          await recordAudit(transaction, body.clientId, 'remove', previous.projectIds, previous.coauthorProjectIds);
        });
        revoked(body.clientId);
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
          projectIds: { type: 'string[]', required: true, fieldName: 'project_ids' },
          coauthorProjectIds: { type: 'string[]', required: true, fieldName: 'coauthor_project_ids' },
        },
      },
      [STATE_MODEL]: { modelName: 'mcp_client_state', fields: { revision: { type: 'number', required: true } } },
      [AUDIT_MODEL]: {
        modelName: 'mcp_client_audit',
        fields: {
          clientId: { type: 'string', required: true, fieldName: 'client_id' },
          operation: { type: 'string', required: true },
          projectIds: { type: 'string[]', required: true, fieldName: 'project_ids' },
          createdAt: { type: 'date', required: true, fieldName: 'created_at' },
          coauthorProjectIds: { type: 'string[]', required: true, fieldName: 'coauthor_project_ids' },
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
