import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { extractSceneContext, savedScene, sceneContext } from './context.js';
import {
  actionResult,
  errorResult,
  guarded,
  isRecord,
  OPERATION_ID_PATTERN,
  outputResult,
  requireSameSnapshot,
  structuredRecord,
  unavailableModuleAction,
} from './shared.js';

const sceneIdSchema = z.string().min(1).max(256);

async function sceneVoiceWarnings(client: McpActionClient, sceneId: string) {
  const { result, context } = await savedScene(client, sceneId);
  if (!context.manuscriptBody) return errorResult('NOT_FOUND', `Scene not found or has no manuscript body: ${sceneId}`);
  const actions = await client.listActions();
  if (!actions.some(action => action.id === 'speaker.voice.check')) {
    return unavailableModuleAction(actions, 'speaker', 'check_dialogue_voice', 'mcp:compute');
  }
  const voice = await client.invoke('speaker.voice.check', { sceneId });
  if (!voice.ok) return actionResult(voice);
  requireSameSnapshot(result.snapshot, voice.snapshot);
  const data = isRecord(voice.data) ? voice.data : {};
  const { warnings, styleDeviations, stylometricDeviations } = data;
  if (!Array.isArray(warnings) || !Array.isArray(styleDeviations) || !Array.isArray(stylometricDeviations))
    return errorResult('INVALID_RESPONSE', 'Speaker voice result is invalid');
  return outputResult(
    { consistency_warnings: warnings, style_deviations: styleDeviations, stylometric_deviations: stylometricDeviations },
    voice.snapshot,
  );
}

/** Drop charting series and timings that no reviewer needs; issues and summaries are kept. */
function compactAnalysis(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const { sentimentArc, clusterTrails: _trails, meta: _meta, analysis, ...rest } = value;
  return {
    ...rest,
    ...(isRecord(sentimentArc) ? { sentimentArc: { mean: sentimentArc.mean } } : {}),
    ...(analysis === undefined ? {} : { analysis: compactAnalysis(analysis) }),
  };
}

/** The transformed text repeats the manuscript; the warnings and the fixed flag are the result. */
function withoutLintBody(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const { body: _body, ...rest } = value;
  return rest;
}

const detailSchema = z.boolean().default(false).describe('Also return sentiment series, speaker cluster trails and timings');

/** Register saved-manuscript diagnostics and formatting tools. */
export function registerDiagnosticsTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'analyze_manuscript',
    {
      description: 'Text statistics and style warnings for one saved scene; use get_diagnostics to include speaker checks',
      inputSchema: z.strictObject({
        scene_id: z.string().describe('Saved scene ID'),
        detail: detailSchema,
      }),
    },
    guarded(async ({ scene_id, detail }) => {
      const client = baseClient;
      const { result, context } = await savedScene(client, scene_id);
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.analyze')) {
        return unavailableModuleAction(actions, 'diagnostics', 'analyze_manuscript', 'mcp:compute');
      }
      const analysis = await client.invoke('diagnostics.analyze', {
        text: context.manuscriptBody,
        sceneId: context.sceneId,
      });
      if (!analysis.ok) return actionResult(analysis);
      requireSameSnapshot(result.snapshot, analysis.snapshot);
      return outputResult(detail ? analysis.data : compactAnalysis(analysis.data), analysis.snapshot);
    }),
  );

  server.registerTool(
    'get_diagnostics',
    {
      description: 'Full diagnostics for one scene: analyze_manuscript plus speaker attribution and dialogue checks',
      inputSchema: z.strictObject({
        scene_id: z.string().describe('Saved scene ID'),
        text: z.string().optional().describe('Optional caller-supplied text; defaults to saved manuscript'),
        detail: detailSchema,
      }),
    },
    guarded(async ({ scene_id, text, detail }) => {
      const client = baseClient;
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.scene')) {
        return unavailableModuleAction(actions, 'diagnostics', 'get_diagnostics', 'mcp:compute');
      }
      const result = await client.invoke('diagnostics.scene', {
        sceneId: scene_id,
        ...(text === undefined ? {} : { text }),
      });
      return actionResult(result.ok && !detail ? { ...result, data: compactAnalysis(result.data) } : result);
    }),
  );

  server.registerTool(
    'lint_manuscript',
    {
      description: 'Analyze a saved manuscript; fixes are proposals for author review',
      inputSchema: z.strictObject({
        scene_id: z.string().optional().describe('Omit to lint every scene'),
        fix: z.boolean().optional().describe('Propose rule fixes for author review; never writes directly'),
        base_revision: z.string().optional().describe('Required with fix: manuscript revision from get_scene_context'),
        operation_id: z.string().optional().describe('Required with fix: stable idempotency key'),
      }),
    },
    guarded(async ({ scene_id, fix, base_revision, operation_id }) => {
      const client = baseClient;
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
            results.push({ scene_id: scene.id, ...withoutLintBody(lint.data) });
          }
        }
        return outputResult({ scene_count: listed.data.length, results }, listed.snapshot);
      }
      const { result, context } = await savedScene(client, scene_id);
      if (fix !== true) {
        const analysis = await client.invoke('diagnostics.lint', { text: context.manuscriptBody });
        if (!analysis.ok) return actionResult(analysis);
        requireSameSnapshot(result.snapshot, analysis.snapshot);
        return outputResult(withoutLintBody(analysis.data), analysis.snapshot);
      }
      if (!base_revision || !operation_id) {
        return errorResult('INVALID_INPUT', 'base_revision and operation_id are required when fix is true');
      }
      if (!OPERATION_ID_PATTERN.test(operation_id)) {
        return errorResult('INVALID_INPUT', 'operation_id must be a stable ID of up to 128 characters');
      }
      const request = { operationId: operation_id, requestRevision: base_revision };
      if (context.manuscriptRevision !== base_revision) {
        // A retry of an applied fix reads a newer manuscript, so its registered proposal is looked up first.
        if (context.manuscriptPath) {
          const replay = await client.invoke('diagnostics.proposeLintFix', {
            ...request,
            path: context.manuscriptPath,
            replayOnly: true,
          });
          if (!replay.ok) return actionResult(replay);
          const data = isRecord(replay.data) ? replay.data : {};
          if (replay.proposals?.length || (Array.isArray(data.proposalIds) && data.proposalIds.length)) return actionResult(replay);
        }
        return errorResult(
          'STALE_PRECONDITION',
          `Manuscript revision changed since it was read; current revision is ${context.manuscriptRevision}`,
        );
      }
      // Without the stored file revision the fix action could not detect a concurrent edit.
      if (!context.manuscriptPath || !context.manuscriptFileRevision) {
        return errorResult('STALE_CONTEXT', 'Saved manuscript path or file revision is unavailable');
      }
      const proposal = await client.invoke('diagnostics.proposeLintFix', {
        ...request,
        path: context.manuscriptPath,
        // The fix action compares the stored file revision, not the source revision checked above.
        baseRevision: context.manuscriptFileRevision,
      });
      if (!proposal.ok) return actionResult(proposal);
      requireSameSnapshot(result.snapshot, proposal.snapshot);
      return actionResult(proposal);
    }),
  );

  server.registerTool(
    'check_plot_semantics',
    {
      description: 'Check saved manuscript text against the scene goal and conflict',
      inputSchema: z.strictObject({ scene_id: z.string().describe('Scene ID') }),
    },
    guarded(async ({ scene_id }) => {
      const client = baseClient;
      const { result, context } = await savedScene(client, scene_id);
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.checkPlotSemantics')) {
        return unavailableModuleAction(actions, 'diagnostics', 'check_plot_semantics', 'mcp:compute');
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
      inputSchema: z.strictObject({}),
    },
    guarded(async () => {
      const client = baseClient;
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.checkConsistency')) {
        return unavailableModuleAction(actions, 'diagnostics', 'check_consistency', 'mcp:read');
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
      inputSchema: z.strictObject({}),
    },
    guarded(async () => {
      const client = baseClient;
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.checkContinuity')) {
        return unavailableModuleAction(actions, 'diagnostics', 'check_continuity', 'mcp:read');
      }
      const result = await client.invoke('diagnostics.checkContinuity', {});
      if (!result.ok) return actionResult(result);
      const data = isRecord(result.data) ? result.data : {};
      if (!Array.isArray(data.warnings)) return errorResult('INVALID_RESPONSE', 'Diagnostics continuity result is invalid');
      return outputResult(data.warnings, result.snapshot);
    }),
  );

  server.registerTool(
    'check_dialogue_voice',
    {
      description: 'Check scene dialogue against character voices: consistency, learned style profile and stylometric outliers',
      inputSchema: z.strictObject({ scene_id: z.string().describe('Saved scene ID') }),
    },
    guarded(async ({ scene_id }) => sceneVoiceWarnings(baseClient, scene_id)),
  );

  server.registerTool(
    'get_dialogue',
    {
      description: 'Extract character dialogue lines as a voice reference',
      inputSchema: z.strictObject({
        character_id: z.string().describe('Character entity ID'),
        limit: z.number().int().positive().optional().describe('Max recent lines (default 20)'),
        scene_id: z.string().optional().describe('Optional scene filter'),
        min_confidence: z.enum(['high', 'low']).optional().describe('Minimum attribution confidence'),
      }),
    },
    guarded(async ({ character_id, limit, scene_id, min_confidence }) => {
      const client = baseClient;
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'speaker.dialogue.list')) {
        return unavailableModuleAction(actions, 'speaker', 'get_dialogue', 'mcp:compute');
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
      inputSchema: z.strictObject({ scene_id: sceneIdSchema.describe('Saved scene ID') }),
    },
    guarded(async ({ scene_id }) => {
      const client = baseClient;
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'diagnostics.formatManuscript')) {
        return unavailableModuleAction(actions, 'diagnostics', 'format_manuscript', 'mcp:propose');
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
