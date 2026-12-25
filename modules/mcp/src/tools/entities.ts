import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { entityName } from './context.js';
import {
  actionResult,
  byteLength,
  errorResult,
  guarded,
  invoke,
  isRecord,
  MAX_TOOL_INPUT_BYTES,
  operationIdSchema,
  outputResult,
  requireSameSnapshot,
} from './shared.js';

/** Register Story entity reads and proposals. */
export function registerEntityTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'get_entity',
    {
      description: 'Get a single project entity by ID',
      inputSchema: z.strictObject({
        id: z.string().describe('Entity ID'),
      }),
    },
    guarded(async ({ id }) => {
      const result = await baseClient.invoke('story.entities.get', { id });
      if (result.ok && result.data === null) return errorResult('NOT_FOUND', `Entity not found: ${id}`);
      return actionResult(result);
    }),
  );

  server.registerTool(
    'list_entities',
    {
      description:
        'List project entities as id, type, name and revision. Page with next_offset; use get_entity or detail for full attributes',
      inputSchema: z.strictObject({
        type: z.string().optional().describe('Only this entity type, for example character, scene or location'),
        offset: z.number().int().min(0).default(0).describe('next_offset from the preceding page'),
        limit: z.number().int().min(1).max(500).default(100).describe('Maximum entities in this page'),
        detail: z.boolean().default(false).describe('Return full entities instead of summaries'),
      }),
    },
    guarded(async ({ type, offset, limit, detail }) => {
      const result = await baseClient.invoke('story.entities.list', { type });
      if (!result.ok) return actionResult(result);
      if (!Array.isArray(result.data)) return errorResult('INVALID_RESPONSE', 'Entity list response is invalid');
      const page = result.data.slice(offset, offset + limit);
      const entities = detail
        ? page
        : page.filter(isRecord).map(entity => ({ id: entity.id, type: entity.type, name: entityName(entity), revision: entity.revision }));
      const next = offset + page.length;
      return outputResult(
        { total: result.data.length, entities, ...(next < result.data.length ? { next_offset: next } : {}) },
        result.snapshot,
      );
    }),
  );

  server.registerTool(
    'update_entity',
    {
      description: 'Propose a revision-bound story entity update for author review',
      inputSchema: z.strictObject({
        id: z.string().min(1).max(256).describe('Entity ID'),
        base_revision: z.string().min(1).max(256).describe('revision of the entity from get_entity or list_entities'),
        operation_id: operationIdSchema.describe('Stable idempotency key; reuse it when retrying'),
        patch: z.record(z.string(), z.unknown()).describe('Attributes to change'),
      }),
    },
    guarded(async ({ id, base_revision, operation_id, patch }) => {
      if (byteLength(patch) > MAX_TOOL_INPUT_BYTES) return errorResult('INVALID_INPUT', 'Entity patch exceeds the 1 MiB MCP limit');
      return invoke(baseClient, 'story.entities.update', {
        id,
        patch,
        base_revision,
        operation_id,
      });
    }),
  );

  server.registerTool(
    'create_scene',
    {
      description: 'Propose a scene and manuscript stub under a chapter for author review',
      inputSchema: z.strictObject({
        chapter_id: z.string().min(1).max(256).describe('Parent chapter ID'),
        base_revision: z
          .string()
          .min(1)
          .max(256)
          .optional()
          .describe('Omit to use the current revision; or pass the revision from get_volume_tree to reject later changes'),
        operation_id: operationIdSchema.describe('Stable idempotency key; reuse it when retrying'),
        slug: z.string().describe('Scene ID suffix; sc- is added when missing'),
        title: z.string().min(1).max(256),
        position: z.number().int().positive().optional().describe('1-based order within the chapter'),
        characters: z.array(z.string().min(1).max(256)).optional().describe('Character entity IDs'),
        location: z.string().min(1).max(256).optional().describe('Location entity ID'),
      }),
    },
    guarded(async ({ chapter_id, base_revision, operation_id, slug, title, position, characters, location }) => {
      const client = baseClient;
      const chapter = await client.invoke('story.entities.get', { id: chapter_id });
      if (!chapter.ok) return actionResult(chapter);
      const chapterData = isRecord(chapter.data) ? chapter.data : {};
      const raw = isRecord(chapterData.raw) ? chapterData.raw : chapterData;
      const volumeId = typeof raw.volume === 'string' ? raw.volume : undefined;
      if (chapterData.type !== 'chapter' || !volumeId) {
        return errorResult('NOT_FOUND', `Chapter not found or has no volume reference: ${chapter_id}`);
      }
      const sceneId = slug.startsWith('sc-') ? slug : `sc-${slug}`;
      let revision = base_revision;
      if (revision === undefined) {
        const current = await client.invoke('story.entities.collection-revision', {});
        if (!current.ok) return actionResult(current);
        requireSameSnapshot(chapter.snapshot, current.snapshot);
        if (!isRecord(current.data) || typeof current.data.revision !== 'string')
          return errorResult('INVALID_RESPONSE', 'Story collection revision is invalid');
        revision = current.data.revision;
      }
      const created = await client.invoke('story.entities.create', {
        type: 'scene',
        id: sceneId,
        title,
        chapter: chapter_id,
        volume: volumeId,
        ...(position === undefined ? {} : { position }),
        ...(characters?.length ? { characters } : {}),
        ...(location ? { location } : {}),
        base_revision: revision,
        operation_id,
      });
      if (!created.ok) return actionResult(created);
      requireSameSnapshot(chapter.snapshot, created.snapshot);
      return actionResult(created);
    }),
  );
}
