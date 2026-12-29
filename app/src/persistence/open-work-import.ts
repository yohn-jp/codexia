/**
 * Reads the current manuscript, outline and title out of a departure ZIP (`codexia-open-work/v1`) and projects them onto the
 * existing `codexia-work/v1` exchange payload. It writes nothing: the caller hands the result to the import API once, so a
 * rejected ZIP creates no work. History, deleted documents, settings, Knowledge and Evidence are not carried over.
 */
import { OPEN_WORK_EXPORT_BYTES, ORDER_KEY_MAX_LENGTH, orderKeyAt } from '@codexia/contracts';
import { BlobReader, type FileEntry, ZipReader } from '@zip.js/zip.js';
import { z } from 'zod';

/** The entry ceiling of the export contract. */
const MAX_ENTRIES = 32_000;
/** The current-state limit of the `codexia-work/v1` exchange; the import API enforces it again. */
const MAX_EXCHANGE_BYTES = 8 * 1024 * 1024;

export class OpenWorkImportError extends Error {}

function broken(): never {
  throw new OpenWorkImportError('離脱用ZIPが破損しているか、内容が一致しないため、取り込めませんでした。');
}
function tooLarge(): never {
  throw new OpenWorkImportError('離脱用ZIPが取り込みの上限を超えています。');
}
function exchangeTooLarge(): never {
  throw new OpenWorkImportError('現在の原稿と目次が作品取り込みの上限（8 MiB）を超えるため、取り込めませんでした。');
}

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const placement = {
  id: uuid,
  parentId: uuid.nullable(),
  kind: z.string(),
  orderKey: z.string(),
  headRevisionId: uuid,
  deletedAt: z.string().nullable(),
};
const manifestSchema = z.object({
  format: z.literal('codexia-open-work/v1'),
  projectId: uuid,
  snapshotVersion: z.number().int().min(0),
  documents: z.array(z.object({ ...placement, path: z.string() })),
  files: z.array(z.object({ path: z.string(), bytes: z.number().int().min(0), sha256 })),
});
const projectSchema = z.object({
  id: uuid,
  title: z.string(),
  version: z.number().int().min(0),
  documents: z.array(z.object({ ...placement, title: z.string() })),
});
const revisionsSchema = z.array(z.object({ id: uuid, documentId: uuid, sha256, path: z.string() }));

function uniqueBy<T>(values: readonly T[], key: (value: T) => string): Map<string, T> {
  const map = new Map(values.map(value => [key(value), value]));
  if (map.size !== values.length) broken();
  return map;
}

/** Inflates one entry, stopping as soon as the output passes the size the manifest declares for it. */
async function inflate(entry: FileEntry, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let received = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(chunk) {
        received += chunk.byteLength;
        if (received > maxBytes) broken();
        chunks.push(new Uint8Array(chunk));
      },
    }),
  );
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

function decode(bytes: Uint8Array): string {
  // Keep a byte order mark and every newline: the manuscript is carried over unchanged.
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function parse<T>(schema: z.ZodType<T>, text: string): T {
  const result = schema.safeParse(JSON.parse(text));
  if (!result.success) broken();
  return result.data;
}

/** Stored order keys can exceed the exchange bound; rank such sibling groups in the listed (canonical) order. */
function exchangeOrderKeys(documents: readonly { id: string; parentId: string | null; orderKey: string }[]): Map<string, string> {
  const siblings = new Map<string | null, typeof documents>();
  for (const document of documents) siblings.set(document.parentId, [...(siblings.get(document.parentId) ?? []), document]);
  const keys = new Map<string, string>();
  for (const group of siblings.values()) {
    const ranked = group.some(document => document.orderKey.length > ORDER_KEY_MAX_LENGTH);
    for (const [index, document] of group.entries()) keys.set(document.id, ranked ? orderKeyAt(index + 1) : document.orderKey);
  }
  return keys;
}

async function project(reader: ZipReader<Blob>) {
  const entries = await reader.getEntries();
  if (entries.length > MAX_ENTRIES) tooLarge();
  const files = uniqueBy(
    entries.filter((entry): entry is FileEntry => !entry.directory),
    entry => entry.filename,
  );
  const manifestEntry = files.get('manifest.json');
  if (!manifestEntry) broken();
  if (manifestEntry.uncompressedSize > OPEN_WORK_EXPORT_BYTES) tooLarge();
  const manifest = parse(manifestSchema, decode(await inflate(manifestEntry, manifestEntry.uncompressedSize)));
  const proofs = uniqueBy(manifest.files, proof => proof.path);
  if (manifest.files.reduce((total, proof) => total + proof.bytes, 0) > OPEN_WORK_EXPORT_BYTES) tooLarge();
  for (const proof of manifest.files) if (files.get(proof.path)?.uncompressedSize !== proof.bytes) broken();

  /** A file the manifest lists, verified against its declared size and hash. */
  const read = async (path: string) => {
    const proof = proofs.get(path);
    const entry = files.get(path);
    if (!proof || !entry) broken();
    const bytes = await inflate(entry, proof.bytes);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (bytes.byteLength !== proof.bytes || Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== proof.sha256)
      broken();
    return { text: decode(bytes), proof };
  };

  const metadata = parse(projectSchema, (await read('metadata/project.json')).text);
  if (metadata.id !== manifest.projectId || metadata.version !== manifest.snapshotVersion) broken();
  const revisions = uniqueBy(parse(revisionsSchema, (await read('history/revisions.json')).text), revision => revision.id);
  const described = uniqueBy(metadata.documents, document => document.id);
  if (uniqueBy(manifest.documents, document => document.id).size !== described.size) broken();

  const live = manifest.documents.filter(document => document.deletedAt === null);
  const liveIds = new Set(live.map(document => document.id));
  uniqueBy(live, document => document.path);
  const orderKeys = exchangeOrderKeys(live);
  let markdownBytes = 0;
  const documents: (Omit<(typeof live)[number], 'path' | 'headRevisionId' | 'deletedAt'> & {
    title: string;
    markdown: string;
    revisionId: string;
  })[] = [];
  for (const document of live) {
    const detail = described.get(document.id);
    const revision = revisions.get(document.headRevisionId);
    const proof = proofs.get(document.path);
    if (
      !detail ||
      detail.deletedAt !== null ||
      detail.parentId !== document.parentId ||
      detail.kind !== document.kind ||
      detail.orderKey !== document.orderKey ||
      detail.headRevisionId !== document.headRevisionId ||
      (document.parentId !== null && !liveIds.has(document.parentId)) ||
      revision?.documentId !== document.id ||
      revision.path !== document.path ||
      revision.sha256 !== proof?.sha256
    )
      broken();
    markdownBytes += proof.bytes;
    if (markdownBytes > MAX_EXCHANGE_BYTES) exchangeTooLarge();
    documents.push({
      id: document.id,
      parentId: document.parentId,
      kind: document.kind,
      title: detail.title,
      orderKey: orderKeys.get(document.id) ?? document.orderKey,
      markdown: (await read(document.path)).text,
      revisionId: document.headRevisionId,
    });
  }
  // The import identity is a hash of this payload, so the same ZIP always yields the same one.
  return {
    format: 'codexia-work/v1' as const,
    project: { title: metadata.title, settings: {} },
    documents: documents.sort((a, b) => a.id.localeCompare(b.id)),
    knowledge: { nodes: [], aliases: [], relations: [] },
    evidence: {
      anchors: [],
      mentions: [],
      assertions: [],
      assertionEvidence: [],
      unresolved: { anchors: [], mentions: [], assertionEvidence: [] },
    },
    moduleRecords: [],
    omittedRecords: [],
  };
}

export async function readOpenWorkZip(file: Blob) {
  if (file.size > OPEN_WORK_EXPORT_BYTES) tooLarge();
  const reader = new ZipReader(new BlobReader(file), {
    strictness: 'strict',
    filenameValidation: 'strict',
    checkOverlappingEntry: true,
    checkCrc32: true,
    useWebWorkers: false,
  });
  try {
    const archive = await project(reader);
    if (new TextEncoder().encode(JSON.stringify(archive)).byteLength > MAX_EXCHANGE_BYTES) exchangeTooLarge();
    return archive;
  } catch (error) {
    // Library, decoding and JSON errors all mean the same thing to the author.
    if (error instanceof OpenWorkImportError) throw error;
    broken();
  } finally {
    await reader.close();
  }
}
