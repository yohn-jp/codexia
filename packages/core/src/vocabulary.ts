import type { SnapshotId } from '@codexia/contracts';
import { HIERARCHY_KINDS } from '@codexia/contracts';
import { codePointRange } from '@codexia/contracts/manuscript';
import {
  VOCABULARY_MODULE,
  type VocabularyEntry,
  type VocabularyEntryRecord,
  type VocabularyRating,
  type VocabularyRecord,
  vocabularyExpression,
  vocabularyMemo,
  vocabularyRating,
  vocabularyRecord,
} from '@codexia/contracts/vocabulary';
import {
  type ChangeSetResult,
  type DocumentId,
  evidenceQuote,
  type ModuleRecord,
  type Persistence,
  PersistenceError,
  type PersistenceReader,
  type ProjectId,
  type RevisionId,
  VOCABULARY_CHANGESET_SOURCE,
} from '@codexia/persistence-contracts';
import { canonicalJson, fail, hash, pid, stableId } from './core-primitives.js';
import {
  coauthorDetails,
  coauthorRequestIdentity,
  finishCoauthorChangeSet,
  type ProposeHierarchyOptions,
  replayedChangeSet,
} from './native-changesets.js';

/** Surrounding code points shown on each side of a saved quote. */
const CONTEXT_LENGTH = 40;

export interface SaveVocabularyInput {
  expression: string;
  rating?: VocabularyRating;
  memo?: string;
  /** Where the author selected it in the stored manuscript of the selected snapshot. */
  source?: { documentId: string; revisionId?: string; fromUtf16: number; toUtf16: number; quote: string };
}
export type VocabularyChange = { operation: 'save'; entry: SaveVocabularyInput } | { operation: 'remove'; entryId: string };
export type VocabularyOptions = Omit<ProposeHierarchyOptions, 'projectVersion'> & { snapshot: SnapshotId };

/** Bind the selection to the current Revision of the selected snapshot and verify the quote against it. */
async function bindSource(
  reader: PersistenceReader,
  projectId: ProjectId,
  input: NonNullable<SaveVocabularyInput['source']>,
): Promise<NonNullable<VocabularyEntryRecord['source']>> {
  const document = await reader.getDocument(projectId, input.documentId as DocumentId);
  if (!document?.headRevisionId) fail(404, 'vocabulary_source_not_found', 'The source document is not part of this work');
  if (!(HIERARCHY_KINDS as readonly string[]).includes(document.kind))
    fail(422, 'vocabulary_source_not_manuscript', 'Only a volume, chapter or scene body can be a source');
  if (input.revisionId !== undefined && input.revisionId !== document.headRevisionId)
    fail(409, 'vocabulary_source_changed', 'The source manuscript changed. Select the expression again');
  const revision = await reader.getRevision(projectId, document.id, document.headRevisionId);
  const { fromUtf16, toUtf16, quote } = input;
  if (!revision || rangeText(revision.markdown, fromUtf16, toUtf16) !== quote)
    fail(422, 'vocabulary_quote_mismatch', 'The quote does not match the stored manuscript range');
  return { documentId: document.id, revisionId: revision.id, fromUtf16, toUtf16, quoteSha256: hash(quote) };
}

/** `undefined` when the range is not one an evidence anchor could hold. */
function rangeText(markdown: string, fromUtf16: number, toUtf16: number): string | undefined {
  try {
    return evidenceQuote(markdown, fromUtf16, toUtf16);
  } catch (error) {
    if (error instanceof PersistenceError) return undefined;
    throw error;
  }
}

async function plan(
  reader: PersistenceReader,
  projectId: ProjectId,
  change: VocabularyChange,
  idempotencyKey: string,
): Promise<{ key: string; value: VocabularyRecord; expectedVersion: number | null }> {
  if (change.operation === 'remove') {
    const record = await reader.getModuleRecord(projectId, VOCABULARY_MODULE, change.entryId);
    if (!record || record.value.removed === true) fail(404, 'vocabulary_entry_not_found', 'Vocabulary entry not found');
    return { key: record.key, value: { removed: true }, expectedVersion: record.version };
  }
  const { expression, rating, memo, source } = change.entry;
  if (
    !vocabularyExpression.safeParse(expression).success ||
    (rating !== undefined && !vocabularyRating.safeParse(rating).success) ||
    (memo !== undefined && !vocabularyMemo.safeParse(memo).success)
  ) {
    fail(400, 'invalid_vocabulary_entry', 'An expression within the length limits is required');
  }
  const value = vocabularyRecord.parse({
    expression,
    ...(rating === undefined ? {} : { rating }),
    ...(memo ? { memo } : {}),
    ...(source === undefined ? {} : { source: await bindSource(reader, projectId, source) }),
  });
  return { key: stableId(projectId, `vocabulary:${idempotencyKey}`), value, expectedVersion: null };
}

/** Register one save or removal as a native ChangeSet; only approval or an explicit coauthor grant applies it. */
export async function proposeVocabularyChange(
  persistence: Persistence,
  project: string,
  change: VocabularyChange,
  options: VocabularyOptions,
): Promise<ChangeSetResult> {
  const { snapshot, actorId, idempotencyKey, origin = 'author', coauthor } = options;
  if (snapshot.projectId !== project) fail(409, 'snapshot_scope_mismatch', 'Snapshot belongs to another project');
  if (!actorId.trim() || !idempotencyKey.trim()) fail(400, 'invalid_vocabulary_entry', 'An actor and idempotency key are required');
  const projectId = pid(project);
  const requestDigest = hash(canonicalJson({ actorId, origin, change, ...coauthorRequestIdentity(coauthor) }));
  return persistence.transaction(async tx => {
    coauthor?.assertActive();
    await tx.assertProjectVersion(projectId);
    const existing = await replayedChangeSet(tx, projectId, idempotencyKey, actorId, VOCABULARY_CHANGESET_SOURCE, requestDigest);
    if (existing) return { changeSet: existing, replayed: true };
    await tx.assertProjectVersion(projectId, snapshot.projectVersion);
    const { key, value, expectedVersion } = await plan(tx, projectId, change, idempotencyKey);
    const id = JSON.stringify([VOCABULARY_MODULE, key]);
    const proposed = await tx.createChangeSet({
      projectId,
      authorId: actorId,
      idempotencyKey,
      operations: [{ type: 'module.record.save', command: { projectId, moduleId: VOCABULARY_MODULE, key, value, expectedVersion } }],
      readSet: [{ resource: 'module_record', id, expectedVersion }],
      writeSet: [{ resource: 'module_record', id }],
      provenance: {
        source: VOCABULARY_CHANGESET_SOURCE,
        actorId,
        details: {
          projectVersion: snapshot.projectVersion,
          origin,
          requestDigest,
          ...coauthorDetails(coauthor, snapshot.projectVersion),
        },
      },
    });
    return finishCoauthorChangeSet(tx, proposed, coauthor);
  });
}

async function readEntry(reader: PersistenceReader, projectId: ProjectId, record: ModuleRecord): Promise<VocabularyEntry | undefined> {
  const parsed = vocabularyRecord.safeParse(record.value);
  if (!parsed.success) fail(409, 'invalid_vocabulary_record', 'A stored vocabulary record is invalid');
  if ('removed' in parsed.data) return undefined;
  const { source, ...fields } = parsed.data;
  const entry = { id: record.key, version: record.version, createdAt: record.createdAt, ...fields };
  if (!source) return entry;
  const { excluded, quoteSha256, ...range } = source;
  const documentId = range.documentId as DocumentId;
  if (excluded) return { ...entry, source: { ...range, state: 'unavailable', excluded: true } };
  const revision = await reader.getRevision(projectId, documentId, range.revisionId as RevisionId);
  if (!revision) return { ...entry, source: { ...range, state: 'unavailable' } };
  const document = await reader.getDocument(projectId, documentId);
  const { markdown } = revision;
  const quote = rangeText(markdown, range.fromUtf16, range.toUtf16);
  if (quote === undefined || hash(quote) !== quoteSha256) return { ...entry, source: { ...range, state: 'unavailable' } };
  const [start] = codePointRange(markdown, range.fromUtf16 - CONTEXT_LENGTH * 2, range.fromUtf16);
  const before = [...markdown.slice(start, range.fromUtf16)].slice(-CONTEXT_LENGTH).join('');
  const after = [...markdown.slice(range.toUtf16, range.toUtf16 + CONTEXT_LENGTH * 2)].slice(0, CONTEXT_LENGTH).join('');
  return {
    ...entry,
    source: {
      ...range,
      state: document?.headRevisionId === revision.id ? 'current' : 'previous',
      ...(document ? { title: document.title } : {}),
      quote,
      before,
      after,
    },
  };
}

export interface VocabularyPage {
  offset: number;
  limit: number;
  ratedOnly?: boolean;
  preferredDocumentIds?: readonly string[];
}

/** Choose the page before reading the immutable Revisions for its quotations. */
export async function listVocabulary(
  persistence: Persistence,
  project: string,
  { offset, limit, ratedOnly, preferredDocumentIds }: VocabularyPage,
): Promise<{ entries: VocabularyEntry[]; total: number }> {
  const projectId = pid(project);
  return persistence.read(async reader => {
    const preferred = new Set(preferredDocumentIds);
    const records = (await reader.listModuleRecords(projectId, VOCABULARY_MODULE))
      .filter(record => record.value.removed !== true)
      .flatMap(record => {
        if (!ratedOnly && !preferred.size) return [{ record, preferred: false }];
        const parsed = vocabularyRecord.safeParse(record.value);
        if (!parsed.success || 'removed' in parsed.data) {
          fail(409, 'invalid_vocabulary_record', 'A stored vocabulary record is invalid');
        }
        if (ratedOnly && parsed.data.rating === undefined) return [];
        const source = parsed.data.source;
        return [{ record, preferred: !!source && !source.excluded && preferred.has(source.documentId) }];
      })
      .sort(
        (left, right) =>
          Number(right.preferred) - Number(left.preferred) ||
          right.record.createdAt.localeCompare(left.record.createdAt) ||
          left.record.key.localeCompare(right.record.key),
      );
    const entries: VocabularyEntry[] = [];
    for (const { record } of records.slice(offset, offset + limit)) {
      const entry = await readEntry(reader, projectId, record);
      if (entry) entries.push(entry);
    }
    return { entries, total: records.length };
  });
}
