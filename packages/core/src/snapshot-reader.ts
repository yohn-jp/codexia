import { type NativeStoryDocument, SNAPSHOT_READ_MANY_LIMIT, type SnapshotFile, type SnapshotReader } from '@codexia/contracts';
import type { DocumentHeadRevisionLookup, DocumentHeadRevisionText, DocumentRevisionKey } from '@codexia/persistence-contracts';
import { fail, safePath } from './core-primitives.js';
import type { InlineSnapshotFile } from './snapshot-index.js';
import type { Manifest, StoredFile } from './snapshot-lifecycle.js';

export type LoadSnapshotRevisions = (heads: readonly DocumentRevisionKey[]) => Promise<readonly DocumentHeadRevisionLookup[]>;

export async function resolveSnapshotFiles(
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

/**
 * The stored text of each file, with '' for a revision whose body does not contain what the loader asked for.
 * Every revision is still checked against the snapshot, as in `resolveSnapshotFiles`.
 */
export async function resolveSnapshotTextContaining(
  files: readonly (StoredFile | undefined)[],
  loadRevisions: (heads: readonly DocumentRevisionKey[]) => Promise<readonly DocumentHeadRevisionText[]>,
): Promise<readonly (string | null)[]> {
  const heads = files.flatMap(file => (file && 'revisionId' in file ? [file] : []));
  const rows = heads.length ? await loadRevisions(heads) : [];
  let next = 0;
  return files.map(file => {
    if (!file) return null;
    if (!('revisionId' in file)) return file.content;
    const row = rows[next++];
    if (row?.documentId !== file.documentId || row.revisionId !== file.revisionId || row.sha256 !== file.revision)
      fail(409, 'snapshot_unavailable', 'The immutable manuscript revision does not match its snapshot');
    return row.markdown ?? '';
  });
}

export function snapshotFile(manifest: Manifest, path: string): StoredFile | undefined {
  safePath(path);
  return Object.hasOwn(manifest.files, path) ? manifest.files[path] : undefined;
}

export function makeSnapshotReader(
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
    const requested = paths.map(path => snapshotFile(manifest, path));
    const files = await resolveSnapshotFiles(manifest.snapshot.projectId, requested, loadRevisions);
    return files.map((file, index) => {
      if (!file) return null;
      const stored = requested[index];
      const bytes = Buffer.from(file.content, file.encoding);
      const documentKind = file.documentId ? documentKinds.get(file.documentId) : undefined;
      const order = file.documentId ? documentOrder.get(file.documentId) : undefined;
      return {
        content: bytes.toString(encoding),
        revision: file.revision,
        ...(stored && 'revisionId' in stored ? { revisionId: stored.revisionId } : {}),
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
      return (await this.list(prefix)).flatMap(path => {
        const file = manifest.files[path];
        return file ? [{ path, revision: file.revision }] : [];
      });
    },
  };
}
