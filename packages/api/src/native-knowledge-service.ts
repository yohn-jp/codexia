import { createHash } from 'node:crypto';
import { canonicalJsonText, NATIVE_CHANGE_SET_LIMITS, NATIVE_OPERATION_TEXT } from '@codexia/contracts';
import { factReviewBatchInput } from '@codexia/contracts/fact-review';
import { type CoauthorGrant, coauthorDetails, coauthorRequestIdentity, finishCoauthorChangeSet, replayedChangeSet } from '@codexia/core';
import type {
  ActorId,
  AssertionId,
  ChangeSet,
  ChangeSetApplicationResult,
  ChangeSetId,
  ChangeSetOperation,
  ChangeSetReadSetEntry,
  ChangeSetResource,
  ChangeSetWriteSetEntry,
  CreateChangeSetCommand,
  DocumentId,
  DocumentRevision,
  EvidenceAnchor,
  EvidenceAnchorHistory,
  EvidenceId,
  EvidenceLinkPage,
  KnowledgeNodeId,
  Persistence,
  PersistenceReader,
  ProjectId,
  RevisionId,
} from '@codexia/persistence-contracts';
import {
  ASSERTION_STATUSES,
  DRIVE_SYNC_CHANGESET_SOURCE,
  EVIDENCE_ROLES,
  EVIDENCE_STATUSES,
  FACT_REVIEW_MODULE,
  KNOWLEDGE_ALIAS_STATUSES,
  KNOWLEDGE_NODE_STATUSES,
  KNOWLEDGE_RELATION_STATUSES,
  MENTION_STATUSES,
  PUBLISHING_CHANGESET_SOURCE,
} from '@codexia/persistence-contracts';
import { z } from 'zod';

export class NativeKnowledgeServiceError extends Error {
  constructor(
    readonly code: 'snapshot_unavailable' | 'invalid_input' | 'invalid_cursor' | 'invalid_query',
    message: string,
  ) {
    super(message);
  }
}

export type NativeKnowledgeRead = (reader: PersistenceReader) => Promise<unknown>;
export interface ProposeNativeKnowledgeChangeInput {
  persistence: Persistence;
  projectId: ProjectId;
  projectVersion: number;
  /** Resolve this identity from the authenticated actor; never accept it from the operation body. */
  actorId: ActorId;
  /** Host-derived provenance. Existing REST callers default to author. */
  origin?: 'author' | 'external-agent';
  idempotencyKey: string;
  operations: readonly ChangeSetOperation[];
  coauthor?: CoauthorGrant;
}

/** All native Knowledge/Evidence reads use one PostgreSQL snapshot and an explicit current project fence. */
export async function readNativeKnowledge<T>(
  persistence: Persistence,
  projectId: ProjectId,
  projectVersion: number,
  read: (reader: PersistenceReader) => Promise<T>,
): Promise<T> {
  return persistence.read(async reader => {
    const project = await reader.getProject(projectId);
    if (!project || project.version !== projectVersion)
      throw new NativeKnowledgeServiceError('snapshot_unavailable', 'The selected native Knowledge snapshot is unavailable');
    return read(reader);
  });
}

/** Backward compatible REST reads select the current project version inside the same snapshot. */
export async function readCurrentNativeKnowledge<T>(
  persistence: Persistence,
  projectId: ProjectId,
  read: (reader: PersistenceReader) => Promise<T>,
): Promise<T> {
  return persistence.read(async reader => {
    if (!(await reader.getProject(projectId)))
      throw new NativeKnowledgeServiceError('snapshot_unavailable', 'The selected native Knowledge snapshot is unavailable');
    return read(reader);
  });
}

function boundedLimit(limit: number, maximum: number, label: string): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > maximum)
    throw new NativeKnowledgeServiceError('invalid_input', `${label} must be between 1 and ${maximum}`);
}

function snapshotRead<T>(
  persistence: Persistence,
  projectId: ProjectId,
  projectVersion: number | undefined,
  read: (reader: PersistenceReader) => Promise<T>,
) {
  return projectVersion === undefined
    ? readCurrentNativeKnowledge(persistence, projectId, read)
    : readNativeKnowledge(persistence, projectId, projectVersion, read);
}

type KnowledgeCursor = { projectId: string; version: number; filterDigest: string; name: string; id: string };
function parseKnowledgeCursor(value: string | undefined): KnowledgeCursor | undefined {
  if (value === undefined) return undefined;
  try {
    if (value.length > 4096) throw new Error();
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<KnowledgeCursor>;
    if (
      typeof parsed.projectId !== 'string' ||
      !Number.isSafeInteger(parsed.version) ||
      (parsed.version as number) < 1 ||
      typeof parsed.filterDigest !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(parsed.filterDigest) ||
      typeof parsed.name !== 'string' ||
      typeof parsed.id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(parsed.id)
    )
      throw new Error();
    const name = Buffer.from(parsed.name, 'base64url').toString('utf8');
    if (name.includes('\0') || Buffer.from(name, 'utf8').toString('base64url') !== parsed.name) throw new Error();
    return { ...parsed, name } as KnowledgeCursor;
  } catch {
    throw new NativeKnowledgeServiceError('invalid_cursor', 'Knowledge cursor is invalid');
  }
}
function knowledgeCursor(cursor: KnowledgeCursor): string {
  return Buffer.from(JSON.stringify({ ...cursor, name: Buffer.from(cursor.name, 'utf8').toString('base64url') }), 'utf8').toString(
    'base64url',
  );
}

/** The owner REST route and MCP native read share one filter-bound cursor and snapshot read. */
export async function listNativeKnowledgeNodes(
  persistence: Persistence,
  projectId: ProjectId,
  {
    query = '',
    type = '',
    status = '',
    limit = 50,
    cursor,
    projectVersion,
    snapshotVersion,
  }: {
    query?: string;
    type?: string;
    status?: string;
    limit?: number;
    cursor?: string;
    projectVersion?: number;
    snapshotVersion?: number;
  } = {},
) {
  const suppliedCursor = parseKnowledgeCursor(cursor);
  const filterDigest = createHash('sha256')
    .update(JSON.stringify([query, type, status]))
    .digest('hex');
  if (
    Array.from(type).some(character => character < ' ' || character === '\x7f') ||
    query.includes('\0') ||
    (status && !(KNOWLEDGE_NODE_STATUSES as readonly string[]).includes(status))
  )
    throw new NativeKnowledgeServiceError('invalid_query', 'Knowledge filters are invalid');
  boundedLimit(limit, 100, 'Knowledge node limit');
  if (
    suppliedCursor &&
    (suppliedCursor.projectId !== projectId ||
      suppliedCursor.filterDigest !== filterDigest ||
      (projectVersion !== undefined && suppliedCursor.version !== projectVersion))
  )
    throw new NativeKnowledgeServiceError('invalid_cursor', 'Knowledge cursor does not match these filters or project version');
  const version = suppliedCursor?.version ?? projectVersion ?? snapshotVersion;
  if (snapshotVersion !== undefined && version !== snapshotVersion)
    throw new NativeKnowledgeServiceError('snapshot_unavailable', 'Knowledge changed; restart the search');
  const page = await persistence.read(async reader => {
    const project = await reader.getProject(projectId);
    if (!project) throw new NativeKnowledgeServiceError('snapshot_unavailable', 'The selected native Knowledge snapshot is unavailable');
    if (version !== undefined && project.version !== version)
      throw new NativeKnowledgeServiceError('snapshot_unavailable', 'Knowledge changed; restart the search');
    if (!reader.searchKnowledgeNodes) throw new NativeKnowledgeServiceError('invalid_input', 'Knowledge browse is unavailable');
    const nodes = await reader.searchKnowledgeNodes(projectId, {
      query,
      type: type || undefined,
      status: status ? (status as 'proposed' | 'confirmed' | 'retired') : undefined,
      after: suppliedCursor ? { name: suppliedCursor.name, id: suppliedCursor.id as KnowledgeNodeId } : undefined,
      limit: limit + 1,
    });
    return { version: project.version, nodes };
  });
  const nodes = page.nodes.slice(0, limit);
  const last = nodes.at(-1);
  const nextCursor =
    page.nodes.length > limit && last
      ? knowledgeCursor({ projectId, version: page.version, filterDigest, name: last.name, id: last.id })
      : null;
  return { nodes, nextCursor, projectVersion: page.version };
}

export function getNativeKnowledgeNode(
  persistence: Persistence,
  projectId: ProjectId,
  nodeId: KnowledgeNodeId,
  projectVersion?: number,
  relatedLimit = 500,
) {
  boundedLimit(relatedLimit, 1000, 'Knowledge relationship limit');
  return snapshotRead(persistence, projectId, projectVersion, async reader => {
    const node = await reader.getKnowledgeNode(projectId, nodeId);
    return node
      ? {
          node,
          aliases: await reader.listKnowledgeAliases(projectId, nodeId, relatedLimit),
          relations: await reader.listKnowledgeRelations(projectId, nodeId, relatedLimit),
        }
      : undefined;
  });
}

export function listNativeKnowledgeAliases(
  persistence: Persistence,
  projectId: ProjectId,
  nodeId: KnowledgeNodeId,
  limit = 500,
  projectVersion?: number,
) {
  boundedLimit(limit, 1000, 'Knowledge alias limit');
  return snapshotRead(persistence, projectId, projectVersion, reader => reader.listKnowledgeAliases(projectId, nodeId, limit));
}

export function listNativeKnowledgeRelations(
  persistence: Persistence,
  projectId: ProjectId,
  nodeId: KnowledgeNodeId,
  limit = 500,
  projectVersion?: number,
) {
  boundedLimit(limit, 1000, 'Knowledge relation limit');
  return snapshotRead(persistence, projectId, projectVersion, reader => reader.listKnowledgeRelations(projectId, nodeId, limit));
}

export function getNativeEvidenceAnchor(
  persistence: Persistence,
  projectId: ProjectId,
  evidenceId: EvidenceId,
  projectVersion?: number,
  historyLimit = 500,
) {
  boundedLimit(historyLimit, 1000, 'Evidence history limit');
  return snapshotRead(persistence, projectId, projectVersion, async reader => {
    const anchor = await reader.getEvidenceAnchor(projectId, evidenceId);
    if (!anchor) return undefined;
    // Detail includes history even when the current quote is valid; reuse it in the shared projection.
    const history = await reader.listEvidenceHistory(projectId, evidenceId, historyLimit);
    const [view] = await readEvidenceViews(reader, projectId, [anchor], undefined, async () => history);
    return view && { ...view, history };
  });
}

export function listNativeEvidenceForDocument(
  persistence: Persistence,
  projectId: ProjectId,
  documentId: DocumentId,
  revisionId: RevisionId | undefined,
  limit = 200,
  projectVersion?: number,
) {
  boundedLimit(limit, 500, 'Evidence limit');
  return snapshotRead(persistence, projectId, projectVersion, async reader => {
    const document = await reader.getDocument(projectId, documentId);
    if (!document) return undefined;
    const selectedRevision = revisionId ?? document.headRevisionId;
    if (!selectedRevision) return { revisionId: null, anchors: [] };
    const selected = await reader.getRevision(projectId, documentId, selectedRevision);
    if (!selected) return undefined;
    // Every row is anchored in this Revision; other bodies are only shared while being read.
    const readOther = revisionReader(reader, projectId);
    const readRevision: RevisionRead = (id, revisionId) =>
      id === documentId && revisionId === selectedRevision ? Promise.resolve(selected) : readOther(id, revisionId);
    const anchors = await reader.listDocumentEvidence(projectId, documentId, selectedRevision, limit);
    return { revisionId: selectedRevision, anchors: await readEvidenceViews(reader, projectId, anchors, readRevision) };
  });
}

/** The compatibility quote may refer to a historical range. Always expose its exact immutable source, not the current anchor's range. */
async function resolveNativeQuote(
  anchor: EvidenceAnchor,
  readHistory: () => Promise<readonly EvidenceAnchorHistory[]>,
  readRevision: (revisionId: RevisionId) => Promise<DocumentRevision | undefined>,
) {
  // History is read only when the current range cannot supply the quote.
  async function* sources() {
    yield anchor;
    yield* [...(await readHistory())].reverse();
  }
  let index = -1;
  for await (const item of sources()) {
    index += 1;
    if (item.fromUtf16 < 0 || item.toUtf16 <= item.fromUtf16) continue;
    const revision = await readRevision(item.revisionId);
    if (!revision || item.toUtf16 > revision.markdown.length) continue;
    // A substring can keep its whole source string alive; copy it so that the body is released.
    const quote = Buffer.from(revision.markdown.slice(item.fromUtf16, item.toUtf16), 'utf16le').toString('utf16le');
    const quoteSha256 = createHash('sha256').update(quote, 'utf8').digest('hex');
    if (index === 0 && quoteSha256 !== anchor.quoteSha256) continue;
    return {
      quote,
      quoteSource: {
        revisionId: item.revisionId,
        fromUtf16: item.fromUtf16,
        toUtf16: item.toUtf16,
        quoteSha256,
        status: item.status,
        historical: index !== 0,
      },
    };
  }
  return { quote: '', quoteSource: null };
}

/** Reuses each read within one request's snapshot. */
function once<T>(read: (id: string) => Promise<T>): (id: string) => Promise<T> {
  const reads = new Map<string, Promise<T>>();
  return id => {
    let value = reads.get(id);
    if (!value) {
      value = read(id);
      reads.set(id, value);
    }
    return value;
  };
}

type RevisionRead = (documentId: DocumentId, revisionId: RevisionId) => Promise<DocumentRevision | undefined>;

/** Shares a Revision read among the rows waiting for it. A settled body is not retained for the rest of the request. */
function revisionReader(reader: PersistenceReader, projectId: ProjectId): RevisionRead {
  const pending = new Map<string, Promise<DocumentRevision | undefined>>();
  return (documentId, revisionId) => {
    const key = `${documentId}/${revisionId}`;
    let read = pending.get(key);
    if (!read) {
      read = reader.getRevision(projectId, documentId, revisionId).finally(() => pending.delete(key));
      pending.set(key, read);
    }
    return read;
  };
}

/** List rows of anchors already read from this snapshot, in the given order. */
async function readEvidenceViews(
  reader: PersistenceReader,
  projectId: ProjectId,
  anchors: readonly EvidenceAnchor[],
  readRevision: RevisionRead = revisionReader(reader, projectId),
  readHistory = (id: EvidenceId) => reader.listEvidenceHistory(projectId, id, 500),
) {
  const readNode = once(async id => (await reader.getKnowledgeNode(projectId, id as KnowledgeNodeId)) ?? null);
  const readAssertion = once(async id => (await reader.getAssertion(projectId, id as AssertionId)) ?? null);
  const links = new Map<EvidenceId, EvidenceLinkPage>();
  for await (const page of reader.scanEvidenceLinkPages(
    projectId,
    anchors.map(anchor => anchor.id),
    { mentionsPerAnchor: 500, assertionsPerAnchor: 200 },
  ))
    links.set(page.evidenceId, page);
  return Promise.all(
    anchors.map(async anchor => {
      const { quote, quoteSource } = await resolveNativeQuote(
        anchor,
        () => readHistory(anchor.id),
        revisionId => readRevision(anchor.documentId, revisionId),
      );
      const page = links.get(anchor.id);
      return {
        anchor,
        quote,
        quoteSource,
        mentions: await Promise.all((page?.mentions ?? []).map(async link => ({ link, node: await readNode(link.nodeId) }))),
        assertions: await Promise.all(
          (page?.assertions ?? []).map(async link => ({ link, assertion: await readAssertion(link.assertionId) })),
        ),
      };
    }),
  );
}

/** Views in the order of the linked IDs; a link whose anchor is missing stays undefined. */
async function readLinkedEvidenceViews(reader: PersistenceReader, projectId: ProjectId, evidenceIds: readonly EvidenceId[]) {
  const readAnchor = once(id => reader.getEvidenceAnchor(projectId, id as EvidenceId));
  const anchors = await Promise.all(evidenceIds.map(readAnchor));
  const views = await readEvidenceViews(
    reader,
    projectId,
    anchors.filter(anchor => anchor !== undefined),
  );
  const byId = new Map(views.map(view => [view.anchor.id, view]));
  return evidenceIds.map(id => byId.get(id));
}

export function listNativeEvidenceForNode(
  persistence: Persistence,
  projectId: ProjectId,
  nodeId: KnowledgeNodeId,
  limit = 200,
  projectVersion?: number,
) {
  boundedLimit(limit, 500, 'Evidence limit');
  return snapshotRead(persistence, projectId, projectVersion, async reader => {
    const mentions = await reader.listNodeMentions(projectId, nodeId, limit);
    return readLinkedEvidenceViews(
      reader,
      projectId,
      mentions.map(mention => mention.evidenceId),
    );
  });
}

export function getNativeAssertion(
  persistence: Persistence,
  projectId: ProjectId,
  assertionId: AssertionId,
  projectVersion?: number,
  evidenceLimit = 500,
) {
  boundedLimit(evidenceLimit, 1000, 'Assertion evidence limit');
  return snapshotRead(persistence, projectId, projectVersion, async reader => {
    const assertion = await reader.getAssertion(projectId, assertionId);
    return assertion ? { assertion, evidence: await reader.listAssertionEvidence(projectId, assertionId, evidenceLimit) } : undefined;
  });
}

export function listNativeEvidenceForAssertion(
  persistence: Persistence,
  projectId: ProjectId,
  assertionId: AssertionId,
  projectVersion?: number,
  limit = 500,
) {
  boundedLimit(limit, 1000, 'Assertion evidence limit');
  return snapshotRead(persistence, projectId, projectVersion, async reader => {
    const links = await reader.listAssertionEvidence(projectId, assertionId, limit);
    const views = await readLinkedEvidenceViews(
      reader,
      projectId,
      links.map(link => link.evidenceId),
    );
    return links.map((link, index) => ({ link, evidence: views[index] }));
  });
}

function target(operation: ChangeSetOperation): { resource: ChangeSetResource; id: string; expected: number | null } {
  const c = operation.command as {
    id?: string;
    documentId?: string;
    evidenceId?: string;
    assertionId?: string;
    projectId: ProjectId;
    expectedVersion?: number | null;
    idempotencyKey?: string;
  };
  const id = (): string => {
    if (c.id === undefined) throw new Error(`Change set operation ${operation.type} requires an identifier`);
    return c.id;
  };
  switch (operation.type) {
    case 'knowledge.node.save':
      return { resource: 'knowledge_node', id: id(), expected: c.expectedVersion ?? null };
    case 'knowledge.alias.save':
      return { resource: 'knowledge_alias', id: id(), expected: null };
    case 'knowledge.relation.save':
      return { resource: 'knowledge_relation', id: id(), expected: c.expectedVersion ?? null };
    case 'evidence.anchor.save':
      return { resource: 'evidence_anchor', id: id(), expected: c.expectedVersion ?? null };
    case 'evidence.mention.save':
      return { resource: 'mention_link', id: `${operation.command.evidenceId}:${operation.command.nodeId}`, expected: null };
    case 'evidence.assertion.save':
      return { resource: 'assertion', id: operation.command.id, expected: operation.command.expectedVersion };
    case 'evidence.assertion.link':
      return { resource: 'assertion_evidence', id: `${operation.command.assertionId}:${operation.command.evidenceId}`, expected: null };
    case 'evidence.fact-review.save':
      return {
        resource: 'module_record',
        id: JSON.stringify([FACT_REVIEW_MODULE, operation.command.assertionId]),
        expected: operation.command.expectedVersion,
      };
    default:
      throw new NativeKnowledgeServiceError('invalid_input', 'Only native Knowledge and Evidence operations can be proposed');
  }
}

/** Submit bounded native operations. Actor, scope, provenance, and preconditions are server-derived. */
export async function proposeNativeKnowledgeChange(
  input: ProposeNativeKnowledgeChangeInput,
): Promise<{ changeSet: ChangeSet; replayed: boolean }> {
  if (
    !input.actorId.trim() ||
    !input.idempotencyKey.trim() ||
    input.idempotencyKey.length > 200 ||
    !Number.isInteger(input.projectVersion) ||
    input.projectVersion < 1 ||
    !Array.isArray(input.operations) ||
    input.operations.length < 1 ||
    input.operations.length > NATIVE_CHANGE_SET_LIMITS.operations ||
    Buffer.byteLength(JSON.stringify(input.operations), 'utf8') > NATIVE_CHANGE_SET_LIMITS.operationsJsonBytes
  ) {
    throw new NativeKnowledgeServiceError('invalid_input', 'Native ChangeSet is empty or exceeds its bounded input limits');
  }
  // Preserve the previous UUID-shaped PostgreSQL identifier contract.
  const id = z.guid();
  const nonempty = z
    .string()
    .min(NATIVE_OPERATION_TEXT.minLength)
    .max(NATIVE_OPERATION_TEXT.maxLength)
    .regex(new RegExp(NATIVE_OPERATION_TEXT.pattern, 'u'));
  const object = z.record(z.string(), z.unknown());
  const version = z.number().int().positive().safe().nullable();
  const confidence = z.number().min(0).max(1).nullable();
  const scope = { projectId: id };
  const schema = z.discriminatedUnion('type', [
    z
      .object({
        type: z.literal('knowledge.node.save'),
        command: z
          .object({
            ...scope,
            id,
            type: nonempty,
            name: nonempty,
            attributes: object,
            status: z.enum(KNOWLEDGE_NODE_STATUSES),
            expectedVersion: version,
          })
          .strict(),
      })
      .strict(),
    z
      .object({
        type: z.literal('knowledge.alias.save'),
        command: z
          .object({
            ...scope,
            id,
            nodeId: id,
            surface: nonempty,
            normalized: nonempty,
            scope: nonempty.nullable(),
            status: z.enum(KNOWLEDGE_ALIAS_STATUSES),
          })
          .strict(),
      })
      .strict(),
    z
      .object({
        type: z.literal('knowledge.relation.save'),
        command: z
          .object({
            ...scope,
            id,
            sourceId: id,
            targetId: id,
            type: nonempty,
            attributes: object,
            validity: object,
            status: z.enum(KNOWLEDGE_RELATION_STATUSES),
            expectedVersion: version,
          })
          .strict(),
      })
      .strict(),
    z
      .object({
        type: z.literal('evidence.anchor.save'),
        command: z
          .object({
            ...scope,
            id,
            documentId: id,
            revisionId: id,
            fromUtf16: z.number().int().nonnegative().safe(),
            toUtf16: z.number().int().positive().safe(),
            quoteSha256: z.string().regex(/^[0-9a-f]{64}$/),
            status: z.enum(EVIDENCE_STATUSES),
            expectedVersion: version,
          })
          .strict(),
      })
      .strict(),
    z
      .object({
        type: z.literal('evidence.mention.save'),
        command: z
          .object({
            ...scope,
            evidenceId: id,
            nodeId: id,
            status: z.enum(MENTION_STATUSES),
            source: nonempty,
            confidence,
            extractorVersion: nonempty.nullable(),
          })
          .strict(),
      })
      .strict(),
    z
      .object({
        type: z.literal('evidence.assertion.save'),
        command: z
          .object({
            ...scope,
            id,
            proposition: object,
            modality: nonempty,
            perspective: nonempty,
            narrativeTime: object,
            confidence,
            status: z.enum(ASSERTION_STATUSES),
            expectedVersion: version,
          })
          .strict(),
      })
      .strict(),
    z
      .object({
        type: z.literal('evidence.assertion.link'),
        command: z.object({ ...scope, assertionId: id, evidenceId: id, role: z.enum(EVIDENCE_ROLES) }).strict(),
      })
      .strict(),
    z.strictObject({
      type: z.literal('evidence.fact-review.save'),
      command: z.strictObject({ ...scope, assertionId: id, reviews: factReviewBatchInput, expectedVersion: version }),
    }),
  ]);
  const parsed = z.array(schema).safeParse(input.operations);
  if (!parsed.success) throw new NativeKnowledgeServiceError('invalid_input', 'Native operation contains malformed or unauthorized fields');
  const operations = parsed.data.map(operation => {
    if (operation.command.projectId !== input.projectId)
      throw new NativeKnowledgeServiceError('invalid_input', 'Native operation project scope does not match the authorized project');
    return operation as unknown as ChangeSetOperation;
  });
  const writes: ChangeSetWriteSetEntry[] = [];
  const reads: ChangeSetReadSetEntry[] = [];
  for (const operation of operations) {
    const resource = target(operation);
    writes.push({ resource: resource.resource, id: resource.id });
    reads.push({ resource: resource.resource, id: resource.id, expectedVersion: resource.expected });
  }
  const unique = (values: readonly { resource: string; id: string }[]) =>
    new Set(values.map(v => `${v.resource}:${v.id}`)).size === values.length;
  if (!unique(writes)) throw new NativeKnowledgeServiceError('invalid_input', 'A ChangeSet cannot write the same native identity twice');
  const requestDigest = input.coauthor
    ? createHash('sha256')
        .update(
          canonicalJsonText({
            actorId: input.actorId,
            projectVersion: input.projectVersion,
            operations,
            origin: input.origin,
            ...coauthorRequestIdentity(input.coauthor),
          }),
        )
        .digest('hex')
    : undefined;
  const command: CreateChangeSetCommand = {
    projectId: input.projectId,
    authorId: input.actorId,
    idempotencyKey: input.idempotencyKey,
    operations,
    readSet: reads,
    writeSet: writes,
    provenance: {
      source: 'native-knowledge-service',
      actorId: input.actorId,
      details: {
        projectVersion: input.projectVersion,
        ...(input.origin === 'external-agent' ? { origin: 'external-agent' } : {}),
        ...coauthorDetails(input.coauthor, input.projectVersion),
        ...(requestDigest ? { requestDigest } : {}),
      },
    },
  };
  return input.persistence.transaction(async transaction => {
    input.coauthor?.assertActive();
    if (requestDigest) {
      await transaction.assertProjectVersion(input.projectId);
      const replay = await replayedChangeSet(
        transaction,
        input.projectId,
        input.idempotencyKey,
        input.actorId,
        command.provenance.source,
        requestDigest,
      );
      if (replay) return { changeSet: replay, replayed: true };
      await transaction.assertProjectVersion(input.projectId, input.projectVersion);
    }
    return finishCoauthorChangeSet(transaction, await transaction.createChangeSet(command), input.coauthor);
  });
}

export async function getNativeChangeSet(
  persistence: Persistence,
  projectId: ProjectId,
  changeSetId: ChangeSetId,
  canReviewPrivateChangeSets = false,
  owner = false,
): Promise<{ changeSet: ChangeSet; receipt: ChangeSetApplicationResult | undefined } | undefined> {
  return persistence.read(async reader => {
    const changeSet = await reader.getChangeSet(projectId, changeSetId);
    if (!changeSet || (!canReviewPrivateChangeSets && changeSet.provenance.source === PUBLISHING_CHANGESET_SOURCE)) return undefined;
    if (!owner && changeSet.provenance.source === DRIVE_SYNC_CHANGESET_SOURCE) return undefined;
    return { changeSet, receipt: await reader.getChangeSetReceipt(projectId, changeSetId) };
  });
}

export async function listNativeChangeSets(
  persistence: Persistence,
  projectId: ProjectId,
  limit = 50,
  canReviewPrivateChangeSets = false,
  offset = 0,
  owner = false,
): Promise<readonly ChangeSet[]> {
  const excludeSources = [
    ...(canReviewPrivateChangeSets ? [] : [PUBLISHING_CHANGESET_SOURCE]),
    ...(owner ? [] : [DRIVE_SYNC_CHANGESET_SOURCE]),
  ];
  const options = { offset, excludeSources };
  return persistence.read(reader => reader.listChangeSets(projectId, limit, options));
}

export async function approveNativeChangeSet(
  persistence: Persistence,
  projectId: ProjectId,
  changeSetId: ChangeSetId,
  expectedVersion: number,
  actorId: ActorId,
): Promise<ChangeSet> {
  return persistence.transaction(transaction =>
    transaction.approveChangeSet({ projectId, changeSetId, expectedVersion, approvedBy: actorId }),
  );
}
export async function rejectNativeChangeSet(
  persistence: Persistence,
  projectId: ProjectId,
  changeSetId: ChangeSetId,
  expectedVersion: number,
  actorId: ActorId,
): Promise<ChangeSet> {
  return persistence.transaction(transaction =>
    transaction.rejectChangeSet({ projectId, changeSetId, expectedVersion, rejectedBy: actorId }),
  );
}
export async function applyNativeChangeSet(
  persistence: Persistence,
  projectId: ProjectId,
  changeSetId: ChangeSetId,
  expectedVersion: number,
  appliedBy?: string,
): Promise<ChangeSetApplicationResult> {
  return persistence.transaction(transaction =>
    transaction.applyChangeSet({ projectId, changeSetId, expectedVersion, ...(appliedBy ? { appliedBy } : {}) }),
  );
}
