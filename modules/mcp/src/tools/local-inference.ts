import type { LocalInference } from '@codexia/contracts';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { actionResult, errorResult, guarded, outputResult, requireSameSnapshot, scopedClient, toolOutputSchema } from './shared.js';

const projectIdSchema = z.string().min(1).max(256).optional();
const sceneIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(value => value.trim().length > 0);
const characterIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(value => value.trim().length > 0);
const scopeSchema = z.enum(['author', 'character', 'reader']);
const purposeSchema = z.enum(['setting-qa', 'continuation-options', 'first-read-reaction']);

const localInferenceInputSchema = z
  .strictObject({
    project_id: projectIdSchema.describe('Registered project ID'),
    scene_id: sceneIdSchema.describe('Saved scene ID'),
    scope: scopeSchema.describe('Narrative scope for the source-bound prompt'),
    character_id: characterIdSchema.optional().describe('Required when scope is character'),
    purpose: purposeSchema.describe('Prompt purpose'),
    question: z.string().trim().min(1).max(4_000).describe('Question to include in the prompt'),
  })
  .superRefine((input, ctx) => {
    if (input.scope === 'character' && input.character_id === undefined) {
      ctx.addIssue({ code: 'custom', path: ['character_id'], message: 'character_id is required when scope is character' });
    }
    if (input.scope !== 'character' && input.character_id !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['character_id'], message: 'character_id is only valid when scope is character' });
    }
  });

const promptPreviewSchema = z.object({
  system: z.string().min(1),
  prompt: z.string().min(1),
  snapshot: z
    .object({
      projectId: z.string().min(1).max(512),
      projectVersion: z.number().int().nonnegative(),
    })
    .passthrough(),
});

/** Register the browser-bound local inference tool for HTTP transports only. */
export function registerLocalInferenceTool(server: McpServer, baseClient: McpActionClient, localInference: LocalInference): void {
  server.registerTool(
    'run_local_inference',
    {
      description: 'Generate a response with the connected browser local model using Codexia’s snapshot-bound Assistant context prompt',
      inputSchema: localInferenceInputSchema,
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, scene_id, scope, character_id, purpose, question }, ctx) => {
      const client = scopedClient(baseClient, project_id);
      const previewResult = await client.invoke('assistant.context.prompt.preview', {
        sceneId: scene_id,
        scope,
        ...(character_id === undefined ? {} : { characterId: character_id }),
        purpose,
        question,
        maxTokens: 4_096,
      });
      if (!previewResult.ok) return actionResult(previewResult);

      const preview = promptPreviewSchema.safeParse(previewResult.data);
      if (!preview.success) return errorResult('INVALID_RESPONSE', 'Assistant prompt preview response is invalid');
      requireSameSnapshot(previewResult.snapshot, preview.data.snapshot);

      const progressToken = ctx.mcpReq._meta?.progressToken;
      let lastProgress = -1;
      const onProgress = (characters: number) => {
        if (
          (typeof progressToken !== 'string' && !(typeof progressToken === 'number' && Number.isFinite(progressToken))) ||
          !Number.isSafeInteger(characters) ||
          characters < 0 ||
          characters <= lastProgress
        )
          return;
        lastProgress = characters;
        void ctx.mcpReq
          .notify({
            method: 'notifications/progress',
            params: { progressToken, progress: characters },
          })
          .catch(() => undefined);
      };

      let text: string;
      try {
        text = await localInference({ system: preview.data.system, prompt: preview.data.prompt }, ctx.mcpReq.signal, onProgress);
      } catch (error) {
        if (ctx.mcpReq.signal.aborted) throw error;
        return errorResult('LOCAL_INFERENCE_FAILED', 'Local inference failed');
      }
      if (typeof text !== 'string') return errorResult('INVALID_RESPONSE', 'Local inference response is invalid');

      return outputResult({ text }, preview.data.snapshot);
    }),
  );
}
