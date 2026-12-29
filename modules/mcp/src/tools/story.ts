import { SCENARIO_LABEL_MAX_LENGTH } from '@codexia/contracts';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import {
  actionResult,
  byteLength,
  errorResult,
  guarded,
  invoke,
  MAX_TOOL_INPUT_BYTES,
  type McpScope,
  operationIdSchema,
  outputResult,
  unavailableModuleAction,
} from './shared.js';

const sceneIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(value => value.trim().length > 0);
const fingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/u, 'sourceFingerprint must be a SHA-256 hex digest');
const eventSchema = z
  .object({
    kind: z.enum(['location', 'acquaintance', 'ownership', 'knowledge', 'attribute']),
    subject: z.string().min(1).max(256),
    object: z.string().min(1).max(256).nullable(),
    payload: z.record(z.string(), z.unknown()).optional(),
    eventId: sceneIdSchema.optional(),
    propositionId: sceneIdSchema.optional(),
    replacesEventId: sceneIdSchema.optional(),
    evidence: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
    confidence: z.number().min(0).max(1).optional(),
  })
  .strict();
const alternativeSchema = z.object({
  label: z.string().min(1).max(256),
  events: z.array(eventSchema).max(50),
});
const alternativesSchema = z
  .array(alternativeSchema)
  .length(2)
  .refine(value => byteLength(value) <= MAX_TOOL_INPUT_BYTES, 'Scenario input exceeds the 1 MiB MCP limit');

/** Register bounded named adapters for the existing Story action catalog. */
export function registerStoryTools(server: McpServer, baseClient: McpActionClient): void {
  const available = async (client: McpActionClient, actionId: string, toolName: string, scope: McpScope = 'mcp:read') => {
    const actions = await client.listActions();
    if (actions.some(action => action.id === actionId)) return undefined;
    return unavailableModuleAction(actions, 'story', toolName, scope);
  };

  server.registerTool(
    'get_world_state',
    {
      description: 'Get deterministic world state at a scene from the selected project snapshot',
      inputSchema: z.strictObject({
        scene_id: sceneIdSchema.describe('Saved scene ID'),
      }),
    },
    guarded(async ({ scene_id }) => {
      const unavailable = await available(baseClient, 'story.world-state.temporal', 'get_world_state');
      if (unavailable) return unavailable;
      return invoke(baseClient, 'story.world-state.temporal', { sceneId: scene_id });
    }),
  );

  server.registerTool(
    'get_context_package',
    {
      description: 'Get the snapshot-bound Story context package for an explicit perspective',
      inputSchema: z.strictObject({
        scene_id: sceneIdSchema.describe('Saved scene ID'),
        scope: z.enum(['author', 'character', 'reader']).describe('Whose knowledge bounds the context'),
        character_id: z.string().min(1).max(256).optional().describe('Required only when scope is character'),
        budget: z.number().int().min(128).max(200_000).optional().describe('Context budget in UTF-8 bytes (default 12000)'),
      }),
    },
    guarded(async ({ scene_id, scope, character_id, budget }) => {
      if (scope === 'character' && !character_id) return errorResult('INVALID_INPUT', 'character_id is required for character scope');
      if (scope !== 'character' && character_id !== undefined)
        return errorResult('INVALID_INPUT', 'character_id is only valid for character scope');
      const unavailable = await available(baseClient, 'story.context.package', 'get_context_package');
      if (unavailable) return unavailable;
      const result = await baseClient.invoke('story.context.package', {
        sceneId: scene_id,
        scope,
        ...(character_id ? { characterId: character_id } : {}),
        ...(budget === undefined ? {} : { budget }),
      });
      if (!result.ok) return actionResult(result);
      // Keep producer fields intact so this adapter remains forward-compatible.
      return outputResult(result.data, result.snapshot);
    }),
  );

  server.registerTool(
    'review_narrative',
    {
      description: 'Review narrative findings for the selected scene or project snapshot',
      inputSchema: z.strictObject({
        scene_id: sceneIdSchema.optional().describe('Omit to review the whole project'),
      }),
    },
    guarded(async ({ scene_id }) => {
      const unavailable = await available(baseClient, 'story.narrative.review', 'review_narrative');
      if (unavailable) return unavailable;
      return invoke(baseClient, 'story.narrative.review', scene_id ? { sceneId: scene_id } : {});
    }),
  );

  server.registerTool(
    'compare_scenarios',
    {
      description: 'Compare exactly two hypothetical alternatives against the selected snapshot',
      inputSchema: z.strictObject({
        scene_id: sceneIdSchema.describe('Saved scene ID'),
        alternatives: alternativesSchema.describe('Exactly two alternatives, each a list of hypothetical events'),
      }),
    },
    guarded(async ({ scene_id, alternatives }) => {
      const unavailable = await available(baseClient, 'story.scenario.compare', 'compare_scenarios');
      if (unavailable) return unavailable;
      return invoke(baseClient, 'story.scenario.compare', { sceneId: scene_id, alternatives });
    }),
  );

  server.registerTool(
    'list_scenarios',
    {
      description: 'List saved hypothetical scenarios and their snapshot staleness',
      inputSchema: z.strictObject({}),
    },
    guarded(async () => {
      const unavailable = await available(baseClient, 'story.scenario.list', 'list_scenarios');
      if (unavailable) return unavailable;
      return invoke(baseClient, 'story.scenario.list', {});
    }),
  );

  server.registerTool(
    'save_scenario',
    {
      description: 'Submit a hypothetical scenario for author review; this does not apply canon changes',
      inputSchema: z.strictObject({
        scene_id: sceneIdSchema.describe('Saved scene ID'),
        label: z.string().min(1).max(SCENARIO_LABEL_MAX_LENGTH).describe('Scenario name shown to the author'),
        source_fingerprint: fingerprintSchema.describe('sourceFingerprint returned by compare_scenarios or list_scenarios'),
        alternatives: alternativesSchema.describe('Exactly two alternatives, each a list of hypothetical events'),
        id: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,128}$/u)
          .optional()
          .describe('Saved scenario ID to overwrite; omit to create one'),
        operation_id: operationIdSchema.optional().describe('Stable idempotency key; reuse it when retrying'),
      }),
    },
    guarded(async ({ scene_id, label, source_fingerprint, alternatives, id, operation_id }) => {
      const unavailable = await available(baseClient, 'story.scenario.save', 'save_scenario', 'mcp:propose');
      if (unavailable) return unavailable;
      return invoke(baseClient, 'story.scenario.save', {
        sceneId: scene_id,
        label,
        sourceFingerprint: source_fingerprint,
        alternatives,
        ...(id ? { id } : {}),
        ...(operation_id ? { operationId: operation_id } : {}),
      });
    }),
  );

  server.registerTool(
    'adopt_scenario',
    {
      description: 'Propose adoption of one saved hypothetical alternative for author review',
      inputSchema: z.strictObject({
        id: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,128}$/u)
          .describe('Saved scenario ID from list_scenarios'),
        alternative_index: z.number().int().min(0).max(1).describe('0 or 1'),
        source_fingerprint: fingerprintSchema.describe('sourceFingerprint returned by compare_scenarios or list_scenarios'),
        operation_id: operationIdSchema.optional().describe('Stable idempotency key; reuse it when retrying'),
      }),
    },
    guarded(async ({ id, alternative_index, source_fingerprint, operation_id }) => {
      const unavailable = await available(baseClient, 'story.scenario.adopt', 'adopt_scenario', 'mcp:propose');
      if (unavailable) return unavailable;
      return invoke(baseClient, 'story.scenario.adopt', {
        id,
        alternativeIndex: alternative_index,
        sourceFingerprint: source_fingerprint,
        ...(operation_id ? { operationId: operation_id } : {}),
      });
    }),
  );

  server.registerTool(
    'get_thread_status',
    {
      description: 'Query foreshadowing thread status; pass at (scene) or thread_id, or both',
      inputSchema: z.strictObject({
        at: z.string().optional().describe('Scene ID for story-point status'),
        thread_id: z.string().optional().describe('Thread ID for its full lifecycle'),
      }),
    },
    guarded(async ({ at, thread_id }) => {
      if (!at && !thread_id) return errorResult('INVALID_INPUT', 'Provide at and/or thread_id');
      return invoke(baseClient, 'story.threads.status', {
        at,
        threadId: thread_id,
      });
    }),
  );

  server.registerTool(
    'compute_cooccurrence',
    {
      description: 'Compute scene-level character co-occurrence',
      inputSchema: z.strictObject({}),
    },
    guarded(async () => {
      const actions = await baseClient.listActions();
      if (!actions.some(action => action.id === 'story.cooccurrence')) {
        return unavailableModuleAction(actions, 'story', 'compute_cooccurrence', 'mcp:read');
      }
      return invoke(baseClient, 'story.cooccurrence', {});
    }),
  );
}
