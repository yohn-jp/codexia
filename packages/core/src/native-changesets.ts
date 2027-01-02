import {
  exceedsProposalByteLimit,
  isHierarchyKind,
  isPublishingRecordKey,
  MAX_ACTIVE_DOCUMENTS_PER_PROJECT,
  type ModuleChangeSetProposal,
  NATIVE_CHANGE_SET_LIMITS,
  type NativeChangeSetReference,
  nextOrderKey,
  type OwnModuleRecordProposal,
  orderKeyAt,
  type ProposalEvidence,
  PUBLISHING_EPISODES_KEY,
  parsePublishingEpisodesRecord,
  parsePublishingShareGrantIndex,
  type RegisteredModuleChangeSet,
  type SnapshotId,
} from '@codexia/contracts';
import {
  type ChangeSet,
  type ChangeSetOperation,
  type ChangeSetReadSetEntry,
  type ChangeSetResult,
  type ChangeSetWriteSetEntry,
  type CoauthorAudit,
  type CreateChangeSetCommand,
  type Document,
  type DocumentId,
  HIERARCHY_CREATE_SOURCE,
  HIERARCHY_DELETE_SOURCE,
  HIERARCHY_REORDER_SOURCE,
  HIERARCHY_UPDATE_SOURCE,
  type HierarchyDocumentCreate,
  type HierarchyPathMapping,
  hierarchyDocumentPaths,
  type JsonObject,
  MODULE_CHANGESET_SOURCE,
  NOTE_CHANGESET_SOURCE,
  CORE_DOCUMENT_PATHS as PATHS,
  type Persistence,
  PersistenceError,
  type PersistenceTransaction,
  type ProjectId,
  PUBLISHING_CHANGESET_SOURCE,
  type RestoreDocumentRevisionCommand,
  type RevisionId,
  replayDocumentTextChanges,
  type SaveDocumentCommand,
  SCRATCH_CHANGESET_SOURCE,
  STORY_ARTIFACTS,
  STORY_CHANGESET_SOURCE,
  storyDocumentId,
  storyMetadata,
  type TextChange,
  textReplacementChanges,
  type UpdateDocumentCommand,
} from '@codexia/persistence-contracts';
import YAML from 'yaml';
import {
  assertDocumentTitle,
  canonicalJson,
  fail,
  hash,
  isJsonValue,
  LEGACY_PROPOSAL_AUTHORITY,
  pid,
  rethrowHierarchyConflict,
  stableId,
} from './core-primitives.js';
import { constructCurrentManifest } from './snapshot-construction.js';
import type { SnapshotLifecycle } from './snapshot-lifecycle.js';
import { snapshotFile } from './snapshot-reader.js';

export type CreateHierarchyInput =
  | { kind: 'volume'; id: string; title: string }
  | {
      kind: 'chapter';
      id: string;
      title: string;
      volumeId: string;
      scenes?: readonly { id: string; title: string; manuscriptBody: string }[];
    }
  | { kind: 'scene'; id: string; title: string; volumeId: string; chapterId: string; manuscriptBody?: string };
export type HierarchyTarget =
  | { kind: 'volume'; id: string }
  | { kind: 'chapter'; id: string; volumeId: string }
  | { kind: 'scene'; id: string; volumeId: string; chapterId: string };
export interface UpdateHierarchyInput {
  target: HierarchyTarget;
  title?: string;
  parent?: { volumeId: string; chapterId?: string };
  position?: number;
}
export type NoteChangeInput =
  | { operation: 'create'; parentId: DocumentId | null; title: string; markdown: string }
  | { operation: 'update'; documentId: DocumentId; parentId?: DocumentId | null; title?: string; position?: number }
  | { operation: 'delete'; documentId: DocumentId };
export type ReorderHierarchyInput =
  | { kind: 'volume'; orderedIds: string[] }
  | { kind: 'chapter'; volumeId: string; orderedIds: string[] }
  | { kind: 'scene'; volumeId: string; chapterId: string; orderedIds: string[] };
export interface ProposeHierarchyOptions {
  projectVersion: number;
  actorId: string;
  idempotencyKey: string;
  origin?: 'author' | 'external-agent';
  /** Server-derived delegation, admitted and held by the API's OAuth writer lock. */
  coauthor?: CoauthorGrant;
}
export type ProposeHierarchyReorderOptions = ProposeHierarchyOptions;
export type ProposeManuscriptRestoreInput = Pick<RestoreDocumentRevisionCommand, 'documentId' | 'baseRevisionId' | 'sourceRevisionId'>;
export type ProposeManuscriptSaveInput = Pick<SaveDocumentCommand, 'documentId' | 'baseRevisionId' | 'changes'>;
export interface ProposeManuscriptRestoreOptions {
  actorId: string;
  idempotencyKey: string;
  origin?: 'author' | 'external-agent';
  snapshot?: SnapshotId;
  coauthor?: CoauthorGrant;
}

export interface CoauthorGrant {
  readonly subject: string;
  readonly clientId: string;
  readonly grantRevision: number;
  /** Recheck cancellation and expiration immediately before returning to transaction commit. */
  assertActive(): void;
}

export function coauthorRequestIdentity(coauthor?: CoauthorGrant): JsonObject {
  return coauthor ? { clientId: coauthor.clientId, mode: 'coauthor' } : {};
}

export function coauthorDetails(coauthor: CoauthorGrant, projectVersion: number): CoauthorAudit;
export function coauthorDetails(coauthor: CoauthorGrant | undefined, projectVersion: number): CoauthorAudit | Record<never, never>;
export function coauthorDetails(coauthor: CoauthorGrant | undefined, projectVersion: number): CoauthorAudit | Record<never, never> {
  return coauthor
    ? {
        mode: 'coauthor',
        clientId: coauthor.clientId,
        subject: coauthor.subject,
        grantRevision: coauthor.grantRevision,
        appliedProjectVersion: projectVersion + 1,
      }
    : {};
}

/** Apply only a newly created delegated ChangeSet, in the caller's existing persistence transaction. */
export async function finishCoauthorChangeSet(
  tx: PersistenceTransaction,
  proposed: ChangeSetResult,
  coauthor?: CoauthorGrant,
): Promise<ChangeSetResult> {
  if (!coauthor || proposed.replayed) return proposed;
  const { changeSet } = proposed;
  const approved = await tx.approveChangeSet({
    projectId: changeSet.projectId,
    changeSetId: changeSet.id,
    expectedVersion: changeSet.version,
    approvedBy: changeSet.authorId,
  });
  const applied = await tx.applyChangeSet({ projectId: changeSet.projectId, changeSetId: approved.id, expectedVersion: approved.version });
  coauthor.assertActive();
  return { changeSet: applied.changeSet, replayed: false };
}

function assertHierarchyOptions(projectVersion: number, actorId: string, idempotencyKey: string): void {
  if (!Number.isSafeInteger(projectVersion) || projectVersion < 1 || !actorId.trim() || !idempotencyKey.trim()) {
    fail(400, 'invalid_hierarchy_operation', 'A project version, actor and idempotency key are required');
  }
}

/** Single replay judgement: a stored ChangeSet is a replay only for the same actor, source and request digest. */
export async function replayedChangeSet(
  tx: PersistenceTransaction,
  projectId: ProjectId,
  idempotencyKey: string,
  actorId: string,
  source: string,
  requestDigest: string,
): Promise<ChangeSet | undefined> {
  const existing = await tx.getChangeSetByIdempotencyKey(projectId, idempotencyKey);
  if (!existing) return undefined;
  if (
    existing.authorId !== actorId ||
    existing.provenance.source !== source ||
    existing.provenance.details.requestDigest !== requestDigest
  ) {
    throw new PersistenceError('idempotency_conflict', 'Idempotency key was already used for a different request', {
      resource: 'idempotency_key',
      id: idempotencyKey,
    });
  }
  return existing;
}

export const moduleIdempotencyKey = (moduleId: string, proposalId: string): string => `module:${moduleId}:${proposalId}`;

export class NativeChangeSets {
  /** The author's own capture is approved and applied in the transaction that registers it. */
  async saveScratch(
    project: string,
    files: readonly { path: string; content: string; encoding: 'utf8' | 'base64' }[],
    actorId: string,
    idempotencyKey: string,
  ): Promise<ChangeSetResult> {
    const projectId = pid(project);
    return this.persistence.transaction(async tx => {
      const operations: ChangeSetOperation[] = files.map(file => ({
        type: 'scratch.file.save',
        command: { projectId, ...file, expectedVersion: null },
      }));
      const targets = files.map(file => ({ resource: 'module_record' as const, id: JSON.stringify([STORY_ARTIFACTS, file.path]) }));
      const proposed = await tx.createChangeSet({
        projectId,
        authorId: actorId,
        idempotencyKey,
        operations,
        readSet: targets.map(target => ({ ...target, expectedVersion: null })),
        writeSet: targets,
        provenance: { source: SCRATCH_CHANGESET_SOURCE, actorId, details: {} },
      });
      const approved = await tx.approveChangeSet({
        projectId,
        changeSetId: proposed.changeSet.id,
        expectedVersion: proposed.changeSet.version,
        approvedBy: actorId,
      });
      return tx.applyChangeSet({ projectId, changeSetId: approved.id, expectedVersion: approved.version });
    });
  }

  constructor(
    private readonly persistence: Persistence,
    private readonly snapshots: Pick<SnapshotLifecycle, 'readStoredManifest'>,
  ) {}
  private async readHierarchy(tx: PersistenceTransaction, projectId: ProjectId) {
    const documents = await tx.listDocuments(projectId, undefined, MAX_ACTIVE_DOCUMENTS_PER_PROJECT + 1);
    if (documents.length > MAX_ACTIVE_DOCUMENTS_PER_PROJECT)
      fail(413, 'snapshot_too_large', 'Project snapshot exceeds the supported document bound');
    const mappings = new Map((await tx.listModuleRecords(projectId, PATHS)).map(record => [record.key, record.value]));
    return { documents, mappings };
  }
  private hierarchyLogicalId(document: Document, mappings: Map<string, JsonObject>) {
    return storyDocumentId(document, storyMetadata(mappings.get(document.id)));
  }
  private resolveHierarchyParent(
    documents: readonly Document[],
    mappings: Map<string, JsonObject>,
    lookupId: string,
    kind: 'volume' | 'chapter',
    parentId?: DocumentId | null,
  ) {
    const matches = documents.filter(
      document =>
        document.kind === kind &&
        (parentId === undefined || document.parentId === parentId) &&
        (document.id === lookupId || this.hierarchyLogicalId(document, mappings) === lookupId),
    );
    const [match] = matches;
    if (matches.length !== 1 || !match) fail(422, 'invalid_hierarchy_parent', 'The selected parent is missing or ambiguous');
    return match;
  }
  private resolveHierarchyTarget(documents: readonly Document[], mappings: Map<string, JsonObject>, input: HierarchyTarget) {
    const resolve = (id: string): Document => {
      const matches = documents.filter(document => document.id === id || this.hierarchyLogicalId(document, mappings) === id);
      const [match] = matches;
      if (!match) fail(404, 'scene_not_found', 'Document not found');
      if (matches.length !== 1) fail(422, 'invalid_hierarchy_target', 'Hierarchy identity is ambiguous');
      return match;
    };
    const target = resolve(input.id);
    if (target.kind !== input.kind) fail(422, 'invalid_hierarchy_target', 'Hierarchy kind mismatch');
    const volume = input.kind === 'volume' ? undefined : resolve(input.volumeId);
    const chapter = input.kind === 'scene' ? resolve(input.chapterId) : undefined;
    const parentId = chapter?.id ?? volume?.id ?? null;
    if (
      (volume && volume.kind !== 'volume') ||
      (chapter && (chapter.kind !== 'chapter' || chapter.parentId !== volume?.id)) ||
      target.parentId !== parentId
    ) {
      fail(409, 'hierarchy_parent_changed', 'The hierarchy item no longer belongs to the requested parent');
    }
    return { target, volume, parentId };
  }

  private resolveUpdateParent(
    documents: readonly Document[],
    mappings: Map<string, JsonObject>,
    target: Document,
    input: UpdateHierarchyInput,
  ) {
    if (!input.parent) return target.parentId;
    const { volumeId, chapterId } = input.parent;
    if (target.kind === 'volume' || (target.kind === 'chapter' && chapterId !== undefined) || (target.kind === 'scene' && !chapterId)) {
      fail(422, 'invalid_hierarchy_parent', 'The destination must match the hierarchy kind');
    }
    const volume = this.resolveHierarchyParent(documents, mappings, volumeId, 'volume', null);
    return chapterId === undefined ? volume.id : this.resolveHierarchyParent(documents, mappings, chapterId, 'chapter', volume.id).id;
  }

  private async planDocumentUpdate(
    tx: PersistenceTransaction,
    documents: readonly Document[],
    target: Document,
    parentId: DocumentId | null,
    input: Pick<UpdateHierarchyInput, 'title' | 'position'>,
    sameKind = true,
  ) {
    type Update = Extract<ChangeSetOperation, { type: 'document.update' }>;
    const update = (document: Document, changes: Pick<UpdateDocumentCommand, 'title' | 'parentId' | 'orderKey'>): Update => ({
      type: 'document.update',
      command: { projectId: document.projectId, documentId: document.id, expectedVersion: document.version, ...changes },
    });
    const changes = {
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(parentId === target.parentId ? {} : { parentId }),
    };
    const siblings = documents.filter(
      document => document.parentId === parentId && (!sameKind || document.kind === target.kind) && document.id !== target.id,
    );
    let position = input.position;
    if (position === undefined) {
      if (parentId === target.parentId) return [update(target, changes)];
      const orderKey = await tx.appendOrderKey(siblings.at(-1)?.orderKey ?? null);
      if (orderKey !== undefined) return [update(target, { ...changes, orderKey })];
      position = siblings.length + 1;
    }
    if (!Number.isSafeInteger(position) || position < 1 || position > siblings.length + 1) {
      fail(422, 'invalid_hierarchy_order', 'The selected sibling position does not exist');
    }
    siblings.splice(position - 1, 0, target);
    // A proposal declares every changed sibling as a native operation, not a hidden renumber side effect.
    return siblings.flatMap((document, index) => {
      const orderKey = orderKeyAt(index + 1);
      if (document.id === target.id) return [update(target, { ...changes, orderKey })];
      return document.orderKey === orderKey ? [] : [update(document, { orderKey })];
    });
  }
  private async hierarchyReplay(
    tx: PersistenceTransaction,
    projectId: ProjectId,
    projectVersion: number,
    idempotencyKey: string,
    actorId: string,
    source: string,
    requestDigest: string,
  ): Promise<ChangeSetResult | null> {
    await tx.assertProjectVersion(projectId);
    const existing = await replayedChangeSet(tx, projectId, idempotencyKey, actorId, source, requestDigest);
    if (existing) return { changeSet: existing, replayed: true };
    await tx.assertProjectVersion(projectId, projectVersion);
    return null;
  }
  async proposeHierarchyCreate(project: string, input: CreateHierarchyInput, options: ProposeHierarchyOptions): Promise<ChangeSetResult> {
    const { projectVersion, actorId, idempotencyKey, origin = 'author', coauthor } = options;
    if (
      !input ||
      !isHierarchyKind(input.kind) ||
      typeof input.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/u.test(input.id) ||
      typeof input.title !== 'string' ||
      !input.title.trim()
    ) {
      fail(400, 'invalid_hierarchy_operation', 'A path-safe identity and title are required');
    }
    assertDocumentTitle(input.title);
    const scenes = input.kind === 'chapter' ? (input.scenes ?? []) : [];
    if (scenes.length >= NATIVE_CHANGE_SET_LIMITS.operations)
      fail(413, 'hierarchy_create_too_large', 'Too many documents in one hierarchy ChangeSet');
    const ids = new Set([input.id]);
    for (const scene of scenes) {
      if (
        !scene ||
        typeof scene.id !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/u.test(scene.id) ||
        ids.has(scene.id) ||
        typeof scene.title !== 'string' ||
        !scene.title.trim() ||
        typeof scene.manuscriptBody !== 'string' ||
        /\p{Surrogate}/u.test(scene.manuscriptBody)
      ) {
        fail(400, 'invalid_hierarchy_operation', 'A unique path-safe scene identity, title and well-formed manuscript are required');
      }
      ids.add(scene.id);
      assertDocumentTitle(scene.title);
    }
    assertHierarchyOptions(projectVersion, actorId, idempotencyKey);
    const projectId = pid(project);
    const requestDigest = hash(canonicalJson({ actorId, origin, input, ...coauthorRequestIdentity(coauthor) }));
    try {
      return await this.persistence.transaction(async tx => {
        coauthor?.assertActive();
        const replay = await this.hierarchyReplay(
          tx,
          projectId,
          projectVersion,
          idempotencyKey,
          actorId,
          HIERARCHY_CREATE_SOURCE,
          requestDigest,
        );
        if (replay) return replay;
        const { documents, mappings } = await this.readHierarchy(tx, projectId);
        const resolveParent = (lookupId: string, kind: 'volume' | 'chapter', parentId: DocumentId | null) => {
          const document = this.resolveHierarchyParent(documents, mappings, lookupId, kind, parentId);
          return { documentId: document.id, lookupId };
        };
        let hierarchy: HierarchyDocumentCreate = { kind: 'volume', logicalId: input.id };
        let parentId: DocumentId | null = null;
        if (input.kind !== 'volume') {
          const volume = resolveParent(input.volumeId, 'volume', null);
          if (input.kind === 'chapter') {
            hierarchy = { kind: 'chapter', logicalId: input.id, volume };
            parentId = volume.documentId;
          } else {
            const chapter = resolveParent(input.chapterId, 'chapter', volume.documentId);
            hierarchy = { kind: 'scene', logicalId: input.id, volume, chapter };
            parentId = chapter.documentId;
          }
        }
        const { metadataPath } = hierarchyDocumentPaths(hierarchy);
        const documentId = stableId(projectId, metadataPath);
        const orderKey = nextOrderKey(
          documents.filter(document => document.kind === input.kind && document.parentId === parentId).map(document => document.orderKey),
        );
        const operations: (Extract<ChangeSetOperation, { type: 'document.create' }> & { command: { documentId: DocumentId } })[] = [
          {
            type: 'document.create',
            hierarchy,
            command: {
              projectId,
              documentId,
              parentId,
              kind: input.kind,
              title: input.title,
              orderKey,
              appendToEnd: true,
              markdown: input.kind === 'scene' ? (input.manuscriptBody ?? '') : '',
              authorId: actorId,
              idempotencyKey: `hierarchy-create:${hash(idempotencyKey)}`,
            },
          },
        ];
        if (hierarchy.kind === 'chapter') {
          const chapter = { documentId, lookupId: hierarchy.logicalId };
          for (const [index, scene] of scenes.entries()) {
            const child: HierarchyDocumentCreate = { kind: 'scene', logicalId: scene.id, volume: hierarchy.volume, chapter };
            operations.push({
              type: 'document.create',
              hierarchy: child,
              command: {
                projectId,
                documentId: stableId(projectId, hierarchyDocumentPaths(child).metadataPath),
                parentId: documentId,
                kind: 'scene',
                title: scene.title,
                orderKey: orderKeyAt(index + 1),
                appendToEnd: true,
                markdown: scene.manuscriptBody,
                authorId: actorId,
                idempotencyKey: `hierarchy-create:${hash(idempotencyKey)}:${index + 1}`,
              },
            });
          }
        }
        if (
          scenes.length &&
          (documents.length + operations.length > MAX_ACTIVE_DOCUMENTS_PER_PROJECT ||
            Buffer.byteLength(JSON.stringify(operations), 'utf8') > NATIVE_CHANGE_SET_LIMITS.operationsJsonBytes)
        )
          fail(413, 'hierarchy_create_too_large', 'Hierarchy ChangeSet exceeds the existing document or operation bound');
        const proposed = await tx.createChangeSet({
          projectId,
          authorId: actorId,
          idempotencyKey,
          operations,
          readSet: [],
          writeSet: operations.flatMap(({ command }) => [
            { resource: 'document' as const, id: command.documentId },
            { resource: 'module_record' as const, id: JSON.stringify([PATHS, command.documentId]) },
          ]),
          provenance: {
            source: HIERARCHY_CREATE_SOURCE,
            actorId,
            details: {
              projectVersion,
              origin,
              requestDigest,
              ...coauthorDetails(coauthor, projectVersion),
            },
          },
        });
        return finishCoauthorChangeSet(tx, proposed, coauthor);
      });
    } catch (error) {
      rethrowHierarchyConflict(error);
    }
  }
  async proposeHierarchyDelete(project: string, input: HierarchyTarget, options: ProposeHierarchyOptions): Promise<ChangeSetResult> {
    const { projectVersion, actorId, idempotencyKey, origin = 'author', coauthor } = options;
    assertHierarchyOptions(projectVersion, actorId, idempotencyKey);
    const projectId = pid(project);
    const requestDigest = hash(canonicalJson({ actorId, origin, input, ...coauthorRequestIdentity(coauthor) }));
    return this.persistence.transaction(async tx => {
      coauthor?.assertActive();
      const replay = await this.hierarchyReplay(
        tx,
        projectId,
        projectVersion,
        idempotencyKey,
        actorId,
        HIERARCHY_DELETE_SOURCE,
        requestDigest,
      );
      if (replay) return replay;
      const { documents, mappings } = await this.readHierarchy(tx, projectId);
      const { target, volume, parentId } = this.resolveHierarchyTarget(documents, mappings, input);

      const children = new Map<DocumentId | null, Document[]>();
      for (const document of documents) {
        const siblings = children.get(document.parentId);
        if (siblings) siblings.push(document);
        else children.set(document.parentId, [document]);
      }
      const subtree = [target];
      const selected = new Set([target.id]);
      for (const node of subtree) {
        for (const child of children.get(node.id) ?? []) {
          if (selected.has(child.id)) continue;
          selected.add(child.id);
          subtree.push(child);
        }
      }
      subtree.reverse();
      const siblingIds = (children.get(parentId) ?? [])
        .filter(document => document.kind === input.kind)
        .map(document => document.id)
        .sort();
      const proposal = await tx.createChangeSet({
        projectId,
        authorId: actorId,
        idempotencyKey,
        operations: subtree.map(document => ({
          type: 'document.delete',
          command: {
            projectId,
            documentId: document.id,
            expectedVersion: document.version,
          },
        })),
        readSet: subtree.map(document => ({ resource: 'document', id: document.id, expectedVersion: document.version })),
        writeSet: subtree.map(document => ({ resource: 'document', id: document.id })),
        provenance: {
          source: HIERARCHY_DELETE_SOURCE,
          actorId,
          details: {
            kind: input.kind,
            parentId,
            volumeId: volume?.id ?? null,
            siblingIds,
            projectVersion,
            origin,
            requestDigest,
            ...coauthorDetails(coauthor, projectVersion),
          },
        },
      });
      return finishCoauthorChangeSet(tx, proposal, coauthor);
    });
  }

  async proposeHierarchyReorder(
    project: string,
    input: ReorderHierarchyInput,
    options: ProposeHierarchyReorderOptions,
  ): Promise<ChangeSetResult> {
    const { projectVersion, actorId, idempotencyKey, origin = 'author', coauthor } = options;
    assertHierarchyOptions(projectVersion, actorId, idempotencyKey);
    const projectId = pid(project);
    const { kind, orderedIds } = input;
    if (!orderedIds.length || new Set(orderedIds).size !== orderedIds.length) {
      fail(422, 'invalid_hierarchy_order', 'Reorder must include every sibling exactly once');
    }
    const requestDigest = hash(
      canonicalJson({ ...(!coauthor ? { projectVersion } : {}), actorId, origin, input, ...coauthorRequestIdentity(coauthor) }),
    );
    return this.persistence.transaction(async tx => {
      coauthor?.assertActive();
      const replay = await this.hierarchyReplay(
        tx,
        projectId,
        projectVersion,
        idempotencyKey,
        actorId,
        HIERARCHY_REORDER_SOURCE,
        requestDigest,
      );
      if (replay) return replay;
      const { documents, mappings } = await this.readHierarchy(tx, projectId);
      const logicalId = (document: Document) => this.hierarchyLogicalId(document, mappings);
      const volume = kind === 'volume' ? undefined : this.resolveHierarchyParent(documents, mappings, input.volumeId, 'volume');
      const chapter =
        kind === 'scene' && volume ? this.resolveHierarchyParent(documents, mappings, input.chapterId, 'chapter', volume.id) : undefined;
      const parentId = chapter?.id ?? volume?.id ?? null;
      const siblings = documents.filter(document => document.parentId === parentId && document.kind === kind);
      if (orderedIds.length !== siblings.length) fail(422, 'invalid_hierarchy_order', 'Reorder must include every sibling exactly once');
      const byIdentity = new Map<string, Document | null>();
      for (const document of siblings) {
        for (const id of new Set([document.id, logicalId(document)])) {
          byIdentity.set(id, byIdentity.has(id) ? null : document);
        }
      }
      const ordered = orderedIds.map(id => {
        const document = byIdentity.get(id);
        if (!document) fail(422, 'invalid_hierarchy_order', 'A sibling identity is missing or ambiguous');
        return document;
      });
      if (new Set(ordered.map(document => document.id)).size !== siblings.length) {
        fail(422, 'invalid_hierarchy_order', 'Reorder must include every sibling exactly once');
      }
      const proposal = await tx.createChangeSet({
        projectId,
        authorId: actorId,
        idempotencyKey,
        operations: ordered.map((document, index) => ({
          type: 'document.update',
          command: {
            projectId,
            documentId: document.id,
            expectedVersion: document.version,
            orderKey: String(index).padStart(10, '0'),
          },
        })),
        readSet: ordered.map(document => ({ resource: 'document', id: document.id, expectedVersion: document.version })),
        writeSet: ordered.map(document => ({ resource: 'document', id: document.id })),
        provenance: {
          source: HIERARCHY_REORDER_SOURCE,
          actorId,
          details: {
            kind,
            parentId,
            volumeId: volume?.id ?? null,
            projectVersion,
            origin,
            requestDigest,
            ...coauthorDetails(coauthor, projectVersion),
          },
        },
      });
      return finishCoauthorChangeSet(tx, proposal, coauthor);
    });
  }
  async proposeHierarchyUpdate(project: string, input: UpdateHierarchyInput, options: ProposeHierarchyOptions): Promise<ChangeSetResult> {
    const { projectVersion, actorId, idempotencyKey, origin = 'author', coauthor } = options;
    assertHierarchyOptions(projectVersion, actorId, idempotencyKey);
    if (!isHierarchyKind(input.target.kind) || (input.title === undefined && input.parent === undefined && input.position === undefined)) {
      fail(400, 'invalid_hierarchy_operation', 'A hierarchy target and at least one change are required');
    }
    const projectId = pid(project);
    const requestDigest = hash(canonicalJson({ projectVersion, actorId, origin, input, ...coauthorRequestIdentity(coauthor) }));
    return this.persistence.transaction(async tx => {
      coauthor?.assertActive();
      const replay = await this.hierarchyReplay(
        tx,
        projectId,
        projectVersion,
        idempotencyKey,
        actorId,
        HIERARCHY_UPDATE_SOURCE,
        requestDigest,
      );
      if (replay) return replay;
      const { documents, mappings } = await this.readHierarchy(tx, projectId);
      const { target } = this.resolveHierarchyTarget(documents, mappings, input.target);
      if (input.title !== undefined) {
        if (!input.title.trim()) fail(400, 'invalid_hierarchy_operation', 'A non-empty title is required');
        assertDocumentTitle(input.title, target.title);
      }
      const parentId = this.resolveUpdateParent(documents, mappings, target, input);
      const operations = await this.planDocumentUpdate(tx, documents, target, parentId, input);
      const proposal = await tx.createChangeSet({
        projectId,
        authorId: actorId,
        idempotencyKey,
        operations,
        readSet: operations.map(({ command }) => ({
          resource: 'document',
          id: command.documentId,
          expectedVersion: command.expectedVersion,
        })),
        writeSet: operations.map(({ command }) => ({ resource: 'document', id: command.documentId })),
        provenance: {
          source: HIERARCHY_UPDATE_SOURCE,
          actorId,
          details: { projectVersion, origin, requestDigest, ...coauthorDetails(coauthor, projectVersion) },
        },
      });
      return finishCoauthorChangeSet(tx, proposal, coauthor);
    });
  }
  async proposeNoteChange(project: string, input: NoteChangeInput, options: ProposeHierarchyOptions): Promise<ChangeSetResult> {
    const { projectVersion, actorId, idempotencyKey, origin = 'author', coauthor } = options;
    assertHierarchyOptions(projectVersion, actorId, idempotencyKey);
    const projectId = pid(project);
    const requestDigest = hash(canonicalJson({ projectVersion, actorId, origin, input, ...coauthorRequestIdentity(coauthor) }));
    return this.persistence.transaction(async tx => {
      coauthor?.assertActive();
      const replay = await this.hierarchyReplay(
        tx,
        projectId,
        projectVersion,
        idempotencyKey,
        actorId,
        NOTE_CHANGESET_SOURCE,
        requestDigest,
      );
      if (replay) return replay;
      const { documents } = await this.readHierarchy(tx, projectId);
      const byId = new Map(documents.map(document => [document.id, document]));
      const operations: Array<Extract<ChangeSetOperation, { type: 'document.create' | 'document.update' | 'document.delete' }>> = [];
      const assertParent = (parentId: DocumentId | null, targetId?: DocumentId) => {
        let current = parentId;
        const visited = new Set<DocumentId>();
        while (current !== null) {
          if (current === targetId || visited.has(current)) fail(422, 'invalid_note_parent', 'Document hierarchy cannot contain a cycle');
          visited.add(current);
          const parent = byId.get(current);
          if (!parent) fail(422, 'invalid_note_parent', 'Parent document not found in this project');
          current = parent.parentId;
        }
      };
      if (input.operation === 'create') {
        assertParent(input.parentId);
        if (!input.title.trim()) fail(400, 'invalid_note_title', 'A non-empty title is required');
        assertDocumentTitle(input.title);
        if (/\p{Surrogate}/u.test(input.markdown))
          throw new PersistenceError('validation', 'Document markdown must be well-formed Unicode');
        const siblings = documents.filter(document => document.parentId === input.parentId);
        let orderKey = await tx.appendOrderKey(siblings.at(-1)?.orderKey ?? null);
        if (orderKey === undefined) {
          for (const [index, document] of siblings.entries()) {
            const key = orderKeyAt(index + 1);
            if (key !== document.orderKey)
              operations.push({
                type: 'document.update',
                command: { projectId, documentId: document.id, expectedVersion: document.version, orderKey: key },
              });
          }
          orderKey = await tx.appendOrderKey(siblings.length ? orderKeyAt(siblings.length) : null);
          if (orderKey === undefined) fail(500, 'invalid_note_plan', 'Compacted sibling order exceeds the portable bound');
        }
        operations.push({
          type: 'document.create',
          command: {
            projectId,
            documentId: stableId(projectId, `note:${idempotencyKey}`),
            parentId: input.parentId,
            kind: 'note',
            title: input.title,
            markdown: input.markdown,
            orderKey,
            authorId: actorId,
            idempotencyKey: `note-create:${hash(idempotencyKey)}`,
          },
        });
      } else {
        const target = byId.get(input.documentId);
        if (target?.kind !== 'note') fail(404, 'note_not_found', 'Note not found');
        if (input.operation === 'delete') {
          if (documents.some(document => document.parentId === target.id))
            fail(422, 'note_has_children', 'Delete child documents before their parent');
          operations.push({ type: 'document.delete', command: { projectId, documentId: target.id, expectedVersion: target.version } });
        } else {
          if (input.title === undefined && input.parentId === undefined && input.position === undefined)
            fail(400, 'invalid_note_update', 'At least one change is required');
          if (input.title !== undefined) {
            if (!input.title.trim()) fail(400, 'invalid_note_title', 'A non-empty title is required');
            assertDocumentTitle(input.title, target.title);
          }
          const parentId = input.parentId === undefined ? target.parentId : input.parentId;
          assertParent(parentId, target.id);
          operations.push(...(await this.planDocumentUpdate(tx, documents, target, parentId, input, false)));
        }
      }
      const readSet = operations.map(operation => {
        const id = operation.command.documentId;
        if (!id) fail(500, 'invalid_note_plan', 'A planned note change must have a document identity');
        return {
          resource: 'document' as const,
          id,
          expectedVersion: operation.type === 'document.create' ? null : operation.command.expectedVersion,
        };
      });
      const proposal = await tx.createChangeSet({
        projectId,
        authorId: actorId,
        idempotencyKey,
        operations,
        readSet,
        writeSet: readSet.map(({ resource, id }) => ({ resource, id })),
        provenance: {
          source: NOTE_CHANGESET_SOURCE,
          actorId,
          details: { projectVersion, origin, requestDigest, ...coauthorDetails(coauthor, projectVersion) },
        },
      });
      return finishCoauthorChangeSet(tx, proposal, coauthor);
    });
  }
  async proposeManuscriptRestore(
    project: string,
    input: ProposeManuscriptRestoreInput,
    options: ProposeManuscriptRestoreOptions,
  ): Promise<ChangeSetResult> {
    const projectId = pid(project);
    const { documentId, baseRevisionId, sourceRevisionId } = input;
    const { actorId, idempotencyKey, origin = 'author', snapshot, coauthor } = options;
    if (snapshot && snapshot.projectId !== projectId) fail(409, 'snapshot_scope_mismatch', 'Snapshot belongs to another project');
    const source = 'native-manuscript-restore';
    const requestDigest = hash(canonicalJson({ actorId, origin, input, ...coauthorRequestIdentity(coauthor) }));
    return this.persistence.transaction(async tx => {
      if (coauthor) {
        coauthor.assertActive();
        if (!snapshot) fail(409, 'snapshot_unavailable', 'A coauthor restore requires a current project snapshot');
        const replay = await this.hierarchyReplay(tx, projectId, snapshot.projectVersion, idempotencyKey, actorId, source, requestDigest);
        if (replay) return replay;
      }
      const proposal = await tx.createChangeSet({
        projectId,
        authorId: actorId,
        idempotencyKey,
        operations: [
          {
            type: 'document.restore',
            command: {
              projectId,
              documentId,
              baseRevisionId,
              sourceRevisionId,
              authorId: actorId,
              idempotencyKey: `restore-change-set:${hash(idempotencyKey)}`,
            },
          },
        ],
        readSet: [], // The restore command binds the exact head revision at application.
        writeSet: [{ resource: 'document', id: documentId }],
        provenance: {
          source,
          actorId,
          details: {
            origin,
            ...(coauthor && snapshot
              ? { projectVersion: snapshot.projectVersion, requestDigest, ...coauthorDetails(coauthor, snapshot.projectVersion) }
              : {}),
          },
        },
      });
      // createChangeSet holds the project lock. Validate only fresh proposals,
      // and roll back their registration if the observed ancestry has changed.
      // Re-dispatch can resolve a newer project snapshot; the revision command
      // itself is the stable request identity.
      if (proposal.replayed) return proposal;
      if (snapshot && (await tx.getProject(projectId))?.version !== snapshot.projectVersion) {
        const manifest = await this.snapshots.readStoredManifest(tx, projectId, snapshot.projectVersion);
        if (!manifest) fail(409, 'snapshot_unavailable', 'The requested immutable project snapshot is unavailable');
        const observed = manifest.documents.find(document => document.id === documentId);
        if (!observed) fail(404, 'scene_not_found', 'Manuscript document not found in the selected snapshot');
        if (observed.headRevisionId !== baseRevisionId)
          fail(409, 'revision_conflict', 'Restore base does not belong to the selected snapshot');
      }
      const document = await tx.getDocument(projectId, documentId);
      if (!document || document.kind === 'volume' || document.kind === 'chapter') {
        fail(404, 'scene_not_found', 'Manuscript document not found');
      }
      if (document.headRevisionId !== baseRevisionId) fail(409, 'revision_conflict', 'The manuscript head has changed');
      if (!(await tx.getRevision(projectId, documentId, sourceRevisionId, baseRevisionId))) {
        fail(404, 'revision_not_found', 'Restore source is not in the observed manuscript history');
      }
      return finishCoauthorChangeSet(tx, proposal, coauthor);
    });
  }
  async proposeManuscriptSave(
    project: string,
    input: ProposeManuscriptSaveInput,
    options: ProposeManuscriptRestoreOptions,
  ): Promise<ChangeSetResult> {
    const projectId = pid(project);
    const { documentId, baseRevisionId, changes } = input;
    const { actorId, idempotencyKey, origin = 'author', snapshot, coauthor } = options;
    if (snapshot && snapshot.projectId !== projectId) fail(409, 'snapshot_scope_mismatch', 'Snapshot belongs to another project');
    const source = 'native-manuscript-save';
    const requestDigest = hash(
      canonicalJson({ actorId, origin, documentId, baseRevisionId, changes, ...coauthorRequestIdentity(coauthor) }),
    );
    return this.persistence.transaction(async tx => {
      coauthor?.assertActive();
      await tx.assertProjectVersion(projectId);
      const existing = await replayedChangeSet(tx, projectId, idempotencyKey, actorId, source, requestDigest);
      if (existing) return { changeSet: existing, replayed: true };
      if (coauthor) {
        if (!snapshot) fail(409, 'snapshot_unavailable', 'A coauthor save requires a current project snapshot');
        await tx.assertProjectVersion(projectId, snapshot.projectVersion);
      } else if (snapshot && (await tx.getProject(projectId))?.version !== snapshot.projectVersion) {
        const manifest = await this.snapshots.readStoredManifest(tx, projectId, snapshot.projectVersion);
        if (!manifest) fail(409, 'snapshot_unavailable', 'The requested immutable project snapshot is unavailable');
        if (manifest.documents.find(document => document.id === documentId)?.headRevisionId !== baseRevisionId)
          fail(409, 'revision_conflict', 'Save base does not belong to the selected snapshot');
      }
      const document = await tx.getDocument(projectId, documentId);
      if (!document || document.kind === 'volume' || document.kind === 'chapter')
        fail(404, 'scene_not_found', 'Manuscript document not found');
      if (document.headRevisionId !== baseRevisionId) fail(409, 'revision_conflict', 'The manuscript head has changed');
      const base = await tx.getRevision(projectId, documentId, baseRevisionId);
      if (!base) fail(404, 'revision_not_found', 'Manuscript base revision not found');
      const markdown = replayDocumentTextChanges(base.markdown, changes);
      if (/\p{Surrogate}/u.test(markdown)) throw new PersistenceError('validation', 'Document markdown must be well-formed Unicode');
      const proposal = await tx.createChangeSet({
        projectId,
        authorId: actorId,
        idempotencyKey,
        operations: [
          {
            type: 'document.save',
            command: {
              projectId,
              documentId,
              baseRevisionId,
              changes,
              resultingSha256: hash(markdown),
              authorId: actorId,
              clientId: coauthor?.clientId ?? 'core',
              idempotencyKey: `save-change-set:${hash(idempotencyKey)}`,
            },
          },
        ],
        readSet: [{ resource: 'document', id: documentId, expectedVersion: document.version, expectedRevisionId: baseRevisionId }],
        writeSet: [{ resource: 'document', id: documentId }],
        provenance: {
          source,
          actorId,
          details: {
            origin,
            requestDigest,
            ...(coauthor && snapshot
              ? { projectVersion: snapshot.projectVersion, ...coauthorDetails(coauthor, snapshot.projectVersion) }
              : {}),
          },
        },
      });
      return finishCoauthorChangeSet(tx, proposal, coauthor);
    });
  }
  /** The ChangeSet a module registered under this identity, readable only by the actor that registered it. */
  async findModuleChange(
    moduleId: string,
    projectId: string,
    proposalId: string,
    actorId: string,
  ): Promise<RegisteredModuleChangeSet | undefined> {
    const found = await this.persistence.read(reader =>
      reader.getChangeSetByIdempotencyKey(pid(projectId), moduleIdempotencyKey(moduleId, proposalId)),
    );
    if (!found) return undefined;
    if (found.authorId !== actorId) fail(409, 'proposal_identity_conflict', 'Proposal identity belongs to another actor');
    const evidence = found.provenance.details.evidence;
    return {
      reference: { id: found.id, projectId: found.projectId },
      evidence: (Array.isArray(evidence) ? evidence : []) as unknown as ProposalEvidence[],
    };
  }
  /**
   * Register a module's typed writes as one Native ChangeSet. The project fence makes the versions read here
   * those of the action's snapshot, so a module never states record versions it cannot observe.
   */
  async proposeModuleChange(
    moduleId: string,
    snapshot: SnapshotId,
    input: ModuleChangeSetProposal,
    options: { actorId: string; coauthor?: CoauthorGrant },
  ): Promise<NativeChangeSetReference> {
    const projectId = pid(snapshot.projectId);
    const { actorId, coauthor } = options;
    const { operations, proposalId } = input;
    const evidence = input.evidence ?? [];
    const story = moduleId === 'story';
    if (
      moduleId === 'core' ||
      !actorId.trim() ||
      !operations.length ||
      operations.length > NATIVE_CHANGE_SET_LIMITS.operations ||
      (!story &&
        operations.some(
          operation =>
            operation.type === 'document.create' || (operation.type.startsWith('story.') && operation.type !== 'story.metadata.save'),
        )) ||
      (!story && moduleId !== 'speaker' && operations.some(operation => operation.type === 'story.metadata.save')) ||
      !isJsonValue(operations) ||
      !isJsonValue(evidence)
    )
      fail(400, 'invalid_change_set', 'A module ChangeSet requires a bounded set of its own typed writes');
    // Scene attributes are Story source, whichever module proposes them.
    const source =
      story || operations.some(operation => operation.type === 'story.metadata.save') ? STORY_CHANGESET_SOURCE : MODULE_CHANGESET_SOURCE;
    const requestDigest = hash(canonicalJson({ actorId, moduleId, operations, evidence, ...coauthorRequestIdentity(coauthor) }));
    const idempotencyKey = moduleIdempotencyKey(moduleId, proposalId ?? hash(`${snapshot.projectVersion}:${requestDigest}`));
    return this.persistence.transaction(async tx => {
      coauthor?.assertActive();
      await tx.assertProjectVersion(projectId);
      // A module names a proposal identity, so its reuse is reported as that identity's conflict.
      const existing = await replayedChangeSet(tx, projectId, idempotencyKey, actorId, source, requestDigest).catch(error => {
        if (error instanceof PersistenceError && error.code === 'idempotency_conflict')
          fail(409, 'proposal_identity_conflict', 'Proposal identity has a different actor, mode or payload');
        throw error;
      });
      if (existing) return { id: existing.id, projectId: existing.projectId };
      // A proposal stored before this version stays read-only history; registering its identity again would reapply it.
      if (proposalId && (await tx.getModuleRecord(projectId, LEGACY_PROPOSAL_AUTHORITY, `proposal:${proposalId}`)))
        fail(409, 'legacy_proposal_identity', 'This identity belongs to a proposal history record; propose again with a new identity');
      await tx.assertProjectVersion(projectId, snapshot.projectVersion);
      const planned: ChangeSetOperation[] = [];
      const readSet: ChangeSetReadSetEntry[] = [];
      const writeSet: ChangeSetWriteSetEntry[] = [];
      const record = async (recordModule: string, key: string) => {
        const current = await tx.getModuleRecord(projectId, recordModule, key);
        const id = JSON.stringify([recordModule, key]);
        readSet.push({ resource: 'module_record', id, expectedVersion: current?.version ?? null });
        writeSet.push({ resource: 'module_record', id });
        return current;
      };
      const createsHierarchy = operations.some(operation => operation.type === 'document.create');
      const hierarchy = createsHierarchy ? await this.readHierarchy(tx, projectId) : undefined;
      let manifest: Awaited<ReturnType<typeof constructCurrentManifest>> | undefined;
      const fileAt = async (path: string) => {
        manifest ??= await constructCurrentManifest(tx, snapshot.projectId);
        return snapshotFile(manifest, path);
      };
      // One document is observed and declared once, however many of its values the proposal changes.
      const observeDocument = (documentId: DocumentId, expectedVersion: number, expectedRevisionId?: RevisionId) => {
        const entry = readSet.find(item => item.resource === 'document' && item.id === documentId);
        const revision = expectedRevisionId === undefined ? {} : { expectedRevisionId };
        if (entry) Object.assign(entry, revision);
        else readSet.push({ resource: 'document', id: documentId, expectedVersion, ...revision });
      };
      const declareDocumentWrite = (documentId: DocumentId) => {
        if (!writeSet.some(entry => entry.resource === 'document' && entry.id === documentId))
          writeSet.push({ resource: 'document', id: documentId });
      };
      const saveDocument = async (documentId: DocumentId, baseRevisionId: RevisionId, next: (base: string) => readonly TextChange[]) => {
        const document = await tx.getDocument(projectId, documentId);
        if (!document) fail(404, 'scene_not_found', 'Manuscript document not found');
        if (document.headRevisionId !== baseRevisionId) fail(409, 'revision_conflict', 'The manuscript head has changed');
        const base = await tx.getRevision(projectId, documentId, baseRevisionId);
        if (!base) fail(404, 'revision_not_found', 'Manuscript base revision not found');
        const changes = next(base.markdown).map(change => ({ ...change }));
        const markdown = replayDocumentTextChanges(base.markdown, changes);
        observeDocument(documentId, document.version, baseRevisionId);
        declareDocumentWrite(documentId);
        planned.push({
          type: 'document.save',
          command: {
            projectId,
            documentId,
            baseRevisionId,
            changes,
            resultingSha256: hash(markdown),
            authorId: actorId,
            clientId: coauthor?.clientId ?? 'core',
            idempotencyKey: `module-change:${hash(`${idempotencyKey}:${documentId}`)}`,
          },
        });
      };
      const saveHierarchy = async (documentId: DocumentId, metadata: JsonObject, paths?: HierarchyPathMapping) => {
        const current = await record(PATHS, documentId);
        // The recorded paths stay authoritative: the projected metadata may name a default the record never stored.
        const mapping = (current?.value as Partial<HierarchyPathMapping> | undefined) ?? paths;
        if (typeof mapping?.metadataPath !== 'string')
          fail(422, 'invalid_hierarchy_metadata', 'The hierarchy document has no Story attributes');
        // The document row owns title and order; the record keeps only Story's own attributes.
        const { title: _title, order: _order, ...attributes } = metadata;
        planned.push({
          type: 'story.hierarchy.save',
          command: {
            projectId,
            documentId,
            metadataPath: mapping.metadataPath,
            ...(typeof mapping.manuscriptPath === 'string' ? { manuscriptPath: mapping.manuscriptPath } : {}),
            metadata: attributes,
            expectedVersion: current?.version ?? null,
          },
        });
      };
      const updateDocument = (documentId: DocumentId, expectedVersion: number, changes: { title?: string; orderKey?: string }) => {
        // Saving text advances the document version, so the versioned update of the same document applies first.
        const save = planned.findIndex(item => item.type === 'document.save' && item.command.documentId === documentId);
        planned.splice(save < 0 ? planned.length : save, 0, {
          type: 'document.update',
          command: {
            projectId,
            documentId,
            expectedVersion,
            ...(changes.title === undefined ? {} : { title: changes.title }),
            ...(changes.orderKey === undefined ? {} : { orderKey: changes.orderKey }),
          },
        });
        declareDocumentWrite(documentId);
      };
      const pending = new Map<
        string,
        { documentId: DocumentId; kind: string; volumeId?: string; parentId: DocumentId | null; orderKey: string }
      >();
      for (const operation of operations) {
        switch (operation.type) {
          case 'document.create': {
            if (!hierarchy) break;
            const { kind, logicalId, title, volumeId, chapterId, markdown = '', attributes } = operation;
            const parent = (lookupId: string | undefined, parentKind: 'volume' | 'chapter', under?: DocumentId) => {
              if (lookupId === undefined) fail(422, 'invalid_hierarchy_parent', 'The hierarchy parent is missing');
              const created = pending.get(lookupId);
              if (created?.kind === parentKind && (parentKind === 'volume' || created.volumeId === volumeId))
                return { documentId: created.documentId, lookupId };
              const found = this.resolveHierarchyParent(hierarchy.documents, hierarchy.mappings, lookupId, parentKind, under);
              return { documentId: found.id, lookupId: this.hierarchyLogicalId(found, hierarchy.mappings) };
            };
            const volume = kind === 'volume' ? undefined : parent(volumeId, 'volume');
            const chapter = kind === 'scene' ? parent(chapterId, 'chapter', volume?.documentId) : undefined;
            const scope: HierarchyDocumentCreate =
              kind === 'volume'
                ? { kind, logicalId }
                : kind === 'chapter' && volume
                  ? { kind, logicalId, volume }
                  : volume && chapter
                    ? { kind: 'scene', logicalId, volume, chapter }
                    : fail(422, 'invalid_hierarchy_parent', 'The hierarchy parent is missing');
            const paths = hierarchyDocumentPaths(scope);
            const documentId = stableId(projectId, paths.metadataPath);
            const parentId = chapter?.documentId ?? volume?.documentId ?? null;
            const orderKey = nextOrderKey(
              [...hierarchy.documents, ...pending.values()]
                .filter(document => document.kind === kind && document.parentId === parentId)
                .map(document => document.orderKey),
            );
            // A creation appends; Story may place it elsewhere among the siblings it renumbers.
            const placed = typeof attributes?.order === 'string' ? attributes.order : orderKey;
            pending.set(logicalId, { documentId, kind, volumeId, parentId, orderKey: placed });
            planned.push({
              type: operation.type,
              command: {
                projectId,
                documentId,
                parentId,
                kind,
                title,
                orderKey,
                appendToEnd: true,
                markdown,
                authorId: actorId,
                idempotencyKey: `module-change:${hash(`${idempotencyKey}:${documentId}`)}`,
              },
              hierarchy: scope,
            });
            writeSet.push({ resource: 'document', id: documentId });
            const mappingId = JSON.stringify([PATHS, documentId]);
            writeSet.push({ resource: 'module_record', id: mappingId });
            if (attributes) {
              const { title: _title, order: _order, ...own } = attributes as JsonObject;
              readSet.push({ resource: 'module_record', id: mappingId, expectedVersion: null });
              planned.push({
                type: 'story.hierarchy.save',
                command: {
                  projectId,
                  documentId,
                  ...paths,
                  metadata: { ...own, id: logicalId },
                  expectedVersion: null,
                },
              });
            }
            if (placed !== orderKey) updateDocument(documentId, 1, { orderKey: placed });
            break;
          }
          case 'story.artifact.save': {
            const { path, content } = operation;
            const current = await record(STORY_ARTIFACTS, path);
            planned.push({
              type: operation.type,
              command: { projectId, path, content, expectedVersion: current?.version ?? null },
            });
            break;
          }
          case 'story.metadata.save': {
            const file = await fileAt(operation.path);
            if (!file?.documentId || !file.metadata) fail(404, 'scene_not_found', 'Scene metadata not found');
            const previous = YAML.parse(file.content) as JsonObject;
            const metadata = YAML.parse(operation.content) as unknown;
            if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || !isJsonValue(metadata))
              fail(422, 'invalid_hierarchy_metadata', 'Hierarchy metadata must be an object');
            const next = metadata as JsonObject;
            if (['id', 'manuscript', 'volume', 'chapter'].some(key => next[key] !== previous[key]))
              fail(422, 'invalid_hierarchy_metadata', 'Hierarchy attributes cannot change identity, parent or manuscript');
            // Title and order belong to the document, which only Story may change along with its attributes.
            const title = next.title !== previous.title ? next.title : undefined;
            const orderKey = next.order !== previous.order ? next.order : undefined;
            if (title !== undefined || orderKey !== undefined) {
              if (
                !story ||
                (title !== undefined && (typeof title !== 'string' || !title.trim())) ||
                (orderKey !== undefined && (typeof orderKey !== 'string' || operation.effect !== 'structure'))
              )
                fail(422, 'invalid_hierarchy_metadata', 'Hierarchy title and order require a Story change with text values');
              const document = await tx.getDocument(projectId, file.documentId as DocumentId);
              if (!document) fail(404, 'scene_not_found', 'Hierarchy document not found');
              updateDocument(document.id, document.version, { title, orderKey });
              observeDocument(document.id, document.version);
            }
            await saveHierarchy(file.documentId as DocumentId, next, {
              metadataPath: operation.path,
              ...(typeof next.manuscript === 'string' ? { manuscriptPath: next.manuscript } : {}),
            });
            break;
          }
          case 'module.artifact.save': {
            const { path, content } = operation;
            const current = await record(STORY_ARTIFACTS, path);
            planned.push({
              type: operation.type,
              command: { projectId, moduleId, path, content, expectedVersion: current?.version ?? null },
            });
            break;
          }
          case 'manuscript.save': {
            const file = await fileAt(operation.path);
            if (!file?.documentId || file.metadata || !('revisionId' in file))
              fail(404, 'scene_not_found', 'Manuscript document not found');
            await saveDocument(file.documentId as DocumentId, file.revisionId as RevisionId, base =>
              textReplacementChanges(base, operation.content),
            );
            break;
          }
          case 'module.record.save': {
            const { key, value, expectedVersion } = operation;
            const current = await record(moduleId, key);
            if ((current?.version ?? null) !== expectedVersion) fail(409, 'revision_conflict', `The module record changed: ${key}`);
            planned.push({
              type: operation.type,
              command: { projectId, moduleId, key, value: value as JsonObject, expectedVersion },
            });
            break;
          }
          case 'document.save': {
            await saveDocument(operation.documentId as DocumentId, operation.baseRevisionId as RevisionId, () => operation.changes);
            break;
          }
        }
      }
      const command: CreateChangeSetCommand = {
        projectId,
        authorId: actorId,
        idempotencyKey,
        operations: planned,
        readSet,
        writeSet,
        provenance: {
          source,
          actorId,
          details: {
            projectVersion: snapshot.projectVersion,
            requestDigest,
            moduleId,
            ...(evidence.length ? { evidence: evidence as unknown as JsonObject[] } : {}),
            ...coauthorDetails(coauthor, snapshot.projectVersion),
          },
        },
      };
      // The limit covers what is stored, so source evidence and generated operations count together.
      if (exceedsProposalByteLimit(command)) fail(413, 'change_set_too_large', 'The ChangeSet exceeds the proposal size limit');
      const proposal = await tx.createChangeSet(command);
      const { changeSet } = await finishCoauthorChangeSet(tx, proposal, coauthor);
      return { id: changeSet.id, projectId: changeSet.projectId };
    });
  }

  async proposePublishingSnapshotRecord(
    projectId: string,
    snapshot: SnapshotId,
    input: OwnModuleRecordProposal,
    actorId: string,
  ): Promise<NativeChangeSetReference> {
    const { key, value, expectedVersion, idempotencyKey } = input;
    if (snapshot.projectId !== projectId) fail(409, 'snapshot_scope_mismatch', 'Snapshot belongs to another project');
    if (
      !isPublishingRecordKey(key) ||
      !isJsonValue(value) ||
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      (expectedVersion !== null && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) ||
      !idempotencyKey.trim() ||
      idempotencyKey.length > 200 ||
      !actorId.trim()
    ) {
      fail(400, 'invalid_publishing_record', 'Publishing record, version, idempotency key and author are required');
    }
    let record: JsonObject;
    try {
      record = key === PUBLISHING_EPISODES_KEY ? parsePublishingEpisodesRecord(value) : parsePublishingShareGrantIndex(value);
    } catch {
      fail(400, 'invalid_publishing_record', 'Publishing record does not match its canonical format');
    }
    const recordId = JSON.stringify(['publishing', key]);
    const requestDigest = hash(canonicalJson({ actorId, key, value: record, expectedVersion }));
    return this.persistence.transaction(async tx => {
      await tx.assertProjectVersion(pid(projectId));
      const existing = await replayedChangeSet(tx, pid(projectId), idempotencyKey, actorId, PUBLISHING_CHANGESET_SOURCE, requestDigest);
      if (existing) return { id: existing.id, projectId: existing.projectId };
      const { changeSet } = await tx.createChangeSet({
        projectId: pid(projectId),
        authorId: actorId,
        idempotencyKey,
        operations: [
          {
            type: 'module.record.save',
            command: {
              projectId: pid(projectId),
              moduleId: 'publishing',
              key,
              value: record,
              expectedVersion,
            },
          },
        ],
        readSet: [{ resource: 'module_record', id: recordId, expectedVersion }],
        writeSet: [{ resource: 'module_record', id: recordId }],
        provenance: {
          source: PUBLISHING_CHANGESET_SOURCE,
          actorId,
          details: {
            projectVersion: snapshot.projectVersion,
            requestDigest,
          },
        },
      });
      return { id: changeSet.id, projectId: changeSet.projectId };
    });
  }
}
