import { createHash } from 'node:crypto';
import type { ProposalEvidence } from '@codexia/contracts';
import { orderKeyAt } from '@codexia/contracts';
import { splitManuscriptMarkdown } from '@codexia/contracts/manuscript';
import { NARRATIVE_SOURCE_EVIDENCE_BYTES, type NarrativeChangeSet } from '@codexia/contracts/narrative-change-set';
import { coreProposalIdForChangeSet } from '@codexia/contracts/narrative-reference';
import { fnv1aHash } from '@codexia/contracts/text-hash';
import {
  assertStateProposalFresh,
  entityCollectionRevision,
  normalizeStoredProposal,
  readStateProposals,
  sourceEntityRevision,
} from './actions/support.js';
import type { ProposedWrite, StoryContext } from './changes.js';
import { findStateEventIdentityConflict } from './domain/index.js';
import type { StoryEntity, StoryEntityType } from './domain/types.js';
import {
  applyEntityPatch,
  bindSceneManuscript,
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
  serializeEntityYaml,
  validateEntityReferences,
  validateNewRelationDirections,
  validateStateEventReferences,
  validateStateEventSemantics,
} from './operations.js';
import { findSceneManuscript, type LoadedStorySnapshot, readStorySnapshot } from './snapshot.js';

export const NARRATIVE_CHANGE_SET_EVIDENCE_KIND = 'source.narrative-change-set.v1';

type NarrativeOperation = ObjectValue & { id: string; kind: string; evidenceIds: string[]; assessment: ObjectValue };
type VirtualFile = { content: string; revision: string | null };
type WorkEntity = { id: string; type: StoryEntityType; filePath: string; raw: ObjectValue; body?: string };

export interface NarrativeChangeSetIdentity {
  changeSetId: string;
  proposalId: string;
  sourceFingerprint: string;
  operationIds: string[];
}

export interface NarrativeChangeSetSummary {
  changeSetId: string;
  proposalId: string;
  submittedAt: string;
  operationIds: string[];
  resultIds: Record<string, string>;
  resultPaths: Record<string, string[]>;
  resultRevisions: Record<string, string>;
  affectedEntities: Record<string, Array<{ id: string; revision: string }>>;
  sourceFingerprint: string;
  replayed: boolean;
}

function fail(message: string, code = 'invalid_input'): never {
  throw Object.assign(new TypeError(message), { code });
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
function validateChangeSet(row: NarrativeChangeSet, context: StoryContext): void {
  if (row.projectId !== context.projectId)
    fail('NarrativeChangeSet projectId does not match the active project', 'operation_precondition_conflict');
  if (row.status !== 'proposed') fail('Only a proposed NarrativeChangeSet can be submitted');
  const evidence = row.evidence;
  const evidenceIds = new Set<string>();
  for (const item of evidence) {
    const evidenceId = item.id as string;
    if (evidenceIds.has(evidenceId)) fail('NarrativeChangeSet has duplicate evidence IDs');
    evidenceIds.add(evidenceId);
  }
  const operations = row.operations;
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
    if (op.kind === 'entity.update' || op.kind === 'scene.update') {
      if ('id' in op.changes || 'type' in op.changes) fail(`Operation ${op.id} changes is invalid`);
    }
    if (op.kind === 'state.append-event') {
      validateStateEventSemantics(op.event.kind, op.event.object, op.event.payload);
      const targetValue = op.target as ObjectValue;
      const event = op.event as ObjectValue;
      if (event.sceneId !== targetValue.sceneId || event.eventId !== targetValue.eventId)
        fail(`state.append-event ${op.id} target does not match event`);
    }
  }
}

export function identifyNarrativeChangeSet(context: StoryContext, changeSet: NarrativeChangeSet): NarrativeChangeSetIdentity {
  validateChangeSet(changeSet, context);
  return {
    changeSetId: changeSet.id,
    proposalId: coreProposalIdForChangeSet(changeSet.id),
    sourceFingerprint: createHash('sha256').update(canonicalJson(changeSet), 'utf8').digest('hex'),
    operationIds: changeSet.operations.map(operation => operation.id),
  };
}

/** Verify a registered ChangeSet against `source.narrative-change-set.v1` evidence for idempotent replay. */
export function verifyNarrativeChangeSetReplay(
  existing: NonNullable<Awaited<ReturnType<NonNullable<StoryContext['findChangeSet']>>>>,
  source: NarrativeChangeSetIdentity,
): NarrativeChangeSetSummary & { nativeChangeSet: typeof existing.reference } {
  const details = existing.evidence.find(item => item.kind === NARRATIVE_CHANGE_SET_EVIDENCE_KIND)?.details;
  if (!isRecord(details) || details.sourceFingerprint !== source.sourceFingerprint) {
    throw Object.assign(new Error('This NarrativeChangeSet ID is already bound to a different source payload'), {
      code: 'change_set_identity_conflict',
    });
  }
  const { submittedAt, resultIds, resultPaths, resultRevisions, affectedEntities } = details as unknown as NarrativeChangeSetSummary;
  return {
    changeSetId: source.changeSetId,
    proposalId: source.proposalId,
    submittedAt,
    operationIds: source.operationIds,
    resultIds,
    resultPaths,
    resultRevisions,
    affectedEntities,
    sourceFingerprint: source.sourceFingerprint,
    replayed: true,
    nativeChangeSet: existing.reference,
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

function mapEvidence(changeSet: NarrativeChangeSet, story: LoadedStorySnapshot, context: StoryContext): ProposalEvidence[] {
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
function setFileWrite(files: Map<string, VirtualFile>, writes: Map<string, string>, path: string, content: string): void {
  writes.set(path, content);
  files.set(path, { content, revision: revisionOf(content) });
}
function writeEntity(entity: WorkEntity, content: string, files: Map<string, VirtualFile>, writes: Map<string, string>): void {
  // A manuscript file holds the author's text, which entity YAML would replace.
  if (entity.type === 'manuscript')
    fail(`Entity ${entity.id} is a manuscript and has no entity metadata`, 'operation_precondition_conflict');
  setFileWrite(files, writes, entity.filePath, content);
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

/** Apply a validated source v1 change set to the snapshot's files, returning what it changes. */
export async function buildNarrativeChangeProposal(
  context: StoryContext,
  changeSet: NarrativeChangeSet,
  resolvedIdentity: NarrativeChangeSetIdentity,
): Promise<{
  summary: NarrativeChangeSetSummary;
  writes: ProposedWrite[];
  evidence: ProposalEvidence[];
}> {
  const { proposalId } = resolvedIdentity;
  const sourceFingerprint = resolvedIdentity.sourceFingerprint;
  const submittedAt = new Date().toISOString();
  const story = await readStorySnapshot(context.reader);
  const entities = new Map([...story.entities].map(([id, entity]) => [id, workEntity(entity)]));
  const files = new Map<string, VirtualFile>(
    [...story.files].map(([path, file]) => [path, { content: file.content, revision: file.revision }]),
  );
  const evidence = mapEvidence(changeSet, story, context);
  const changes = new Map<string, string>();
  const resultIds: Record<string, string> = {};
  const resultPaths: Record<string, string[]> = {};
  const resultRevisions: Record<string, string> = {};
  const affectedEntities: Record<string, Array<{ id: string; revision: string }>> = {};
  const createdScenes = new Set<string>();
  for (const op of changeSet.operations) {
    const target = op.target as ObjectValue;
    const condition = op.precondition as ObjectValue;
    const writes = new Map<string, string>();
    const findUnique = (id: string): WorkEntity | undefined => {
      if (story.duplicateIds.has(id)) fail(`Duplicate entity ID in Story snapshot: ${id}`, 'operation_precondition_conflict');
      return entities.get(id);
    };
    const requireTarget = (id: string, label: string): WorkEntity => {
      const entity = findUnique(id);
      if (!entity) fail(`${label} not found: ${id}`, 'operation_precondition_conflict');
      return entity;
    };
    const assertReferences = (raw: ObjectValue): void => {
      for (const id of referencedEntityIds(raw)) if (id !== raw.id) requireTarget(id, 'Referenced entity');
    };
    const appendRelation = (from: WorkEntity, to: WorkEntity, kind: string, duplicateMessage: string): void => {
      assertPrecondition(from, condition, `${from.type === 'thread' ? 'Thread' : 'Entity'} ${from.id}`);
      if (containsEntityLink(from.raw, to.id, kind)) fail(duplicateMessage, 'operation_precondition_conflict');
      if (!relationDirectionAllowed(from, to, kind)) {
        fail('The thread relation direction is unsupported', 'operation_precondition_conflict');
      }
      const relation = makeStoryRelation(to.id, kind, 'note' in op ? op.note : undefined);
      const existingRelations = Array.isArray(from.raw.relations) ? (from.raw.relations as unknown[]) : [];
      const nextRaw = { ...from.raw, relations: [...existingRelations, relation] };
      from.raw = nextRaw;
      writeEntity(from, serializeEntityYaml(nextRaw), files, writes);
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
      const manuscriptFile = files.get(manuscript.filePath);
      if (!manuscriptFile) fail(`Manuscript file not found: ${manuscript.filePath}`);
      const { prefix, body: rawBody } = splitManuscriptMarkdown(manuscriptFile.content);
      const replacementRange = op.range as ObjectValue;
      const start = Number(replacementRange.start);
      const end = Number(replacementRange.end);
      if (end > rawBody.length) fail('Manuscript replacement range exceeds the selected body', 'operation_precondition_conflict');
      const replacement = String(op.replacement);
      const body = rawBody.slice(0, start) + replacement + rawBody.slice(end);
      setFileWrite(files, writes, manuscript.filePath, prefix + body);
      manuscript.body = body;
    } else if (op.kind === 'entity.create' || op.kind === 'scene.create') {
      const id = String(op.kind === 'scene.create' ? target.sceneId : target.entityId);
      const type = op.kind === 'scene.create' ? 'scene' : String(target.entityType);
      if (op.kind === 'entity.create' && (type === 'scene' || !STORY_ENTITY_TYPES.has(type as StoryEntityType))) {
        fail(`Entity creation type is unsupported: ${type}`);
      }
      assertPrecondition(findUnique(id), condition, `Entity ${id}`);
      const raw = validateEntityValues(type, id, op.values as ObjectValue, entities, story.duplicateIds);
      assertReferences(raw);
      const path = pathForEntity(type, id, raw);
      if (files.has(path)) fail(`Entity file already exists: ${path}`, 'operation_precondition_conflict');
      validateNewRelationDirections([], raw.relations, { type }, entities, 'operation_precondition_conflict');
      if (op.kind === 'scene.create' && op.collectionRevision !== undefined) {
        if (entityCollectionRevision(entities.values()) !== op.collectionRevision)
          fail('Scene creation collection revision is stale', 'operation_precondition_conflict');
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
      const manuscript = op.kind === 'scene.create' ? bindSceneManuscript(id, raw) : undefined;
      const entity: WorkEntity = {
        id,
        type: type as StoryEntityType,
        filePath: path,
        raw,
        ...(typeof raw.body === 'string' ? { body: raw.body } : {}),
      };
      setFileWrite(files, writes, path, serializeEntityYaml(raw));
      entities.set(id, entity);
      if (manuscript) {
        if (files.has(manuscript.path)) fail(`Manuscript file already exists: ${manuscript.path}`, 'operation_precondition_conflict');
        setFileWrite(files, writes, manuscript.path, manuscript.content);
        createdScenes.add(id);
      }
    } else if (op.kind === 'entity.update' || op.kind === 'scene.update') {
      const id = String(op.kind === 'scene.update' ? target.sceneId : target.entityId);
      const entity = requireTarget(id, 'Entity');
      if (op.kind === 'scene.update' && entity.type !== 'scene') fail(`Entity ${id} is not a scene`, 'operation_precondition_conflict');
      if (op.kind === 'entity.update' && ['scene', 'manuscript'].includes(entity.type))
        fail(`Entity ${id} cannot be updated through entity.update`, 'operation_precondition_conflict');
      assertPrecondition(entity, condition, `Entity ${id}`);
      const changes = op.changes as ObjectValue;
      const nextRaw = applyEntityPatch(entity, changes);
      validateEntityReferences(entities, nextRaw, {
        omitId: entity.id,
        duplicateIds: story.duplicateIds,
        errorCode: 'operation_precondition_conflict',
      });
      validateNewRelationDirections(entity.raw.relations, nextRaw.relations, entity, entities, 'operation_precondition_conflict');
      assertReferences(nextRaw);
      entity.raw = nextRaw;
      writeEntity(entity, serializeEntityYaml(nextRaw), files, writes);
    } else if (op.kind === 'scene.insert') {
      const sceneId = String(target.sceneId);
      const chapterId = String(target.chapterId);
      const chapter = requireTarget(chapterId, 'Chapter');
      const scene = requireTarget(sceneId, 'Scene');
      if (chapter.type !== 'chapter' || scene.type !== 'scene' || scene.raw.chapter !== chapterId)
        fail('scene.insert target does not belong to the named chapter', 'operation_precondition_conflict');
      assertPrecondition(chapter, condition, `Chapter ${chapterId}`);
      const expected = (op.expectedSiblings as ObjectValue[])
        .map(item => ({ id: String(item.id), revision: String(item.revision) }))
        .sort((a, b) => a.id.localeCompare(b.id));
      const siblings = [...entities.values()]
        .filter(entity => entity.type === 'scene' && entity.raw.chapter === chapterId && entity.id !== sceneId)
        .map(entity => ({ id: entity.id, revision: sourceEntityRevision(entity) }))
        .sort((a, b) => a.id.localeCompare(b.id));
      if (JSON.stringify(expected) !== JSON.stringify(siblings))
        fail('Scene insertion sibling revisions are stale', 'operation_precondition_conflict');
      const ordered = orderChapterScenesWithInsertion(
        entities.values(),
        chapterId,
        sceneId,
        Number(op.position),
        story.documentOrderByEntityId,
      );
      for (const [position, id] of ordered.entries()) {
        const entity = requireTarget(id, 'Scene');
        entity.raw = { ...entity.raw, order: orderKeyAt(position + 1) };
        writeEntity(entity, serializeEntityYaml(entity.raw), files, writes);
      }
      if (!createdScenes.has(sceneId)) fail('scene.insert depends on a scene.create operation in this change set');
    } else if (op.kind === 'state.append-event') {
      const scene = requireTarget(String(target.sceneId), 'Scene');
      const event = op.event as ObjectValue;
      if (scene.type !== 'scene') fail('State events can only be appended to a scene', 'operation_precondition_conflict');
      assertPrecondition(scene, condition, `Scene ${scene.id}`);
      if (event.sceneId !== scene.id || event.eventId !== target.eventId) fail('State event target mismatch');
      const events = Array.isArray(scene.raw.state_events) ? (scene.raw.state_events as unknown[]) : [];
      const identityConflict = findStateEventIdentityConflict({ ...story, entities }, event);
      if (identityConflict) fail(identityConflict, 'operation_precondition_conflict');
      if (op.sourceProposal !== undefined) {
        const sourceProposal = op.sourceProposal as ObjectValue;
        const { rows: proposalRows } = await readStateProposals(context.reader, 'operation_precondition_conflict');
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
      }
      validateStateEventReferences(event, entities, {
        duplicateIds: story.duplicateIds,
        errorCode: 'operation_precondition_conflict',
      });
      scene.raw = { ...scene.raw, state_events: [...events, event] };
      writeEntity(scene, serializeEntityYaml(scene.raw), files, writes);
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
    if (!writes.size) fail(`Operation ${op.id} does not produce a Story write`);
    for (const [path, content] of writes) changes.set(path, content);
    resultIds[op.id] = resultIdentity(op);
    resultPaths[op.id] = [...writes.keys()];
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
  }
  evidence.push({
    id: `story-changeset-${safeHash(changeSet.id)}`,
    snapshot: context.reader.snapshot,
    module: 'story',
    kind: NARRATIVE_CHANGE_SET_EVIDENCE_KIND,
    paths: [],
    details: {
      sourceChangeSet: changeSet,
      sourceFingerprint,
      submittedAt,
      resultIds,
      resultPaths,
      resultRevisions,
      affectedEntities,
    },
  });
  // Creating or inserting reshapes the work, which needs more than the delegation to edit metadata.
  const structurePaths = new Set(
    changeSet.operations.flatMap(op =>
      op.kind === 'scene.create' || op.kind === 'scene.insert' || op.kind === 'entity.create' ? (resultPaths[op.id] ?? []) : [],
    ),
  );
  const evidenceBytes = Buffer.byteLength(JSON.stringify(evidence), 'utf8');
  if (evidenceBytes > NARRATIVE_SOURCE_EVIDENCE_BYTES) fail('NarrativeChangeSet source evidence exceeds the Story evidence budget');
  return {
    summary: {
      changeSetId: changeSet.id,
      proposalId,
      submittedAt,
      operationIds: changeSet.operations.map(op => op.id),
      resultIds,
      resultPaths,
      resultRevisions,
      affectedEntities,
      sourceFingerprint,
      replayed: false,
    },
    writes: [...changes].map(([path, content]) => ({
      path,
      content,
      ...(structurePaths.has(path) ? { effect: 'structure' as const } : {}),
    })),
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
