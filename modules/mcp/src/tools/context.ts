import type { ActionResult } from '@codexia/contracts';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { createMcpWritingContext, mcpWritingContextSelectionSchema } from '../context-manifest.js';
import { actionResult, errorResult, guarded, isRecord, outputResult, ToolFailure, unavailableModuleAction } from './shared.js';

const sceneIdSchema = z.string().min(1).max(256).regex(/\S/u);

export async function sceneContext(client: McpActionClient, sceneId: string): Promise<ActionResult> {
  return client.invoke('story.scene.context', { sceneId });
}

/** Story entities keep their title in the stored metadata rather than beside the ID. */
export function entityName(entity: Record<string, unknown>) {
  return entity.name ?? entity.title ?? (isRecord(entity.raw) ? entity.raw.title : undefined);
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
    manuscriptFileRevision: typeof value.manuscriptFileRevision === 'string' ? value.manuscriptFileRevision : undefined,
    manuscriptPath,
    manuscriptBody,
    goalConflictText,
    intendedTone,
  };
}

/** The source context repeats the manuscript text at the top level; send it once. */
function withoutRepeatedBody(data: unknown): unknown {
  if (!isRecord(data) || !isRecord(data.manuscript) || data.manuscriptBody !== data.manuscript.body) return data;
  const { manuscriptBody: _repeated, ...rest } = data;
  return rest;
}

export async function savedScene(client: McpActionClient, sceneId: string) {
  const result = await sceneContext(client, sceneId);
  if (!result.ok) throw new ToolFailure(result.error.code, result.error.message);
  if (result.data === null) throw new ToolFailure('NOT_FOUND', `Scene not found: ${sceneId}`);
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
      inputSchema: z.strictObject({
        scene_id: z.string().regex(/\S/u).describe('Saved scene ID'),
      }),
    },
    guarded(async ({ scene_id }) => {
      const result = await sceneContext(baseClient, scene_id);
      if (result.ok && result.data === null) return errorResult('NOT_FOUND', `Scene not found: ${scene_id}`);
      return actionResult(result.ok ? { ...result, data: withoutRepeatedBody(result.data) } : result);
    }),
  );

  const writingContextArgs = {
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
      description:
        'Get bounded saved scene writing context and its context manifest. With purpose, get the continuation or revision package instead',
      inputSchema: z.strictObject({
        ...writingContextArgs,
        manifest_only: z.boolean().default(false).describe('Return only the manifest, without manuscript text'),
        purpose: z
          .enum(['continuation', 'revision'])
          .optional()
          .describe(
            'Return one snapshot-bound author package: target text, previous scene tail, next scene head, linked entities, Story state, rated vocabulary, gaps and omissions. Not combined with selection or manifest_only',
          ),
        budget: z.number().int().min(128).max(200_000).optional().describe('UTF-8 byte budget for purpose (default 12000)'),
      }),
    },
    guarded(async ({ scene_id, selection, manifest_only, purpose, budget }) => {
      if (purpose === undefined) {
        if (budget !== undefined) return errorResult('INVALID_INPUT', 'budget is only valid with purpose');
        return readWritingContext(baseClient, scene_id, selection, manifest_only);
      }
      if (selection !== undefined || manifest_only)
        return errorResult('INVALID_INPUT', 'selection and manifest_only cannot be combined with purpose');
      const actions = await baseClient.listActions();
      if (!actions.some(action => action.id === 'story.context.package'))
        return unavailableModuleAction(actions, 'story', 'get_writing_context', 'mcp:read');
      return actionResult(
        await baseClient.invoke('story.context.package', {
          sceneId: scene_id,
          scope: 'author',
          purpose,
          ...(budget === undefined ? {} : { budget }),
        }),
      );
    }),
  );

  server.registerTool(
    'get_volume_tree',
    {
      description: 'Get the volume, chapter, and scene hierarchy as IDs and names',
      inputSchema: z.strictObject({}),
    },
    guarded(async () => {
      const result = await baseClient.invoke('story.volumes.tree', {});
      if (!result.ok) return actionResult(result);
      if (!isRecord(result.data) || !Array.isArray(result.data.tree))
        return errorResult('INVALID_RESPONSE', 'Volume tree response is invalid');
      return outputResult({ revision: result.data.revision, volumes: result.data.tree.map(volumeSummary) }, result.snapshot);
    }),
  );
}

function summary(entity: unknown) {
  return isRecord(entity) ? { id: entity.id, name: entityName(entity) } : {};
}

function volumeSummary(value: unknown) {
  const tree = isRecord(value) ? value : {};
  const chapters = Array.isArray(tree.chapters) ? tree.chapters.filter(isRecord) : [];
  return {
    ...summary(tree.volume),
    chapters: chapters.map(entry => ({
      ...summary(entry.chapter),
      scenes: Array.isArray(entry.scenes) ? entry.scenes.map(summary) : [],
    })),
  };
}
