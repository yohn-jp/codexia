import { NATIVE_CHANGE_SET_LIMITS, NATIVE_OPERATION_TEXT } from '@codexia/contracts';
import { factReviewBatchInput } from '@codexia/contracts/fact-review';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { actionResult, byteLength, errorResult, guarded } from './shared.js';

// `meta({ id })` publishes a shape once under `$defs`; a UUID pattern alone is a few hundred bytes per use.
const uuid = z.string().uuid().meta({ id: 'Uuid' });
const version = z.number().int().positive().safe().optional().describe('Pin a project version; omit for the latest');
const limit = (max: number, fallback: number) =>
  z.number().int().min(1).max(max).optional().describe(`Maximum result count (default ${fallback})`);
const object = z
  .record(z.string(), z.unknown())
  .refine(value => Object.keys(value).length <= 128 && byteLength(value) <= 64_000, 'JSON object exceeds the native MCP input bound');
const nullableVersion = z.number().int().positive().safe().nullable().meta({ id: 'ExpectedVersion' });
const scope = { projectId: uuid };
const nonempty = z
  .string()
  .min(NATIVE_OPERATION_TEXT.minLength)
  .max(NATIVE_OPERATION_TEXT.maxLength)
  .regex(new RegExp(NATIVE_OPERATION_TEXT.pattern, 'u'))
  .meta({ id: 'NativeOperationText' });
const ordinaryOperations = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('knowledge.node.save'),
      command: z
        .object({
          ...scope,
          id: uuid,
          type: nonempty,
          name: nonempty,
          attributes: object,
          status: z.enum(['proposed', 'confirmed', 'retired']),
          expectedVersion: nullableVersion,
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
          id: uuid,
          nodeId: uuid,
          surface: nonempty,
          normalized: nonempty,
          scope: nonempty.nullable(),
          status: z.enum(['proposed', 'confirmed', 'ambiguous', 'retired']),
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
          id: uuid,
          sourceId: uuid,
          targetId: uuid,
          type: nonempty,
          attributes: object,
          validity: object,
          status: z.enum(['proposed', 'confirmed', 'rejected', 'retired']),
          expectedVersion: nullableVersion,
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
          id: uuid,
          documentId: uuid,
          revisionId: uuid,
          fromUtf16: z.number().int().min(0),
          toUtf16: z.number().int().positive(),
          quoteSha256: z.string().regex(/^[0-9a-f]{64}$/u),
          status: z.enum(['proposed', 'confirmed', 'needs_review', 'orphaned']),
          expectedVersion: nullableVersion,
        })
        .strict()
        .refine(command => command.toUtf16 > command.fromUtf16, 'Evidence range must be non-empty'),
    })
    .strict(),
  z
    .object({
      type: z.literal('evidence.mention.save'),
      command: z
        .object({
          ...scope,
          evidenceId: uuid,
          nodeId: uuid,
          status: z.enum(['proposed', 'confirmed', 'ambiguous', 'rejected']),
          source: nonempty,
          confidence: z.number().min(0).max(1).nullable(),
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
          id: uuid,
          proposition: object,
          modality: nonempty,
          perspective: nonempty,
          narrativeTime: object,
          confidence: z.number().min(0).max(1).nullable(),
          status: z.enum(['proposed', 'confirmed', 'rejected', 'retired']),
          expectedVersion: nullableVersion,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal('evidence.assertion.link'),
      command: z
        .object({ ...scope, assertionId: uuid, evidenceId: uuid, role: z.enum(['supports', 'contradicts', 'quotes', 'context']) })
        .strict(),
    })
    .strict(),
  z.strictObject({
    type: z.literal('evidence.fact-review.save'),
    command: z.strictObject({ ...scope, assertionId: uuid, reviews: factReviewBatchInput, expectedVersion: nullableVersion }),
  }),
]);

async function invokeNative(client: McpActionClient, actionId: string, input: Record<string, unknown>) {
  if (!(await client.listActions()).some(action => action.id === actionId))
    return errorResult(
      'ACTION_UNAVAILABLE',
      `${actionId} is unavailable: this connection may lack its scope (mcp:read, or mcp:propose for proposals)`,
    );
  const result = await client.invoke(actionId, input);
  if (result.ok && result.data === null) return errorResult('NOT_FOUND', 'The requested record was not found in this project');
  return actionResult(result);
}

/** Register the bounded Knowledge, Evidence and merge Action adapters. */
export function registerKnowledgeTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'list_knowledge_nodes',
    {
      description:
        'Browse native Knowledge by name or alias in the selected project snapshot. Send nextCursor as cursor with the same filters and project version for the next page',
      inputSchema: z.strictObject({
        project_version: version,
        limit: limit(100, 50),
        query: z.string().max(128).optional().describe('Filter by name or alias'),
        type: z.string().max(64).optional().describe('Filter by Knowledge node type'),
        status: z.enum(['', 'proposed', 'confirmed', 'retired']).optional(),
        cursor: z.string().max(4096).optional().describe('nextCursor returned by the preceding page'),
      }),
    },
    guarded(async ({ project_version, limit: count, query, type, status, cursor }) =>
      invokeNative(baseClient, 'core.knowledge.nodes.list', {
        ...(project_version === undefined ? {} : { projectVersion: project_version }),
        ...(count === undefined ? {} : { limit: count }),
        ...(query === undefined ? {} : { query }),
        ...(type === undefined ? {} : { type }),
        ...(status === undefined ? {} : { status }),
        ...(cursor === undefined ? {} : { cursor }),
      }),
    ),
  );
  server.registerTool(
    'get_knowledge_node',
    {
      description: 'Get a Knowledge node with its aliases and relationships',
      inputSchema: z.strictObject({
        node_id: uuid.describe('Knowledge node ID'),
        project_version: version,
        related_limit: limit(1000, 500),
      }),
    },
    guarded(async ({ node_id, project_version, related_limit }) =>
      invokeNative(baseClient, 'core.knowledge.node.get', {
        nodeId: node_id,
        ...(project_version === undefined ? {} : { projectVersion: project_version }),
        ...(related_limit === undefined ? {} : { relatedLimit: related_limit }),
      }),
    ),
  );
  server.registerTool(
    'get_evidence',
    {
      description: 'Get a revision-bound evidence anchor, quote, links and bounded history',
      inputSchema: z.strictObject({
        evidence_id: uuid.describe('Evidence anchor ID'),
        project_version: version,
        history_limit: limit(1000, 500),
      }),
    },
    guarded(async ({ evidence_id, project_version, history_limit }) =>
      invokeNative(baseClient, 'core.evidence.anchor.get', {
        evidenceId: evidence_id,
        ...(project_version === undefined ? {} : { projectVersion: project_version }),
        ...(history_limit === undefined ? {} : { historyLimit: history_limit }),
      }),
    ),
  );
  server.registerTool(
    'list_document_evidence',
    {
      description: 'List revision-bound evidence for a document',
      inputSchema: z.strictObject({
        document_id: uuid.describe('Document ID'),
        revision_id: uuid.optional().describe('Restrict to one document revision'),
        project_version: version,
        limit: limit(500, 200),
      }),
    },
    guarded(async ({ document_id, revision_id, project_version, limit: count }) =>
      invokeNative(baseClient, 'core.evidence.document.list', {
        documentId: document_id,
        ...(revision_id === undefined ? {} : { revisionId: revision_id }),
        ...(project_version === undefined ? {} : { projectVersion: project_version }),
        ...(count === undefined ? {} : { limit: count }),
      }),
    ),
  );
  server.registerTool(
    'list_node_evidence',
    {
      description: 'List evidence linked to a native Knowledge node',
      inputSchema: z.strictObject({
        node_id: uuid.describe('Knowledge node ID'),
        project_version: version,
        limit: limit(500, 200),
      }),
    },
    guarded(async ({ node_id, project_version, limit: count }) =>
      invokeNative(baseClient, 'core.evidence.node.list', {
        nodeId: node_id,
        ...(project_version === undefined ? {} : { projectVersion: project_version }),
        ...(count === undefined ? {} : { limit: count }),
      }),
    ),
  );
  server.registerTool(
    'get_assertion',
    {
      description:
        'Get a native assertion and its evidence links; invoke core.evidence.assertion.reviews to read review decisions and current basis',
      inputSchema: z.strictObject({
        assertion_id: uuid.describe('Assertion ID'),
        project_version: version,
        evidence_limit: limit(1000, 500),
      }),
    },
    guarded(async ({ assertion_id, project_version, evidence_limit }) =>
      invokeNative(baseClient, 'core.evidence.assertion.get', {
        assertionId: assertion_id,
        ...(project_version === undefined ? {} : { projectVersion: project_version }),
        ...(evidence_limit === undefined ? {} : { evidenceLimit: evidence_limit }),
      }),
    ),
  );
  server.registerTool(
    'list_assertion_evidence',
    {
      description: 'List evidence linked to a native assertion',
      inputSchema: z.strictObject({
        assertion_id: uuid.describe('Assertion ID'),
        project_version: version,
        limit: limit(1000, 500),
      }),
    },
    guarded(async ({ assertion_id, project_version, limit: count }) =>
      invokeNative(baseClient, 'core.evidence.assertion.list', {
        assertionId: assertion_id,
        ...(project_version === undefined ? {} : { projectVersion: project_version }),
        ...(count === undefined ? {} : { limit: count }),
      }),
    ),
  );

  server.registerTool(
    'propose_knowledge',
    {
      description:
        'Submit bounded typed native Knowledge and Evidence changes; author review is the default, with direct application in permitted coauthor mode',
      inputSchema: z.strictObject({
        project_version: z.number().int().positive().safe().describe('projectVersion of the snapshot the proposal is based on'),
        idempotency_key: z.string().min(1).max(200).describe('Unique per proposal; reuse it only to retry'),
        operations: z
          .array(ordinaryOperations)
          .min(1)
          .max(NATIVE_CHANGE_SET_LIMITS.operations)
          .refine(
            value => byteLength(value) <= NATIVE_CHANGE_SET_LIMITS.operationsJsonBytes,
            `Native ChangeSet exceeds ${NATIVE_CHANGE_SET_LIMITS.operationsJsonBytes.toLocaleString('en-US')} UTF-8 JSON bytes`,
          ),
      }),
    },
    guarded(async ({ project_version, idempotency_key, operations }) =>
      invokeNative(baseClient, 'core.knowledge.propose', {
        projectVersion: project_version,
        idempotencyKey: idempotency_key,
        operations,
      }),
    ),
  );
  server.registerTool(
    'preview_knowledge_merge',
    {
      description: 'Preview a native Knowledge merge against one selected project snapshot',
      inputSchema: z.strictObject({
        source_id: uuid.describe('Node merged away'),
        target_id: uuid.describe('Node that survives'),
        project_version: version,
      }),
    },
    guarded(async ({ source_id, target_id, project_version }) =>
      invokeNative(baseClient, 'core.knowledge.merge.preview', {
        sourceId: source_id,
        targetId: target_id,
        ...(project_version === undefined ? {} : { projectVersion: project_version }),
      }),
    ),
  );
  server.registerTool(
    'propose_knowledge_merge',
    {
      description:
        'Submit the exact native merge preview; author review is the default, with direct application in permitted coauthor mode',
      inputSchema: z.strictObject({
        source_id: uuid.describe('Node merged away'),
        target_id: uuid.describe('Node that survives'),
        project_version: z.number().int().positive().safe().describe('projectVersion of the snapshot the proposal is based on'),
        preview_digest: z
          .string()
          .regex(/^[0-9a-f]{64}$/u)
          .describe('Digest returned by preview_knowledge_merge'),
        idempotency_key: z.string().min(1).max(200).describe('Unique per proposal; reuse it only to retry'),
      }),
    },
    guarded(async ({ source_id, target_id, project_version, preview_digest, idempotency_key }) =>
      invokeNative(baseClient, 'core.knowledge.merge.propose', {
        sourceId: source_id,
        targetId: target_id,
        projectVersion: project_version,
        previewDigest: preview_digest,
        idempotencyKey: idempotency_key,
      }),
    ),
  );
}
