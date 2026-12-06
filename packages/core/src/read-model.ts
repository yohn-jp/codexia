import YAML from 'yaml';
import {
  type NativeStoryDocument,
  type OwnModuleRecord,
  type ProjectObservation,
  type SnapshotFile,
  type SnapshotId,
  type SnapshotReader,
  SNAPSHOT_READ_MANY_LIMIT,
  isPublishingRecordKey,
} from '@codexia/contracts';
import type { DocumentHeadRevisionLookup, DocumentRevisionKey } from '@codexia/persistence-contracts';
import { type Document, type Persistence, type RevisionId } from '@codexia/persistence-contracts';
import { type SnapshotLifecycle, type Manifest, type StoredFile } from './snapshot-lifecycle.js';
import { fail, hash, pid, safePath, snapshotKey } from './core-primitives.js';
import { createSnapshotIndex, estimateSnapshotIndexBytes, manuscriptBody, manuscriptCharacterCount, type InlineSnapshotFile, type SnapshotIndex } from './snapshot-index.js';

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
  text: string;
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

export interface ManuscriptSnapshot extends ManuscriptSnapshotMeta {
  /** Legacy editor body with YAML frontmatter removed. */
  body: string;
  /** Exact historical Markdown bytes decoded as UTF-8, including frontmatter. */
  document: { path: string; content: string; revision: string };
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
const MAX_SNAPSHOT_INDEX_ENTRIES = 8;
const MAX_SNAPSHOT_INDEX_BYTES = 4 * 1024 * 1024;
type LoadSnapshotRevisions = (heads: readonly DocumentRevisionKey[]) => Promise<readonly DocumentHeadRevisionLookup[]>;

async function resolveFiles(
  projectId: string,
  files: readonly (StoredFile | undefined)[],
  loadRevisions: LoadSnapshotRevisions,
): Promise<readonly (InlineSnapshotFile | null)[]> {
  const heads = files.flatMap(file => (file && 'revisionId' in file ? [file] : []));
  const rows = heads.length ? await loadRevisions(heads) : [];
  let next = 0;
  return files.map(file => {
    if (!file) return null;
    if (!('revisionId' in file)) return file;
    const lookup = rows[next++];
    const revision = lookup?.revision;
    if (
      !revision ||
      lookup.documentId !== file.documentId ||
      lookup.revisionId !== file.revisionId ||
      revision.projectId !== projectId ||
      revision.documentId !== file.documentId ||
      revision.id !== file.revisionId ||
      revision.sha256 !== file.revision
    ) {
      fail(409, 'snapshot_unavailable', 'The immutable manuscript revision does not match its snapshot');
    }
    return { content: revision.markdown, encoding: 'utf8', revision: file.revision, documentId: file.documentId };
  });
}

function snapshotFile(manifest: Manifest, path: string): StoredFile | undefined {
  safePath(path);
  return Object.hasOwn(manifest.files, path) ? manifest.files[path] : undefined;
}

function makeReader(
  manifest: Manifest,
  loadRevisions: LoadSnapshotRevisions,
  nativeStoryDocuments?: () => readonly NativeStoryDocument[],
): SnapshotReader {
  const documentKinds = new Map<string, string>(manifest.documents.map(document => [String(document.id), document.kind]));
  const documentOrder = new Map(manifest.documents.map((document, index) => [String(document.id), index]));
  const { project } = manifest;
  const settings = project.settings ?? {};
  const configuredTitle = Object.hasOwn(settings, 'title') ? settings.title : project.title;
  const title =
    [configuredTitle, settings.name].find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim() ??
    'Project';
  const subtitle = typeof settings.subtitle === 'string' ? settings.subtitle.trim() : '';
  async function readMany(paths: readonly string[], encoding: 'utf8' | 'base64' = 'utf8'): Promise<readonly (SnapshotFile | null)[]> {
    if (paths.length > SNAPSHOT_READ_MANY_LIMIT) fail(400, 'invalid_snapshot_batch', 'Too many paths in a snapshot body batch');
    const files = await resolveFiles(
      manifest.snapshot.projectId,
      paths.map(path => snapshotFile(manifest, path)),
      loadRevisions,
    );
    return files.map(file => {
      if (!file) return null;
      const bytes = Buffer.from(file.content, file.encoding);
      const documentKind = file.documentId ? documentKinds.get(file.documentId) : undefined;
      const order = file.documentId ? documentOrder.get(file.documentId) : undefined;
      return {
        content: bytes.toString(encoding),
        revision: file.revision,
        ...(documentKind ? { documentKind } : {}),
        ...(order === undefined ? {} : { documentOrder: order }),
      };
    });
  }
  return {
    snapshot: structuredClone(manifest.snapshot),
    projectPresentation: { title, ...(subtitle ? { subtitle } : {}) },
    get knowledge() {
      const knowledge = manifest.knowledge;
      if (!knowledge) return undefined;
      if (
        knowledge.source?.kind !== 'knowledge-projection' ||
        knowledge.source.snapshot?.projectId !== manifest.snapshot.projectId ||
        knowledge.source.snapshot.projectVersion !== manifest.snapshot.projectVersion
      ) {
        fail(409, 'snapshot_unavailable', 'Select a current snapshot for the typed Knowledge projection');
      }
      return structuredClone(knowledge);
    },
    get nativeStoryDocuments() {
      const documents = nativeStoryDocuments?.() ?? [];
      return documents.length ? structuredClone(documents) : undefined;
    },
    async read(filePath, encoding = 'utf8') {
      return (await readMany([filePath], encoding))[0] ?? null;
    },
    readMany,
    async list(prefix) {
      if (prefix) safePath(prefix);
      return Object.keys(manifest.files)
        .filter(key => !prefix || key === prefix || key.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))
        .sort();
    },
    async listRevisions(prefix) {
      return (await this.list(prefix)).map(path => ({ path, revision: manifest.files[path]!.revision }));
    },
  };
}


export class CoreReadModel {
 readonly persistence: Persistence;
 readonly snapshots: Pick<SnapshotLifecycle,'manifest'>;
 private readonly snapshotIndexes=new Map<string,SnapshotIndexEntry>(); private snapshotIndexBytes=0;
 private readonly storyProjectionCache=new Map<string,StoryProjectionEntry>(); private storyProjectionBytes=0;
 constructor(persistence: Persistence, snapshots: Pick<SnapshotLifecycle,'manifest'>){this.persistence=persistence;this.snapshots=snapshots;}
 private manifest(projectId: string, pinned?: SnapshotId): Promise<Manifest> { return this.snapshots.manifest(projectId,pinned); }
  nativeStoryProjection(manifest: Manifest): NativeStoryDocument[] {
    const key = snapshotKey(manifest.snapshot.projectId, manifest.snapshot.projectVersion);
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
    if (bytes <= MAX_SNAPSHOT_INDEX_BYTES) {
      if (cached) this.storyProjectionBytes -= cached.bytes;
      this.storyProjectionCache.delete(key);
      this.storyProjectionCache.set(key, { documents, fingerprint, bytes });
      this.storyProjectionBytes += bytes;
      while (this.storyProjectionCache.size > MAX_SNAPSHOT_INDEX_ENTRIES || this.storyProjectionBytes > MAX_SNAPSHOT_INDEX_BYTES) {
        const oldest = this.storyProjectionCache.entries().next().value as [string, StoryProjectionEntry] | undefined;
        if (!oldest) break;
        this.storyProjectionCache.delete(oldest[0]);
        this.storyProjectionBytes -= oldest[1].bytes;
      }
    }
    return documents;
  }
  snapshotIndex(manifest: Manifest): SnapshotIndex {
    const key = snapshotKey(manifest.snapshot.projectId, manifest.snapshot.projectVersion);
    const cached = this.snapshotIndexes.get(key);
    if (cached) {
      this.snapshotIndexes.delete(key);
      this.snapshotIndexes.set(key, cached);
      return cached.index;
    }
    const index = createSnapshotIndex(manifest.documents, manifest.files, manifest.logicalDocumentIds);
    const bytes = estimateSnapshotIndexBytes(index);
    if (bytes <= MAX_SNAPSHOT_INDEX_BYTES) {
      this.snapshotIndexes.set(key, { index, bytes });
      this.snapshotIndexBytes += bytes;
      while (this.snapshotIndexes.size > MAX_SNAPSHOT_INDEX_ENTRIES || this.snapshotIndexBytes > MAX_SNAPSHOT_INDEX_BYTES) {
        const oldest = this.snapshotIndexes.entries().next().value as [string, SnapshotIndexEntry] | undefined;
        if (!oldest) break;
        this.snapshotIndexes.delete(oldest[0]);
        this.snapshotIndexBytes -= oldest[1].bytes;
      }
    }
    return index;
  }
  async reader(projectId: string, pinned?: SnapshotId): Promise<SnapshotReader> {
    const manifest = await this.manifest(projectId, pinned);
    return this.readerForManifest(manifest, heads => this.loadSnapshotRevisions(projectId, heads));
  }
  readerForManifest(manifest: Manifest, loadRevisions: LoadSnapshotRevisions): SnapshotReader {
    return makeReader(manifest, loadRevisions, () => this.nativeStoryProjection(manifest));
  }
  loadSnapshotRevisions(projectId: string, heads: readonly DocumentRevisionKey[]) {
    return this.persistence.read(reader => reader.getDocumentHeadRevisions(pid(projectId), heads));
  }
  resolveSnapshotFiles(projectId: string, files: readonly (StoredFile | undefined)[]) {
    return resolveFiles(projectId, files, heads => this.loadSnapshotRevisions(projectId, heads));
  }
  async readPublishingSnapshotRecord(projectId: string, snapshot: SnapshotId, key: string): Promise<OwnModuleRecord | undefined> {
    if (!isPublishingRecordKey(key)) fail(400, 'invalid_publishing_record', 'Publishing record key is not supported');
    const manifest = await this.manifest(projectId, snapshot);
    if (!manifest.publishingRecords) fail(409, 'snapshot_unavailable', 'Select a current snapshot for Publishing settings');
    return structuredClone(manifest.publishingRecords[key]);
  }
  async readNlpFeatureSettingsSnapshotRecord(projectId: string, snapshot: SnapshotId): Promise<OwnModuleRecord | undefined> {
    const { nlpFeatureSettings } = await this.manifest(projectId, snapshot);
    if (nlpFeatureSettings === undefined) fail(409, 'snapshot_unavailable', 'Select a current snapshot for NLP feature settings');
    return structuredClone(nlpFeatureSettings ?? undefined);
  }
  async observe(projectId: string): Promise<ProjectObservation> {
    const project = await this.persistence.read(reader => reader.getProject(pid(projectId)));
    if (!project) fail(404, 'project_not_found', 'Project not found');
    return { snapshot: { projectId, projectVersion: project.version }, observedAt: new Date().toISOString(), state: 'fresh' };
  }
  logicalId(index: SnapshotIndex, document: Document): string {
    return index.logicalIdByDocumentId.get(document.id) ?? document.id;
  }
  treeFor(manifest: Manifest, index = this.snapshotIndex(manifest)): Tree {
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
    const manifest = await this.manifest(projectId, pinned);
    return { snapshot: manifest.snapshot, tree: this.treeFor(manifest) };
  }
  findDocument(manifest: Manifest, id: string, index = this.snapshotIndex(manifest)): Document {
    const found = index.firstDocumentByLookupId.get(id);
    if (!found) fail(404, 'scene_not_found', 'Document not found');
    return found;
  }
  async readSceneSnapshot(projectId: string, sceneId: string, pinned?: SnapshotId) {
    const manifest = await this.manifest(projectId, pinned),
      index = this.snapshotIndex(manifest),
      document = this.findDocument(manifest, sceneId, index);
    if (document.kind !== 'scene') fail(404, 'scene_not_found', 'Scene not found');
    const paths = index.pathsByDocumentId.get(document.id),
      manuscriptPath = paths?.bodyPath,
      metadataPath = paths?.metadataPath;
    const metadata = metadataPath ? manifest.files[metadataPath] : undefined;
    if (!manuscriptPath || !metadataPath || !metadata || !('content' in metadata)) fail(404, 'scene_not_found', 'Scene body not found');
    const [manuscript] = await this.resolveSnapshotFiles(projectId, [manifest.files[manuscriptPath]]);
    if (!manuscript) fail(404, 'scene_not_found', 'Scene body not found');
    return {
      snapshot: manifest.snapshot,
      scene: {
        id: this.logicalId(index, document),
        title: document.title,
        text: manuscriptBody(manuscript.content),
        revision: hash(metadata.content + '\0' + manuscript.content),
      },
      document: { path: manuscriptPath, content: manuscript.content, revision: manuscript.revision },
      metadata: { path: metadataPath, content: metadata.content, revision: metadata.revision },
    };
  }
  async resolveSnapshotDocument(projectId: string, path: string, pinned?: SnapshotId) {
    safePath(path);
    const manifest = await this.manifest(projectId, pinned);
    const id = manifest.files[path]?.documentId;
    const document = id ? this.snapshotIndex(manifest).documentsById.get(id) : undefined;
    return { snapshot: manifest.snapshot, documentId: document?.id ?? null };
  }
  async searchSnapshot(
    projectId: string,
    query: string,
    limit = 20,
    pinned?: SnapshotId,
  ): Promise<{ snapshot: SnapshotId; results: LiteralSearchResult[] }> {
    if (typeof query !== 'string' || query.length > 512 || !Number.isInteger(limit) || limit < 1)
      fail(400, 'invalid_search_query', 'Invalid search query or limit');
    const manifest = await this.manifest(projectId, pinned),
      index = this.snapshotIndex(manifest);
    const results: LiteralSearchResult[] = [];
    const normalizedQuery = query.toLocaleLowerCase();
    for (let start = 0; query && start < manifest.documents.length; start += SNAPSHOT_READ_MANY_LIMIT) {
      const documents = manifest.documents.slice(start, start + SNAPSHOT_READ_MANY_LIMIT);
      const bodyPaths = documents.map(document => index.pathsByDocumentId.get(document.id)?.bodyPath);
      const bodies = await this.resolveSnapshotFiles(
        projectId,
        bodyPaths.map(path => (path ? manifest.files[path] : undefined)),
      );
      for (const [position, document] of documents.entries()) {
        const bodyPath = bodyPaths[position];
        const entry = bodies[position];
        for (const field of ['name', 'body'] as const) {
          const text = field === 'name' ? document.title : entry ? manuscriptBody(entry.content) : '';
          const folded = text.toLocaleLowerCase(),
            match = folded.indexOf(normalizedQuery);
          if (match < 0) continue;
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
          results.push({
            id: this.logicalId(index, document),
            type: document.kind as LiteralSearchResult['type'],
            name: document.title,
            snippet: text.slice(Math.max(0, offset - 48), end + 48),
            filePath: bodyPath ?? '',
            score: field === 'name' ? 2 : 1,
            field,
            offset,
            length: end - offset,
          });
        }
      }
    }
    return { snapshot: manifest.snapshot, results: results.sort((a, b) => b.score - a.score).slice(0, Math.min(limit, 100)) };
  }
  async writingStatsSnapshot(projectId: string, pinned?: SnapshotId): Promise<{ snapshot: SnapshotId; stats: WritingStats }> {
    const manifest = await this.manifest(projectId, pinned);
    const index = this.snapshotIndex(manifest);
    const sceneStats = new Map<string, SceneWritingStats>();
    const scenes = manifest.documents
      .filter(document => document.kind === 'scene')
      .map(document => {
        const sceneId = this.logicalId(index, document);
        // A scene's logical ID can resolve to an earlier document of another kind.
        return { sceneId, sourceId: this.findDocument(manifest, sceneId, index).id };
      });
    const counts = index.writingCharacterCountsByDocumentId;
    const missing = [...new Set(scenes.map(({ sourceId }) => sourceId))].filter(sourceId => !counts.has(sourceId));
    for (let start = 0; start < missing.length; start += SNAPSHOT_READ_MANY_LIMIT) {
      const documents = missing.slice(start, start + SNAPSHOT_READ_MANY_LIMIT);
      const files = documents.map(sourceId => {
        const path = index.pathsByDocumentId.get(sourceId)?.bodyPath;
        return path ? manifest.files[path] : undefined;
      });
      const bodies = await this.resolveSnapshotFiles(projectId, files);
      for (const [position, sourceId] of documents.entries()) {
        counts.set(sourceId, manuscriptCharacterCount(bodies[position]?.content ?? ''));
      }
    }
    let totalCharCount = 0;
    for (const { sceneId, sourceId } of scenes) {
      const charCount = counts.get(sourceId) ?? 0;
      sceneStats.set(sceneId, { sceneId, charCount, pages400: Math.ceil(charCount / 400) });
      totalCharCount += charCount;
    }
    const volumes = this.treeFor(manifest, index).volumes.map(volume => {
      const chapters = volume.chapters.map(chapter => {
        const scenes = chapter.scenes.map(scene => sceneStats.get(scene.id)!);
        const charCount = scenes.reduce((sum, scene) => sum + scene.charCount, 0);
        return { chapterId: chapter.id, charCount, pages400: Math.ceil(charCount / 400), scenes };
      });
      const charCount = chapters.reduce((sum, chapter) => sum + chapter.charCount, 0);
      return { volumeId: volume.id, charCount, pages400: Math.ceil(charCount / 400), chapters };
    });
    return {
      snapshot: manifest.snapshot,
      stats: {
        totalCharCount,
        totalPages400: Math.ceil(totalCharCount / 400),
        volumes,
        sceneById: Object.fromEntries(sceneStats),
      },
    };
  }
  async listManuscriptSnapshots(
    projectId: string,
    manuscriptId: string,
    sceneId?: string,
    pinned?: SnapshotId,
  ): Promise<{ snapshot: SnapshotId; snapshots: ManuscriptSnapshotMeta[] }> {
    const manifest = await this.manifest(projectId, pinned),
      index = this.snapshotIndex(manifest),
      document = this.findDocument(manifest, sceneId ?? manuscriptId, index),
      page = document.headRevisionId
        ? await this.persistence.read(reader => reader.listRevisions(pid(projectId), document.id, 100, undefined, document.headRevisionId!))
        : { revisions: [] };
    return {
      snapshot: manifest.snapshot,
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
  ): Promise<{ snapshot: SnapshotId; manuscriptSnapshot: ManuscriptSnapshot }> {
    const manifest = await this.manifest(projectId, pinned),
      index = this.snapshotIndex(manifest),
      document = this.findDocument(manifest, sceneId ?? manuscriptId, index);
    const revision = document.headRevisionId
      ? await this.persistence.read(reader =>
          reader.getRevision(pid(projectId), document.id, snapshotId as RevisionId, document.headRevisionId!),
        )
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
        body: manuscriptBody(revision.markdown),
        document: { path, content: revision.markdown, revision: revision.sha256 },
      },
    };
  }
  async history(project: string, pinned?: SnapshotId): Promise<Commit[]> {
    const projectId = pid(project);
    const pinnedDocuments = pinned ? (await this.manifest(project, pinned)).documents : undefined;
    const revisions = await this.persistence.read(async reader => {
      if (!pinnedDocuments && !(await reader.getProject(projectId))) fail(404, 'project_not_found', 'Project not found');
      const documents = pinnedDocuments ?? (await reader.listDocuments(projectId, undefined, 1000));
      if (documents.length === 1000) fail(413, 'snapshot_too_large', 'Project snapshot exceeds the supported document bound');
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
