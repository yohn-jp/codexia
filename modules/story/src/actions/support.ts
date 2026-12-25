import { createHash } from 'node:crypto';
import type { SnapshotReader } from '@codexia/contracts';
import { z } from 'zod/v4';
import type { StoryEntity } from '../domain/types.js';
import { isRecord, type ObjectValue, readTextFile } from '../operations.js';

export const STORY_STATE_ROOT = 'meta/scriptorium/modules/story';
export const STATE_PROPOSALS_PATH = `${STORY_STATE_ROOT}/state-proposals.jsonl`;

export const requiredText = z.string().regex(/\S/u, 'must be a non-empty string');
export const retryFields = {
  operationId: z.string().nullish().describe('Caller-chosen ID that makes a retry idempotent'),
  operation_id: z.string().nullish(),
};
export const revisionFields = {
  ...retryFields,
  base_revision: z.string().nullish().describe('Revision returned by the matching read, to reject a stale update'),
  baseRevision: z.string().nullish(),
};

export type StoredStateProposal = {
  id: string;
  scene_id: string;
  event_json: string;
  manuscript_hash: string;
  status: 'proposed' | 'stale' | 'approved' | 'rejected' | string;
  conflict_event_ids_json: string;
  duplicate_of_proposal_id: string | null;
  history_json: string;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
};

export type StateProposal = {
  id: string;
  event: Record<string, unknown>;
  manuscriptHash: string;
  status: string;
  conflictEventIds: string[];
  duplicateOfProposalId: string | null;
  history: Array<Record<string, unknown>>;
  createdAt: string;
  updatedAt: string;
};

const proposalError = (message: string, code?: string): Error =>
  code ? Object.assign(new TypeError(message), { code }) : new TypeError(message);

function parseJsonField(value: unknown, label: string, errorCode?: string): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw proposalError(`Malformed Story state proposal ${label}`, errorCode);
  }
}

export async function readStateProposals(
  reader: SnapshotReader,
  errorCode?: string,
): Promise<{ rows: StoredStateProposal[]; revision: string | null }> {
  const file = await readTextFile(reader, STATE_PROPOSALS_PATH);
  const rows: StoredStateProposal[] = [];
  const ids = new Set<string>();
  for (const [index, line] of file.content.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw proposalError(`Malformed Story state proposal JSONL row ${index + 1}`, errorCode);
    }
    if (!isRecord(value) || typeof value.id !== 'string' || !value.id) {
      throw proposalError('Story state proposal JSONL contains a row without a stable id', errorCode);
    }
    if (ids.has(value.id)) throw proposalError('Story state proposal IDs are duplicated', errorCode);
    ids.add(value.id);
    rows.push(value as StoredStateProposal);
  }
  return { rows, revision: file.revision };
}

export function normalizeStoredProposal(row: StoredStateProposal, errorCode?: string): StateProposal {
  const event = parseJsonField(row.event_json, 'event_json', errorCode);
  const history = parseJsonField(row.history_json, 'history_json', errorCode);
  const conflicts = parseJsonField(row.conflict_event_ids_json, 'conflict_event_ids_json', errorCode);
  if (!isRecord(event) || !Array.isArray(history) || !Array.isArray(conflicts)) {
    throw proposalError(`Malformed state proposal row: ${row.id}`, errorCode);
  }
  return {
    id: row.id,
    event,
    manuscriptHash: row.manuscript_hash,
    status: row.status,
    conflictEventIds: conflicts.filter((id): id is string => typeof id === 'string'),
    duplicateOfProposalId: typeof row.duplicate_of_proposal_id === 'string' ? row.duplicate_of_proposal_id : null,
    history: history.filter(isRecord),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function storedProposal(proposal: StateProposal, prior?: StoredStateProposal): StoredStateProposal {
  return {
    ...(prior ?? {}),
    id: proposal.id,
    scene_id: String(proposal.event.sceneId ?? prior?.scene_id ?? ''),
    event_json: JSON.stringify(proposal.event),
    manuscript_hash: proposal.manuscriptHash,
    status: proposal.status,
    conflict_event_ids_json: JSON.stringify(proposal.conflictEventIds),
    duplicate_of_proposal_id: proposal.duplicateOfProposalId,
    history_json: JSON.stringify(proposal.history),
    created_at: proposal.createdAt,
    updated_at: proposal.updatedAt,
  };
}

export const stateProposalFile = (rows: readonly StoredStateProposal[]): string =>
  rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');

export function assertStateProposalFresh(
  proposal: StateProposal,
  manuscriptHash: string | undefined,
  options: { expectedHash?: string; expectedEvent?: ObjectValue; statusErrorCode?: string; staleErrorCode?: string } = {},
): void {
  const statusCode = options.statusErrorCode ?? 'invalid_input';
  const staleCode = options.staleErrorCode ?? 'stale_source';
  if (proposal.status !== 'proposed') throw proposalError('State proposal is not approvable', statusCode);
  if (proposal.conflictEventIds.length || proposal.duplicateOfProposalId) {
    throw proposalError('State proposal has unresolved conflicts or duplicates', statusCode);
  }
  if (options.expectedHash !== undefined && proposal.manuscriptHash !== options.expectedHash) {
    throw proposalError('State proposal is stale or does not match the expected manuscript hash', staleCode);
  }
  if (options.expectedEvent) {
    const e = options.expectedEvent;
    if (
      proposal.event.sceneId !== e.sceneId ||
      proposal.event.order !== e.order ||
      proposal.event.kind !== e.kind ||
      proposal.event.subject !== e.subject ||
      proposal.event.object !== e.object ||
      JSON.stringify(proposal.event.payload) !== JSON.stringify(e.payload)
    ) {
      throw proposalError('State proposal does not match the appended event', staleCode);
    }
  }
  if (manuscriptHash !== proposal.manuscriptHash) {
    throw proposalError('State proposal source manuscript changed; refresh before approval', staleCode);
  }
}

export function requestedOperationId(input: ObjectValue): string | undefined {
  const value = input.operationId ?? input.operation_id;
  return value === undefined ? undefined : stringValue(value, 'operationId');
}

export function assertSourceRevision(input: ObjectValue, current: string, label = 'base_revision'): void {
  const expected = input.baseRevision ?? input.base_revision;
  if (expected !== undefined && expected !== current) {
    throw Object.assign(new Error(`Stale ${label}: the Story data changed after the selected snapshot`), {
      code: 'operation_precondition_conflict',
    });
  }
}

export function stringValue(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

export function slugifyHint(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}

export function contentRevision(value: unknown): string {
  return `"sha256-${createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')}"`;
}
export function sourceEntityRevision(entity: Pick<StoryEntity, 'raw' | 'body'>): string {
  return contentRevision({ raw: entity.raw, body: entity.body ?? null });
}

export function entityCollectionRevision(entities: Iterable<Pick<StoryEntity, 'id' | 'raw' | 'body'>>): string {
  return contentRevision(
    [...entities].map(entity => [entity.id, sourceEntityRevision(entity)]).sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
}
