import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import {
  actionResult,
  byteLength,
  errorResult,
  guarded,
  invoke,
  isRecord,
  MAX_TOOL_INPUT_BYTES,
  operationIdSchema,
  requireSameSnapshot,
  scopedClient,
  toolOutputSchema,
} from './shared.js';

const projectIdSchema = z.string().min(1).max(256).optional().describe('Registered project ID');

/** Register Story entity reads and proposals. */
export function registerEntityTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'get_entity',
    {
      description: 'Get a single project entity by ID',
      inputSchema: z.object({
        project_id: projectIdSchema,
        id: z.string().describe('Entity ID'),
      }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, id }) => {
      const result = await scopedClient(baseClient, project_id).invoke('story.entities.get', { id });
      if (result.ok && result.data === null) return errorResult('NOT_FOUND', `Entity not found: ${id}`);
      return actionResult(result);
    }),
  );

  server.registerTool(
    'list_entities',
    {
      description: 'List project entities, optionally filtered by type',
      inputSchema: z.object({
        project_id: projectIdSchema,
        type: z.string().optional().describe('Optional entity type'),
      }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, type }) => invoke(scopedClient(baseClient, project_id), 'story.entities.list', { type })),
  );

  server.registerTool(
    'update_entity',
    {
      description: 'Propose a revision-bound story entity update for author review',
      inputSchema: z.object({
        project_id: projectIdSchema,
        id: z.string().min(1).max(256),
        base_revision: z.string().min(1).max(256),
        operation_id: operationIdSchema,
        patch: z.record(z.string(), z.unknown()),
      }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, id, base_revision, operation_id, patch }) => {
      if (byteLength(patch) > MAX_TOOL_INPUT_BYTES) return errorResult('INVALID_INPUT', 'Entity patch exceeds the 1 MiB MCP limit');
      return invoke(scopedClient(baseClient, project_id), 'story.entities.update', {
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
      inputSchema: z.object({
        project_id: projectIdSchema,
        chapter_id: z.string().min(1).max(256),
        base_revision: z.string().min(1).max(256),
        operation_id: operationIdSchema,
        slug: z.string(),
        title: z.string().min(1).max(256),
        position: z.number().int().positive().optional(),
        characters: z.array(z.string().min(1).max(256)).optional(),
        location: z.string().min(1).max(256).optional(),
      }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, chapter_id, base_revision, operation_id, slug, title, position, characters, location }) => {
      const client = scopedClient(baseClient, project_id);
      const chapter = await client.invoke('story.entities.get', { id: chapter_id });
      if (!chapter.ok) return actionResult(chapter);
      const chapterData = isRecord(chapter.data) ? chapter.data : {};
      const raw = isRecord(chapterData.raw) ? chapterData.raw : chapterData;
      const volumeId = typeof raw.volume === 'string' ? raw.volume : undefined;
      if (chapterData.type !== 'chapter' || !volumeId) {
        return errorResult('NOT_FOUND', `Chapter not found or has no volume reference: ${chapter_id}`);
      }
      const sceneId = slug.startsWith('sc-') ? slug : `sc-${slug}`;
      const created = await client.invoke('story.entities.create', {
        type: 'scene',
        id: sceneId,
        title,
        chapter: chapter_id,
        volume: volumeId,
        ...(position === undefined ? {} : { position }),
        ...(characters?.length ? { characters } : {}),
        ...(location ? { location } : {}),
        base_revision,
        operation_id,
      });
      if (!created.ok) return actionResult(created);
      requireSameSnapshot(chapter.snapshot, created.snapshot);
      return actionResult(created);
    }),
  );
}
