import { type McpEventSubscription, OFFLINE_ACCESS_SCOPE } from '@codexia/contracts';
import type { CoreStore } from '@codexia/core';
import type { ChangeSet, Persistence, ProjectId } from '@codexia/persistence-contracts';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { readMcpClientDelegations } from './mcp-clients.js';
import { listNativeChangeSets } from './native-knowledge-service.js';
import { consentRevision, type OAuthConsent } from './owner-security.js';
import { isVisibleProposal } from './server/request-input.js';

// MCP Events host ports (docs/architecture/MCP-OAUTH.sdoc). Subscriptions are typed verification records,
// so no table is added; their value, which carries the webhook secret, is encrypted.

const IDENTIFIER_PREFIX = 'codexia:mcp-event:';
/** The SDK reads an expired record once to drop it, so the row outlives the grant slightly. */
const EXPIRED_RETENTION_MS = 5 * 60 * 1000;
const PAGE_SIZE = 200;

interface Where {
  readonly field: string;
  readonly value: string | Date;
  readonly operator?: 'eq' | 'starts_with' | 'gt' | 'lt';
}
/** The part of the Better Auth context these records and permission reads use. */
export interface McpEventAuthContext {
  readonly adapter: {
    findOne<T>(query: { model: string; where: Where[] }): Promise<T | null>;
    findMany<T>(query: {
      model: string;
      where: Where[];
      limit?: number;
      sortBy?: { field: string; direction: 'asc' | 'desc' };
    }): Promise<T[]>;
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
  /** Works an additional user may currently reach through this client; undefined when it may not use it. */
  readonly memberProjectIds?: (userId: string, clientId: string) => Promise<readonly string[] | undefined>;
  readonly now?: () => number;
}

interface LiveCredential {
  readonly id: string;
  readonly sessionId?: string | null;
  readonly authorizationCodeId?: string | null;
  readonly expiresAt: Date;
  readonly revoked?: Date | null;
  readonly scopes?: string[];
  readonly resources?: string[];
}

export function createMcpEventAccess(options: McpEventAccessOptions) {
  const now = options.now ?? Date.now;
  const identified = (id: string): Where[] => [{ field: 'identifier', value: `${IDENTIFIER_PREFIX}${id}` }];
  const decode = async (value: string): Promise<McpEventSubscription> =>
    JSON.parse(await symmetricDecrypt({ key: options.secretKey, data: value })) as McpEventSubscription;

  /**
   * Every permission a delivery depends on, read now. Returns the revision of the consent in force, which a
   * withdrawal deletes or touches; a subscription bound to it can therefore never be revived.
   */
  async function permitted(userId: string, clientId: string, projectId: string): Promise<string | undefined> {
    const reachable = async () =>
      userId === options.ownerSubject
        ? readMcpClientDelegations((await options.context()).adapter, clientId, options.audience).then(value => value && Object.keys(value))
        : options.memberProjectIds?.(userId, clientId);
    const { adapter } = await options.context();
    const holder: Where[] = [
      { field: 'clientId', value: clientId },
      { field: 'userId', value: userId },
    ];
    const revisionInForce = async () => {
      const consents = await adapter.findMany<OAuthConsent>({ model: 'oauthConsent', where: holder });
      const consent = consents.find(item => item.scopes?.includes('mcp:read'));
      return consent && consentRevision(consent);
    };
    const revision = await revisionInForce();
    if (!revision) return undefined;
    if (!(await reachable())?.includes(projectId)) return undefined;
    for (const model of ['oauthRefreshToken', 'oauthAccessToken']) {
      let after: string | undefined;
      for (;;) {
        // Rotated and unrelated credentials can occupy an entire page; absence is proved only after the last page.
        const credentials = await adapter.findMany<LiveCredential>({
          model,
          where: [
            ...holder,
            { field: 'expiresAt', operator: 'gt', value: new Date(now()) },
            ...(after ? [{ field: 'id', operator: 'gt' as const, value: after }] : []),
          ],
          sortBy: { field: 'id', direction: 'asc' },
          limit: PAGE_SIZE,
        });
        for (const item of credentials) {
          if (
            item.revoked ||
            new Date(item.expiresAt).getTime() <= now() ||
            !item.scopes?.includes('mcp:read') ||
            !item.resources?.includes(options.audience)
          )
            continue;
          // The fixed OAuth Provider requires a live session for session-bound opaque ATs and non-offline RTs.
          // The raw tokens are not retained by Events, so read the same authoritative session record.
          const sessionBound =
            model === 'oauthAccessToken'
              ? Boolean(item.sessionId)
              : !item.scopes.includes(OFFLINE_ACCESS_SCOPE) && Boolean(item.sessionId || item.authorizationCodeId);
          if (sessionBound) {
            const session =
              item.sessionId &&
              (await adapter.findOne<{ expiresAt: Date }>({
                model: 'session',
                where: [{ field: 'id', value: item.sessionId }],
              }));
            if (!session || new Date(session.expiresAt).getTime() < now()) continue;
          }
          // Read again: a withdrawal and reassignment during the reads above must not pass for an earlier revision.
          // The assignment may have changed during the scan as well, so it decides again last.
          if (!(await reachable())?.includes(projectId)) return undefined;
          return (await revisionInForce()) === revision ? revision : undefined;
        }
        if (credentials.length < PAGE_SIZE) break;
        after = credentials.at(-1)?.id;
      }
    }
    return undefined;
  }

  /** Every stored subscription, after dropping those past their retention. */
  async function* stored(): AsyncIterable<McpEventSubscription> {
    const { adapter } = await options.context();
    const ours: Where = { field: 'identifier', operator: 'starts_with', value: IDENTIFIER_PREFIX };
    await adapter.deleteMany({ model: 'verification', where: [ours, { field: 'expiresAt', operator: 'lt', value: new Date(now()) }] });
    let after: string | undefined;
    for (;;) {
      const rows = await adapter.findMany<{ id: string; value: string }>({
        model: 'verification',
        where: [ours, ...(after ? [{ field: 'id', operator: 'gt' as const, value: after }] : [])],
        sortBy: { field: 'id', direction: 'asc' },
        limit: PAGE_SIZE,
      });
      for (const row of rows) yield decode(row.value);
      after = rows.at(-1)?.id;
      if (rows.length < PAGE_SIZE) return;
    }
  }

  return {
    /** Binds a subscription to the client, subject, project and the consent in force when it subscribed. */
    async principal(clientId: string, userId: string, projectId: string): Promise<string | null> {
      const revision = await permitted(userId, clientId, projectId);
      return revision ? JSON.stringify([userId, clientId, projectId, revision]) : null;
    },
    async projectFor(principal: string): Promise<string | undefined> {
      const [userId, clientId, projectId, revision] = JSON.parse(principal) as string[];
      if (!userId || !clientId || !projectId || !revision) return undefined;
      return (await permitted(userId, clientId, projectId)) === revision ? projectId : undefined;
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
        for await (const record of stored()) if (record.name === name) yield record;
      },
    },
  };
}

export type McpEventAccess = ReturnType<typeof createMcpEventAccess>;

/** What an MCP client may list: the same reads and private exclusions behind `list_change_sets`, without paging. */
export async function readMcpChangeSets(store: CoreStore, persistence: Persistence, projectId: string) {
  if (!store.listProposals) throw new Error('Proposal review is not available in this Core version');
  const proposals = (await store.listProposals(projectId)).filter(status => isVisibleProposal(status, false));
  const changeSets: ChangeSet[] = [];
  for (;;) {
    const page = await listNativeChangeSets(persistence, projectId as ProjectId, PAGE_SIZE, false, changeSets.length);
    changeSets.push(...page);
    if (page.length < PAGE_SIZE) return { proposals, changeSets };
  }
}
