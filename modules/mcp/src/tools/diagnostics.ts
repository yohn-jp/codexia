import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { extractSceneContext, savedScene, sceneContext } from './context.js';
import {
  actionResult,
  errorResult,
  guarded,
  invoke,
  isRecord,
  OPERATION_ID_PATTERN,
  outputResult,
  requireSameSnapshot,
  scopedClient,
  structuredRecord,
  toolOutputSchema,
  unavailableModuleAction,
} from './shared.js';

const projectIdSchema = z.string().min(1).max(256).optional().describe('Registered project ID');
const sceneIdSchema = z.string().min(1).max(256);
const jsonRecordSchema = z.record(z.string(), z.unknown());
const formattedManuscriptOutputSchema = z
  .object({
    snapshot: z.unknown().optional(),
    data: z
      .object({
        action_id: z.literal('format-manuscript'),
        result_id: z.string(),
        proposal_id: z.string().nullable(),
        proposal: jsonRecordSchema.nullable(),
      })
      .passthrough(),
  })
  .passthrough();

async function sceneVoiceWarnings(
  client: McpActionClient,
  sceneId: string,
  field: 'warnings' | 'styleDeviations' | 'stylometricDeviations',
  toolName: string,
) {
  const { result, context } = await savedScene(client, sceneId);
  if (!context.manuscriptBody) return errorResult('NOT_FOUND', `Scene not found or has no manuscript body: ${sceneId}`);
  const actions = await client.listActions();
  if (!actions.some(action => action.id === 'speaker.voice.check')) {
    return unavailableModuleAction(actions, 'speaker', toolName);
  }
  const voice = await client.invoke('speaker.voice.check', { sceneId });
  if (!voice.ok) return actionResult(voice);
  requireSameSnapshot(result.snapshot, voice.snapshot);
  const data = isRecord(voice.data) ? voice.data : {};
  if (!Array.isArray(data[field])) return errorResult('INVALID_RESPONSE', `Speaker voice result is missing ${field}`);
  return outputResult(data[field], voice.snapshot);
}

/** Register saved-manuscript diagnostics and formatting tools. */
export function registerDiagnosticsTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'analyze_manuscript',
    {
      description: 'Analyze saved scene manuscript text with source-compatible local diagnostics',
      inputSchema: z.object({
        project_id: projectIdSchema,
        scene_id: z.string().describe('Saved scene ID'),
      }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, scene_id }) => {
      const client = scopedClient(baseClient, project_id);
      const { result, context } = await savedScene(client, scene_id);
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.analyze')) {
        return unavailableModuleAction(actions, 'diagnostics', 'analyze_manuscript');
      }
      const analysis = await client.invoke('diagnostics.analyze', {
        text: context.manuscriptBody,
        sceneId: context.sceneId,
      });
      if (!analysis.ok) return actionResult(analysis);
      requireSameSnapshot(result.snapshot, analysis.snapshot);
      return outputResult(analysis.data, analysis.snapshot);
    }),
  );

  server.registerTool(
    'get_diagnostics',
    {
      description: 'Run the full source scene diagnostics, including speaker-dependent checks',
      inputSchema: z.object({
        project_id: projectIdSchema,
        scene_id: z.string().describe('Saved scene ID'),
        text: z.string().optional().describe('Optional caller-supplied text; defaults to saved manuscript'),
      }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, scene_id, text }) => {
      const client = scopedClient(baseClient, project_id);
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.scene')) {
        return unavailableModuleAction(actions, 'diagnostics', 'get_diagnostics');
      }
      return invoke(client, 'diagnostics.scene', {
        sceneId: scene_id,
        ...(text === undefined ? {} : { text }),
      });
    }),
  );

  server.registerTool(
    'lint_manuscript',
    {
      description: 'Analyze a saved manuscript; fixes are proposals for author review',
      inputSchema: z.object({
        project_id: projectIdSchema,
        scene_id: z.string().optional(),
        fix: z.boolean().optional().describe('Propose rule fixes for author review; never writes directly'),
        base_revision: z.string().optional(),
        operation_id: z.string().optional(),
      }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, scene_id, fix, base_revision, operation_id }) => {
      const client = scopedClient(baseClient, project_id);
      if (!scene_id) {
        if (fix === true) return errorResult('UNAPPROVED', 'Bulk fixes require per-scene review; provide scene_id');
        const listed = await client.invoke('story.entities.list', { type: 'scene' });
        if (!listed.ok) return actionResult(listed);
        if (!Array.isArray(listed.data)) return errorResult('INVALID_RESPONSE', 'Scene list response is invalid');
        const results: unknown[] = [];
        for (const scene of listed.data) {
          if (!isRecord(scene) || typeof scene.id !== 'string') continue;
          const result = await sceneContext(client, scene.id);
          if (!result.ok) return actionResult(result);
          requireSameSnapshot(listed.snapshot, result.snapshot);
          const context = extractSceneContext(result.data, scene.id);
          if (context.manuscriptBody === undefined) continue;
          const lint = await client.invoke('diagnostics.lint', { text: context.manuscriptBody });
          if (!lint.ok) return actionResult(lint);
          requireSameSnapshot(listed.snapshot, lint.snapshot);
          if (isRecord(lint.data) && Array.isArray(lint.data.warnings) && lint.data.warnings.length > 0) {
            results.push({ scene_id: scene.id, ...lint.data });
          }
        }
        return outputResult({ scene_count: listed.data.length, results }, listed.snapshot);
      }
      const { result, context } = await savedScene(client, scene_id);
      if (fix !== true) {
        const analysis = await client.invoke('diagnostics.lint', { text: context.manuscriptBody });
        if (!analysis.ok) return actionResult(analysis);
        requireSameSnapshot(result.snapshot, analysis.snapshot);
        return outputResult(analysis.data, analysis.snapshot);
      }
      if (!base_revision || !operation_id) {
        return errorResult('INVALID_INPUT', 'base_revision and operation_id are required when fix is true');
      }
      if (!OPERATION_ID_PATTERN.test(operation_id)) {
        return errorResult('INVALID_INPUT', 'operation_id must be a stable ID of up to 128 characters');
      }
      if (context.manuscriptRevision !== base_revision) {
        return errorResult('STALE_PRECONDITION', 'Manuscript revision changed since it was read');
      }
      if (!context.manuscriptPath) {
        return errorResult('STALE_CONTEXT', 'Saved manuscript path is unavailable');
      }
      const proposal = await client.invoke('diagnostics.proposeLintFix', {
        path: context.manuscriptPath,
        operationId: operation_id,
        baseRevision: base_revision,
      });
      if (!proposal.ok) return actionResult(proposal);
      requireSameSnapshot(result.snapshot, proposal.snapshot);
      return actionResult(proposal);
    }),
  );

  server.registerTool(
    'check_stylometric_deviations',
    {
      description: 'Check saved scene dialogue for source-compatible stylometric outliers',
      inputSchema: z.object({ project_id: projectIdSchema, scene_id: z.string().describe('Scene ID') }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, scene_id }) =>
      sceneVoiceWarnings(scopedClient(baseClient, project_id), scene_id, 'stylometricDeviations', 'check_stylometric_deviations'),
    ),
  );

  server.registerTool(
    'check_plot_semantics',
    {
      description: 'Check saved manuscript text against the scene goal and conflict',
      inputSchema: z.object({ project_id: projectIdSchema, scene_id: z.string().describe('Scene ID') }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, scene_id }) => {
      const client = scopedClient(baseClient, project_id);
      const { result, context } = await savedScene(client, scene_id);
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.checkPlotSemantics')) {
        return unavailableModuleAction(actions, 'diagnostics', 'check_plot_semantics');
      }
      const diagnostics = await client.invoke('diagnostics.checkPlotSemantics', {
        sceneId: scene_id,
        text: context.manuscriptBody,
      });
      if (!diagnostics.ok) return actionResult(diagnostics);
      requireSameSnapshot(result.snapshot, diagnostics.snapshot);
      return actionResult(diagnostics);
    }),
  );

  server.registerTool(
    'check_consistency',
    {
      description: 'Validate story links, threads, and manuscript references',
      inputSchema: z.object({ project_id: projectIdSchema }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id }) => {
      const client = scopedClient(baseClient, project_id);
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.checkConsistency')) {
        return unavailableModuleAction(actions, 'diagnostics', 'check_consistency');
      }
      const result = await client.invoke('diagnostics.checkConsistency', {});
      if (!result.ok) return actionResult(result);
      const data = isRecord(result.data) ? result.data : {};
      if (!Array.isArray(data.issues)) return errorResult('INVALID_RESPONSE', 'Diagnostics consistency result is invalid');
      const issues = data.issues;
      const errorCount = issues.filter(issue => isRecord(issue) && issue.severity === 'error').length;
      return outputResult({ ok: errorCount === 0, issue_count: issues.length, issues }, result.snapshot);
    }),
  );

  server.registerTool(
    'check_continuity',
    {
      description: 'Detect scene-to-scene location continuity issues',
      inputSchema: z.object({ project_id: projectIdSchema }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id }) => {
      const client = scopedClient(baseClient, project_id);
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.checkContinuity')) {
        return unavailableModuleAction(actions, 'diagnostics', 'check_continuity');
      }
      const result = await client.invoke('diagnostics.checkContinuity', {});
      if (!result.ok) return actionResult(result);
      const data = isRecord(result.data) ? result.data : {};
      if (!Array.isArray(data.warnings)) return errorResult('INVALID_RESPONSE', 'Diagnostics continuity result is invalid');
      return outputResult(data.warnings, result.snapshot);
    }),
  );

  server.registerTool(
    'check_voice_consistency',
    {
      description: 'Check source-compatible character voice consistency in scene dialogue',
      inputSchema: z.object({
        project_id: projectIdSchema,
        scene_id: z.string().describe('Scene ID'),
      }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, scene_id }) =>
      sceneVoiceWarnings(scopedClient(baseClient, project_id), scene_id, 'warnings', 'check_voice_consistency'),
    ),
  );

  server.registerTool(
    'check_style_deviations',
    {
      description: 'Detect dialogue that deviates from the learned character style profile',
      inputSchema: z.object({
        project_id: projectIdSchema,
        scene_id: z.string().describe('Scene ID'),
      }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, scene_id }) =>
      sceneVoiceWarnings(scopedClient(baseClient, project_id), scene_id, 'styleDeviations', 'check_style_deviations'),
    ),
  );

  server.registerTool(
    'get_dialogue',
    {
      description: 'Extract character dialogue lines as a voice reference',
      inputSchema: z.object({
        project_id: projectIdSchema,
        character_id: z.string().describe('Character entity ID'),
        limit: z.number().int().positive().optional().describe('Max recent lines (default 20)'),
        scene_id: z.string().optional().describe('Optional scene filter'),
        min_confidence: z.enum(['high', 'low']).optional().describe('Minimum attribution confidence'),
      }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id, character_id, limit, scene_id, min_confidence }) => {
      const client = scopedClient(baseClient, project_id);
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'speaker.dialogue.list')) {
        return unavailableModuleAction(actions, 'speaker', 'get_dialogue');
      }
      const result = await client.invoke('speaker.dialogue.list', {
        characterId: character_id,
        ...(limit === undefined ? {} : { limit }),
        ...(scene_id === undefined ? {} : { sceneId: scene_id }),
        ...(min_confidence === undefined ? {} : { minConfidence: min_confidence }),
      });
      if (!result.ok) return actionResult(result);
      const data = isRecord(result.data) ? result.data : {};
      if (!Array.isArray(data.lines)) return errorResult('INVALID_RESPONSE', 'Speaker dialogue result is invalid');
      return outputResult({ character_id, count: data.lines.length, lines: data.lines }, result.snapshot);
    }),
  );

  server.registerTool(
    'format_manuscript',
    {
      description: 'Propose source-compatible formatting for a saved scene manuscript',
      inputSchema: z.object({ project_id: projectIdSchema, scene_id: sceneIdSchema.describe('Saved scene ID') }),
      outputSchema: formattedManuscriptOutputSchema,
    },
    guarded(async ({ project_id, scene_id }) => {
      const client = scopedClient(baseClient, project_id);
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.formatManuscript')) {
        return unavailableModuleAction(actions, 'diagnostics', 'format_manuscript');
      }
      const result = await client.invoke('diagnostics.formatManuscript', {
        sceneId: scene_id,
        registerProposal: false,
      });
      if (!result.ok) return actionResult(result);
      if (
        !isRecord(result.data) ||
        result.data.actionId !== 'format-manuscript' ||
        typeof result.data.resultId !== 'string' ||
        !(result.data.proposalId === null || typeof result.data.proposalId === 'string') ||
        !(result.data.sourceProposal === null || isRecord(result.data.sourceProposal))
      ) {
        return errorResult('INVALID_RESPONSE', 'Formatter action did not return its source-compatible result identity');
      }
      const proposal = result.data.sourceProposal;
      const proposalId = result.data.proposalId;
      if (proposal !== null && (!isRecord(proposal) || typeof proposal.id !== 'string' || proposalId !== proposal.id)) {
        return errorResult('INVALID_RESPONSE', 'Formatter proposal identity does not match its source result');
      }
      if (proposal === null && proposalId !== null) {
        return errorResult('INVALID_RESPONSE', 'Formatter returned a proposal ID without a proposal');
      }
      return structuredRecord(
        {
          snapshot: result.snapshot,
          data: {
            action_id: 'format-manuscript',
            result_id: result.data.resultId,
            proposal_id: proposalId,
            proposal,
          },
        },
        proposalId === null ? undefined : [proposalId],
      );
    }),
  );
}
