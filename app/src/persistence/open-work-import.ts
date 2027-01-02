/**
 * Reads the current manuscript, outline and title out of a departure ZIP (`codexia-open-work/v1`) and projects them onto the
 * existing `codexia-work/v1` exchange payload. It writes nothing: the caller hands the result to the import API once, so a
 * rejected ZIP creates no work. History, deleted documents, settings, Knowledge and Evidence are not carried over.
 */
import {
  MAX_ACTIVE_DOCUMENTS_PER_PROJECT,
  OPEN_WORK_EXPORT_BYTES,
  portableDocumentHierarchyError,
  portableOrderKeys,
  portableWorkText,
} from '@codexia/contracts';
import { BlobReader, type FileEntry, ZipReader } from '@zip.js/zip.js';
import { z } from 'zod';

/** The entry ceiling of the export contract. */
const MAX_ENTRIES = 32_000;
/** The current-state limit of the `codexia-work/v1` exchange; the import API enforces it again. */
const MAX_EXCHANGE_BYTES = 8 * 1024 * 1024;

/** Internal cause of a refused import. The author sees the message; this stays inside the app. */
export type OpenWorkImportRefusal = 'damaged' | 'archive_limit' | 'exchange_limit';

export class OpenWorkImportError extends Error {
  constructor(
    readonly reason: OpenWorkImportRefusal,
    message: string,
  ) {
    super(message);
  }
}

function broken(): never {
  throw new OpenWorkImportError('damaged', '離脱用ZIPが破損しているか、内容が一致しないため、取り込めませんでした。');
}
function tooLarge(): never {
  throw new OpenWorkImportError('archive_limit', '離脱用ZIPが取り込みの上限を超えています。');
}
function exchangeTooLarge(): never {
  throw new OpenWorkImportError('exchange_limit', '現在の原稿と目次が作品取り込みの上限（8 MiB）を超えるため、取り込めませんでした。');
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

function validLabel(value: string): boolean {
  return portableWorkText.safeParse(value).success && Boolean(value.trim()) && !value.includes('\0');
}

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

/**
 * The file entries, after bounding the whole archive from its listing: every entry counts, whether or not it is read.
 * Path safety is the library's strict filename validation; a name may not be used twice or as both file and directory.
 */
async function listFiles(reader: ZipReader<Blob>): Promise<Map<string, FileEntry>> {
  const entries = await reader.getEntries();
  if (entries.length > MAX_ENTRIES || entries.reduce((total, entry) => total + entry.uncompressedSize, 0) > OPEN_WORK_EXPORT_BYTES)
    tooLarge();
  uniqueBy(entries, entry => entry.filename.replace(/\/$/u, ''));
  const files = new Map(entries.filter((entry): entry is FileEntry => !entry.directory).map(entry => [entry.filename, entry]));
  for (const { filename } of entries) {
    const segments = filename.split('/');
    for (let length = 1; length < segments.length; length++) if (files.has(segments.slice(0, length).join('/'))) broken();
  }
  return files;
}

async function project(reader: ZipReader<Blob>) {
  const files = await listFiles(reader);
  const manifestEntry = files.get('manifest.json');
  if (!manifestEntry) broken();
  const manifest = parse(manifestSchema, decode(await inflate(manifestEntry, manifestEntry.uncompressedSize)));
  const proofs = uniqueBy(manifest.files, proof => proof.path);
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
  if (live.length > MAX_ACTIVE_DOCUMENTS_PER_PROJECT) tooLarge();
  if (!validLabel(metadata.title)) broken();
  uniqueBy(manifest.documents, document => document.path);
  if (portableDocumentHierarchyError(new Map(live.map(document => [document.id, document])))) broken();
  const orderKeys = portableOrderKeys(live);
  let markdownBytes = 0;
  const documents: (Omit<(typeof live)[number], 'path' | 'headRevisionId' | 'deletedAt'> & {
    title: string;
    markdown: string;
    revisionId: string;
  })[] = [];
  for (const document of manifest.documents) {
    const detail = described.get(document.id);
    const revision = revisions.get(document.headRevisionId);
    const proof = proofs.get(document.path);
    if (
      !detail ||
      detail.deletedAt !== document.deletedAt ||
      detail.parentId !== document.parentId ||
      detail.kind !== document.kind ||
      detail.orderKey !== document.orderKey ||
      detail.headRevisionId !== document.headRevisionId ||
      revision?.documentId !== document.id ||
      revision.path !== document.path ||
      !proof ||
      revision.sha256 !== proof.sha256
    )
      broken();
    if (document.deletedAt !== null) continue;
    if (!validLabel(document.kind) || !validLabel(detail.title)) broken();
    markdownBytes += proof.bytes;
    if (markdownBytes > MAX_EXCHANGE_BYTES) exchangeTooLarge();
    const orderKey = orderKeys.get(document.id) ?? document.orderKey;
    const markdown = (await read(document.path)).text;
    // PostgreSQL text cannot represent NUL. Reject only values carried into the exchange.
    if (orderKey.includes('\0') || markdown.includes('\0')) broken();
    documents.push({
      id: document.id,
      parentId: document.parentId,
      kind: document.kind,
      title: detail.title,
      orderKey,
      markdown,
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
