import { createHash } from 'node:crypto';
import type { ChangeOperation, ChangeProposal, ModuleActionContext, ProposalEvidence } from '@codexia/contracts';
import { splitManuscriptMarkdown } from '@codexia/contracts/manuscript';
import { fnv1aHash } from '@codexia/contracts/text-hash';
import {
  assertStateProposalFresh,
  entityCollectionRevision,
  normalizeStoredProposal,
  readStateProposals,
  STATE_PROPOSALS_PATH,
  sourceEntityRevision,
} from './actions/support.js';
import { listRuleStateEvents } from './domain/index.js';
import type { StoryEntity, StoryEntityType } from './domain/types.js';
import {
  containsEntityLink,
  isRecord,
  makeStoryRelation,
  nextSiblingOrder,
  type ObjectValue,
  orderChapterScenesWithInsertion,
  pathForEntity,
  referencedEntityIds,
  relationDirectionAllowed,
  STORY_ENTITY_TYPES,
  sanitizeEntityLabels,
  sceneManuscriptPath,
  sceneManuscriptStub,
  serializeEntityYaml,
  storyEntityScopes,
  validateEntityReferences,
  validateNewRelationDirections,
  validateStateEventReferences,
  validateStateEventSemantics,
} from './operations.js';
import { findSceneManuscript, type LoadedStorySnapshot, readStorySnapshot } from './snapshot.js';

export const NARRATIVE_CHANGE_SET_EVIDENCE_KIND = 'source.narrative-change-set.v1';

type NarrativeOperation = ObjectValue & { id: string; kind: string; evidenceIds: string[]; assessment: ObjectValue };
type NarrativeChangeSet = {
  schemaVersion: 1;
  id: string;
  projectId: string;
  goal: string;
  status: 'proposed';
  assessment: ObjectValue;
  operations: NarrativeOperation[];
  evidence: ObjectValue[];
  diagnostics: ObjectValue;
};
type VirtualFile = { content: string; revision: string | null };
type StoryWrite = { revision: string | null; content: string | null; textChanges?: ChangeOperation['writes'][number]['textChanges'] };
type WorkEntity = { id: string; type: StoryEntityType; filePath: string; raw: ObjectValue; body?: string };

export interface NarrativeChangeSetIdentity {
  changeSetId: string;
  coreProposalId: string;
  sourceFingerprint: string;
  operationIds: string[];
}

export interface NarrativeChangeSetSummary {
  changeSetId: string;
  proposalId: string;
  coreProposalId: string;
  submittedAt: string;
  operationIds: string[];
  operationMap: Record<string, string>;
  dependencies: Record<string, string[]>;
  resultIds: Record<string, string>;
  resultPaths: Record<string, string[]>;
  resultRevisions: Record<string, string>;
  affectedEntities: Record<string, Array<{ id: string; revision: string }>>;
  sourceFingerprint: string;
  replayed: boolean;
}

const CORE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const OP_KINDS = new Set([
  'manuscript.replace-range',
  'entity.create',
  'entity.update',
  'scene.create',
  'scene.insert',
  'scene.update',
  'state.append-event',
  'thread.link-scene',
  'reference.link',
]);

function fail(message: string, code = 'invalid_input'): never {
  throw Object.assign(new TypeError(message), { code });
}
function assertRecord(value: unknown, label: string): ObjectValue {
  if (!isRecord(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null))
    fail(`${label} must be an object`);
  return value;
}
function exactKeys(value: ObjectValue, allowed: string[], label: string): void {
  const keys = new Set(allowed);
  const extra = Object.keys(value).find(key => !keys.has(key));
  if (extra) fail(`${label} contains unsupported field: ${extra}`);
}
function identity(value: unknown, label: string, max = 256): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) fail(`${label} must be a string of 1 to ${max} characters`);
  return value;
}
function finite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} must be finite`);
  return value;
}
function assessment(value: unknown, label: string): ObjectValue {
  const row = assertRecord(value, label);
  exactKeys(row, ['confidence', 'risk'], label);
  const confidence = finite(row.confidence, `${label}.confidence`);
  if (confidence < 0 || confidence > 1 || !['low', 'medium', 'high'].includes(String(row.risk))) fail(`${label} is invalid`);
  return row;
}
function assertJson(value: unknown, label: string): void {
  let count = 0;
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (pending.length) {
    const current = pending.pop();
    if (!current) break;
    if (++count > 10_000 || current.depth > 16) fail(`${label} exceeds source JSON limits`);
    const item = current.value;
    if (item === null || typeof item === 'boolean') continue;
    if (typeof item === 'string') {
      if (item.length > 100_000) fail(`${label} contains an oversized string`);
      continue;
    }
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) fail(`${label} contains a non-finite number`);
      continue;
    }
    if (typeof item !== 'object') fail(`${label} must contain JSON data`);
    if (Array.isArray(item)) {
      if (item.length > 1_000) fail(`${label} contains an oversized array`);
      for (const child of item) pending.push({ value: child, depth: current.depth + 1 });
      continue;
    }
    const record = item as ObjectValue;
    if (Object.getPrototypeOf(record) !== Object.prototype && Object.getPrototypeOf(record) !== null)
      fail(`${label} must contain plain JSON records`);
    const entries = Object.entries(record);
    if (entries.length > 1_000) fail(`${label} contains an oversized record`);
    for (const [key, child] of entries) {
      if (key.length > 256 || ['__proto__', 'prototype', 'constructor'].includes(key)) fail(`${label} contains an unsafe key`);
      pending.push({ value: child, depth: current.depth + 1 });
    }
  }
}
function range(value: unknown, label: string): { start: number; end: number } {
  const row = assertRecord(value, label);
  exactKeys(row, ['start', 'end'], label);
  const start = finite(row.start, `${label}.start`);
  const end = finite(row.end, `${label}.end`);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) fail(`${label} is invalid`);
  return { start, end };
}
function precondition(value: unknown, label: string, allowAbsent = false): ObjectValue {
  const row = assertRecord(value, label);
  if (row.kind === 'absent' && allowAbsent) {
    exactKeys(row, ['kind'], label);
    return row;
  }
  if (row.kind !== 'revision' && row.kind !== 'content-hash') fail(`${label}.kind is invalid`);
  exactKeys(row, ['kind', 'value'], label);
  identity(row.value, `${label}.value`);
  return row;
}
function validateEvent(value: unknown, label: string): ObjectValue {
  const row = assertRecord(value, label);
  exactKeys(
    row,
    [
      'sceneId',
      'order',
      'kind',
      'subject',
      'object',
      'payload',
      'source',
      'eventId',
      'propositionId',
      'evidence',
      'confidence',
      'createdAt',
      'status',
      'replacesEventId',
    ],
    label,
  );
  identity(row.sceneId, `${label}.sceneId`);
  identity(row.subject, `${label}.subject`);
  identity(row.eventId, `${label}.eventId`);
  if (!Number.isInteger(row.order) || typeof row.order !== 'number') fail(`${label}.order is invalid`);
  if (row.object !== null && typeof row.object !== 'string') fail(`${label}.object is invalid`);
  if (!isRecord(row.payload) || !['rule', 'llm-draft', 'manual'].includes(String(row.source)) || row.status !== 'confirmed')
    fail(`${label} is invalid`);
  validateStateEventSemantics(row.kind, row.object, row.payload);
  for (const field of ['propositionId', 'replacesEventId'] as const)
    if (row[field] !== undefined) identity(row[field], `${label}.${field}`);
  if (row.confidence !== undefined && (finite(row.confidence, `${label}.confidence`) < 0 || Number(row.confidence) > 1))
    fail(`${label}.confidence is invalid`);
  if (row.createdAt !== undefined && (typeof row.createdAt !== 'string' || Number.isNaN(Date.parse(row.createdAt))))
    fail(`${label}.createdAt is invalid`);
  if (row.evidence !== undefined) {
    if (!Array.isArray(row.evidence) || row.evidence.length > 64) fail(`${label}.evidence is invalid`);
    for (const [index, evidence] of row.evidence.entries()) {
      const item = assertRecord(evidence, `${label}.evidence[${index}]`);
      exactKeys(item, ['sceneId', 'excerpt', 'startOffset', 'endOffset'], `${label}.evidence[${index}]`);
      identity(item.sceneId, `${label}.evidence[${index}].sceneId`);
      if (item.excerpt !== undefined && (typeof item.excerpt !== 'string' || item.excerpt.length > 10_000))
        fail(`${label}.evidence[${index}].excerpt is invalid`);
      for (const n of ['startOffset', 'endOffset'] as const)
        if (item[n] !== undefined && (!Number.isInteger(item[n]) || Number(item[n]) < 0))
          fail(`${label}.evidence[${index}].${n} is invalid`);
    }
  }
  assertJson(row.payload, `${label}.payload`);
  return row;
}
function validateEvidence(value: unknown, index: number): ObjectValue {
  const label = `evidence[${index}]`;
  const row = assertRecord(value, label);
  exactKeys(row, ['id', 'sourceKind', 'sourceId', 'revision', 'range'], label);
  identity(row.id, `${label}.id`);
  identity(row.sourceId, `${label}.sourceId`);
  identity(row.revision, `${label}.revision`);
  if (!['manuscript', 'entity', 'scene', 'diagnostic', 'state-proposal', 'external'].includes(String(row.sourceKind)))
    fail(`${label}.sourceKind is invalid`);
  if (row.range !== undefined) range(row.range, `${label}.range`);
  return row;
}
function validateOperation(value: unknown, index: number): NarrativeOperation {
  const label = `operations[${index}]`;
  const row = assertRecord(value, label);
  const kind = identity(row.kind, `${label}.kind`);
  if (!OP_KINDS.has(kind)) fail(`${label}.kind is unsupported`);
  identity(row.id, `${label}.id`);
  if (!Array.isArray(row.evidenceIds) || row.evidenceIds.length > 64) fail(`${label}.evidenceIds is invalid`);
  for (const id of row.evidenceIds) identity(id, `${label}.evidenceIds[]`);
  assessment(row.assessment, `${label}.assessment`);
  if (kind === 'manuscript.replace-range') {
    exactKeys(row, ['id', 'evidenceIds', 'assessment', 'kind', 'precondition', 'target', 'range', 'replacement'], label);
    precondition(row.precondition, `${label}.precondition`);
    const target = assertRecord(row.target, `${label}.target`);
    exactKeys(target, ['manuscriptId', 'sceneId'], `${label}.target`);
    identity(target.manuscriptId, `${label}.target.manuscriptId`);
    identity(target.sceneId, `${label}.target.sceneId`);
    range(row.range, `${label}.range`);
    if (typeof row.replacement !== 'string' || row.replacement.length > 100_000) fail(`${label}.replacement is invalid`);
  } else if (kind === 'entity.create') {
    exactKeys(row, ['id', 'evidenceIds', 'assessment', 'kind', 'precondition', 'target', 'values'], label);
    precondition(row.precondition, `${label}.precondition`, true);
    const target = assertRecord(row.target, `${label}.target`);
    exactKeys(target, ['entityId', 'entityType'], `${label}.target`);
    identity(target.entityId, `${label}.target.entityId`);
    identity(target.entityType, `${label}.target.entityType`);
    if (!isRecord(row.values)) fail(`${label}.values must be an object`);
    assertJson(row.values, `${label}.values`);
  } else if (kind === 'entity.update' || kind === 'scene.update') {
    exactKeys(row, ['id', 'evidenceIds', 'assessment', 'kind', 'precondition', 'target', 'changes'], label);
    precondition(row.precondition, `${label}.precondition`);
    const target = assertRecord(row.target, `${label}.target`);
    exactKeys(target, kind === 'entity.update' ? ['entityId'] : ['sceneId'], `${label}.target`);
    identity(target[kind === 'entity.update' ? 'entityId' : 'sceneId'], `${label}.target`);
    if (!isRecord(row.changes) || 'id' in row.changes || 'type' in row.changes) fail(`${label}.changes is invalid`);
    assertJson(row.changes, `${label}.changes`);
  } else if (kind === 'scene.create') {
    exactKeys(row, ['id', 'evidenceIds', 'assessment', 'kind', 'precondition', 'target', 'collectionRevision', 'values'], label);
    precondition(row.precondition, `${label}.precondition`, true);
    const target = assertRecord(row.target, `${label}.target`);
    exactKeys(target, ['sceneId'], `${label}.target`);
    identity(target.sceneId, `${label}.target.sceneId`);
    if (row.collectionRevision !== undefined) identity(row.collectionRevision, `${label}.collectionRevision`);
    if (!isRecord(row.values)) fail(`${label}.values must be an object`);
    assertJson(row.values, `${label}.values`);
  } else if (kind === 'scene.insert') {
    exactKeys(row, ['id', 'evidenceIds', 'assessment', 'kind', 'precondition', 'target', 'position', 'expectedSiblings'], label);
    precondition(row.precondition, `${label}.precondition`);
    const target = assertRecord(row.target, `${label}.target`);
    exactKeys(target, ['sceneId', 'chapterId'], `${label}.target`);
    identity(target.sceneId, `${label}.target.sceneId`);
    identity(target.chapterId, `${label}.target.chapterId`);
    if (!Number.isInteger(row.position) || Number(row.position) < 1) fail(`${label}.position is invalid`);
    if (!Array.isArray(row.expectedSiblings) || row.expectedSiblings.length > 1_000) fail(`${label}.expectedSiblings is invalid`);
    for (const sibling of row.expectedSiblings) {
      const item = assertRecord(sibling, `${label}.expectedSiblings[]`);
      exactKeys(item, ['id', 'revision'], `${label}.expectedSiblings[]`);
      identity(item.id, 'sibling.id');
      identity(item.revision, 'sibling.revision');
    }
  } else if (kind === 'state.append-event') {
    exactKeys(row, ['id', 'evidenceIds', 'assessment', 'kind', 'precondition', 'target', 'event', 'sourceProposal'], label);
    precondition(row.precondition, `${label}.precondition`);
    const target = assertRecord(row.target, `${label}.target`);
    exactKeys(target, ['sceneId', 'eventId'], `${label}.target`);
    identity(target.sceneId, `${label}.target.sceneId`);
    identity(target.eventId, `${label}.target.eventId`);
    validateEvent(row.event, `${label}.event`);
    if (row.sourceProposal !== undefined) {
      const source = assertRecord(row.sourceProposal, `${label}.sourceProposal`);
      exactKeys(source, ['id', 'manuscriptHash'], `${label}.sourceProposal`);
      identity(source.id, 'sourceProposal.id');
      identity(source.manuscriptHash, 'sourceProposal.manuscriptHash');
    }
  } else if (kind === 'thread.link-scene') {
    exactKeys(row, ['id', 'evidenceIds', 'assessment', 'kind', 'precondition', 'target', 'relation', 'note'], label);
    precondition(row.precondition, `${label}.precondition`);
    const target = assertRecord(row.target, `${label}.target`);
    exactKeys(target, ['threadId', 'sceneId'], `${label}.target`);
    identity(target.threadId, `${label}.target.threadId`);
    identity(target.sceneId, `${label}.target.sceneId`);
    if (!['planted', 'advanced', 'payoff'].includes(String(row.relation))) fail(`${label}.relation is invalid`);
    if (row.note !== undefined && (typeof row.note !== 'string' || row.note.length > 10_000)) fail(`${label}.note is invalid`);
  } else {
    exactKeys(row, ['id', 'evidenceIds', 'assessment', 'kind', 'precondition', 'target', 'note'], label);
    precondition(row.precondition, `${label}.precondition`);
    const target = assertRecord(row.target, `${label}.target`);
    exactKeys(target, ['from', 'to', 'kind'], `${label}.target`);
    identity(target.from, `${label}.target.from`);
    identity(target.to, `${label}.target.to`);
    identity(target.kind, `${label}.target.kind`);
    if (row.note !== undefined && (typeof row.note !== 'string' || row.note.length > 10_000)) fail(`${label}.note is invalid`);
  }
  return row as NarrativeOperation;
}
function targetKey(operation: NarrativeOperation): string {
  const target = operation.target as ObjectValue;
  switch (operation.kind) {
    case 'manuscript.replace-range':
      return `manuscript:${target.manuscriptId}`;
    case 'entity.create':
    case 'entity.update':
      return `entity:${target.entityId}`;
    case 'scene.create':
    case 'scene.update':
      return `entity:${target.sceneId}`;
    case 'scene.insert':
      return `scene-insert:${target.sceneId}`;
    case 'state.append-event':
      return `state-event:${JSON.stringify([target.sceneId, target.eventId])}`;
    case 'thread.link-scene':
      return `thread-scene:${JSON.stringify([target.threadId, target.sceneId])}`;
    default:
      return `reference:${JSON.stringify([target.from, target.to, target.kind])}`;
  }
}
function validateChangeSet(value: unknown, context: ModuleActionContext): NarrativeChangeSet {
  const row = assertRecord(value, 'NarrativeChangeSet');
  exactKeys(
    row,
    ['schemaVersion', 'id', 'projectId', 'goal', 'status', 'assessment', 'operations', 'evidence', 'diagnostics'],
    'NarrativeChangeSet',
  );
  if (row.schemaVersion !== 1) fail('Unsupported NarrativeChangeSet version');
  const id = identity(row.id, 'id');
  const projectId = identity(row.projectId, 'projectId');
  if (projectId !== context.projectId)
    fail('NarrativeChangeSet projectId does not match the active project', 'operation_precondition_conflict');
  if (typeof row.goal !== 'string' || !row.goal.length || row.goal.length > 10_000) fail('NarrativeChangeSet goal is invalid');
  if (row.status !== 'proposed') fail('Only a proposed NarrativeChangeSet can be submitted');
  assessment(row.assessment, 'assessment');
  if (!Array.isArray(row.operations) || row.operations.length < 1 || row.operations.length > 64)
    fail('NarrativeChangeSet operations must contain 1 to 64 operations');
  if (!Array.isArray(row.evidence) || row.evidence.length > 256) fail('NarrativeChangeSet evidence must contain at most 256 items');
  const evidence = row.evidence.map(validateEvidence);
  const evidenceIds = new Set<string>();
  for (const item of evidence) {
    const evidenceId = item.id as string;
    if (evidenceIds.has(evidenceId)) fail('NarrativeChangeSet has duplicate evidence IDs');
    evidenceIds.add(evidenceId);
  }
  const operations = row.operations.map(validateOperation);
  const opIds = new Set<string>();
  const targets = new Set<string>();
  for (const [index, op] of operations.entries()) {
    if (opIds.has(op.id)) fail(`Duplicate operation ID at operations[${index}]`);
    opIds.add(op.id);
    const target = targetKey(op);
    if (targets.has(target)) fail(`Conflicting target at operations[${index}]`);
    targets.add(target);
    for (const evidenceId of op.evidenceIds)
      if (!evidenceIds.has(evidenceId)) fail(`Operation ${op.id} refers to missing evidence ${evidenceId}`);
    if (op.kind === 'entity.create' || op.kind === 'scene.create') {
      const targetValue = op.target as ObjectValue;
      const values = op.values as ObjectValue;
      const entityId = String(targetValue.entityId ?? targetValue.sceneId);
      const type = op.kind === 'scene.create' ? 'scene' : String(targetValue.entityType);
      if (values.id !== undefined && values.id !== entityId) fail(`Operation ${op.id} has a mismatched values.id`);
      if (values.type !== undefined && values.type !== type) fail(`Operation ${op.id} has a mismatched values.type`);
    }
    if (op.kind === 'scene.insert') {
      const targetValue = op.target as ObjectValue;
      const precedingCreate = operations
        .slice(0, index)
        .some(
          previous =>
            previous.kind === 'scene.create' &&
            (previous.target as ObjectValue).sceneId === targetValue.sceneId &&
            (previous.values as ObjectValue).chapter === targetValue.chapterId,
        );
      if (!precedingCreate) fail(`scene.insert ${op.id} must follow its matching scene.create`);
      const siblings = op.expectedSiblings as ObjectValue[];
      if (
        siblings.some(sibling => sibling.id === targetValue.sceneId) ||
        new Set(siblings.map(sibling => sibling.id)).size !== siblings.length
      )
        fail(`scene.insert ${op.id} has invalid expected siblings`);
    }
    if (op.kind === 'state.append-event') {
      const targetValue = op.target as ObjectValue;
      const event = op.event as ObjectValue;
      if (event.sceneId !== targetValue.sceneId || event.eventId !== targetValue.eventId)
        fail(`state.append-event ${op.id} target does not match event`);
    }
  }
  const diagnostics = assertRecord(row.diagnostics, 'diagnostics');
  exactKeys(diagnostics, ['before', 'after'], 'diagnostics');
  for (const field of ['before', 'after'] as const) {
    if (diagnostics[field] === null) continue;
    const item = assertRecord(diagnostics[field], `diagnostics.${field}`);
    exactKeys(item, ['id', 'revision'], `diagnostics.${field}`);
    identity(item.id, `diagnostics.${field}.id`);
    identity(item.revision, `diagnostics.${field}.revision`);
  }
  assertJson(row, 'NarrativeChangeSet');
  if (JSON.stringify(row).length > 1_000_000) fail('NarrativeChangeSet exceeds the source size limit');
  return {
    schemaVersion: 1,
    id,
    projectId,
    goal: row.goal,
    status: 'proposed',
    assessment: row.assessment as ObjectValue,
    operations,
    evidence,
    diagnostics,
  };
}

export function identifyNarrativeChangeSet(context: ModuleActionContext, rawInput: unknown): NarrativeChangeSetIdentity {
  const sourceObject = assertRecord(rawInput, 'NarrativeChangeSet');
  const changeSet = validateChangeSet(rawInput, context);
  return {
    changeSetId: changeSet.id,
    coreProposalId: coreProposalId(changeSet.id),
    sourceFingerprint: createHash('sha256').update(canonicalJson(sourceObject), 'utf8').digest('hex'),
    operationIds: changeSet.operations.map(operation => operation.id),
  };
}

/** Verify an existing Core proposal against `source.narrative-change-set.v1` evidence for idempotent replay. */
export function verifyNarrativeChangeSetReplay(
  existingData: unknown,
  source: NarrativeChangeSetIdentity,
): { summary: NarrativeChangeSetSummary; proposal: ChangeProposal } {
  const envelope = (existingData as { proposal?: { payloadComplete?: boolean; proposal?: unknown } }).proposal;
  if (envelope?.payloadComplete === false) {
    throw Object.assign(
      new Error(
        'The complete original Story change proposal payload is unavailable; it cannot be reconstructed from the accepted subset',
      ),
      { code: 'PROPOSAL_PAYLOAD_UNAVAILABLE' },
    );
  }
  const prior = envelope?.proposal;
  if (!isRecord(prior) || !Array.isArray(prior.evidence)) {
    throw Object.assign(new Error('Existing Core proposal has no Story source identity evidence'), {
      code: 'change_set_identity_conflict',
    });
  }
  const evidenceItem = prior.evidence.find(item => isRecord(item) && item.kind === NARRATIVE_CHANGE_SET_EVIDENCE_KIND);
  const details = isRecord(evidenceItem) && isRecord(evidenceItem.details) ? evidenceItem.details : undefined;
  if (
    prior.id !== source.coreProposalId ||
    details?.sourceFingerprint !== source.sourceFingerprint ||
    details.coreProposalId !== source.coreProposalId ||
    !isRecord(details.operationMap)
  ) {
    throw Object.assign(new Error('This NarrativeChangeSet ID is already bound to a different source payload'), {
      code: 'change_set_identity_conflict',
    });
  }
  const operationMap = details.operationMap;
  const sourceOperationIds = source.operationIds;
  if (
    Object.keys(operationMap).length !== sourceOperationIds.length ||
    sourceOperationIds.some(id => typeof operationMap[id] !== 'string') ||
    Object.values(operationMap).some(id => typeof id !== 'string')
  ) {
    throw Object.assign(new Error('Existing Story proposal has an incomplete source operation mapping'), {
      code: 'change_set_identity_conflict',
    });
  }
  if (typeof details.submittedAt !== 'string' || Number.isNaN(Date.parse(details.submittedAt))) {
    throw Object.assign(new Error('Existing Story proposal is missing its source submission timestamp'), {
      code: 'change_set_identity_conflict',
    });
  }
  for (const field of ['dependencies', 'resultIds', 'resultPaths', 'resultRevisions', 'affectedEntities'] as const) {
    if (!isRecord(details[field])) {
      throw Object.assign(new Error(`Existing Story proposal is missing ${field} evidence`), {
        code: 'change_set_identity_conflict',
      });
    }
  }
  return {
    summary: {
      changeSetId: source.changeSetId,
      proposalId: source.coreProposalId,
      coreProposalId: source.coreProposalId,
      submittedAt: details.submittedAt,
      operationIds: sourceOperationIds.map(id => operationMap[id] as string),
      operationMap: operationMap as Record<string, string>,
      dependencies: details.dependencies as Record<string, string[]>,
      resultIds: details.resultIds as Record<string, string>,
      resultPaths: details.resultPaths as Record<string, string[]>,
      resultRevisions: details.resultRevisions as Record<string, string>,
      affectedEntities: details.affectedEntities as Record<string, Array<{ id: string; revision: string }>>,
      sourceFingerprint: source.sourceFingerprint,
      replayed: true,
    },
    proposal: prior as unknown as ChangeProposal,
  };
}

function revisionOf(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
function workEntity(entity: StoryEntity): WorkEntity {
  return {
    id: entity.id,
    type: entity.type,
    filePath: entity.filePath,
    raw: structuredClone(entity.raw),
    ...(entity.body !== undefined ? { body: entity.body } : {}),
  };
}
function assertPrecondition(entity: WorkEntity | undefined, condition: ObjectValue, label: string): void {
  if (condition.kind === 'absent') {
    if (entity) fail(`${label} already exists`, 'operation_precondition_conflict');
    return;
  }
  if (!entity) fail(`${label} does not exist`, 'operation_precondition_conflict');
  const actual =
    condition.kind === 'content-hash' && entity.type === 'manuscript' ? fnv1aHash(entity.body ?? '') : sourceEntityRevision(entity);
  if (actual !== condition.value) fail(`${label} revision does not match the selected Story snapshot`, 'operation_precondition_conflict');
}
function safeHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 48);
}
function coreProposalId(sourceId: string): string {
  return CORE_ID.test(sourceId) ? sourceId : `story-cs-${createHash('sha256').update(sourceId, 'utf8').digest('hex')}`;
}

function mapEvidence(changeSet: NarrativeChangeSet, story: LoadedStorySnapshot, context: ModuleActionContext): ProposalEvidence[] {
  return changeSet.evidence.map(source => {
    const sourceId = String(source.sourceId);
    const entity = story.entities.get(sourceId);
    const path = entity?.filePath ?? (story.files.has(sourceId) ? sourceId : undefined);
    const revision = path ? (story.files.get(path)?.revision ?? null) : null;
    return {
      id: `story-evidence-${safeHash(`${changeSet.id}\0${source.id}`)}`,
      snapshot: context.reader.snapshot,
      module: 'story',
      kind: `source.${source.sourceKind}`,
      paths: path ? [{ path, revision }] : [],
      details: {
        changeSetId: changeSet.id,
        sourceEvidenceId: source.id,
      },
    };
  });
}
function evidenceIdMap(changeSet: NarrativeChangeSet): Map<string, string> {
  return new Map(changeSet.evidence.map(source => [String(source.id), `story-evidence-${safeHash(`${changeSet.id}\0${source.id}`)}`]));
}
function linkedEvidenceIds(op: NarrativeOperation, ids: Map<string, string>): string[] {
  return op.evidenceIds.map(id => ids.get(id)).filter((id): id is string => Boolean(id));
}
function makeOperation(
  context: ModuleActionContext,
  changeSetId: string,
  source: NarrativeOperation,
  reads: Map<string, string | null>,
  writes: Map<string, StoryWrite>,
  evidenceIds: string[],
  readScopes?: Awaited<ReturnType<typeof storyEntityScopes>>,
): ChangeOperation {
  const operationId = `story-cs-${safeHash(`${context.projectId}\0${changeSetId}\0${source.id}`)}`;
  const effect: ChangeOperation['effect'] =
    source.kind === 'manuscript.replace-range'
      ? 'manuscript'
      : source.kind === 'scene.create' || source.kind === 'scene.insert' || source.kind === 'entity.create'
        ? 'structure'
        : 'metadata';
  return {
    id: operationId,
    generation: 0,
    projectId: context.reader.snapshot.projectId,
    baseProjectVersion: context.reader.snapshot.projectVersion,
    effect,
    reads: [...reads].map(([path, revision]) => ({ path, revision })),
    ...(readScopes ? { readScopes } : {}),
    writes: [...writes].map(([path, write]) => ({
      path,
      revision: write.revision,
      content: write.content,
      ...(write.textChanges === undefined ? {} : { textChanges: write.textChanges.map(change => ({ ...change })) }),
    })),
    message: `Story change set ${source.id}: ${source.kind}`,
    evidenceIds,
  };
}
function setFileWrite(
  files: Map<string, VirtualFile>,
  reads: Map<string, string | null>,
  writes: Map<string, StoryWrite>,
  path: string,
  content: string,
  textChanges?: StoryWrite['textChanges'],
): void {
  const prior = files.get(path);
  const revision = reads.has(path) ? (reads.get(path) ?? null) : (prior?.revision ?? null);
  reads.set(path, revision);
  writes.set(path, { revision, content, ...(textChanges === undefined ? {} : { textChanges }) });
  files.set(path, { content, revision: revisionOf(content) });
}
function writeEntity(
  entity: WorkEntity,
  content: string,
  files: Map<string, VirtualFile>,
  reads: Map<string, string | null>,
  writes: Map<string, StoryWrite>,
): void {
  setFileWrite(files, reads, writes, entity.filePath, content);
}
function validateEntityValues(
  type: string,
  id: string,
  values: ObjectValue,
  entities: Map<string, WorkEntity>,
  duplicateIds: ReadonlyMap<string, readonly string[]>,
): ObjectValue {
  if (!STORY_ENTITY_TYPES.has(type as StoryEntityType)) fail(`Entity creation type is unsupported: ${type}`);
  const raw: ObjectValue = { ...values, id, type };
  sanitizeEntityLabels(raw);
  validateEntityReferences(entities, raw, { omitId: id, duplicateIds, errorCode: 'operation_precondition_conflict' });
  return raw;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as ObjectValue;
  return `{${Object.keys(record)
    .filter(key => record[key] !== undefined)
    .sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}
function resultIdentity(operation: NarrativeOperation): string {
  const target = operation.target as ObjectValue;
  switch (operation.kind) {
    case 'manuscript.replace-range':
      return String(target.manuscriptId);
    case 'entity.create':
    case 'entity.update':
      return String(target.entityId);
    case 'scene.create':
    case 'scene.update':
    case 'scene.insert':
      return String(target.sceneId);
    case 'state.append-event':
      return String(target.eventId);
    case 'thread.link-scene':
      return JSON.stringify([target.threadId, target.sceneId, operation.relation]);
    default:
      return JSON.stringify([target.from, target.to, target.kind]);
  }
}

/** Convert a validated source v1 change set into snapshot-bound Core operations without mutating files. */
export async function buildNarrativeChangeProposal(
  context: ModuleActionContext,
  rawInput: unknown,
  preparedIdentity?: NarrativeChangeSetIdentity,
): Promise<{
  proposalId: string;
  summary: NarrativeChangeSetSummary;
  operations: ChangeOperation[];
  evidence: ProposalEvidence[];
}> {
  const sourceObject = assertRecord(rawInput, 'NarrativeChangeSet');
  const changeSet = validateChangeSet(rawInput, context);
  const resolvedIdentity = preparedIdentity ?? identifyNarrativeChangeSet(context, rawInput);
  const mappedCoreProposalId = resolvedIdentity.coreProposalId;
  const sourceFingerprint = resolvedIdentity.sourceFingerprint;
  const submittedAt = new Date().toISOString();
  const story = await readStorySnapshot(context.reader);
  const entities = new Map([...story.entities].map(([id, entity]) => [id, workEntity(entity)]));
  const files = new Map<string, VirtualFile>(
    [...story.files].map(([path, file]) => [path, { content: file.content, revision: file.revision }]),
  );
  const evidence = mapEvidence(changeSet, story, context);
  const evidenceIds = evidenceIdMap(changeSet);
  const operations: ChangeOperation[] = [];
  const operationMap: Record<string, string> = {};
  const dependencies: Record<string, string[]> = {};
  const resultIds: Record<string, string> = {};
  const resultPaths: Record<string, string[]> = {};
  const resultRevisions: Record<string, string> = {};
  const affectedEntities: Record<string, Array<{ id: string; revision: string }>> = {};
  const createdScenes = new Map<string, string>();
  for (const op of changeSet.operations) {
    const readScopes =
      op.kind === 'entity.create' || op.kind === 'scene.create' ? await storyEntityScopes(context.reader, files) : undefined;
    const target = op.target as ObjectValue;
    const condition = op.precondition as ObjectValue;
    const reads = new Map<string, string | null>();
    const writes = new Map<string, StoryWrite>();
    const findUnique = (id: string): WorkEntity | undefined => {
      if (story.duplicateIds.has(id)) fail(`Duplicate entity ID in Story snapshot: ${id}`, 'operation_precondition_conflict');
      return entities.get(id);
    };
    const requireTarget = (id: string, label: string): WorkEntity => {
      const entity = findUnique(id);
      if (!entity) fail(`${label} not found: ${id}`, 'operation_precondition_conflict');
      return entity;
    };
    const addEntityRead = (entity: WorkEntity): void => {
      const file = files.get(entity.filePath);
      reads.set(entity.filePath, file?.revision ?? null);
    };
    const addReferenceReads = (raw: ObjectValue): void => {
      for (const id of referencedEntityIds(raw)) {
        if (id === raw.id) continue;
        addEntityRead(requireTarget(id, 'Referenced entity'));
      }
    };
    const appendRelation = (from: WorkEntity, to: WorkEntity, kind: string, duplicateMessage: string): void => {
      assertPrecondition(from, condition, `${from.type === 'thread' ? 'Thread' : 'Entity'} ${from.id}`);
      addEntityRead(from);
      addEntityRead(to);
      if (containsEntityLink(from.raw, to.id, kind)) fail(duplicateMessage, 'operation_precondition_conflict');
      if (!relationDirectionAllowed(from, to, kind)) {
        fail('The thread relation direction is unsupported', 'operation_precondition_conflict');
      }
      const relation = makeStoryRelation(to.id, kind, typeof op.note === 'string' ? op.note : undefined);
      const existingRelations = Array.isArray(from.raw.relations) ? (from.raw.relations as unknown[]) : [];
      const nextRaw = { ...from.raw, relations: [...existingRelations, relation] };
      from.raw = nextRaw;
      writeEntity(from, serializeEntityYaml(nextRaw), files, reads, writes);
    };
    if (op.kind === 'manuscript.replace-range') {
      const manuscript = requireTarget(String(target.manuscriptId), 'Manuscript');
      const scene = requireTarget(String(target.sceneId), 'Scene');
      if (
        manuscript.type !== 'manuscript' ||
        scene.type !== 'scene' ||
        scene.raw.manuscript !== manuscript.filePath ||
        manuscript.body === undefined
      )
        fail('Manuscript and scene do not match', 'operation_precondition_conflict');
      assertPrecondition(manuscript, condition, `Manuscript ${manuscript.id}`);
      addEntityRead(manuscript);
      addEntityRead(scene);
      const manuscriptFile = files.get(manuscript.filePath);
      if (!manuscriptFile) fail(`Manuscript file not found: ${manuscript.filePath}`);
      const { prefix, body: rawBody } = splitManuscriptMarkdown(manuscriptFile.content);
      const replacementRange = op.range as ObjectValue;
      const start = Number(replacementRange.start);
      const end = Number(replacementRange.end);
      if (end > rawBody.trim().length) fail('Manuscript replacement range exceeds the selected body', 'operation_precondition_conflict');
      const leftTrim = rawBody.length - rawBody.trimStart().length;
      const replacement = String(op.replacement);
      const body = rawBody.slice(0, leftTrim + start) + replacement + rawBody.slice(leftTrim + end);
      setFileWrite(files, reads, writes, manuscript.filePath, prefix + body, [
        { fromUtf16: prefix.length + leftTrim + start, toUtf16: prefix.length + leftTrim + end, insert: replacement },
      ]);
      manuscript.body = body.trim();
    } else if (op.kind === 'entity.create' || op.kind === 'scene.create') {
      const id = String(op.kind === 'scene.create' ? target.sceneId : target.entityId);
      const type = op.kind === 'scene.create' ? 'scene' : String(target.entityType);
      if (op.kind === 'entity.create' && (type === 'scene' || !STORY_ENTITY_TYPES.has(type as StoryEntityType))) {
        fail(`Entity creation type is unsupported: ${type}`);
      }
      assertPrecondition(findUnique(id), condition, `Entity ${id}`);
      const raw = validateEntityValues(type, id, op.values as ObjectValue, entities, story.duplicateIds);
      addReferenceReads(raw);
      const path = pathForEntity(type, id, raw);
      if (files.has(path)) fail(`Entity file already exists: ${path}`, 'operation_precondition_conflict');
      validateNewRelationDirections([], raw.relations, { type }, entities, 'operation_precondition_conflict');
      if (op.kind === 'scene.create' && op.collectionRevision !== undefined) {
        if (entityCollectionRevision(entities.values()) !== op.collectionRevision)
          fail('Scene creation collection revision is stale', 'operation_precondition_conflict');
        for (const entity of entities.values()) addEntityRead(entity);
      }
      if (op.kind === 'scene.create') {
        const parent = requireTarget(String(raw.chapter), 'Chapter');
        if (parent.type !== 'chapter') fail('Scene chapter must reference a chapter', 'operation_precondition_conflict');
        if (parent.raw.volume !== raw.volume)
          fail('Scene chapter does not belong to the requested volume', 'operation_precondition_conflict');
      }
      if (op.kind === 'entity.create' && type === 'chapter') {
        const parent = requireTarget(String(raw.volume), 'Volume');
        if (parent.type !== 'volume') fail('Chapter volume must reference a volume', 'operation_precondition_conflict');
      }
      if ((type === 'chapter' || type === 'scene') && (raw.order === undefined || raw.order === null)) {
        raw.order = nextSiblingOrder(entities.values(), type, type === 'chapter' ? raw.volume : raw.chapter);
      }
      const entity: WorkEntity = {
        id,
        type: type as StoryEntityType,
        filePath: path,
        raw,
        ...(typeof raw.body === 'string' ? { body: raw.body } : {}),
      };
      setFileWrite(files, reads, writes, path, serializeEntityYaml(raw));
      entities.set(id, entity);
      if (op.kind === 'scene.create') {
        const manuscriptPath = sceneManuscriptPath(String(raw.volume), String(raw.chapter), id);
        if (files.has(manuscriptPath)) fail(`Manuscript file already exists: ${manuscriptPath}`, 'operation_precondition_conflict');
        raw.manuscript = manuscriptPath;
        setFileWrite(files, reads, writes, path, serializeEntityYaml(raw));
        setFileWrite(files, reads, writes, manuscriptPath, sceneManuscriptStub(id, raw.title));
        createdScenes.set(id, op.id);
      }
    } else if (op.kind === 'entity.update' || op.kind === 'scene.update') {
      const id = String(op.kind === 'scene.update' ? target.sceneId : target.entityId);
      const entity = requireTarget(id, 'Entity');
      if (op.kind === 'scene.update' && entity.type !== 'scene') fail(`Entity ${id} is not a scene`, 'operation_precondition_conflict');
      if (op.kind === 'entity.update' && ['scene', 'manuscript'].includes(entity.type))
        fail(`Entity ${id} cannot be updated through entity.update`, 'operation_precondition_conflict');
      assertPrecondition(entity, condition, `Entity ${id}`);
      addEntityRead(entity);
      const changes = op.changes as ObjectValue;
      const nextRaw: ObjectValue = { ...entity.raw, ...changes, id: entity.id, type: entity.type };
      for (const [key, value] of Object.entries(changes)) if (value === null) delete nextRaw[key];
      validateEntityReferences(entities, nextRaw, {
        omitId: entity.id,
        duplicateIds: story.duplicateIds,
        errorCode: 'operation_precondition_conflict',
      });
      validateNewRelationDirections(entity.raw.relations, nextRaw.relations, entity, entities, 'operation_precondition_conflict');
      addReferenceReads(nextRaw);
      entity.raw = nextRaw;
      writeEntity(entity, serializeEntityYaml(nextRaw), files, reads, writes);
    } else if (op.kind === 'scene.insert') {
      const sceneId = String(target.sceneId);
      const chapterId = String(target.chapterId);
      const chapter = requireTarget(chapterId, 'Chapter');
      const scene = requireTarget(sceneId, 'Scene');
      if (chapter.type !== 'chapter' || scene.type !== 'scene' || scene.raw.chapter !== chapterId)
        fail('scene.insert target does not belong to the named chapter', 'operation_precondition_conflict');
      assertPrecondition(chapter, condition, `Chapter ${chapterId}`);
      addEntityRead(chapter);
      const expected = (op.expectedSiblings as ObjectValue[])
        .map(item => ({ id: String(item.id), revision: String(item.revision) }))
        .sort((a, b) => a.id.localeCompare(b.id));
      const siblings = [...entities.values()]
        .filter(entity => entity.type === 'scene' && entity.raw.chapter === chapterId && entity.id !== sceneId)
        .map(entity => ({ id: entity.id, revision: sourceEntityRevision(entity) }))
        .sort((a, b) => a.id.localeCompare(b.id));
      if (JSON.stringify(expected) !== JSON.stringify(siblings))
        fail('Scene insertion sibling revisions are stale', 'operation_precondition_conflict');
      for (const sibling of entities.values()) if (sibling.type === 'scene' && sibling.raw.chapter === chapterId) addEntityRead(sibling);
      for (const [position, id] of orderChapterScenesWithInsertion(entities.values(), chapterId, sceneId, Number(op.position)).entries()) {
        const entity = requireTarget(id, 'Scene');
        entity.raw = { ...entity.raw, order: position + 1 };
        writeEntity(entity, serializeEntityYaml(entity.raw), files, reads, writes);
      }
      const createId = createdScenes.get(sceneId);
      if (!createId) fail('scene.insert depends on a scene.create operation in this change set');
      dependencies[op.id] = [createId];
    } else if (op.kind === 'state.append-event') {
      const scene = requireTarget(String(target.sceneId), 'Scene');
      const event = op.event as ObjectValue;
      if (scene.type !== 'scene') fail('State events can only be appended to a scene', 'operation_precondition_conflict');
      assertPrecondition(scene, condition, `Scene ${scene.id}`);
      addEntityRead(scene);
      if (event.sceneId !== scene.id || event.eventId !== target.eventId) fail('State event target mismatch');
      const events = Array.isArray(scene.raw.state_events) ? (scene.raw.state_events as unknown[]) : [];
      if (events.some(item => isRecord(item) && item.eventId === event.eventId))
        fail(`State event already exists: ${String(event.eventId)}`, 'operation_precondition_conflict');
      if (
        listRuleStateEvents(story).data.some(
          prior => prior.kind === event.kind && prior.subject === event.subject && prior.object !== event.object,
        )
      ) {
        fail('State event conflicts with an existing rule event', 'operation_precondition_conflict');
      }
      if (op.sourceProposal !== undefined) {
        const sourceProposal = op.sourceProposal as ObjectValue;
        const { rows: proposalRows, revision: proposalRevision } = await readStateProposals(
          context.reader,
          'operation_precondition_conflict',
        );
        const storedRow = proposalRows.find(row => row.id === sourceProposal.id);
        if (!storedRow) fail(`State proposal not found: ${String(sourceProposal.id)}`, 'operation_precondition_conflict');
        const proposal = normalizeStoredProposal(storedRow, 'operation_precondition_conflict');
        const sourceScene = story.entities.get(scene.id);
        const manuscript = sourceScene?.type === 'scene' ? findSceneManuscript(story.entities.values(), sourceScene) : undefined;
        const manuscriptHash = manuscript?.body === undefined ? undefined : fnv1aHash(manuscript.body);
        assertStateProposalFresh(proposal, manuscriptHash, {
          expectedHash: String(sourceProposal.manuscriptHash),
          expectedEvent: event,
          statusErrorCode: 'operation_precondition_conflict',
          staleErrorCode: 'operation_precondition_conflict',
        });
        reads.set(STATE_PROPOSALS_PATH, proposalRevision);
      }
      const { subject, object } = validateStateEventReferences(event, entities, {
        duplicateIds: story.duplicateIds,
        errorCode: 'operation_precondition_conflict',
      });
      addEntityRead(subject);
      if (object) addEntityRead(object);
      scene.raw = { ...scene.raw, state_events: [...events, event] };
      writeEntity(scene, serializeEntityYaml(scene.raw), files, reads, writes);
    } else if (op.kind === 'thread.link-scene') {
      const thread = requireTarget(String(target.threadId), 'Thread');
      const scene = requireTarget(String(target.sceneId), 'Scene');
      if (thread.type !== 'thread' || scene.type !== 'scene')
        fail('Thread and scene references have invalid types', 'operation_precondition_conflict');
      if (op.relation === 'advanced') fail('Source apply does not support advanced thread links', 'feature_unsupported');
      appendRelation(thread, scene, String(op.relation), 'Thread already has this scene relation');
    } else {
      appendRelation(
        requireTarget(String(target.from), 'Reference source'),
        requireTarget(String(target.to), 'Reference target'),
        String(target.kind),
        'Reference already exists',
      );
    }
    if (reads.size > 512 || writes.size > 256) fail(`Operation ${op.id} exceeds Core file operation limits`);
    const operation = makeOperation(context, changeSet.id, op, reads, writes, linkedEvidenceIds(op, evidenceIds), readScopes);
    if (!operation.writes.length) fail(`Operation ${op.id} does not produce a Story write`);
    operationMap[op.id] = operation.id;
    if (readScopes) {
      const prefixes = readScopes.map(scope => scope.prefix);
      const priorWriters = operations.filter(prior =>
        prior.writes.some(write => prefixes.some(prefix => write.path === prefix || write.path.startsWith(`${prefix}/`))),
      );
      const sourceDependencies = priorWriters
        .map(prior => Object.entries(operationMap).find(([, operationId]) => operationId === prior.id)?.[0])
        .filter((sourceId): sourceId is string => sourceId !== undefined);
      if (sourceDependencies.length) dependencies[op.id] = [...new Set([...(dependencies[op.id] ?? []), ...sourceDependencies])];
    }
    resultIds[op.id] = resultIdentity(op);
    resultPaths[op.id] = operation.writes.map(write => write.path);
    const targetEntityId = resultEntityId(op);
    const targetEntity = entities.get(targetEntityId);
    if (!targetEntity) fail(`Operation ${op.id} result entity is unavailable: ${targetEntityId}`);
    resultRevisions[op.id] = sourceEntityRevision(targetEntity);
    if (op.kind === 'scene.insert') {
      const writtenPaths = new Set(resultPaths[op.id]);
      affectedEntities[op.id] = [...entities.values()]
        .filter(entity => entity.type === 'scene' && writtenPaths.has(entity.filePath))
        .map(entity => ({ id: entity.id, revision: sourceEntityRevision(entity) }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    operations.push(operation);
  }
  if (new Set(operations.map(op => op.id)).size !== operations.length) fail('NarrativeChangeSet produced duplicate Core operation IDs');
  const metadataEvidenceId = `story-changeset-${safeHash(changeSet.id)}`;
  for (const operation of operations) operation.evidenceIds = [...new Set([...(operation.evidenceIds ?? []), metadataEvidenceId])];
  evidence.push({
    id: metadataEvidenceId,
    snapshot: context.reader.snapshot,
    module: 'story',
    kind: NARRATIVE_CHANGE_SET_EVIDENCE_KIND,
    paths: [],
    details: {
      sourceChangeSet: sourceObject,
      sourceFingerprint,
      submittedAt,
      coreProposalId: mappedCoreProposalId,
      operationMap,
      dependencies,
      resultIds,
      resultPaths,
      resultRevisions,
      affectedEntities,
    },
  });
  const evidenceBytes = Buffer.byteLength(JSON.stringify(evidence), 'utf8');
  if (evidenceBytes > 1_000_000) fail('NarrativeChangeSet source evidence exceeds the Core proposal evidence limit');
  return {
    proposalId: mappedCoreProposalId,
    summary: {
      changeSetId: changeSet.id,
      proposalId: mappedCoreProposalId,
      coreProposalId: mappedCoreProposalId,
      submittedAt,
      operationIds: operations.map(op => op.id),
      operationMap,
      dependencies,
      resultIds,
      resultPaths,
      resultRevisions,
      affectedEntities,
      sourceFingerprint,
      replayed: false,
    },
    operations,
    evidence,
  };
}

function resultEntityId(operation: NarrativeOperation): string {
  const target = operation.target as ObjectValue;
  switch (operation.kind) {
    case 'manuscript.replace-range':
      return String(target.manuscriptId);
    case 'entity.create':
    case 'entity.update':
      return String(target.entityId);
    case 'scene.create':
    case 'scene.update':
    case 'scene.insert':
      return String(target.sceneId);
    case 'state.append-event':
      return String(target.sceneId);
    case 'thread.link-scene':
      return String(target.threadId);
    default:
      return String(target.from);
  }
}
