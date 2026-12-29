import {
  type ChangeOperation,
  type ChangeProposal,
  type HierarchyKind,
  MAX_ACTIVE_DOCUMENTS_PER_PROJECT,
  nextOrderKey,
  snapshotScopeRevision,
} from '@codexia/contracts';
import { isStoryMetadataPath } from '@codexia/contracts/story-notes';
import {
  type Document,
  type DocumentId,
  type JsonObject,
  CORE_DOCUMENT_PATHS as PATHS,
  PersistenceError,
  type PersistenceTransaction,
  type ProjectId,
  replayDocumentTextChanges,
  textReplacementChanges,
} from '@codexia/persistence-contracts';
import YAML from 'yaml';
import { ARTIFACTS, assertDocumentTitle, fail, hash, pid, safePath, stableId } from './core-primitives.js';
import { isJsonValue } from './operation-records.js';
import type { CoreReadModel } from './read-model.js';
import { createSnapshotIndex } from './snapshot-index.js';
import type { Manifest, StoredFile } from './snapshot-manifest.js';
import { makeSnapshotReader, snapshotFile } from './snapshot-reader.js';

export function assertKnowledgeRevision(manifest: Manifest, operation: ChangeOperation): void {
  if (operation.readKnowledgeRevision !== undefined && operation.readKnowledgeRevision !== manifest.knowledge?.source.revision) {
    fail(409, 'scope_conflict', 'The Knowledge projection changed since this operation was prepared');
  }
}

export function assertEvidenceRevisions(manifest: Manifest, proposal: ChangeProposal, operation: ChangeOperation): void {
  const evidenceById = new Map((proposal.evidence ?? []).map(item => [item.id, item]));
  for (const evidenceId of operation.evidenceIds ?? []) {
    const evidence = evidenceById.get(evidenceId);
    if (!evidence) fail(400, 'invalid_proposal', 'Operation references missing proposal evidence');
    for (const path of evidence.paths) {
      const currentRevision = snapshotFile(manifest, path.path)?.revision ?? null;
      if (currentRevision !== path.revision) {
        fail(409, 'evidence_revision_conflict', `The evidence revision changed: ${path.path}`);
      }
    }
  }
}

export async function validateApplyPreconditions(
  transaction: PersistenceTransaction,
  projectId: string,
  manifest: Manifest,
  proposal: ChangeProposal,
  operation: ChangeOperation,
): Promise<void> {
  assertKnowledgeRevision(manifest, operation);
  assertEvidenceRevisions(manifest, proposal, operation);
  for (const precondition of [...operation.reads, ...operation.writes]) {
    const currentRevision = snapshotFile(manifest, precondition.path)?.revision ?? null;
    if (currentRevision !== precondition.revision) {
      fail(409, 'revision_conflict', `The revision changed: ${precondition.path}`);
    }
  }
  if (operation.readScopes?.length) {
    const reader = makeSnapshotReader(manifest, heads => transaction.getDocumentHeadRevisions(pid(projectId), heads));
    for (const scope of operation.readScopes) {
      if ((await snapshotScopeRevision(reader, scope.prefix)) !== scope.revision) {
        fail(409, 'scope_conflict', `The scope changed: ${scope.prefix}`);
      }
    }
  }
  for (const set of operation.readDocumentSets ?? []) {
    const siblings = (
      await transaction.listDocuments(pid(projectId), set.parentId as DocumentId | null, MAX_ACTIVE_DOCUMENTS_PER_PROJECT + 1)
    )
      .filter(document => document.kind === set.kind)
      .map(document => document.id)
      .sort();
    if (JSON.stringify(siblings) !== JSON.stringify([...set.documentIds].sort())) {
      fail(409, 'scope_conflict', `The ${set.kind} sibling set changed`);
    }
  }
}

type ApplyWritesState = {
  documents: Document[];
  paths: Map<string, string>;
  logicalIds: Set<string>;
  logicalDocuments: Map<string, Document>;
  currentLogicalId: (document: Document) => string;
  lookup: Map<string, Document>;
  operationDigest: string;
  manuscriptCreates: Set<string>;
};
type HierarchyWriteTarget = {
  existing?: Document;
  volume: RegExpExecArray | null;
  chapter: RegExpExecArray | null;
  scene: RegExpExecArray | null;
};
type HierarchyWriteContext = HierarchyWriteTarget & {
  data: JsonObject;
  kind: HierarchyKind;
  parentId: DocumentId | null;
  title: string;
  manuscriptPath?: string;
  id: DocumentId;
};

/** The document title that hierarchy metadata stands for. */
function hierarchyTitle(data: Record<string, unknown>, documentId = ''): string {
  return typeof data.title === 'string' ? data.title : typeof data.name === 'string' ? data.name : String(data.id ?? documentId);
}

const isHierarchyMetadataPath = (path: string) => /^plot\/volumes\/.+\.yaml$/.test(path);

function hierarchyPathTarget(path: string): Pick<HierarchyWriteTarget, 'volume' | 'chapter' | 'scene'> {
  const volume = /^plot\/volumes\/([^/]+)\/volume\.yaml$/.exec(path);
  const chapter = /^plot\/volumes\/([^/]+)\/chapters\/([^/]+)\/chapter\.yaml$/.exec(path);
  const scene = /^plot\/volumes\/([^/]+)\/chapters\/([^/]+)\/scenes\/([^/]+).yaml$/.exec(path);
  if (!volume && !chapter && !scene) fail(422, 'invalid_hierarchy_metadata', 'Unknown hierarchy metadata path');
  return { volume, chapter, scene };
}

function parseHierarchyMetadata(content: string): JsonObject {
  let data: unknown;
  try {
    data = YAML.parse(content);
  } catch {
    fail(422, 'invalid_hierarchy_metadata', 'Hierarchy metadata must be valid YAML');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || !isJsonValue(data)) {
    fail(422, 'invalid_hierarchy_metadata', 'Hierarchy metadata must be an object');
  }
  return data as JsonObject;
}

/** The title depends on the document at the path: its ID is the fallback, and its title may be kept as is. */
function readHierarchyTitle(data: JsonObject, existing?: Pick<Document, 'id' | 'title'>): string {
  const title = hierarchyTitle(data, existing?.id);
  if (!title.trim()) fail(422, 'invalid_hierarchy_metadata', 'Hierarchy metadata requires a title');
  assertDocumentTitle(title, existing?.title);
  return title;
}

/** Everything hierarchy metadata settles by itself, whatever is currently at its path. */
function readHierarchyMetadata(path: string, content: string) {
  const { scene } = hierarchyPathTarget(path);
  const data = parseHierarchyMetadata(content);
  const manuscriptPath = scene
    ? typeof data.manuscript === 'string'
      ? data.manuscript
      : `manuscript/${scene[1]}/${scene[2]}/${scene[3]}.md`
    : undefined;
  if (manuscriptPath !== undefined) {
    try {
      safePath(manuscriptPath);
    } catch {
      fail(422, 'invalid_hierarchy_metadata', 'The scene manuscript path is unsafe');
    }
  }
  return { data, manuscriptPath };
}

/** An existing metadata replacement must not write a manuscript or change hierarchy identity, order or body mapping. */
export function isVersionIndependentMetadataWrite(manifest: Manifest, write: ChangeOperation['writes'][number]): boolean {
  const file = snapshotFile(manifest, write.path);
  if (!file || write.revision === null || write.content === null || (file.documentId && !file.metadata)) return false;
  if (!isHierarchyMetadataPath(write.path)) return isStoryMetadataPath(write.path);
  const document = manifest.documents.find(candidate => candidate.id === file.documentId);
  if (!document || 'revisionId' in file) return false;
  const previous = readHierarchyMetadata(write.path, file.content);
  const next = readHierarchyMetadata(write.path, write.content);
  return (
    String(next.data.order ?? document.orderKey) === document.orderKey &&
    (typeof next.data.id === 'string' ? next.data.id : document.id) ===
      (typeof previous.data.id === 'string' ? previous.data.id : document.id) &&
    next.manuscriptPath === previous.manuscriptPath
  );
}

/** Retained mappings reserve their old hierarchy path even under imported UUIDs. */
function assertHierarchyPathAvailable(mappings: readonly { value: JsonObject }[], path: string): void {
  if (mappings.some(record => record.value.metadataPath === path)) {
    fail(409, 'hierarchy_path_reserved', 'The hierarchy path is reserved by retained document history');
  }
}

function assertTextChangesTarget(manifest: Manifest, operation: ChangeOperation, path: string): void {
  const currentFile = manifest.files[path];
  if (operation.effect !== 'manuscript' || !currentFile?.documentId || currentFile.metadata) {
    fail(422, 'invalid_document_changes', 'Exact text changes may only target an existing PostgreSQL manuscript');
  }
}

function assertUtf8Manuscript(write: ChangeOperation['writes'][number]): void {
  if (write.encoding === 'base64') fail(422, 'invalid_manuscript_encoding', 'Manuscripts must be UTF-8');
}

/** A canonical manuscript takes UTF-8 text, and is removed only together with its scene. */
function assertManuscriptWrite(
  manifest: Manifest,
  operation: ChangeOperation,
  write: ChangeOperation['writes'][number],
  documentId: string,
): void {
  if (write.content === null) {
    const sceneIsBeingDeleted = operation.writes.some(
      candidate =>
        isHierarchyMetadataPath(candidate.path) && candidate.content === null && manifest.files[candidate.path]?.documentId === documentId,
    );
    if (!sceneIsBeingDeleted) fail(422, 'invalid_document_delete', 'Delete a scene using its hierarchy metadata');
  } else assertUtf8Manuscript(write);
}

function assertArtifactPath(path: string): void {
  if (path.startsWith('manuscript/') || path.startsWith('documents/')) {
    fail(422, 'unbound_manuscript', 'Manuscript writes require a canonical document or hierarchy creation');
  }
}

/**
 * Refuses, before review, a write that applying can never accept against the proposal's base snapshot.
 * A write whose revision differs from the base waits for another state, such as one an earlier operation creates,
 * so only what the operation alone settles is refused for it. Parents and hierarchy IDs are left to apply.
 */
export async function assertStaticallyApplicable(
  transaction: PersistenceTransaction,
  projectId: string,
  manifest: Manifest,
  operation: ChangeOperation,
  hierarchyMappings: () => Promise<readonly { value: JsonObject }[]>,
): Promise<void> {
  const matchesBase = ({ path, revision }: ChangeOperation['writes'][number]) =>
    revision === (snapshotFile(manifest, path)?.revision ?? null);
  const createdManuscripts = new Set<string>();
  for (const write of operation.writes) {
    if (!isHierarchyMetadataPath(write.path)) continue;
    if (write.content === null) {
      hierarchyPathTarget(write.path);
      continue;
    }
    const { data, manuscriptPath } = readHierarchyMetadata(write.path, write.content);
    const file = manifest.files[write.path];
    const existing = file?.metadata ? manifest.documents.find(({ id }) => id === file.documentId) : undefined;
    if (!existing && manuscriptPath) createdManuscripts.add(manuscriptPath);
    if (!matchesBase(write)) continue;
    readHierarchyTitle(data, existing);
    if (existing) continue;
    if (write.revision === null) assertHierarchyPathAvailable(await hierarchyMappings(), write.path);
    const manuscript = operation.writes.find(candidate => candidate.path === manuscriptPath);
    if (manuscript && manuscript.content !== null) assertUtf8Manuscript(manuscript);
  }
  for (const write of operation.writes) {
    const file = manifest.files[write.path];
    const documentId = file?.metadata ? undefined : file?.documentId;
    // Text changes never create a manuscript: without one in the base, only a later revision can match.
    if (write.textChanges !== undefined && !documentId && (write.revision === null || file?.metadata)) {
      assertTextChangesTarget(manifest, operation, write.path);
    }
    if (isHierarchyMetadataPath(write.path) || createdManuscripts.has(write.path) || !matchesBase(write)) continue;
    if (!documentId) {
      assertArtifactPath(write.path);
      continue;
    }
    assertManuscriptWrite(manifest, operation, write, documentId);
    const headRevisionId = manifest.documents.find(({ id }) => id === documentId)?.headRevisionId;
    if (write.textChanges === undefined || write.content === null || !headRevisionId) continue;
    const base = await transaction.getRevision(pid(projectId), documentId as DocumentId, headRevisionId);
    if (base && hash(replayDocumentTextChanges(base.markdown, write.textChanges)) !== hash(write.content)) {
      throw new PersistenceError('validation', 'The supplied changes do not produce resultingSha256');
    }
  }
}

export class ApplyOperation {
  constructor(private readonly readModel: Pick<CoreReadModel, 'logicalId'>) {}
  private orderedApplyWrites(operation: ChangeOperation): {
    metadataWrites: ChangeOperation['writes'];
    ordered: ChangeOperation['writes'];
  } {
    const metadataWrites = operation.writes.filter(write => isHierarchyMetadataPath(write.path));
    // Parents are inserted before children; removals are processed deepest first.
    const ordered = [
      ...metadataWrites
        .filter(write => write.content !== null)
        .sort((left, right) => left.path.split('/').length - right.path.split('/').length),
      ...operation.writes.filter(write => !metadataWrites.includes(write)),
      ...metadataWrites
        .filter(write => write.content === null)
        .sort((left, right) => right.path.split('/').length - left.path.split('/').length),
    ];
    return { metadataWrites, ordered };
  }

  private hierarchyWriteTarget(state: ApplyWritesState, write: ChangeOperation['writes'][number]): HierarchyWriteTarget {
    const existingId = state.paths.get(write.path);
    const existing = existingId ? state.documents.find(document => document.id === existingId) : undefined;
    return { existing, ...hierarchyPathTarget(write.path) };
  }

  private resolveHierarchyParent(state: ApplyWritesState, target: HierarchyWriteTarget): DocumentId | null {
    const { existing, chapter, scene } = target;
    const volumeId = chapter?.[1] ?? scene?.[1];
    const chapterId = scene?.[2];
    const documentAtPath = (path: string) => {
      const documentId = state.paths.get(path);
      return documentId ? state.documents.find(document => document.id === documentId) : undefined;
    };
    const volumeDocument = volumeId
      ? (state.logicalDocuments.get(volumeId) ?? documentAtPath(`plot/volumes/${volumeId}/volume.yaml`))
      : undefined;
    const chapterDocument = chapterId
      ? (state.logicalDocuments.get(chapterId) ?? documentAtPath(`plot/volumes/${scene?.[1]}/chapters/${chapterId}/chapter.yaml`))
      : undefined;
    if (!existing && volumeId && volumeDocument?.kind !== 'volume') fail(422, 'missing_hierarchy_parent', 'Hierarchy parent is missing');
    if (!existing && chapterId && (chapterDocument?.kind !== 'chapter' || chapterDocument.parentId !== volumeDocument?.id)) {
      fail(409, 'hierarchy_parent_changed', 'The requested chapter no longer belongs to the requested volume');
    }
    return chapter ? (volumeDocument?.id ?? null) : scene ? (chapterDocument?.id ?? null) : null;
  }

  private resolveHierarchyWriteContext(
    operation: ChangeOperation,
    state: ApplyWritesState,
    write: ChangeOperation['writes'][number],
    target: HierarchyWriteTarget,
    content: string,
  ): HierarchyWriteContext {
    const { existing, volume, chapter } = target;
    const metadata = readHierarchyMetadata(write.path, content);
    return {
      ...target,
      ...metadata,
      title: readHierarchyTitle(metadata.data, existing),
      kind: volume ? 'volume' : chapter ? 'chapter' : 'scene',
      parentId: this.resolveHierarchyParent(state, target),
      id: existing?.id ?? stableId(operation.projectId, write.path),
    };
  }

  /** A physical or logical ID names at most one document. */
  private assertHierarchyIdAvailable(state: ApplyWritesState, id: string, documentId: DocumentId): void {
    const holder = state.lookup.get(id);
    if (state.logicalIds.has(id) || (holder && holder.id !== documentId)) {
      fail(409, 'hierarchy_id_exists', 'The hierarchy ID already belongs to an active document');
    }
  }

  private async createHierarchyDocument(
    tx: PersistenceTransaction,
    operation: ChangeOperation,
    authorId: string,
    projectId: ProjectId,
    state: ApplyWritesState,
    write: ChangeOperation['writes'][number],
    context: HierarchyWriteContext,
  ): Promise<void> {
    assertHierarchyPathAvailable(await tx.listModuleRecords(projectId, PATHS), write.path);
    const logicalId = typeof context.data.id === 'string' ? context.data.id : context.id;
    this.assertHierarchyIdAvailable(state, logicalId, context.id);
    this.assertHierarchyIdAvailable(state, context.id, context.id);
    const manuscript = context.manuscriptPath ? operation.writes.find(candidate => candidate.path === context.manuscriptPath) : undefined;
    if (manuscript && manuscript.content !== null) assertUtf8Manuscript(manuscript);
    const document = (
      await tx.createDocument({
        projectId,
        documentId: context.id,
        parentId: context.parentId,
        kind: context.kind,
        title: context.title,
        orderKey: String(
          context.data.order ??
            nextOrderKey(
              state.documents
                .filter(candidate => candidate.kind === context.kind && candidate.parentId === context.parentId)
                .map(candidate => candidate.orderKey),
            ),
        ),
        markdown: manuscript?.content ?? '',
        authorId,
        // Operation IDs are chosen by clients and may repeat across proposals; the digest identifies the operation.
        idempotencyKey: `${state.operationDigest}:${context.id}`,
      })
    ).document;
    state.logicalIds.add(logicalId);
    state.logicalDocuments.set(logicalId, document);
    state.lookup.set(context.id, document).set(logicalId, document);
    if (context.manuscriptPath) state.manuscriptCreates.add(context.manuscriptPath);
    state.documents.push(document);
  }

  private async updateHierarchyDocument(
    tx: PersistenceTransaction,
    projectId: ProjectId,
    context: HierarchyWriteContext,
    existing: Document,
  ): Promise<void> {
    await tx.updateDocument({
      projectId,
      documentId: context.id,
      // PostgreSQL remains the parent authority when a projected path is stale.
      parentId: existing.parentId,
      title: context.title,
      orderKey: String(context.data.order ?? existing.orderKey),
      expectedVersion: existing.version,
    });
  }

  private async saveHierarchyPathMapping(
    tx: PersistenceTransaction,
    projectId: ProjectId,
    write: ChangeOperation['writes'][number],
    context: HierarchyWriteContext,
  ): Promise<void> {
    const mapping = await tx.getModuleRecord(projectId, PATHS, context.id);
    await tx.saveModuleRecord({
      projectId,
      moduleId: PATHS,
      key: context.id,
      value: {
        metadataPath: write.path,
        ...(context.manuscriptPath ? { manuscriptPath: context.manuscriptPath } : {}),
        metadata: context.data,
      },
      expectedVersion: mapping?.version ?? null,
    });
  }

  private async applyHierarchyWrite(
    tx: PersistenceTransaction,
    operation: ChangeOperation,
    authorId: string,
    projectId: ProjectId,
    state: ApplyWritesState,
    write: ChangeOperation['writes'][number],
  ): Promise<void> {
    const target = this.hierarchyWriteTarget(state, write);
    if (write.content === null) {
      if (target.existing) await tx.deleteDocument({ projectId, documentId: target.existing.id, expectedVersion: target.existing.version });
      return;
    }
    const context = this.resolveHierarchyWriteContext(operation, state, write, target, write.content);
    if (context.existing) {
      // Omitting the ID, or giving a non-string one, falls back to the document ID.
      const logicalId = typeof context.data.id === 'string' ? context.data.id : context.id;
      // Only a changed ID is checked, so documents that already share one stay editable.
      if (logicalId !== state.currentLogicalId(context.existing)) {
        this.assertHierarchyIdAvailable(state, logicalId, context.id);
        state.logicalIds.add(logicalId);
        state.lookup.set(logicalId, context.existing);
      }
      await this.updateHierarchyDocument(tx, projectId, context, context.existing);
    } else await this.createHierarchyDocument(tx, operation, authorId, projectId, state, write, context);

    state.paths.set(write.path, context.id);
    await this.saveHierarchyPathMapping(tx, projectId, write, context);
  }

  private async applyManuscriptWrite(
    tx: PersistenceTransaction,
    manifest: Manifest,
    operation: ChangeOperation,
    authorId: string,
    projectId: ProjectId,
    state: ApplyWritesState,
    write: ChangeOperation['writes'][number],
    known: StoredFile,
  ): Promise<void> {
    const document = await tx.getDocument(projectId, known.documentId as DocumentId);
    if (!document) return;
    assertManuscriptWrite(manifest, operation, write, document.id);
    // The scene deletion in the same operation removes the document.
    if (write.content === null) return;
    const revision = document.headRevisionId ? await tx.getRevision(projectId, document.id, document.headRevisionId) : undefined;
    if (!revision) fail(409, 'missing_revision', 'Document head is missing');
    await tx.saveDocument({
      projectId,
      documentId: document.id,
      baseRevisionId: revision.id,
      changes: write.textChanges ?? textReplacementChanges(revision.markdown, write.content),
      resultingSha256: hash(write.content),
      authorId,
      clientId: 'core',
      idempotencyKey: `${state.operationDigest}:${hash(write.path)}`,
    });
  }

  private async applyArtifactWrite(
    tx: PersistenceTransaction,
    projectId: ProjectId,
    write: ChangeOperation['writes'][number],
  ): Promise<void> {
    assertArtifactPath(write.path);
    const record = await tx.getModuleRecord(projectId, ARTIFACTS, write.path);
    await tx.saveModuleRecord({
      projectId,
      moduleId: ARTIFACTS,
      key: write.path,
      value: write.content === null ? { deleted: true } : { content: write.content, encoding: write.encoding ?? 'utf8' },
      expectedVersion: record?.version ?? null,
    });
  }

  async applyWrites(
    tx: PersistenceTransaction,
    manifest: Manifest,
    operation: ChangeOperation,
    digest: string,
    authorId: string,
  ): Promise<void> {
    const projectId = pid(operation.projectId);
    const { metadataWrites, ordered } = this.orderedApplyWrites(operation);
    const documents = [...manifest.documents];
    const paths = new Map<string, string>();
    for (const [path, file] of Object.entries(manifest.files)) {
      if (file.documentId && file.metadata) paths.set(path, file.documentId);
    }
    // Multiple writes in one transaction share the finalized project version. Never publish
    // an intermediate or rolled-back index into the committed snapshot cache.
    const snapshotIndex = createSnapshotIndex(manifest.documents, manifest.files, manifest.logicalDocumentIds);
    const state: ApplyWritesState = {
      documents,
      paths,
      logicalIds: new Set(snapshotIndex.logicalDocumentIds),
      logicalDocuments: new Map(documents.map(document => [this.readModel.logicalId(snapshotIndex, document), document])),
      currentLogicalId: document => this.readModel.logicalId(snapshotIndex, document),
      lookup: new Map(snapshotIndex.firstDocumentByLookupId),
      operationDigest: digest,
      manuscriptCreates: new Set(),
    };

    for (const write of ordered) {
      if (write.textChanges !== undefined) assertTextChangesTarget(manifest, operation, write.path);
      if (metadataWrites.includes(write)) {
        await this.applyHierarchyWrite(tx, operation, authorId, projectId, state, write);
        continue;
      }
      if (state.manuscriptCreates.has(write.path)) continue;
      const known = manifest.files[write.path];
      if (known?.documentId && !known.metadata) {
        await this.applyManuscriptWrite(tx, manifest, operation, authorId, projectId, state, write, known);
        continue;
      }
      await this.applyArtifactWrite(tx, projectId, write);
    }
  }
}
