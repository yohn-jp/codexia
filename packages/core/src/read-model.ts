import {
  codePointLength,
  HIERARCHY_KINDS,
  isPublishingRecordKey,
  LITERAL_SEARCH_QUERY_MAX_LENGTH,
  MAX_ACTIVE_DOCUMENTS_PER_PROJECT,
  type NativeStoryDocument,
  type OwnModuleRecord,
  type ProjectObservation,
  SNAPSHOT_READ_MANY_LIMIT,
  type SnapshotId,
  type SnapshotReader,
  snapshotKey,
} from '@codexia/contracts';
import { codePointRange, manuscriptIdForPath } from '@codexia/contracts/manuscript';
import {
  assertRevisionUtf16Boundary,
  type Document,
  type DocumentRevisionKey,
  type Persistence,
  type RevisionId,
} from '@codexia/persistence-contracts';
import YAML from 'yaml';
import { fail, hash, pid, safePath } from './core-primitives.js';
import {
  createSnapshotIndex,
  estimateSnapshotIndexBytes,
  type InlineSnapshotFile,
  manuscriptBody,
  manuscriptCharacterCount,
  type SnapshotIndex,
} from './snapshot-index.js';
import type { Manifest, SnapshotLifecycle, StoredFile } from './snapshot-lifecycle.js';
import { makeSnapshotReader, resolveSnapshotFiles, resolveSnapshotTextContaining } from './snapshot-reader.js';

/** Several works at the document limit, each keeping a few superseded revisions; entries are only short keys and numbers. */
const REVISION_CHARACTER_COUNT_LIMIT = 10_000;

export interface TreeScene {
  id: string;
  title: string;
}

export interface TreeChapter {
  id: string;
  title: string;
  scenes: TreeScene[];
}

export interface TreeVolume {
  id: string;
  title: string;
  chapters: TreeChapter[];
}

export interface Tree {
  title: string;
  volumes: TreeVolume[];
}

export interface Scene {
  id: string;
  title: string;
  revision: string;
}

export interface Commit {
  hash: string;
  date: string;
  message: string;
}

export interface ManuscriptSnapshotMeta {
  id: string;
  sceneId: string;
  manuscriptId: string;
  createdAt: number;
  charCount: number;
  source: 'postgres';
  label?: string;
  trigger?: 'manual' | 'submit' | 'idle';
}

export interface ManuscriptRange {
  fromUtf16?: number;
  toUtf16?: number;
}

type ManuscriptContent = {
  path: string;
  content: string;
  revision: string;
  fromUtf16: number;
  toUtf16: number;
  totalUtf16: number;
  nextFromUtf16: number | null;
};

export interface ManuscriptSnapshot extends ManuscriptSnapshotMeta {
  documentId: string;
  /** Exact historical Markdown bytes decoded as UTF-8, including frontmatter. */
  document: ManuscriptContent;
}

export interface ManuscriptHistoryPage {
  snapshot: SnapshotId;
  documentId: string;
  headRevisionId: string | null;
  snapshots: ManuscriptSnapshotMeta[];
  nextBefore: string | null;
}

function manuscriptContent(path: string, markdown: string, revision: string, range?: ManuscriptRange): ManuscriptContent {
  const fromUtf16 = range?.fromUtf16 ?? 0;
  const toUtf16 = range?.toUtf16 ?? markdown.length;
  try {
    assertRevisionUtf16Boundary(markdown, fromUtf16);
    assertRevisionUtf16Boundary(markdown, toUtf16);
  } catch {
    fail(400, 'invalid_manuscript_range', 'Manuscript range must be within the revision and not split a UTF-16 surrogate pair');
  }
  if (fromUtf16 > toUtf16) fail(400, 'invalid_manuscript_range', 'Manuscript range is reversed');
  return {
    path,
    content: markdown.slice(fromUtf16, toUtf16),
    revision,
    fromUtf16,
    toUtf16,
    totalUtf16: markdown.length,
    nextFromUtf16: toUtf16 < markdown.length ? toUtf16 : null,
  };
}

export interface LiteralSearchResult {
  id: string;
  type: 'scene' | 'chapter' | 'volume' | 'manuscript';
  name?: string;
  snippet?: string;
  filePath: string;
  score: number;
  field?: 'body' | 'name';
  /** Match offsets are UTF-16 code units within the reported field. */
  offset?: number;
  length?: number;
  manuscriptRange?: import('@codexia/contracts').ManuscriptReferenceRange;
}

export interface SceneWritingStats {
  sceneId: string;
  charCount: number;
  pages400: number;
  status?: string;
}

export interface ChapterWritingStats {
  chapterId: string;
  charCount: number;
  pages400: number;
  scenes: SceneWritingStats[];
}

export interface VolumeWritingStats {
  volumeId: string;
  charCount: number;
  pages400: number;
  chapters: ChapterWritingStats[];
}

export interface WritingStats {
  totalCharCount: number;
  totalPages400: number;
  volumes: VolumeWritingStats[];
  sceneById: Record<string, SceneWritingStats>;
}

type SnapshotIndexEntry = { index: SnapshotIndex; bytes: number };
type StoryProjectionEntry = { documents: NativeStoryDocument[]; fingerprint: string; bytes: number };
type CacheEntry = { bytes: number };
const MAX_SNAPSHOT_INDEX_ENTRIES = 8;
const MAX_SNAPSHOT_INDEX_BYTES = 4 * 1024 * 1024;

function cacheBounded<T extends CacheEntry>(cache: Map<string, T>, key: string, value: T, currentBytes: number): number {
  if (value.bytes > MAX_SNAPSHOT_INDEX_BYTES) return currentBytes;
  const previous = cache.get(key);
  if (previous) currentBytes -= previous.bytes;
  cache.delete(key);
  cache.set(key, value);
  currentBytes += value.bytes;
  while (cache.size > MAX_SNAPSHOT_INDEX_ENTRIES || currentBytes > MAX_SNAPSHOT_INDEX_BYTES) {
    const oldest = cache.entries().next().value as [string, T] | undefined;
    if (!oldest) break;
    cache.delete(oldest[0]);
    currentBytes -= oldest[1].bytes;
  }
  return currentBytes;
}

/**
 * Whether the case-folded search finds a query exactly where the stored text spells it, so PostgreSQL may leave the
 * other bodies unsent. Cased characters, Unicode marks (locale-sensitive lowercasing may add or remove marks), and
 * text that PostgreSQL cannot receive (lone surrogates, NUL) do not qualify.
 */
function matchesStoredTextExactly(query: string): boolean {
  return (
    !/\p{Surrogate}/u.test(query) &&
    !query.includes('\0') &&
    !/\p{Mark}/u.test(query) &&
    query === query.toLocaleLowerCase() &&
    query === query.toLocaleUpperCase()
  );
}

export class CoreReadModel {
  private readonly persistence: Persistence;
  private readonly snapshots: Pick<SnapshotLifecycle, 'manifest'>;
  private readonly snapshotIndexes = new Map<string, SnapshotIndexEntry>();
  private snapshotIndexBytes = 0;
  private readonly storyProjectionCache = new Map<string, StoryProjectionEntry>();
  private storyProjectionBytes = 0;
  /** Character counts of immutable manuscript revisions, shared by every project version that keeps that revision. */
  private readonly revisionCharacterCounts = new Map<string, number>();

  constructor(persistence: Persistence, snapshots: Pick<SnapshotLifecycle, 'manifest'>) {
    this.persistence = persistence;
    this.snapshots = snapshots;
  }

  private rememberCharacterCount(key: string, count: number): void {
    this.revisionCharacterCounts.set(key, count);
    if (this.revisionCharacterCounts.size > REVISION_CHARACTER_COUNT_LIMIT) {
      // Insertion order: the oldest revision is dropped and simply recounted if it is asked for again.
      this.revisionCharacterCounts.delete(this.revisionCharacterCounts.keys().next().value as string);
    }
  }

  private nativeStoryProjection(manifest: Manifest): NativeStoryDocument[] {
    const key = snapshotKey(manifest.snapshot);
    const filesByDocument = new Map<string, { path: string; file: InlineSnapshotFile }>();
    for (const [path, file] of Object.entries(manifest.files)) {
      if (file.metadata && file.documentId && 'content' in file) filesByDocument.set(file.documentId, { path, file });
    }
    const sources = manifest.documents.flatMap((document, documentOrder) => {
      if (document.kind !== 'volume' && document.kind !== 'chapter' && document.kind !== 'scene') return [];
      const source = filesByDocument.get(document.id);
      if (!source) fail(409, 'snapshot_unavailable', 'Native Story document metadata is missing from its immutable snapshot');
      return [{ document, documentOrder, ...source }];
    });
    for (const { file } of sources) {
      if (hash(Buffer.from(file.content, file.encoding)) !== file.revision)
        fail(409, 'snapshot_unavailable', 'Native Story metadata does not match its immutable revision');
    }
    const fingerprint = hash(
      JSON.stringify(
        sources.map(({ document, documentOrder, path, file }) => [
          document.id,
          document.kind,
          document.title,
          document.orderKey,
          path,
          file.revision,
          documentOrder,
        ]),
      ),
    );
    const cached = this.storyProjectionCache.get(key);
    if (cached?.fingerprint === fingerprint) {
      this.storyProjectionCache.delete(key);
      this.storyProjectionCache.set(key, cached);
      return cached.documents;
    }
    const documents = sources.map(({ document, documentOrder, path: metadataPath, file }) => {
      const metadataContent = Buffer.from(file.content, file.encoding).toString('utf8');
      let value: unknown;
      try {
        value = YAML.parse(metadataContent);
      } catch {
        fail(409, 'snapshot_unavailable', 'Native Story metadata is invalid');
      }
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        typeof (value as Record<string, unknown>).id !== 'string' ||
        (value as Record<string, unknown>).title !== document.title ||
        (value as Record<string, unknown>).order !== document.orderKey
      ) {
        fail(409, 'snapshot_unavailable', 'Native Story metadata does not match its canonical document identity');
      }
      return {
        id: (value as Record<string, unknown>).id as string,
        kind: document.kind,
        title: document.title,
        orderKey: document.orderKey,
        metadataPath,
        metadataRevision: file.revision,
        metadataContent,
        documentOrder,
        metadata: value as Record<string, unknown>,
      };
    });
    const bytes = Buffer.byteLength(JSON.stringify(documents), 'utf8');
    this.storyProjectionBytes = cacheBounded(this.storyProjectionCache, key, { documents, fingerprint, bytes }, this.storyProjectionBytes);
    return documents;
  }
  snapshotIndex(manifest: Manifest): SnapshotIndex {
    const key = snapshotKey(manifest.snapshot);
    const cached = this.snapshotIndexes.get(key);
    if (cached) {
      this.snapshotIndexes.delete(key);
      this.snapshotIndexes.set(key, cached);
      return cached.index;
    }
    const index = createSnapshotIndex(manifest.documents, manifest.files, manifest.logicalDocumentIds);
    const bytes = estimateSnapshotIndexBytes(index);
    this.snapshotIndexBytes = cacheBounded(this.snapshotIndexes, key, { index, bytes }, this.snapshotIndexBytes);
    return index;
  }
  async reader(projectId: string, pinned?: SnapshotId): Promise<SnapshotReader> {
    const manifest = await this.snapshots.manifest(projectId, pinned);
    return makeSnapshotReader(
      manifest,
      heads => this.loadSnapshotRevisions(projectId, heads),
      () => this.nativeStoryProjection(manifest),
    );
  }
  private loadSnapshotRevisions(projectId: string, heads: readonly DocumentRevisionKey[]) {
    return this.persistence.read(reader => reader.getDocumentHeadRevisions(pid(projectId), heads));
  }
  resolveSnapshotFiles(projectId: string, files: readonly (StoredFile | undefined)[]) {
    return resolveSnapshotFiles(projectId, files, heads => this.loadSnapshotRevisions(projectId, heads));
  }
  async readPublishingSnapshotRecord(projectId: string, snapshot: SnapshotId, key: string): Promise<OwnModuleRecord | undefined> {
    if (!isPublishingRecordKey(key)) fail(400, 'invalid_publishing_record', 'Publishing record key is not supported');
    const manifest = await this.snapshots.manifest(projectId, snapshot);
    if (!manifest.publishingRecords) fail(409, 'snapshot_unavailable', 'Select a current snapshot for Publishing settings');
    return structuredClone(manifest.publishingRecords[key]);
  }
  async observe(projectId: string): Promise<ProjectObservation> {
    const project = await this.persistence.read(reader => reader.getProject(pid(projectId)));
    if (!project) fail(404, 'project_not_found', 'Project not found');
    return { snapshot: { projectId, projectVersion: project.version }, observedAt: new Date().toISOString(), state: 'fresh' };
  }
  logicalId(index: SnapshotIndex, document: Document): string {
    return index.logicalIdByDocumentId.get(document.id) ?? document.id;
  }
  private treeFor(manifest: Manifest, index = this.snapshotIndex(manifest)): Tree {
    return {
      title: manifest.project.title,
      volumes: index.volumes.map(volume => ({
        id: this.logicalId(index, volume),
        title: volume.title,
        chapters: (index.chaptersByVolumeId.get(volume.id) ?? []).map(chapter => ({
          id: this.logicalId(index, chapter),
          title: chapter.title,
          scenes: (index.scenesByChapterId.get(chapter.id) ?? []).map(scene => ({
            id: this.logicalId(index, scene),
            title: scene.title,
          })),
        })),
      })),
    };
  }
  async readTreeSnapshot(projectId: string, pinned?: SnapshotId): Promise<{ snapshot: SnapshotId; tree: Tree }> {
    const manifest = await this.snapshots.manifest(projectId, pinned);
    return { snapshot: manifest.snapshot, tree: this.treeFor(manifest) };
  }
  async readDocumentsSnapshot(projectId: string, pinned?: SnapshotId) {
    const manifest = await this.snapshots.manifest(projectId, pinned);
    return { snapshot: manifest.snapshot, documents: manifest.documents };
  }
  findDocument(manifest: Manifest, id: string, index = this.snapshotIndex(manifest)): Document {
    const found = index.firstDocumentByLookupId.get(id);
    if (!found) fail(404, 'scene_not_found', 'Document not found');
    return found;
  }
  /** History is attributed to one document, so manuscriptId must name the document that sceneId selects. */
  private findHistoryDocument(manifest: Manifest, manuscriptId: string, sceneId: string | undefined, index: SnapshotIndex): Document {
    const document = this.findDocument(manifest, sceneId ?? manuscriptId, index),
      named = index.firstDocumentByLookupId.get(manuscriptId);
    const sameDocument =
      sceneId === undefined ||
      (named ? named.id === document.id : manuscriptIdForPath(index.pathsByDocumentId.get(document.id)?.bodyPath ?? '') === manuscriptId);
    if (!sameDocument) fail(400, 'document_mismatch', 'manuscriptId and sceneId name different documents');
    return document;
  }
  async readSceneSnapshot(projectId: string, sceneId: string, pinned?: SnapshotId, range?: ManuscriptRange) {
    const manifest = await this.snapshots.manifest(projectId, pinned),
      index = this.snapshotIndex(manifest),
      document = this.findDocument(manifest, sceneId, index);
    if (document.kind !== 'scene') fail(404, 'scene_not_found', 'Scene not found');
    const paths = index.pathsByDocumentId.get(document.id),
      manuscriptPath = paths?.bodyPath,
      metadataPath = paths?.metadataPath;
    const metadata = metadataPath ? manifest.files[metadataPath] : undefined;
    if (!manuscriptPath || !metadataPath || !metadata || !('content' in metadata)) fail(404, 'scene_not_found', 'Scene body not found');
    const [manuscript] = await this.resolveSnapshotFiles(projectId, [manifest.files[manuscriptPath]]);
    if (!manuscript || !document.headRevisionId) fail(404, 'scene_not_found', 'Scene body not found');
    return {
      snapshot: manifest.snapshot,
      scene: {
        id: this.logicalId(index, document),
        title: document.title,
        revision: hash(`${metadata.content}\0${manuscript.content}`),
      },
      document: {
        ...manuscriptContent(manuscriptPath, manuscript.content, manuscript.revision, range),
        documentId: document.id,
        baseRevisionId: document.headRevisionId,
      },
      metadata: { path: metadataPath, content: metadata.content, revision: metadata.revision },
    };
  }
  async resolveSnapshotDocument(projectId: string, path: string, pinned?: SnapshotId) {
    safePath(path);
    const manifest = await this.snapshots.manifest(projectId, pinned);
    const id = manifest.files[path]?.documentId;
    const document = id ? this.snapshotIndex(manifest).documentsById.get(id) : undefined;
    return { snapshot: manifest.snapshot, documentId: document?.id ?? null };
  }
  /** The body path of exactly this document; lookup by logical ID could name another one. */
  async resolveSnapshotDocumentPath(projectId: string, documentId: string, pinned?: SnapshotId) {
    const manifest = await this.snapshots.manifest(projectId, pinned);
    return { snapshot: manifest.snapshot, path: this.snapshotIndex(manifest).pathsByDocumentId.get(documentId)?.bodyPath ?? null };
  }
  async searchSnapshot(
    projectId: string,
    query: string,
    limit = 20,
    pinned?: SnapshotId,
    /** `manuscript`: only volume, chapter and scene bodies take result places. */
    target?: 'manuscript',
  ): Promise<{ snapshot: SnapshotId; results: LiteralSearchResult[] }> {
    if (typeof query !== 'string' || codePointLength(query) > LITERAL_SEARCH_QUERY_MAX_LENGTH || !Number.isInteger(limit) || limit < 1)
      fail(400, 'invalid_search_query', 'Invalid search query or limit');
    const manifest = await this.snapshots.manifest(projectId, pinned),
      index = this.snapshotIndex(manifest);
    const normalizedQuery = query.toLocaleLowerCase();
    const bodyPathOf = (document: Document) => index.pathsByDocumentId.get(document.id)?.bodyPath;
    const manuscriptOnly = target === 'manuscript';
    const matchesIn = (document: Document, field: 'name' | 'body', text: string, prefixLength = 0): LiteralSearchResult[] => {
      const folded = text.toLocaleLowerCase(),
        match = folded.indexOf(normalizedQuery);
      if (match < 0) return [];
      let offset = match,
        end = match + normalizedQuery.length;
      if (folded.length !== text.length) {
        let original = 0,
          normalized = 0;
        for (const character of text) {
          const next = normalized + character.toLocaleLowerCase().length;
          if (normalized <= match && match < next) offset = original;
          if (normalized < match + normalizedQuery.length && match + normalizedQuery.length <= next) {
            end = original + character.length;
            break;
          }
          original += character.length;
          normalized = next;
        }
      }
      return [
        {
          id: this.logicalId(index, document),
          type: document.kind as LiteralSearchResult['type'],
          name: document.title,
          snippet: text.slice(...codePointRange(text, offset - 48, end + 48)),
          // Vocabulary navigation names the native document, not a projected Story file.
          filePath: manuscriptOnly ? `documents/${document.id}.md` : (bodyPathOf(document) ?? ''),
          score: field === 'name' ? 2 : 1,
          field,
          offset,
          length: end - offset,
          ...(manuscriptOnly && field === 'body' && document.headRevisionId
            ? {
                manuscriptRange: {
                  revision: { kind: 'id' as const, value: document.headRevisionId },
                  start: prefixLength + offset,
                  end: prefixLength + end,
                  quote: text.slice(offset, end),
                },
              }
            : {}),
        },
      ];
    };
    const documents = query
      ? manifest.documents.filter(document => !manuscriptOnly || (HIERARCHY_KINDS as readonly string[]).includes(document.kind))
      : [];
    const capped = Math.min(limit, 100);
    // Title matches outrank body matches and need no body, so bodies are read only until the remaining places are filled.
    const results = manuscriptOnly ? [] : documents.flatMap(document => matchesIn(document, 'name', document.title)).slice(0, capped);
    for (let start = 0; start < documents.length; start += SNAPSHOT_READ_MANY_LIMIT) {
      const batch = documents.slice(start, start + SNAPSHOT_READ_MANY_LIMIT);
      const files = batch.map(document => {
        const path = bodyPathOf(document);
        return path ? manifest.files[path] : undefined;
      });
      if (results.length >= capped) {
        // Preserve the immutable snapshot error contract without loading bodies that cannot change the results.
        const heads = files.flatMap(file => (file && 'revisionId' in file ? [file] : []));
        if (heads.length) {
          const hashes = await this.persistence.read(reader => reader.getDocumentHeadRevisionHashes(pid(projectId), heads));
          for (const [position, head] of heads.entries()) {
            const observed = hashes[position];
            if (observed?.documentId !== head.documentId || observed.revisionId !== head.revisionId || observed.sha256 !== head.revision)
              fail(409, 'snapshot_unavailable', 'The immutable manuscript revision does not match its snapshot');
          }
        }
        continue;
      }
      const bodies = matchesStoredTextExactly(query)
        ? await resolveSnapshotTextContaining(files, heads =>
            this.persistence.read(reader => reader.getDocumentHeadRevisionsContaining(pid(projectId), heads, query)),
          )
        : (await this.resolveSnapshotFiles(projectId, files)).map(file => file?.content ?? null);
      // The volume/chapter bodies aren't Story files. Use the exact native revisions in the selected snapshot,
      // not a new read of the documents' current heads.
      const missing = batch.flatMap((document, position) =>
        manuscriptOnly && !files[position] && document.headRevisionId && (document.kind === 'volume' || document.kind === 'chapter')
          ? [{ documentId: document.id, revisionId: document.headRevisionId }]
          : [],
      );
      const native = new Map(
        (missing.length ? await this.loadSnapshotRevisions(projectId, missing) : []).map(row => [row.documentId, row.revision]),
      );
      for (const head of missing) {
        const revision = native.get(head.documentId);
        if (
          !revision ||
          revision.id !== head.revisionId ||
          revision.projectId !== projectId ||
          revision.documentId !== head.documentId ||
          hash(revision.markdown) !== revision.sha256
        )
          fail(409, 'snapshot_unavailable', 'The immutable manuscript revision does not match its snapshot');
      }
      results.push(
        ...batch.flatMap((document, position) => {
          const raw = bodies[position] ?? native.get(document.id)?.markdown ?? '';
          const body = manuscriptBody(raw);
          return matchesIn(document, 'body', body, raw.length - body.length);
        }),
      );
    }
    return { snapshot: manifest.snapshot, results: results.slice(0, capped) };
  }
  async writingStatsSnapshot(projectId: string, pinned?: SnapshotId): Promise<{ snapshot: SnapshotId; stats: WritingStats }> {
    const manifest = await this.snapshots.manifest(projectId, pinned);
    const index = this.snapshotIndex(manifest);
    // Aggregate per physical scene document; logical IDs are only a public projection.
    const physicalScenes = manifest.documents.filter(document => document.kind === 'scene');
    const counts = index.writingCharacterCountsByDocumentId;
    const missing: { sourceId: string; file: StoredFile | undefined; revisionKey: string | undefined }[] = [];
    for (const { id: sourceId } of physicalScenes) {
      if (counts.has(sourceId)) continue;
      const path = index.pathsByDocumentId.get(sourceId)?.bodyPath;
      const file = path ? manifest.files[path] : undefined;
      // Only a head-revision reference names content that cannot change, so only it is reused across versions.
      const revisionKey =
        file && 'revisionId' in file ? JSON.stringify([projectId, file.documentId, file.revisionId, file.revision]) : undefined;
      const known = revisionKey === undefined ? undefined : this.revisionCharacterCounts.get(revisionKey);
      if (known === undefined) missing.push({ sourceId, file, revisionKey });
      else counts.set(sourceId, known);
    }
    for (let start = 0; start < missing.length; start += SNAPSHOT_READ_MANY_LIMIT) {
      const batch = missing.slice(start, start + SNAPSHOT_READ_MANY_LIMIT);
      const bodies = await this.resolveSnapshotFiles(
        projectId,
        batch.map(item => item.file),
      );
      for (const [position, { sourceId, revisionKey }] of batch.entries()) {
        const count = manuscriptCharacterCount(bodies[position]?.content ?? '');
        counts.set(sourceId, count);
        if (revisionKey !== undefined) this.rememberCharacterCount(revisionKey, count);
      }
    }
    const statsFor = (document: Document): SceneWritingStats => {
      const charCount = counts.get(document.id) ?? 0;
      return { sceneId: this.logicalId(index, document), charCount, pages400: Math.ceil(charCount / 400) };
    };
    let totalCharCount = 0;
    // sceneById picks one Scene per logical ID using the public lookup precedence (first match), never summing.
    const firstSceneByLookupId = new Map<string, Document>();
    for (const document of physicalScenes) {
      totalCharCount += counts.get(document.id) ?? 0;
      for (const key of [document.id, this.logicalId(index, document)]) {
        if (!firstSceneByLookupId.has(key)) firstSceneByLookupId.set(key, document);
      }
    }
    const sceneById = new Map<string, SceneWritingStats>();
    for (const document of physicalScenes) {
      const sceneId = this.logicalId(index, document);
      const first = firstSceneByLookupId.get(sceneId);
      if (first && !sceneById.has(sceneId)) sceneById.set(sceneId, { ...statsFor(first), sceneId });
    }
    const volumes = index.volumes.map(volume => {
      const chapters = (index.chaptersByVolumeId.get(volume.id) ?? []).map(chapter => {
        const scenes = (index.scenesByChapterId.get(chapter.id) ?? []).map(statsFor);
        const charCount = scenes.reduce((sum, scene) => sum + scene.charCount, 0);
        return { chapterId: this.logicalId(index, chapter), charCount, pages400: Math.ceil(charCount / 400), scenes };
      });
      const charCount = chapters.reduce((sum, chapter) => sum + chapter.charCount, 0);
      return { volumeId: this.logicalId(index, volume), charCount, pages400: Math.ceil(charCount / 400), chapters };
    });
    return {
      snapshot: manifest.snapshot,
      stats: {
        totalCharCount,
        totalPages400: Math.ceil(totalCharCount / 400),
        volumes,
        sceneById: Object.fromEntries(sceneById),
      },
    };
  }
  async listManuscriptSnapshots(
    projectId: string,
    manuscriptId: string,
    sceneId?: string,
    pinned?: SnapshotId,
    options: { limit?: number; before?: string } = {},
  ): Promise<ManuscriptHistoryPage> {
    const manifest = await this.snapshots.manifest(projectId, pinned),
      index = this.snapshotIndex(manifest),
      document = this.findHistoryDocument(manifest, manuscriptId, sceneId, index);
    const headRevisionId = document.headRevisionId;
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      fail(400, 'invalid_revision_limit', 'History limit must be between 1 and 100');
    if (options.before && (!pinned || !headRevisionId))
      fail(400, 'invalid_revision_cursor', 'History continuation requires its original snapshot');
    const page = headRevisionId
      ? await this.persistence.read(async reader => {
          if (options.before && !(await reader.getRevision(pid(projectId), document.id, options.before as RevisionId, headRevisionId)))
            fail(400, 'invalid_revision_cursor', 'History cursor does not belong to the selected revision ancestry');
          return reader.listRevisionsThroughHead(pid(projectId), document.id, limit, headRevisionId, options.before);
        })
      : { revisions: [], nextBefore: null };
    return {
      snapshot: manifest.snapshot,
      documentId: document.id,
      headRevisionId,
      nextBefore: page.nextBefore,
      snapshots: page.revisions.map(revision => ({
        id: revision.id,
        sceneId: this.logicalId(index, document),
        manuscriptId,
        createdAt: Date.parse(revision.createdAt),
        charCount: Array.from(manuscriptBody(revision.markdown)).length,
        source: 'postgres',
      })),
    };
  }
  async readManuscriptSnapshot(
    projectId: string,
    snapshotId: string,
    manuscriptId: string,
    sceneId?: string,
    pinned?: SnapshotId,
    range?: ManuscriptRange,
  ): Promise<{ snapshot: SnapshotId; manuscriptSnapshot: ManuscriptSnapshot }> {
    const manifest = await this.snapshots.manifest(projectId, pinned),
      index = this.snapshotIndex(manifest),
      document = this.findHistoryDocument(manifest, manuscriptId, sceneId, index);
    const headRevisionId = document.headRevisionId;
    const revision = headRevisionId
      ? await this.persistence.read(reader => reader.getRevision(pid(projectId), document.id, snapshotId as RevisionId, headRevisionId))
      : undefined;
    if (!revision) fail(404, 'revision_not_found', 'Revision not found');
    const path = index.pathsByDocumentId.get(document.id)?.bodyPath,
      file = path ? manifest.files[path] : undefined;
    if (!path || !file) fail(409, 'snapshot_unavailable', 'Document body is missing from the project snapshot');
    return {
      snapshot: manifest.snapshot,
      manuscriptSnapshot: {
        id: revision.id,
        sceneId: this.logicalId(index, document),
        manuscriptId,
        createdAt: Date.parse(revision.createdAt),
        charCount: Array.from(manuscriptBody(revision.markdown)).length,
        source: 'postgres',
        documentId: document.id,
        document: manuscriptContent(path, revision.markdown, revision.sha256, range),
      },
    };
  }
  async history(project: string, pinned?: SnapshotId): Promise<Commit[]> {
    const projectId = pid(project);
    const pinnedDocuments = pinned ? (await this.snapshots.manifest(project, pinned)).documents : undefined;
    const revisions = await this.persistence.read(async reader => {
      if (!pinnedDocuments && !(await reader.getProject(projectId))) fail(404, 'project_not_found', 'Project not found');
      const documents = pinnedDocuments ?? (await reader.listDocuments(projectId, undefined, MAX_ACTIVE_DOCUMENTS_PER_PROJECT + 1));
      if (documents.length > MAX_ACTIVE_DOCUMENTS_PER_PROJECT)
        fail(413, 'snapshot_too_large', 'Project snapshot exceeds the supported document bound');
      const heads = documents.flatMap(document =>
        document.headRevisionId ? [{ documentId: document.id, revisionId: document.headRevisionId }] : [],
      );
      return reader.listProjectRevisionHistory(projectId, heads, 100);
    });
    return revisions.map(revision => ({
      hash: revision.id,
      date: revision.createdAt,
      message: `Document revision ${revision.documentId}`,
    }));
  }
}
