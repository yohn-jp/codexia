import { isPrivatePublishingPath, type McpChangeSetStatus, type McpEventSubscription } from '@codexia/contracts';
import { PROPOSAL_AUTHORITY } from '@codexia/core';
import { PUBLISHING_CHANGESET_SOURCE } from '@codexia/persistence-contracts';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import type { Pool } from 'pg';
import { readMcpClientProjects } from './mcp-clients.js';

// MCP Events host ports (docs/architecture/MCP-OAUTH.sdoc). Subscriptions are typed verification records,
// so no table is added; their value, which carries the webhook secret, is encrypted.

const IDENTIFIER_PREFIX = 'codexia:mcp-event:';
/** The SDK reads an expired record once to drop it, so the row outlives the grant slightly. */
const EXPIRED_RETENTION_MS = 5 * 60 * 1000;
const MAX_SUBSCRIPTIONS = 1024;

interface Where {
  readonly field: string;
  readonly value: string;
  readonly operator?: 'eq' | 'starts_with';
}
/** The part of the Better Auth context these records and permission reads use. */
export interface McpEventAuthContext {
  readonly adapter: {
    findOne<T>(query: { model: string; where: Where[] }): Promise<T | null>;
    findMany<T>(query: { model: string; where: Where[]; limit?: number }): Promise<T[]>;
    deleteMany(query: { model: string; where: Where[] }): Promise<number>;
  };
  readonly internalAdapter: {
    createVerificationValue(value: { identifier: string; value: string; expiresAt: Date }): Promise<unknown>;
    updateVerificationByIdentifier(identifier: string, value: { value: string; expiresAt: Date }): Promise<unknown>;
  };
}

export interface McpEventAccessOptions {
  readonly context: () => Promise<McpEventAuthContext>;
  readonly secretKey: string;
  readonly audience: string;
  readonly ownerSubject: string;
  readonly now?: () => number;
}

interface LiveCredential {
  readonly expiresAt: Date;
  readonly revoked?: Date | null;
}

export function createMcpEventAccess(options: McpEventAccessOptions) {
  const now = options.now ?? Date.now;
  const identified = (id: string): Where[] => [{ field: 'identifier', value: `${IDENTIFIER_PREFIX}${id}` }];
  const decode = async (value: string): Promise<McpEventSubscription> =>
    JSON.parse(await symmetricDecrypt({ key: options.secretKey, data: value })) as McpEventSubscription;

  /** Every permission a delivery depends on, read now. */
  async function permitted(userId: string, clientId: string, projectId: string, consentId?: string): Promise<string | undefined> {
    if (userId !== options.ownerSubject) return undefined;
    const { adapter } = await options.context();
    if (!(await readMcpClientProjects(adapter, clientId, options.audience))?.includes(projectId)) return undefined;
    const holder: Where[] = [
      { field: 'clientId', value: clientId },
      { field: 'userId', value: userId },
    ];
    const consents = await adapter.findMany<{ id: string; scopes?: string[] }>({ model: 'oauthConsent', where: holder });
    const consent = consents.find(item => (consentId === undefined || item.id === consentId) && item.scopes?.includes('mcp:read'));
    if (!consent) return undefined;
    for (const model of ['oauthRefreshToken', 'oauthAccessToken']) {
      const credentials = await adapter.findMany<LiveCredential>({ model, where: holder });
      if (credentials.some(item => !item.revoked && new Date(item.expiresAt).getTime() > now())) return consent.id;
    }
    return undefined;
  }

  return {
    /** Binds a subscription to the client, subject, project and the consent in force when it subscribed. */
    async principal(clientId: string, userId: string, projectId: string): Promise<string | null> {
      const consentId = await permitted(userId, clientId, projectId);
      return consentId ? JSON.stringify([userId, clientId, projectId, consentId]) : null;
    },
    async projectFor(principal: string): Promise<string | undefined> {
      const [userId, clientId, projectId, consentId] = JSON.parse(principal) as string[];
      if (!userId || !clientId || !projectId || !consentId) return undefined;
      return (await permitted(userId, clientId, projectId, consentId)) ? projectId : undefined;
    },
    subscriptions: {
      async get(id: string): Promise<McpEventSubscription | undefined> {
        const { adapter } = await options.context();
        const row = await adapter.findOne<{ value: string }>({ model: 'verification', where: identified(id) });
        return row ? decode(row.value) : undefined;
      },
      async put(record: McpEventSubscription): Promise<void> {
        const { adapter, internalAdapter } = await options.context();
        const stored = {
          value: await symmetricEncrypt({ key: options.secretKey, data: JSON.stringify(record) }),
          expiresAt: new Date(record.expiresAt + EXPIRED_RETENTION_MS),
        };
        if (await adapter.findOne({ model: 'verification', where: identified(record.id) })) {
          await internalAdapter.updateVerificationByIdentifier(`${IDENTIFIER_PREFIX}${record.id}`, stored);
        } else {
          await internalAdapter.createVerificationValue({ identifier: `${IDENTIFIER_PREFIX}${record.id}`, ...stored });
        }
      },
      async delete(id: string): Promise<boolean> {
        const { adapter } = await options.context();
        return (await adapter.deleteMany({ model: 'verification', where: identified(id) })) > 0;
      },
      async *listByName(name: string): AsyncIterable<McpEventSubscription> {
        const { adapter } = await options.context();
        const rows = await adapter.findMany<{ value: string }>({
          model: 'verification',
          where: [{ field: 'identifier', operator: 'starts_with', value: IDENTIFIER_PREFIX }],
          limit: MAX_SUBSCRIPTIONS,
        });
        for (const row of rows) {
          const record = await decode(row.value);
          if (record.name === name) yield record;
        }
      },
    },
  };
}

export type McpEventAccess = ReturnType<typeof createMcpEventAccess>;

interface TransitionRow {
  id: string;
  version: number;
  status: string;
  occurred_at: Date;
  operations: { writes: { path: string }[] }[] | null;
}

/**
 * ChangeSets written within the window: the proposal journal and Knowledge ChangeSets, the two sources
 * list_change_sets reads, with the same private publishing exclusion.
 */
export async function readRecentChangeSets(
  database: Pick<Pool, 'query'>,
  projectId: string,
  windowMs: number,
): Promise<McpChangeSetStatus[]> {
  const result = await database.query<TransitionRow>(
    `SELECT id::text AS id, version, status, occurred_at, NULL::jsonb AS operations
       FROM (SELECT *, GREATEST(created_at, approved_at, applied_at, rejected_at) AS occurred_at
               FROM change_set WHERE project_id = $1 AND COALESCE(provenance->>'source', '') <> $2) AS knowledge
      WHERE occurred_at > clock_timestamp() - $3 * interval '1 millisecond'
     UNION ALL
     SELECT substr(key, 10), version, value->>'state', updated_at, value->'proposal'->'operations'
       FROM module_record
      WHERE project_id = $1 AND module_id = $4 AND starts_with(key, 'proposal:')
        AND updated_at > clock_timestamp() - $3 * interval '1 millisecond'`,
    [projectId, PUBLISHING_CHANGESET_SOURCE, windowMs, PROPOSAL_AUTHORITY],
  );
  return result.rows
    .filter(row => !row.operations?.some(operation => operation.writes.some(({ path }) => isPrivatePublishingPath(path))))
    .map(row => ({ id: row.id, version: row.version, status: row.status, occurredAt: row.occurred_at.toISOString() }));
}
