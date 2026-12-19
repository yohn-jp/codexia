import type { ActionResult } from '@codexia/contracts';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { createMcpWritingContext, mcpWritingContextSelectionSchema } from '../context-manifest.js';
import {
  actionResult,
  errorResult,
  guarded,
  invoke,
  isRecord,
  outputResult,
  scopedClient,
  ToolFailure,
  toolOutputSchema,
} from './shared.js';

const projectIdSchema = z.string().min(1).max(256).optional().describe('Registered project ID');
const sceneIdSchema = z.string().min(1).max(256);

export async function sceneContext(client: McpActionClient, sceneId: string): Promise<ActionResult> {
  return client.invoke('story.scene.context', { sceneId });
}

export function extractSceneContext(value: unknown, requestedSceneId: string) {
  if (!isRecord(value)) throw new ToolFailure('STALE_CONTEXT', 'Saved scene context is unavailable');
  const scene = isRecord(value.scene) ? value.scene : value;
  const manuscript = isRecord(value.manuscript) ? value.manuscript : undefined;
  const manuscriptBody =
    (typeof value.manuscriptBody === 'string' ? value.manuscriptBody : undefined) ??
    (typeof value.manuscriptText === 'string' ? value.manuscriptText : undefined) ??
    (typeof manuscript?.text === 'string' ? manuscript.text : undefined) ??
    (typeof manuscript?.body === 'string' ? manuscript.body : undefined);
  const manuscriptId =
    (typeof value.manuscriptId === 'string' ? value.manuscriptId : undefined) ??
    (typeof manuscript?.id === 'string' ? manuscript.id : undefined);
  const manuscriptRevision =
    (typeof value.manuscriptRevision === 'string' ? value.manuscriptRevision : undefined) ??
    (typeof manuscript?.revision === 'string' ? manuscript.revision : undefined);
  const manuscriptPath =
    (typeof value.manuscriptPath === 'string' ? value.manuscriptPath : undefined) ??
    (typeof manuscript?.path === 'string' ? manuscript.path : undefined) ??
    (typeof manuscript?.filePath === 'string' ? manuscript.filePath : undefined);
  const sceneRevision =
    (typeof value.sceneRevision === 'string' ? value.sceneRevision : undefined) ??
    (typeof scene.revision === 'string' ? scene.revision : undefined);
  const sceneTitle =
    (typeof value.sceneTitle === 'string' ? value.sceneTitle : undefined) ??
    (typeof scene.title === 'string' ? scene.title : undefined) ??
    (typeof scene.name === 'string' ? scene.name : undefined) ??
    (isRecord(scene.raw) && typeof scene.raw.title === 'string' ? scene.raw.title : undefined);
  const sceneRaw = isRecord(scene.raw) ? scene.raw : scene;
  const goalConflictText = [sceneRaw.goal, sceneRaw.conflict]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join('\n');
  const intendedTone = typeof sceneRaw.tone === 'string' ? sceneRaw.tone : undefined;

  return {
    sceneId: typeof scene.id === 'string' ? scene.id : requestedSceneId,
    sceneRevision,
    sceneTitle,
    manuscriptId,
    manuscriptRevision,
    manuscriptPath,
    manuscriptBody,
    goalConflictText,
    intendedTone,
  };
}

export async function savedScene(client: McpActionClient, sceneId: string) {
  const result = await sceneContext(client, sceneId);
  if (!result.ok) throw new ToolFailure(result.error.code, result.error.message);
  const context = extractSceneContext(result.data, sceneId);
  if (!context.manuscriptId || !context.manuscriptRevision || context.manuscriptBody === undefined) {
    throw new ToolFailure('NOT_FOUND', `Scene manuscript not found: ${sceneId}`);
  }
  return { result, context };
}

/** Register scene and writing-context tools. */
export function registerContextTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'get_scene_context',
    {
      description: 'Get a scene with its linked story context and saved manuscript',
      inputSchema: z.object({
        project_id: projectIdSchema,
        scene_id: z.string().describe('Saved scene ID'),
      }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, scene_id }) => {
      const result = await sceneContext(scopedClient(baseClient, project_id), scene_id);
      if (result.ok && result.data === null) return errorResult('NOT_FOUND', `Scene not found: ${scene_id}`);
      return actionResult(result);
    }),
  );

  const writingContextArgs = {
    project_id: projectIdSchema,
    scene_id: sceneIdSchema.describe('Saved scene ID'),
    selection: mcpWritingContextSelectionSchema.optional().describe('Optional text selection explicitly supplied by the MCP caller'),
  };

  const readWritingContext = async (
    client: McpActionClient,
    sceneId: string,
    selection: z.infer<typeof mcpWritingContextSelectionSchema> | undefined,
    manifestOnly: boolean,
  ) => {
    const { result, context } = await savedScene(client, sceneId);
    if (context.manuscriptBody === undefined || context.manuscriptId === undefined || context.manuscriptRevision === undefined) {
      throw new ToolFailure('NOT_FOUND', `Scene manuscript body not found: ${sceneId}`);
    }
    const writingContext = createMcpWritingContext({
      projectId: client.projectId ?? '',
      sceneId: context.sceneId,
      sceneRevision: context.sceneRevision,
      sceneTitle: context.sceneTitle,
      manuscriptId: context.manuscriptId,
      manuscriptRevision: context.manuscriptRevision,
      manuscriptText: context.manuscriptBody,
      selection,
      manifestOnly,
    });
    return outputResult(manifestOnly ? writingContext.manifest : writingContext, result.snapshot);
  };

  server.registerTool(
    'get_writing_context',
    {
      description: 'Get bounded saved scene writing context and its context manifest',
      inputSchema: z.object(writingContextArgs),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, scene_id, selection }) =>
      readWritingContext(scopedClient(baseClient, project_id), scene_id, selection, false),
    ),
  );

  server.registerTool(
    'get_context_manifest',
    {
      description: 'Get the bounded context manifest for a saved scene without returning manuscript text',
      inputSchema: z.object(writingContextArgs),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, scene_id, selection }) =>
      readWritingContext(scopedClient(baseClient, project_id), scene_id, selection, true),
    ),
  );

  server.registerTool(
    'get_volume_tree',
    {
      description: 'Get the volume, chapter, and scene hierarchy',
      inputSchema: z.object({ project_id: projectIdSchema }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id }) => invoke(scopedClient(baseClient, project_id), 'story.volumes.tree', {})),
  );
}
