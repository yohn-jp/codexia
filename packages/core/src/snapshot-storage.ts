import type { JsonObject, ModuleRecord, PersistenceReader, PersistenceTransaction, ProjectId } from '@codexia/persistence-contracts';
import { canonicalJson, fail, hash } from './core-primitives.js';
import type { Manifest } from './snapshot-manifest.js';

/*
 * Stored form of a manifest. The large collections are cut into parts keyed by the hash of their
 * content, so versions share every part that did not change and no version is ever removed.
 * Cut points depend only on item identity: an edit, insertion or removal rewrites its own part.
 * Records written before this form hold the whole manifest and are read as they are.
 */
export const SNAPSHOT_MODULE = 'core.authority.snapshots';

type FileEntry = [string, Manifest['files'][string]];
type Knowledge = NonNullable<Manifest['knowledge']>;
type Parts = { files: string[]; documents: string[]; documentMappings?: string[]; entries?: string[] };

/** The key names the content as jsonb returns it, where members without a value are absent. */
const partKey = (items: unknown) => `part:${hash(canonicalJson(JSON.parse(JSON.stringify(items))))}`;

/** jsonb orders object keys by length, then bytes; file enumeration follows that stored order. */
function compareStoredKeys(left: string, right: string): number {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length - b.length || Buffer.compare(a, b);
}

function split<T>(items: readonly T[], itemsPerPart: number, identity: (item: T) => string, parts: Map<string, T[]>): string[] {
  const keys: string[] = [];
  let part: T[] = [];
  for (const [index, item] of items.entries()) {
    part.push(item);
    const boundary = Number.parseInt(hash(identity(item)).slice(0, 8), 16) % itemsPerPart === 0;
    if (!boundary && index !== items.length - 1) continue;
    const key = partKey(part);
    parts.set(key, part);
    keys.push(key);
    part = [];
  }
  return keys;
}

export function splitManifest(manifest: Manifest): { head: JsonObject; parts: Map<string, unknown[]> } {
  const { files, documents, knowledge, ...rest } = manifest;
  const parts = new Map<string, unknown[]>();
  const sortedFiles = Object.entries(files).sort(([left], [right]) => compareStoredKeys(left, right));
  const references: Parts = {
    files: split(sortedFiles, 32, ([path]) => path, parts as Map<string, FileEntry[]>),
    documents: split(documents, 32, document => document.id, parts as Map<string, Manifest['documents']>),
  };
  let storedKnowledge: object | undefined;
  if (knowledge) {
    const { documentMappings, entries, ...projection } = knowledge;
    storedKnowledge = projection;
    references.documentMappings = split(
      documentMappings,
      64,
      mapping => mapping.documentId,
      parts as Map<string, Knowledge['documentMappings'][number][]>,
    );
    // Entries carry aliases, evidence and relations and are far larger than the other items.
    references.entries = split(entries, 8, entry => entry.node.id, parts as Map<string, Knowledge['entries'][number][]>);
  }
  const head = { ...rest, ...(storedKnowledge ? { knowledge: storedKnowledge } : {}), parts: references };
  return { head: head as unknown as JsonObject, parts };
}

/** Add the parts no earlier version stored. The caller's transaction already holds the project lock. */
export async function saveParts(
  tx: PersistenceTransaction,
  projectId: ProjectId,
  parts: ReadonlyMap<string, unknown[]>,
): Promise<ModuleRecord[]> {
  const records = [...(await tx.getModuleRecords(projectId, SNAPSHOT_MODULE, [...parts.keys()]))];
  const stored = new Set(records.map(record => record.key));
  for (const [key, items] of parts) {
    if (stored.has(key)) continue;
    const record = await tx.saveModuleRecord({
      projectId,
      moduleId: SNAPSHOT_MODULE,
      key,
      value: { items } as unknown as JsonObject,
      expectedVersion: null,
    });
    records.push(record);
  }
  return records;
}

// An empty collection has an explicit empty list. A missing list is a damaged snapshot.
function partReferences(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(key => typeof key === 'string' && /^part:[a-f0-9]{64}$/u.test(key))) {
    fail(409, 'snapshot_unavailable', 'The stored immutable project snapshot has invalid part references');
  }
  return value;
}

/** Reassemble a stored record into the manifest value. A missing or altered part makes the snapshot unavailable. */
export async function joinManifest(
  reader: PersistenceReader,
  projectId: ProjectId,
  value: unknown,
  savedParts?: readonly ModuleRecord[],
): Promise<unknown> {
  if (!value || typeof value !== 'object' || !('parts' in value)) return value;
  const { parts, knowledge, ...rest } = value as Omit<Manifest, 'files' | 'documents'> & { parts: Parts };
  const files = partReferences(parts?.files);
  const documents = partReferences(parts?.documents);
  // Every split record was written with its Knowledge projection; only whole manifests may lack one.
  if (!knowledge || typeof knowledge !== 'object' || Array.isArray(knowledge)) {
    fail(409, 'snapshot_unavailable', 'The stored immutable project snapshot has no Knowledge projection');
  }
  const mappings = partReferences(parts.documentMappings);
  const entries = partReferences(parts.entries);
  const records =
    savedParts ??
    (await reader.getModuleRecords(projectId, SNAPSHOT_MODULE, [...new Set([...files, ...documents, ...mappings, ...entries])]));
  const stored = new Map(
    records.flatMap(({ key, value: { items } }) =>
      Array.isArray(items) && partKey(items) === key ? [[key, items as unknown[]] as const] : [],
    ),
  );
  const join = (references: readonly string[]) =>
    references.flatMap(key => stored.get(key) ?? fail(409, 'snapshot_unavailable', 'The stored immutable project snapshot is incomplete'));
  return {
    ...rest,
    files: Object.fromEntries(join(files) as FileEntry[]),
    documents: join(documents),
    knowledge: { ...knowledge, documentMappings: join(mappings), entries: join(entries) },
  };
}
