import { createHash, randomUUID } from 'node:crypto';
import { CoreStore } from '@codexia/core';
import {
  ASSERTION_STATUSES,
  type AssertionId,
  type DocumentId,
  DRIVE_SYNC_CHANGESET_SOURCE,
  EVIDENCE_ROLES,
  type EvidenceId,
  evidenceQuote,
  type JsonObject,
  KNOWLEDGE_ALIAS_STATUSES,
  KNOWLEDGE_NODE_STATUSES,
  KNOWLEDGE_RELATION_STATUSES,
  type KnowledgeNodeId,
  MENTION_STATUSES,
  type Persistence,
  PersistenceError,
  type PersistenceReader,
  type ProjectId,
  type RevisionId,
} from '@codexia/persistence-contracts';
import { assertKnowledgeConfirmation, KnowledgeConfirmationError } from '@codexia/persistence-postgres';
import { applyKnowledgeMerge, planKnowledgeMerge } from '@codexia/persistence-postgres/knowledge-merge';
import { type FactReview, FactReviewError, readFactReviews, saveFactReviews } from './fact-reviews.js';
import {
  applyNativeChangeSet,
  approveNativeChangeSet,
  getNativeAssertion,
  getNativeChangeSet,
  getNativeKnowledgeNode,
  listNativeChangeSets,
  listNativeEvidenceForAssertion,
  listNativeEvidenceForDocument,
  listNativeEvidenceForNode,
  listNativeKnowledgeNodes,
  NativeKnowledgeServiceError,
  proposeNativeKnowledgeChange,
  readCurrentNativeKnowledge,
  readNativeKnowledge,
  rejectNativeChangeSet,
} from './native-knowledge-service.js';
import {
  decodeProjectAuditCursor,
  decodeProjectPageCursor,
  decodeReviewFeedCursor,
  encodeProjectPageCursor,
  encodeReviewFeedCursor,
} from './project-pagination.js';
import { canReadNativeReceipt, discloseNativeChangeSet, discloseProposalStatus } from './server/receipt-read.js';
import { isVisibleProposal } from './server/request-input.js';
import { exportWorkArchive, importWorkArchive, WorkArchiveError } from './work-archive.js';

export interface PersistenceRouteInput {
  persistence?: Persistence;
  params: Record<string, string>;
  query: URLSearchParams;
  /** Limit already validated and coerced by the registered HTTP query schema. */
  queryLimit?: number;
  body: unknown;
  requestHeaders: import('node:http').IncomingHttpHeaders;
  /** Derived by the host from the authenticated review authority. */
  canReviewPrivateChangeSets?: boolean;
  /** Resolve an authenticated human author and enforce the existing write policy. */
  requireAuthor: () => Promise<string>;
  /** Projects this principal may read; undefined for the owner. */
  allowedProjectIds?: readonly string[];
  /** Set for an additional user, who then receives the works it creates. */
  memberUserId?: string;
}

/** Owner-only direct writes missing an existing durable receipt. Record one successful transaction, not attempted requests. */
function auditedOwnerWrite(
  persistence: Persistence,
  projectId: ProjectId,
  actorId: string,
  operation: string,
  targets: readonly import('@codexia/persistence-contracts').ProjectAuditTarget[],
) {
  return <T>(work: (transaction: import('@codexia/persistence-contracts').PersistenceTransaction) => Promise<T>) =>
    persistence.transaction(async transaction => {
      await transaction.assertProjectVersion(projectId);
      const before = await transaction.getProject(projectId);
      if (!before) failure(404, 'PERSISTENCE_NOT_FOUND', 'Project was not found');
      const result = await work(transaction);
      await transaction.finalizeProjectVersions(projectId);
      const after = await transaction.getProject(projectId);
      if (!after) failure(404, 'PERSISTENCE_NOT_FOUND', 'Project was not found');
      if (after.version !== before.version)
        await transaction.recordProjectAudit({
          projectId,
          actorId,
          operation,
          targets,
          beforeVersion: before.version,
          afterVersion: after.version,
        });
      return result;
    });
}

export interface PersistenceRouteResponse {
  status: number;
  body: unknown;
}

class RouteFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function failure(status: number, code: string, message: string): never {
  throw new RouteFailure(status, code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Lengths are declared once in TypeSpec and enforced by the generated HTTP contract (Unicode code points).
function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    failure(400, 'INVALID_BODY', `${label} must be a non-empty string`);
  }
  return value;
}

function documentWriteIds(params: Record<string, string>, baseRevisionId: unknown) {
  return {
    projectId: params.projectId.toLowerCase() as ProjectId,
    documentId: params.documentId.toLowerCase() as DocumentId,
    baseRevisionId: requiredString(baseRevisionId, 'baseRevisionId').toLowerCase() as RevisionId,
  };
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, label);
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isInteger(value) || (value as number) < minimum) failure(400, 'INVALID_BODY', `${label} must be an integer`);
  return value as number;
}

function requestLimit(value: string | null, defaultValue: number, maximum: number): number {
  if (value === null) return defaultValue;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) failure(400, 'INVALID_QUERY', `limit must be between 1 and ${maximum}`);
  return parsed;
}

function decoded(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return failure(400, 'INVALID_ID', `${label} is invalid`);
  }
}

function idempotencyKey(value: string | string[] | undefined): string {
  const key = Array.isArray(value) ? (value.length === 1 ? value[0] : undefined) : value;
  return requiredString(key, 'Idempotency-Key');
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Preserve the HTTP distinction between invalid submitted ranges and persistence boundary errors. */
function submittedAnchorQuote(markdown: string, fromUtf16: number, toUtf16: number, rangeMessage: string): string {
  try {
    return evidenceQuote(markdown, fromUtf16, toUtf16);
  } catch (error) {
    // Classify an already rejected quote; the shared quote function remains the only validator.
    if (error instanceof PersistenceError && error.code === 'validation' && (toUtf16 <= fromUtf16 || toUtf16 > markdown.length))
      failure(400, 'INVALID_BODY', rangeMessage);
    throw error;
  }
}

function errorResponse(error: unknown): PersistenceRouteResponse {
  if (error instanceof FactReviewError || error instanceof KnowledgeConfirmationError)
    return { status: 409, body: { error: error.message, code: error.code } };
  if (error instanceof WorkArchiveError) return { status: error.status, body: { error: error.message, code: error.code } };
  if (error instanceof NativeKnowledgeServiceError)
    return { status: error.code === 'snapshot_unavailable' ? 409 : 400, body: { error: error.message, code: error.code.toUpperCase() } };
  if (error instanceof RouteFailure) return { status: error.status, body: { error: error.message, code: error.code } };
  if (error instanceof PersistenceError) {
    if (error.code === 'unavailable') {
      return { status: 503, body: { error: error.message, code: 'PERSISTENCE_UNAVAILABLE' } };
    }
    const status = error.code === 'not_found' ? 404 : error.code === 'validation' ? 400 : 409;
    const code =
      error.code === 'not_found'
        ? 'PERSISTENCE_NOT_FOUND'
        : error.code === 'validation'
          ? 'PERSISTENCE_VALIDATION'
          : error.code === 'idempotency_conflict'
            ? 'IDEMPOTENCY_CONFLICT'
            : 'PERSISTENCE_CONFLICT';
    return { status, body: { error: error.message, code, ...(error.details ? { details: error.details } : {}) } };
  }
  throw error;
}

function allowedStatus<T extends string>(value: unknown, values: readonly T[], label: string): T {
  if (typeof value !== 'string' || !values.includes(value as T)) failure(400, 'INVALID_BODY', `${label} is invalid`);
  return value as T;
}

type PersistenceHandler = (input: PersistenceRouteInput, persistence: Persistence) => Promise<PersistenceRouteResponse>;

function selectedProjectVersion(query: URLSearchParams): number | undefined {
  const selected = query.get('projectVersion');
  if (selected === null) return undefined;
  const version = Number(selected);
  if (!Number.isInteger(version) || version < 1) failure(400, 'INVALID_QUERY', 'projectVersion must be a positive integer');
  return version;
}

function nativeRead<T>(
  input: PersistenceRouteInput,
  persistence: Persistence,
  projectId: ProjectId,
  read: (reader: PersistenceReader) => Promise<T>,
) {
  const version = selectedProjectVersion(input.query);
  return version === undefined
    ? readCurrentNativeKnowledge(persistence, projectId, read)
    : readNativeKnowledge(persistence, projectId, version, read);
}

/** A change set hidden from this caller cannot be decided by it either. */
async function assertReviewable(
  input: PersistenceRouteInput,
  persistence: Parameters<typeof getNativeChangeSet>[0],
  projectId: ProjectId,
  changeSetId: Parameters<typeof getNativeChangeSet>[2],
): Promise<void> {
  const existing = await getNativeChangeSet(persistence, projectId, changeSetId, input.canReviewPrivateChangeSets, !input.memberUserId);
  if (!existing || !canReadNativeReceipt(existing.changeSet, !input.memberUserId))
    failure(404, 'PERSISTENCE_NOT_FOUND', 'ChangeSet was not found');
}

const handlers: Record<string, PersistenceHandler> = {
  persistence_status_get: async input => {
    if (input.persistence?.checkHealth) {
      try {
        await input.persistence.checkHealth();
      } catch {
        return { status: 503, body: { error: 'PostgreSQL persistence is not ready', code: 'PERSISTENCE_UNAVAILABLE' } };
      }
    }
    return { status: 200, body: { available: Boolean(input.persistence), provider: input.persistence ? 'postgres' : null } };
  },
  persistence_import_post: async (input, persistence) => {
    const authorId = await input.requireAuthor();
    const imported = await importWorkArchive(persistence, input.body, authorId, input.memberUserId);
    // A replay names an existing work; it is disclosed to a member only when that work is already assigned.
    if (imported.replayed && input.allowedProjectIds && !input.allowedProjectIds.includes(imported.project.id))
      failure(409, 'WORK_IMPORT_CONFLICT', 'An existing project conflicts with this import identity');
    return { status: 201, body: imported };
  },
  persistence_projects_get: async (input, persistence) => {
    const limit = input.queryLimit ?? 200;
    let cursor: ReturnType<typeof decodeProjectPageCursor>;
    try {
      cursor = decodeProjectPageCursor(input.query.get('cursor'));
    } catch {
      failure(400, 'INVALID_CURSOR', 'Project cursor is invalid');
    }
    const rows = await persistence.read(reader => {
      if (!reader.listProjectPage) failure(503, 'PROJECT_PAGINATION_UNAVAILABLE', 'Project pagination is unavailable');
      return reader.listProjectPage(limit + 1, cursor, input.allowedProjectIds as ProjectId[] | undefined);
    });
    const projects = rows.slice(0, limit);
    const last = projects.at(-1);
    const nextCursor = rows.length > limit && last ? encodeProjectPageCursor({ updatedAt: last.updatedAt, id: last.id }) : null;
    return { status: 200, body: { projects, nextCursor } };
  },
  persistence_projects_post: async (input, persistence) => {
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const title = requiredString(body.title, 'title');
    if (body.settings !== undefined && !isRecord(body.settings)) failure(400, 'INVALID_BODY', 'settings must be a JSON object');
    const project = await persistence.transaction(
      transaction =>
        transaction.createProject({
          ...(typeof body.id === 'string' ? { id: body.id as ProjectId } : {}),
          title,
          settings: (body.settings ?? {}) as JsonObject,
          ...(input.memberUserId ? { memberUserId: input.memberUserId } : {}),
        }),
      { ownerActorId: authorId },
    );
    return { status: 201, body: { project } };
  },
  persistence_project_audit_get: async (input, persistence) => {
    await input.requireAuthor();
    const projectId = input.params.projectId as ProjectId;
    let cursor: ReturnType<typeof decodeProjectAuditCursor>;
    try {
      cursor = decodeProjectAuditCursor(input.query.get('cursor'));
    } catch {
      failure(400, 'INVALID_CURSOR', 'Project audit cursor is invalid');
    }
    return {
      status: 200,
      body: await persistence.read(async reader => {
        if (!(await reader.getProject(projectId))) failure(404, 'PERSISTENCE_NOT_FOUND', 'Project was not found');
        return reader.listProjectAudit(projectId, requestLimit(input.query.get('limit'), 50, 200), cursor);
      }),
    };
  },
  persistence_review_feed_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    await input.requireAuthor();
    const limit = requestLimit(input.query.get('limit'), 50, 200);
    const visible = input.canReviewPrivateChangeSets === true;
    let after: ReturnType<typeof decodeReviewFeedCursor>;
    try {
      after = decodeReviewFeedCursor(input.query.get('cursor'));
    } catch {
      failure(400, 'INVALID_CURSOR', 'Review cursor is invalid');
    }
    const page = await new CoreStore({ persistence }).reviewPage(projectId, limit, visible, after, true);
    const items = page.items
      .filter(item =>
        item.kind === 'core-proposal'
          ? isVisibleProposal(item.status, visible)
          : !input.memberUserId || item.changeSet.provenance.source !== DRIVE_SYNC_CHANGESET_SOURCE,
      )
      .map(item => {
        if (!input.memberUserId) return item;
        if (item.kind === 'core-proposal') {
          const status = discloseProposalStatus(item.status, false);
          return { ...item, status, receipts: status.applications };
        }
        return {
          ...item,
          changeSet: discloseNativeChangeSet(item.changeSet, false),
          receipt: canReadNativeReceipt(item.changeSet, false) ? item.receipt : null,
        };
      });
    return { status: 200, body: { items, ...(page.next ? { nextCursor: encodeReviewFeedCursor(page.next) } : {}) } };
  },
  persistence_changesets_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const limit = requestLimit(input.query.get('limit'), 50, 200);
    return {
      status: 200,
      body: {
        changeSets: (
          await listNativeChangeSets(persistence, projectId, limit, input.canReviewPrivateChangeSets, 0, !input.memberUserId)
        ).map(row => discloseNativeChangeSet(row, !input.memberUserId)),
      },
    };
  },
  persistence_changesets_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const actorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const operations = body.operations;
    if (!Array.isArray(operations)) failure(400, 'INVALID_BODY', 'operations must be an array');
    const result = await proposeNativeKnowledgeChange({
      persistence,
      projectId,
      projectVersion: integer(body.projectVersion, 'projectVersion', 1),
      actorId,
      idempotencyKey: idempotencyKey(input.requestHeaders?.['idempotency-key']),
      operations: operations as import('@codexia/persistence-contracts').ChangeSetOperation[],
    });
    return { status: 201, body: result };
  },
  persistence_changeset_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const changeSetId = input.params.changeSetId as import('@codexia/persistence-contracts').ChangeSetId;
    const result = await getNativeChangeSet(persistence, projectId, changeSetId, input.canReviewPrivateChangeSets, !input.memberUserId);
    if (!result) return { status: 404, body: { error: 'ChangeSet was not found', code: 'PERSISTENCE_NOT_FOUND' } };
    const owner = !input.memberUserId;
    return {
      status: 200,
      body: {
        changeSet: discloseNativeChangeSet(result.changeSet, owner),
        ...(canReadNativeReceipt(result.changeSet, owner) ? { receipt: result.receipt } : {}),
      },
    };
  },
  persistence_project_archive_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    return { status: 200, body: await exportWorkArchive(persistence, projectId) };
  },
  persistence_project_patch: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'project.update', [{ resource: 'project', id: projectId }]);
    const project = await write(transaction =>
      transaction.updateProject({
        projectId,
        expectedVersion: integer(body.expectedVersion, 'expectedVersion', 1),
        ...(body.title === undefined ? {} : { title: requiredString(body.title, 'title') }),
        ...(body.settings === undefined
          ? {}
          : {
              settings: (isRecord(body.settings)
                ? body.settings
                : failure(400, 'INVALID_BODY', 'settings must be an object')) as JsonObject,
            }),
      }),
    );
    return { status: 200, body: { project } };
  },
  persistence_project_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const project = await persistence.read(reader => reader.getProject(projectId));
    return project
      ? { status: 200, body: { project } }
      : { status: 404, body: { error: 'Project was not found', code: 'PERSISTENCE_NOT_FOUND' } };
  },
  persistence_documents_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const parentValue = input.query.get('parentId');
    const parentId =
      parentValue === null ? undefined : parentValue === 'root' ? null : (decoded(parentValue, 'Parent document id') as DocumentId);
    const limit = input.queryLimit ?? 500;
    const value = await nativeRead(input, persistence, projectId, async reader => {
      const project = await reader.getProject(projectId);
      if (!project) return undefined;
      return { documents: await reader.listDocuments(projectId, parentId, limit), projectVersion: project.version };
    });
    return value ? { status: 200, body: value } : { status: 404, body: { error: 'Project was not found', code: 'PERSISTENCE_NOT_FOUND' } };
  },
  persistence_documents_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const result = await persistence.transaction(
      transaction =>
        transaction.createDocument({
          projectId,
          ...(typeof body.documentId === 'string' ? { documentId: body.documentId as DocumentId } : {}),
          ...(body.parentId === null
            ? { parentId: null }
            : typeof body.parentId === 'string'
              ? { parentId: body.parentId as DocumentId }
              : {}),
          kind: requiredString(body.kind, 'kind'),
          title: requiredString(body.title, 'title'),
          orderKey: typeof body.orderKey === 'string' ? body.orderKey : '0000',
          ...(body.appendToEnd === undefined || body.appendToEnd === false
            ? {}
            : body.appendToEnd === true
              ? { appendToEnd: true }
              : failure(400, 'INVALID_BODY', 'appendToEnd must be a boolean')),
          markdown: typeof body.markdown === 'string' ? body.markdown : failure(400, 'INVALID_BODY', 'markdown must be a string'),
          authorId,
          idempotencyKey: idempotencyKey(input.requestHeaders?.['idempotency-key']),
        }),
      { ownerActorId: authorId },
    );
    return { status: 201, body: result };
  },
  persistence_nodes_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const query = input.query.get('q') ?? '';
    const type = input.query.get('type') ?? '';
    const status = input.query.get('status') ?? '';
    const limit = requestLimit(input.query.get('limit'), 50, 100);
    const body = await listNativeKnowledgeNodes(persistence, projectId, {
      query,
      type,
      status,
      limit,
      cursor: input.query.get('cursor') ?? undefined,
      projectVersion: selectedProjectVersion(input.query),
    });
    return { status: 200, body };
  },
  persistence_document_metadata_patch: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const documentId = input.params.documentId as DocumentId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const projectVersion = body.projectVersion === undefined ? undefined : integer(body.projectVersion, 'projectVersion', 1);
    // A sibling place is relative to the whole structure the author saw, so it cannot be applied without that version.
    if (body.position !== undefined && projectVersion === undefined)
      failure(400, 'INVALID_BODY', 'projectVersion is required when position is given');
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'document.metadata', [{ resource: 'document', id: documentId }]);
    const { renumbered, ...document } = await write(async transaction => {
      if (projectVersion !== undefined) await transaction.assertProjectVersion(projectId, projectVersion);
      return transaction.updateDocument({
        projectId,
        documentId,
        expectedVersion: integer(body.expectedVersion, 'expectedVersion', 1),
        ...(body.title === undefined ? {} : { title: requiredString(body.title, 'title') }),
        ...(body.orderKey === undefined ? {} : { orderKey: requiredString(body.orderKey, 'orderKey') }),
        ...(body.position === undefined ? {} : { position: integer(body.position, 'position', 1) }),
        ...(body.parentId === undefined
          ? {}
          : { parentId: body.parentId === null ? null : (requiredString(body.parentId, 'parentId') as DocumentId) }),
      });
    });
    return { status: 200, body: { document, ...(renumbered === undefined ? {} : { renumbered }) } };
  },
  persistence_document_delete: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const documentId = input.params.documentId as DocumentId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'document.delete', [{ resource: 'document', id: documentId }]);
    const document = await write(transaction =>
      transaction.deleteDocument({
        projectId,
        documentId,
        expectedVersion: integer(body.expectedVersion, 'expectedVersion', 1),
      }),
    );
    return { status: 200, body: { document } };
  },
  persistence_document_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const documentId = input.params.documentId as DocumentId;
    const selectedRevisionId = input.query.get('revision');
    const value = await nativeRead(input, persistence, projectId, async reader => {
      const project = await reader.getProject(projectId);
      if (!project) return undefined;
      const document = await reader.getDocument(projectId, documentId);
      if (!document) return undefined;
      const revisionId = selectedRevisionId ? (decoded(selectedRevisionId, 'Revision id') as RevisionId) : document.headRevisionId;
      const revision = revisionId ? await reader.getRevision(projectId, documentId, revisionId) : undefined;
      if (revisionId && !revision) return undefined;
      return { document, revision: revision ?? null, projectVersion: project.version };
    });
    return value ? { status: 200, body: value } : { status: 404, body: { error: 'Document was not found', code: 'PERSISTENCE_NOT_FOUND' } };
  },
  persistence_document_patch: async (input, persistence) => {
    const authorId = await input.requireAuthor();
    const body = input.body as {
      baseRevisionId: string;
      changes: { fromUtf16: number; toUtf16: number; insert: string }[];
      resultingSha256: string;
      clientId?: string;
    };
    const ids = documentWriteIds(input.params, body.baseRevisionId);
    const changes = body.changes.map(({ fromUtf16, toUtf16, insert }) => ({
      fromUtf16: integer(fromUtf16, 'fromUtf16'),
      toUtf16: integer(toUtf16, 'toUtf16'),
      insert,
    }));
    try {
      const result = await persistence.transaction(
        transaction =>
          transaction.saveDocument({
            ...ids,
            changes,
            resultingSha256: requiredString(body.resultingSha256, 'resultingSha256'),
            authorId,
            clientId: requiredString(input.requestHeaders?.['x-client-id'] ?? body.clientId, 'clientId'),
            idempotencyKey: idempotencyKey(input.requestHeaders?.['idempotency-key']),
          }),
        { ownerActorId: authorId },
      );
      return { status: 200, body: result };
    } catch (error) {
      if (error instanceof PersistenceError && error.code === 'conflict') {
        const { projectId, documentId } = ids;
        const current = await persistence.read(async reader => {
          const document = await reader.getDocument(projectId, documentId);
          if (!document) return null;
          const revision = document.headRevisionId ? await reader.getRevision(projectId, documentId, document.headRevisionId) : undefined;
          return { document, revision: revision ?? null };
        });
        return { status: 409, body: { error: error.message, code: 'PERSISTENCE_CONFLICT', details: error.details, current } };
      }
      throw error;
    }
  },
  persistence_document_revisions_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const documentId = input.params.documentId as DocumentId;
    const limit = requestLimit(input.query.get('limit'), 50, 200);
    const before = input.query.get('before') ?? undefined;
    return { status: 200, body: await persistence.read(reader => reader.listRevisions(projectId, documentId, limit, before)) };
  },
  persistence_document_restore_post: async (input, persistence) => {
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const ids = documentWriteIds(input.params, body.baseRevisionId);
    const result = await persistence.transaction(
      transaction =>
        transaction.restoreDocumentRevision({
          ...ids,
          sourceRevisionId: requiredString(body.sourceRevisionId, 'sourceRevisionId').toLowerCase() as RevisionId,
          authorId,
          idempotencyKey: idempotencyKey(input.requestHeaders?.['idempotency-key']),
        }),
      { ownerActorId: authorId },
    );
    return { status: 200, body: result };
  },
  persistence_document_anchors_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const documentId = input.params.documentId as DocumentId;
    const limit = requestLimit(input.query.get('limit'), 200, 500);
    const revisionId = input.query.get('revision');
    const result = await listNativeEvidenceForDocument(
      persistence,
      projectId,
      documentId,
      revisionId ? (decoded(revisionId, 'Revision id') as RevisionId) : undefined,
      limit,
      selectedProjectVersion(input.query),
    );
    return result
      ? { status: 200, body: result }
      : { status: 404, body: { error: 'Document revision was not found', code: 'PERSISTENCE_NOT_FOUND' } };
  },
  persistence_document_anchors_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const documentId = input.params.documentId as DocumentId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const evidenceId = (typeof body.id === 'string' ? body.id : randomUUID()) as EvidenceId;
    const revisionId = requiredString(body.revisionId, 'revisionId') as RevisionId;
    const fromUtf16 = integer(body.fromUtf16, 'fromUtf16');
    const toUtf16 = integer(body.toUtf16, 'toUtf16');
    const status = allowedStatus(body.status ?? 'proposed', ['proposed', 'confirmed'] as const, 'status');
    const nodeId = optionalString(body.nodeId, 'nodeId') as KnowledgeNodeId | undefined;
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'evidence.anchor.create', [
      { resource: 'evidence_anchor', id: evidenceId },
      ...(nodeId ? [{ resource: 'mention_link', id: JSON.stringify([evidenceId, nodeId]) }] : []),
    ]);
    const result = await write(async transaction => {
      const revision = await transaction.getRevision(projectId, documentId, revisionId);
      if (!revision) failure(404, 'PERSISTENCE_NOT_FOUND', 'Document revision was not found');
      const quote = submittedAnchorQuote(revision.markdown, fromUtf16, toUtf16, 'Anchor offsets must select text in the revision');
      const anchor = await transaction.saveEvidenceAnchor({
        projectId,
        id: evidenceId,
        documentId,
        revisionId,
        fromUtf16,
        toUtf16,
        quoteSha256: sha256(quote),
        status,
        expectedVersion: null,
      });
      if (nodeId) {
        await transaction.saveMentionLink({
          projectId,
          evidenceId,
          nodeId,
          status: status === 'confirmed' ? 'confirmed' : 'proposed',
          source: 'author',
          confidence: status === 'confirmed' ? 1 : null,
          extractorVersion: null,
        });
      }
      return { anchor, quote, nodeId: nodeId ?? null, authorId };
    });
    return { status: 201, body: result };
  },
  persistence_document_anchor_patch: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const documentId = input.params.documentId as DocumentId;
    const evidenceId = input.params.anchorId as EvidenceId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'evidence.anchor.save', [
      { resource: 'evidence_anchor', id: evidenceId },
    ]);
    const result = await write(async transaction => {
      const current = await transaction.getEvidenceAnchor(projectId, evidenceId);
      if (!current || current.documentId !== documentId) failure(404, 'PERSISTENCE_NOT_FOUND', 'Text Anchor was not found');
      const revisionId = requiredString(body.revisionId, 'revisionId') as RevisionId;
      const revision = await transaction.getRevision(projectId, documentId, revisionId);
      if (!revision) failure(404, 'PERSISTENCE_NOT_FOUND', 'Document revision was not found');
      const fromUtf16 = integer(body.fromUtf16, 'fromUtf16');
      const toUtf16 = integer(body.toUtf16, 'toUtf16');
      const quote = submittedAnchorQuote(revision.markdown, fromUtf16, toUtf16, 'Confirmed anchors must select text in the revision');
      const status = allowedStatus(body.status, ['proposed', 'confirmed'] as const, 'status');
      return transaction.saveEvidenceAnchor({
        projectId,
        id: evidenceId,
        documentId,
        revisionId,
        fromUtf16,
        toUtf16,
        quoteSha256: sha256(quote),
        status,
        expectedVersion: integer(body.expectedVersion, 'expectedVersion', 1),
      });
    });
    return { status: 200, body: result };
  },
  persistence_anchor_assertions_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const documentId = input.params.documentId as DocumentId;
    const evidenceId = input.params.anchorId as EvidenceId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const assertionId = requiredString(body.id, 'id') as AssertionId;
    const nodeId = requiredString(body.nodeId, 'nodeId') as KnowledgeNodeId;
    const statement = requiredString(body.statement, 'statement');
    const modality = allowedStatus(body.modality, ['fact', 'belief', 'disclosure', 'hypothesis'] as const, 'modality');
    const perspective = requiredString(body.perspective, 'perspective');
    const revisionId = requiredString(body.revisionId, 'revisionId') as RevisionId;
    const expectedAnchorVersion = integer(body.expectedAnchorVersion, 'expectedAnchorVersion', 1);
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'evidence.assertion.create', [
      { resource: 'assertion', id: assertionId },
      { resource: 'assertion_evidence', id: JSON.stringify([assertionId, evidenceId]) },
    ]);
    const assertion = await write(async transaction => {
      await transaction.assertProjectVersion(projectId);
      const anchor = await transaction.getEvidenceAnchor(projectId, evidenceId);
      const document = await transaction.getDocument(projectId, documentId);
      const node = await transaction.getKnowledgeNode(projectId, nodeId);
      if (!anchor || anchor.documentId !== documentId || !document || !node || node.deletedAt || node.status === 'retired')
        failure(404, 'PERSISTENCE_NOT_FOUND', 'Knowledge or Text Anchor was not found');
      if (
        anchor.status !== 'confirmed' ||
        anchor.version !== expectedAnchorVersion ||
        anchor.revisionId !== revisionId ||
        document.headRevisionId !== revisionId ||
        anchor.fromUtf16 >= anchor.toUtf16
      ) {
        failure(409, 'ANCHOR_REQUIRES_AUTHOR_CONFIRMATION', 'Use the current confirmed Text Anchor');
      }
      const mention = await transaction.getMentionLink(projectId, evidenceId, nodeId);
      if (!mention || mention.status === 'rejected')
        failure(409, 'KNOWLEDGE_LINK_REQUIRED', 'Link the Text Anchor to this Knowledge node before proposing an assertion');
      const created = await transaction.saveAssertion({
        projectId,
        id: assertionId,
        proposition: { kind: 'knowledge-statement/v1', nodeId, statement },
        modality,
        perspective,
        narrativeTime: {},
        confidence: null,
        status: 'proposed',
        expectedVersion: null,
      });
      await transaction.linkAssertionEvidence({ projectId, assertionId, evidenceId, role: 'supports' });
      return created;
    });
    return { status: 201, body: { assertion } };
  },
  persistence_anchor_mentions_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const documentId = input.params.documentId as DocumentId;
    const evidenceId = input.params.anchorId as EvidenceId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const nodeId = requiredString(body.nodeId, 'nodeId') as KnowledgeNodeId;
    const status = allowedStatus(body.status ?? 'proposed', MENTION_STATUSES, 'status');
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'evidence.mention.save', [
      { resource: 'mention_link', id: JSON.stringify([evidenceId, nodeId]) },
    ]);
    const result = await write(async transaction => {
      await transaction.assertProjectVersion(projectId);
      const anchor = await transaction.getEvidenceAnchor(projectId, evidenceId);
      if (!anchor || anchor.documentId !== documentId) failure(404, 'PERSISTENCE_NOT_FOUND', 'Text Anchor was not found');
      return transaction.saveMentionLink({
        projectId,
        evidenceId,
        nodeId,
        status,
        source: 'author',
        confidence: status === 'confirmed' ? 1 : null,
        extractorVersion: null,
      });
    });
    return { status: 200, body: result };
  },
  persistence_node_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const nodeId = input.params.nodeId as KnowledgeNodeId;
    const value = await getNativeKnowledgeNode(persistence, projectId, nodeId, selectedProjectVersion(input.query));
    return value
      ? { status: 200, body: value }
      : { status: 404, body: { error: 'Knowledge node was not found', code: 'PERSISTENCE_NOT_FOUND' } };
  },
  persistence_node_put: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const nodeId = input.params.nodeId as KnowledgeNodeId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'knowledge.node.save', [{ resource: 'knowledge_node', id: nodeId }]);
    const node = await write(transaction =>
      transaction.saveKnowledgeNode({
        projectId,
        id: nodeId,
        type: requiredString(body.type, 'type'),
        name: requiredString(body.name, 'name'),
        attributes: (isRecord(body.attributes)
          ? body.attributes
          : failure(400, 'INVALID_BODY', 'attributes must be an object')) as JsonObject,
        status: allowedStatus(body.status, KNOWLEDGE_NODE_STATUSES, 'status'),
        expectedVersion:
          body.expectedVersion === null || body.expectedVersion === undefined ? null : integer(body.expectedVersion, 'expectedVersion', 1),
      }),
    );
    return { status: 200, body: { node } };
  },
  persistence_node_merge_preview_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const nodeId = input.params.nodeId as KnowledgeNodeId;
    await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const targetId = requiredString(body.targetId, 'targetId') as KnowledgeNodeId;
    return { status: 200, body: await persistence.read(reader => planKnowledgeMerge(reader, projectId, nodeId, targetId)) };
  },
  persistence_node_merge_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const nodeId = input.params.nodeId as KnowledgeNodeId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    if (body.confirm !== true) failure(400, 'AUTHOR_CONFIRMATION_REQUIRED', 'Confirm the displayed merge preview');
    const targetId = requiredString(body.targetId, 'targetId') as KnowledgeNodeId;
    const projectVersion = integer(body.projectVersion, 'projectVersion', 0);
    const previewDigest = requiredString(body.previewDigest, 'previewDigest');
    return {
      status: 200,
      body: await persistence.transaction(tx =>
        applyKnowledgeMerge(tx, projectId, nodeId, targetId, projectVersion, previewDigest, authorId),
      ),
    };
  },
  persistence_node_aliases_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const nodeId = input.params.nodeId as KnowledgeNodeId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const recordId = (typeof body.id === 'string' ? body.id : randomUUID()) as never;
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'knowledge.alias.save', [
      { resource: 'knowledge_alias', id: recordId },
    ]);
    const alias = await write(transaction =>
      transaction.saveKnowledgeAlias({
        projectId,
        id: recordId,
        nodeId,
        surface: requiredString(body.surface, 'surface'),
        normalized: requiredString(body.normalized, 'normalized'),
        scope: typeof body.scope === 'string' ? body.scope : null,
        status: allowedStatus(body.status ?? 'proposed', KNOWLEDGE_ALIAS_STATUSES, 'status'),
      }),
    );
    return { status: 201, body: { alias } };
  },
  persistence_node_relations_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const nodeId = input.params.nodeId as KnowledgeNodeId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const recordId = (typeof body.id === 'string' ? body.id : randomUUID()) as never;
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'knowledge.relation.save', [
      { resource: 'knowledge_relation', id: recordId },
    ]);
    const relation = await write(transaction =>
      transaction.saveKnowledgeRelation({
        projectId,
        id: recordId,
        sourceId: nodeId,
        targetId: requiredString(body.targetId, 'targetId') as KnowledgeNodeId,
        type: requiredString(body.type, 'type'),
        attributes: (isRecord(body.attributes) ? body.attributes : {}) as JsonObject,
        validity: (isRecord(body.validity) ? body.validity : {}) as JsonObject,
        status: allowedStatus(body.status ?? 'proposed', KNOWLEDGE_RELATION_STATUSES, 'status'),
        expectedVersion:
          body.expectedVersion === null || body.expectedVersion === undefined ? null : integer(body.expectedVersion, 'expectedVersion', 1),
      }),
    );
    return { status: 201, body: { relation } };
  },
  persistence_node_evidence_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const nodeId = input.params.nodeId as KnowledgeNodeId;
    const limit = requestLimit(input.query.get('limit'), 200, 500);
    const evidence = await listNativeEvidenceForNode(persistence, projectId, nodeId, limit, selectedProjectVersion(input.query));
    return { status: 200, body: { evidence: evidence.filter(item => item !== undefined) } };
  },
  persistence_assertion_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const assertionId = input.params.assertionId as AssertionId;
    const value = await getNativeAssertion(persistence, projectId, assertionId, selectedProjectVersion(input.query));
    return value
      ? { status: 200, body: value }
      : { status: 404, body: { error: 'Assertion was not found', code: 'PERSISTENCE_NOT_FOUND' } };
  },
  persistence_assertion_put: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const assertionId = input.params.assertionId as AssertionId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'evidence.assertion.save', [
      { resource: 'assertion', id: assertionId },
    ]);
    const assertion = await write(async transaction => {
      await transaction.assertProjectVersion(projectId);
      const existing = await transaction.getAssertion(projectId, assertionId);
      const proposition = (
        isRecord(body.proposition) ? body.proposition : failure(400, 'INVALID_BODY', 'proposition must be an object')
      ) as JsonObject;
      await assertKnowledgeConfirmation(
        transaction,
        projectId,
        assertionId,
        proposition,
        body.status,
        existing?.proposition.kind === 'knowledge-statement/v1',
      );
      const saved = await transaction.saveAssertion({
        projectId,
        id: assertionId,
        proposition,
        modality: requiredString(body.modality, 'modality'),
        perspective: requiredString(body.perspective, 'perspective'),
        narrativeTime: (isRecord(body.narrativeTime) ? body.narrativeTime : {}) as JsonObject,
        confidence: body.confidence === null || body.confidence === undefined ? null : Number(body.confidence),
        status: allowedStatus(body.status, ASSERTION_STATUSES, 'status'),
        expectedVersion: body.expectedVersion === null ? null : integer(body.expectedVersion, 'expectedVersion', 1),
      });
      // Decisions on an unsaved change become history in the same transaction as the change itself.
      const reviews = body.reviews as FactReview[] | undefined;
      if (reviews?.length)
        await saveFactReviews(transaction, projectId, assertionId, reviews, (body.reviewsVersion as number | null) ?? null);
      return saved;
    });
    return { status: 200, body: { assertion } };
  },
  persistence_assertion_reviews_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const assertionId = input.params.assertionId as AssertionId;
    return { status: 200, body: await persistence.read(reader => readFactReviews(reader, projectId, assertionId)) };
  },
  persistence_assertion_reviews_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const assertionId = input.params.assertionId as AssertionId;
    const authorId = await input.requireAuthor();
    const body = input.body as { review: FactReview; expectedVersion: number | null };
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'evidence.assertion.review', [
      { resource: 'assertion', id: assertionId },
    ]);
    const history = await write(transaction => saveFactReviews(transaction, projectId, assertionId, [body.review], body.expectedVersion));
    return { status: 201, body: history };
  },
  persistence_assertion_evidence_get: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const assertionId = input.params.assertionId as AssertionId;
    const records = await listNativeEvidenceForAssertion(persistence, projectId, assertionId, selectedProjectVersion(input.query));
    return { status: 200, body: { evidence: records } };
  },
  persistence_assertion_evidence_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const assertionId = input.params.assertionId as AssertionId;
    const authorId = await input.requireAuthor();
    const body = input.body as Record<string, unknown>;
    const write = auditedOwnerWrite(persistence, projectId, authorId, 'evidence.assertion.link', [
      { resource: 'assertion_evidence', id: JSON.stringify([assertionId, body.evidenceId]) },
    ]);
    const evidence = await write(transaction =>
      transaction.linkAssertionEvidence(
        {
          projectId,
          assertionId,
          evidenceId: requiredString(body.evidenceId, 'evidenceId') as EvidenceId,
          role: allowedStatus(body.role, EVIDENCE_ROLES, 'role'),
        },
        body.addOnly === true ? 'add' : 'upsert',
      ),
    );
    return { status: 201, body: { evidence } };
  },
  persistence_changeset_approve_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const changeSetId = input.params.changeSetId as import('@codexia/persistence-contracts').ChangeSetId;
    const actorId = await input.requireAuthor();
    await assertReviewable(input, persistence, projectId, changeSetId);
    const body = input.body as Record<string, unknown>;
    const expectedVersion = integer(body.expectedVersion, 'expectedVersion', 1);
    return {
      status: 200,
      body: { changeSet: await approveNativeChangeSet(persistence, projectId, changeSetId, expectedVersion, actorId) },
    };
  },
  persistence_changeset_reject_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const changeSetId = input.params.changeSetId as import('@codexia/persistence-contracts').ChangeSetId;
    const actorId = await input.requireAuthor();
    await assertReviewable(input, persistence, projectId, changeSetId);
    const body = input.body as Record<string, unknown>;
    const expectedVersion = integer(body.expectedVersion, 'expectedVersion', 1);
    return { status: 200, body: { changeSet: await rejectNativeChangeSet(persistence, projectId, changeSetId, expectedVersion, actorId) } };
  },
  persistence_changeset_apply_post: async (input, persistence) => {
    const projectId = input.params.projectId as ProjectId;
    const changeSetId = input.params.changeSetId as import('@codexia/persistence-contracts').ChangeSetId;
    const applier = await input.requireAuthor();
    await assertReviewable(input, persistence, projectId, changeSetId);
    const body = input.body as Record<string, unknown>;
    const expectedVersion = integer(body.expectedVersion, 'expectedVersion', 1);
    return { status: 200, body: await applyNativeChangeSet(persistence, projectId, changeSetId, expectedVersion, applier) };
  },
};

export async function handlePersistenceOperation(operationId: string, input: PersistenceRouteInput): Promise<PersistenceRouteResponse> {
  const handler = handlers[operationId];
  if (!handler) throw new Error(`Unknown persistence operation ${operationId}`);
  if (!input.persistence && operationId !== 'persistence_status_get') {
    return { status: 503, body: { error: 'PostgreSQL persistence is not configured', code: 'PERSISTENCE_UNAVAILABLE' } };
  }
  try {
    return await handler(input, input.persistence as Persistence);
  } catch (error) {
    return errorResponse(error);
  }
}
