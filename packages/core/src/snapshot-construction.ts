import { isPrivatePublishingPath, MAX_ACTIVE_DOCUMENTS_PER_PROJECT, PUBLISHING_RECORD_KEYS, type SnapshotId } from '@codexia/contracts';
import {
  type Document,
  CORE_DOCUMENT_PATHS as PATHS,
  type PersistenceReader,
  type Project,
  storyDocumentId,
  storyMetadata,
} from '@codexia/persistence-contracts';
import YAML from 'yaml';
import {
  ARTIFACTS,
  fail,
  hash,
  pid,
  RETIRED_KNOWLEDGE_CONTEXT_PATH,
  RETIRED_NLP_FEATURE_SETTINGS_PATH,
  RETIRED_PROJECT_SETTINGS_PATH,
  safePath,
} from './core-primitives.js';
import { makeKnowledgeProjection, projectKnowledgeContext } from './knowledge-context.js';
import type { Manifest, StoredFile } from './snapshot-manifest.js';

type SnapshotConstructionInput = {
  project: Project;
  documents: Document[];
  revisionsByHead: Map<string, string | null>;
  pathRecords: Awaited<ReturnType<PersistenceReader['listModuleRecords']>>;
  artifacts: Awaited<ReturnType<PersistenceReader['listModuleRecords']>>;
  publishingRecords: NonNullable<Manifest['publishingRecords']>;
};

function requireProject(project: Project | undefined): Project {
  if (!project) fail(404, 'project_not_found', 'Project not found');
  return project;
}

/** Read the source rows in the same order and from the same caller-owned reader. */
async function readSnapshotConstructionInput(
  reader: PersistenceReader,
  projectId: string,
  knownProject?: Project,
): Promise<SnapshotConstructionInput> {
  const project = requireProject(knownProject ?? (await reader.getProject(pid(projectId))));
  const documents = [...(await reader.listDocuments(pid(projectId), undefined, MAX_ACTIVE_DOCUMENTS_PER_PROJECT + 1))];
  if (documents.length > MAX_ACTIVE_DOCUMENTS_PER_PROJECT)
    fail(413, 'snapshot_too_large', 'Project snapshot exceeds the supported document bound');
  const headKeys = documents.flatMap(document =>
    document.headRevisionId ? [{ documentId: document.id, revisionId: document.headRevisionId }] : [],
  );
  const headRevisions = await reader.getDocumentHeadRevisionHashes(pid(projectId), headKeys);
  const revisionsByHead = new Map(headRevisions.map(head => [JSON.stringify([head.documentId, head.revisionId]), head.sha256]));
  const pathRecords = await reader.listModuleRecords(pid(projectId), PATHS);
  const artifacts = await reader.listModuleRecords(pid(projectId), ARTIFACTS);
  const publishingRecords: NonNullable<Manifest['publishingRecords']> = {};
  const records = await reader.getModuleRecords(pid(projectId), 'publishing', PUBLISHING_RECORD_KEYS);
  const recordsByKey = new Map(records.map(record => [record.key, record]));
  for (const key of PUBLISHING_RECORD_KEYS) {
    const record = recordsByKey.get(key);
    if (record) publishingRecords[key] = { value: record.value, version: record.version };
  }
  return { project, documents, revisionsByHead, pathRecords, artifacts, publishingRecords };
}

function projectSnapshotFiles({
  documents,
  revisionsByHead,
  pathRecords,
  artifacts,
}: Pick<SnapshotConstructionInput, 'documents' | 'revisionsByHead' | 'pathRecords' | 'artifacts'>) {
  const files: Record<string, StoredFile> = {};
  const add = (key: string, file: StoredFile) => {
    safePath(key);
    if (files[key]) fail(409, 'duplicate_document_path', 'Project contains duplicate document paths');
    files[key] = file;
  };
  const addInline = (
    key: string,
    source: () => string,
    { encoding = 'utf8', documentId, metadata }: { encoding?: 'utf8' | 'base64'; documentId?: string; metadata?: boolean } = {},
  ) => {
    // Serialized and hashed on first use: a proposal is validated under the project lock and reads only the files it names.
    let content: string | undefined;
    let revision: string | undefined;
    const read = () => {
      content ??= source();
      return content;
    };
    add(key, {
      get content() {
        return read();
      },
      encoding,
      get revision() {
        revision ??= hash(Buffer.from(read(), encoding));
        return revision;
      },
      ...(documentId ? { documentId } : {}),
      ...(metadata ? { metadata: true } : {}),
    });
  };
  const byId = new Map(documents.map(document => [document.id, document]));
  const mappings = new Map(pathRecords.map(record => [record.key, record.value]));
  const logicalDocumentIds: Record<string, string> = {};
  const metadataFor = (document: Document) => storyMetadata(mappings.get(document.id));
  const projectedId = (document: Document) => storyDocumentId(document, metadataFor(document));
  for (const document of documents) {
    const mapping = mappings.get(document.id);
    const parent = document.parentId ? byId.get(document.parentId) : undefined;
    const grandparent = parent?.parentId ? byId.get(parent.parentId) : undefined;
    const metadataPath =
      typeof mapping?.metadataPath === 'string'
        ? mapping.metadataPath
        : document.kind === 'volume'
          ? `plot/volumes/${document.id}/volume.yaml`
          : document.kind === 'chapter'
            ? `plot/volumes/${parent?.id ?? 'root'}/chapters/${document.id}/chapter.yaml`
            : document.kind === 'scene'
              ? `plot/volumes/${grandparent?.id ?? 'root'}/chapters/${parent?.id ?? 'root'}/scenes/${document.id}.yaml`
              : undefined;
    const manuscriptPath = typeof mapping?.manuscriptPath === 'string' ? mapping.manuscriptPath : `documents/${document.id}.md`;
    const logicalId = projectedId(document);
    if (metadataPath !== undefined) {
      const metadata = { ...metadataFor(document) };
      // Derive hierarchy links from the same pinned rows as the document.
      if (document.kind === 'chapter' || document.kind === 'scene') {
        delete metadata.volume;
        delete metadata.chapter;
        if (document.kind === 'chapter' && parent?.kind === 'volume') metadata.volume = projectedId(parent);
        if (document.kind === 'scene' && parent?.kind === 'chapter') {
          metadata.chapter = projectedId(parent);
          if (grandparent?.kind === 'volume') metadata.volume = projectedId(grandparent);
        }
      }
      const projectedMetadata = {
        ...metadata,
        id: logicalId,
        title: document.title,
        order: document.orderKey,
        ...(document.kind === 'scene' ? { manuscript: manuscriptPath } : {}),
      };
      addInline(metadataPath, () => YAML.stringify(projectedMetadata), { documentId: document.id, metadata: true });
    } else if (logicalId !== document.id) {
      // Preserve explicitly mapped identities for documents with no metadata file.
      logicalDocumentIds[document.id] = logicalId;
    }
    if (document.headRevisionId) {
      const revision = revisionsByHead.get(JSON.stringify([document.id, document.headRevisionId]));
      if (!revision) fail(409, 'missing_revision', 'Document head revision is missing');
      if (document.kind !== 'volume' && document.kind !== 'chapter') {
        add(manuscriptPath, { documentId: document.id, revisionId: document.headRevisionId, revision });
      }
    }
  }
  for (const record of artifacts) {
    if (
      record.value.deleted === true ||
      record.key === RETIRED_PROJECT_SETTINGS_PATH ||
      record.key === RETIRED_KNOWLEDGE_CONTEXT_PATH ||
      record.key === RETIRED_NLP_FEATURE_SETTINGS_PATH ||
      isPrivatePublishingPath(record.key)
    ) {
      continue;
    }
    const content = record.value.content;
    if (typeof content !== 'string') fail(422, 'invalid_artifact', 'Artifact body must be text');
    addInline(record.key, () => content, { encoding: record.value.encoding === 'base64' ? 'base64' : 'utf8' });
  }
  const documentMappings = documents
    .filter(document => document.kind === 'scene')
    .map(document => ({ documentId: document.id, storySceneId: projectedId(document) }));
  return { files, logicalDocumentIds, documentMappings };
}

/** Build a manifest exclusively from the caller's already-selected reader. */
export async function constructCurrentManifest(reader: PersistenceReader, projectId: string, knownProject?: Project): Promise<Manifest> {
  const input = await readSnapshotConstructionInput(reader, projectId, knownProject);
  const { project, documents, publishingRecords } = input;
  const { files, logicalDocumentIds, documentMappings } = projectSnapshotFiles(input);
  const snapshot: SnapshotId = { projectId, projectVersion: project.version };
  const knowledge = makeKnowledgeProjection(snapshot, await projectKnowledgeContext(reader, pid(projectId), documents, documentMappings));
  return {
    snapshot,
    files,
    documents,
    project,
    publishingRecords,
    knowledge,
    ...(Object.keys(logicalDocumentIds).length ? { logicalDocumentIds } : {}),
  };
}
