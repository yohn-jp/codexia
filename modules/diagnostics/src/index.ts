import { createHash, randomUUID } from 'node:crypto';
import type { WorkerService } from '@codexia/contracts';
import {
  type ActionResult,
  assertProjectPath,
  type ChangeOperation,
  type ChangeProposal,
  isModulePreservationArchivePath,
  type JobRequest,
  MAX_JOB_INPUT_BYTES,
  type ModuleAction,
  type ModuleActionContext,
  type ModuleContext,
  type ModuleDefinition,
  type ModuleManifest,
  type SnapshotId,
  snapshotKey,
} from '@codexia/contracts';
import { displayText, splitManuscriptMarkdown } from '@codexia/contracts/manuscript';
import { fnv1aHash } from '@codexia/contracts/text-hash';
import type { MorphologyAnalysis, NlpTokenizerCapability } from '@codexia/module-nlp';
import {
  analyzeDisplayText,
  NLP_MODEL_ID,
  NLP_MODEL_VERSION,
  NLP_SYNONYM_DICTIONARY_PATH,
  NLP_TOKENIZER_CAPABILITY,
  parseSynonymGroups,
  readCanonicalSnapshotEntities,
} from '@codexia/module-nlp';
import {
  declaredInput,
  defineModuleAction,
  moduleActionInputError,
  parseRecord,
  withModuleCapability,
} from '@codexia/module-runtime/module-actions';
import YAML from 'yaml';
import { z } from 'zod/v4';
import {
  addSynonymDiagnosticIssues,
  DIAGNOSTICS_ENGINE_ID,
  DIAGNOSTICS_ENGINE_VERSION,
  DIAGNOSTICS_MODULE_VERSION,
  type DiagnosticsWorkerInput,
  type DiagnosticsWorkerOutput,
  type PlotSemanticWorkerInput,
  type StylometricDeviationWorkerInput,
  type VoiceDeviationWorkerInput,
  type VoiceWorkerInput,
} from './analysis.js';
import { loadLintRulesConfig, loadPlotLexiconConfig, loadToneLexiconConfig } from './config.js';
import { checkDeclaredVoiceConsistency } from './declaredVoice.js';
import { composeSceneDiagnostics } from './fullDiagnostics.js';
import { MAX_TEXT_LENGTH } from './limits.js';
import { formatManuscript } from './linter/manuscriptFormat.js';
import type { LintWarning } from './linter/types.js';
import { checkProjectConsistency, checkProjectContinuity } from './projectDiagnostics.js';
import { type CorpusNeighbor, suggestSynonyms } from './synonymSuggestions.js';
import { removeDialogueBrackets, type StyleAttribution } from './voiceStyle.js';

export * from './analysis.js';
export * from './config.js';
export * from './declaredVoice.js';
export type { SceneDiagnosticsResult } from './fullDiagnostics.js';
export * from './linter/types.js';
export * from './plot/types.js';
export * from './proseBalance/index.js';
export * from './stylometry/deviationDetector.js';
export * from './stylometry/metrics.js';
export * from './stylometry/profile.js';
export * from './stylometry/types.js';
export * from './textAnalysis.js';
export * from './tone/types.js';
export * from './voiceStyle.js';

const SEMANTIC_EMBEDDING_CAPABILITY = 'semantic.embedding';

const manifest: ModuleManifest = {
  id: 'diagnostics',
  version: DIAGNOSTICS_MODULE_VERSION,
  contractVersion: 1,
  dependencies: ['nlp'],
  provides: [],
  requires: [NLP_TOKENIZER_CAPABILITY],
  optionalRequires: [SEMANTIC_EMBEDDING_CAPABILITY],
  serverEntry: './dist/index.js',
  browserEntry: './dist/browser.js',
  workerEntry: './dist/worker.js',
  statePaths: ['meta/scriptorium/modules/diagnostics'],
  locality: 'local',
};

const MAX_DIALOGUE_TEXT_LENGTH = 5_000;
const MAX_DIALOGUES = 500;
const MAX_VOICE_CORPUS_CHARACTERS = 20_000;
const MAX_VOICE_ATTRIBUTIONS = 100;
const LINT_PATH_PREFIX = 'manuscript/';
const NATIVE_SCENE_BODY_PATH = /^documents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.md$/u;
const MAX_WORKER_TIME_MS = 120_000;

type RecordValue = Record<string, unknown>;
const inspectionScopeInput = declaredInput(
  z.object({ scope: z.string({ error: 'scope must be a string when provided' }).optional().describe('Path prefix to inspect') }),
);

const entityId = z.string().max(256);
const attributionSchema = z.object(
  {
    speakerEntityId: entityId.nullable(),
    confidence: z.enum(['high', 'low', 'none']),
    text: z.string().max(MAX_DIALOGUE_TEXT_LENGTH),
    sentenceIndex: z.int().min(1),
  },
  { error: 'each attribution must have a valid speaker, confidence, text, and sentenceIndex' },
);
const attributionsMessage = `attributions must contain at most ${MAX_VOICE_ATTRIBUTIONS} utterances`;
const attributionList = z.array(attributionSchema, { error: attributionsMessage }).max(MAX_VOICE_ATTRIBUTIONS, attributionsMessage);
const measuredAttributionList = attributionList.refine(
  list => list.reduce((sum, item) => sum + item.text.length, 0) <= MAX_VOICE_CORPUS_CHARACTERS,
  `attributions exceed ${MAX_VOICE_CORPUS_CHARACTERS} characters`,
);

const definitionsMessage = 'speakerDefinitions must map entity IDs to canonical voice definition objects';
const declaredVoiceInput = declaredInput(
  z.object({
    attributions: attributionList,
    speakerDefinitions: z
      .record(z.string().min(1).max(256), z.record(z.string(), z.unknown()), { error: definitionsMessage })
      .refine(value => Object.keys(value).length <= MAX_DIALOGUES, `speakerDefinitions must contain at most ${MAX_DIALOGUES} entries`),
    sceneMetadata: z.record(z.string(), z.unknown(), { error: 'sceneMetadata must be an object' }).optional(),
  }),
);

const textMessage = `text must be a string of at most ${MAX_TEXT_LENGTH} characters`;
const manuscriptText = z.string({ error: textMessage }).max(MAX_TEXT_LENGTH, textMessage);
const analyzeInput = declaredInput(
  z.object({
    text: manuscriptText,
    sceneId: z.string().max(256, 'sceneId must be a string of at most 256 characters').optional(),
    knownTerms: z
      .array(z.string().max(256), { error: 'knownTerms must be a string array' })
      .nullish()
      .transform(terms => [...new Set(terms ?? [])]),
    intendedTone: z.string({ error: 'intendedTone must be a string' }).max(128, 'intendedTone must be a string').optional(),
    goalConflictText: z.string({ error: 'goalConflictText must be a string' }).max(10_000, 'goalConflictText must be a string').optional(),
  }),
);
const lintInput = declaredInput(z.object({ text: manuscriptText }));

function isScenePath(path: string): boolean {
  try {
    assertProjectPath(path);
  } catch {
    return false;
  }
  return isSupportedManuscriptPath(path);
}
const fixInput = declaredInput(
  z.object({
    // The revision the caller asked about, when it differs from the stored file revision in baseRevision.
    requestRevision: z.string().max(256, 'requestRevision must be a revision string').optional(),
    // Answer a retry from its registered proposal without reading the current manuscript.
    replayOnly: z.boolean().optional(),
    path: z.string({ error: 'path must be a manuscript path' }).refine(isScenePath, 'path must point to a Markdown scene manuscript'),
    baseRevision: z
      .string({ error: 'baseRevision must be a revision string' })
      .max(256, 'baseRevision must be a revision string')
      .optional(),
    operationId: z
      .string({ error: 'operationId must be a stable operation identifier' })
      .regex(/^[A-Za-z0-9_-]{1,128}$/, 'operationId must be a stable operation identifier')
      .optional(),
  }),
);

const sceneIdMessage = 'sceneId must be a non-empty string of at most 256 characters';
const sceneId = z
  .string({ error: sceneIdMessage })
  .max(256, sceneIdMessage)
  .refine(value => value.trim() !== '', sceneIdMessage);
const formatManuscriptInput = declaredInput(
  z.object({
    sceneId,
    registerProposal: z
      .boolean({ error: 'registerProposal must be a boolean when provided' })
      .optional()
      .transform(value => value !== false),
  }),
);
const sceneTextInput = declaredInput(z.object({ sceneId, text: manuscriptText.optional() }));

const corpusMessage = 'dialoguesByCharacter must map IDs to bounded string arrays';
const voiceInput = declaredInput(
  z.object({
    dialoguesByCharacter: z
      .record(z.string().min(1).max(256), z.array(z.string().max(MAX_DIALOGUE_TEXT_LENGTH)), { error: corpusMessage })
      .superRefine((corpus, context) => {
        const texts = Object.values(corpus).flat();
        if (texts.length > MAX_DIALOGUES)
          context.addIssue({ code: 'custom', message: `dialogue corpus exceeds ${MAX_DIALOGUES} utterances` });
        else if (texts.reduce((sum, text) => sum + text.length, 0) > MAX_VOICE_CORPUS_CHARACTERS)
          context.addIssue({ code: 'custom', message: `dialogue corpus exceeds ${MAX_VOICE_CORPUS_CHARACTERS} characters` });
      }),
  }),
);

const rate = z.number().min(0);
const distribution = z
  .record(z.string(), rate)
  .refine(value => Object.keys(value).length <= 2_000, 'distributions must contain at most 2000 weights');
const count = z.int().min(0);
const fingerprintsMessage = `fingerprints must be an array of at most ${MAX_DIALOGUES} profiles`;
const voiceDeviationsInput = declaredInput(
  z.object({
    attributions: measuredAttributionList,
    fingerprints: z
      .array(
        z.object({
          entityId,
          dialogueCount: count,
          firstPersonDist: distribution,
          endingBigramDist: distribution,
          particleDist: distribution,
          exclamationRate: rate,
          questionRate: rate,
          avgDialogueLength: rate,
          dialogueLengthVariance: rate,
          politeRatio: rate,
          katakanaRate: rate,
        }),
        { error: fingerprintsMessage },
      )
      .max(MAX_DIALOGUES, fingerprintsMessage),
  }),
);

const stylometricMetrics = z.object({
  typeTokenRatio: rate,
  morphemeCount: rate,
  commaFrequency: rate,
  adjectiveRatio: rate,
  verbRatio: rate,
});
const profilesMessage = `profiles must be an array of at most ${MAX_DIALOGUES} records`;
const stylometricDeviationsInput = declaredInput(
  z.object({
    attributions: measuredAttributionList,
    profiles: z
      .array(z.object({ entityId: entityId.min(1), dialogueCount: count, mean: stylometricMetrics, stdDev: stylometricMetrics }), {
        error: profilesMessage,
      })
      .max(MAX_DIALOGUES, profilesMessage),
  }),
);

function makeRequest<T>(
  context: ModuleActionContext,
  task: string,
  input: T,
  model: string,
  modelVersion: string,
  moduleVersion: string,
): JobRequest<T> {
  return {
    id: randomUUID(),
    module: 'diagnostics',
    task,
    snapshot: context.reader.snapshot,
    model,
    modelVersion,
    moduleVersion,
    deadline: Date.now() + MAX_WORKER_TIME_MS,
    input,
  };
}

async function runDiagnosticsWorker<T>(
  moduleContext: ModuleContext,
  context: ModuleActionContext,
  task: string,
  input: unknown,
): Promise<T> {
  const encoded = JSON.stringify(input);
  if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > MAX_JOB_INPUT_BYTES)
    throw moduleActionInputError(`Diagnostics worker input exceeds ${MAX_JOB_INPUT_BYTES} UTF-8 bytes`);
  const worker: WorkerService = await moduleContext.createWorkerService();
  try {
    const request = makeRequest(context, task, input, DIAGNOSTICS_ENGINE_ID, DIAGNOSTICS_ENGINE_VERSION, DIAGNOSTICS_MODULE_VERSION);
    const result = await worker.request<T>(request, context.signal);
    if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
    return result.result.output;
  } finally {
    await worker.dispose();
  }
}

async function readYaml(context: ModuleActionContext, path: string): Promise<unknown> {
  const file = await context.reader.read(path);
  if (!file) return undefined;
  try {
    return YAML.parse(file.content);
  } catch (error) {
    throw new TypeError(`${path} contains invalid YAML: ${error instanceof Error ? error.message : 'parse error'}`);
  }
}

interface SnapshotAnalysisEntity {
  id: string;
  type: string;
  name?: string;
  aliases?: string[];
  data: RecordValue;
  kind: 'scene' | 'other';
  filePath: string;
  body?: string;
}

function storyManuscriptId(path: string, fallbackId: string): string {
  const nativeDocumentId = NATIVE_SCENE_BODY_PATH.exec(path)?.[1];
  return nativeDocumentId ? `doc-ms-${nativeDocumentId}` : fallbackId;
}

function isSupportedManuscriptPath(path: string): boolean {
  return (path.startsWith(LINT_PATH_PREFIX) && path.endsWith('.md')) || NATIVE_SCENE_BODY_PATH.test(path);
}

function isCanonicalSceneBodyDocument(path: string, file: { documentKind?: string }): boolean {
  if (NATIVE_SCENE_BODY_PATH.test(path)) return file.documentKind === 'scene';
  return file.documentKind === undefined || file.documentKind === 'scene';
}

/**
 * Read only the canonical source entity documents needed by analyzeManuscript.
 * This mirrors the source Core loader's YAML/frontmatter extraction while
 * keeping the analysis tied to this action's immutable SnapshotReader.
 */
async function readSnapshotAnalysisEntities(context: ModuleActionContext): Promise<SnapshotAnalysisEntity[]> {
  const entities = await readCanonicalSnapshotEntities(context.reader, context.signal);
  return entities.map(entity => ({
    id: entity.id,
    type: entity.type,
    ...(entity.name ? { name: entity.name } : {}),
    ...(entity.aliases ? { aliases: entity.aliases } : {}),
    data: entity.raw,
    kind: entity.type === 'scene' ? 'scene' : 'other',
    filePath: entity.filePath,
    ...(entity.body !== undefined ? { body: entity.body } : {}),
  }));
}

interface SemanticEmbeddingIdentity {
  snapshot: SnapshotId;
  model: string;
  modelVersion: string;
  dimensions: number;
}
interface SemanticEmbeddingCapability {
  readonly model: { readonly id: string; readonly version: string; readonly dimensions: number };
  status(snapshot: SnapshotId, signal: AbortSignal): Promise<SemanticEmbeddingIdentity & { indexAvailable: boolean }>;
  nearest(
    query: string,
    snapshot: SnapshotId,
    options: { limit?: number; excludeSceneIds?: readonly string[] },
    signal: AbortSignal,
  ): Promise<SemanticEmbeddingIdentity & { hits: CorpusNeighbor[] }>;
}

async function createCorpusNeighborLookup(
  moduleContext: ModuleContext,
  context: ModuleActionContext,
  excludeSceneIds: ReadonlySet<string>,
): Promise<{
  neighbors?: (query: string) => Promise<CorpusNeighbor[]>;
  identity?: { model: string; modelVersion: string; dimensions: number };
  release?: () => Promise<void>;
}> {
  if (context.signal.aborted) throw Object.assign(new Error('Corpus synonym mining was cancelled'), { code: 'job_cancelled' });
  let lease: { value: SemanticEmbeddingCapability; release(): Promise<void> };
  try {
    lease = await moduleContext.acquireCapability<SemanticEmbeddingCapability>(SEMANTIC_EMBEDDING_CAPABILITY);
  } catch (error) {
    if ((error as { code?: string })?.code === 'optional_capability_unavailable') return {};
    throw error;
  }
  try {
    // Analysis stays interactive: it never downloads the model or embeds the project. Corpus mining uses
    // only an index the author already built for this snapshot (semantic.index.rebuild).
    const indexed = await lease.value.status(context.reader.snapshot, context.signal);
    if (!indexed.indexAvailable) {
      await lease.release();
      return {};
    }
    if (
      indexed.model !== lease.value.model.id ||
      indexed.modelVersion !== lease.value.model.version ||
      indexed.dimensions !== lease.value.model.dimensions
    ) {
      throw Object.assign(new Error('Semantic index model identity differs from its capability'), { code: 'model_identity_mismatch' });
    }
    if (!indexed.snapshot || snapshotKey(indexed.snapshot) !== snapshotKey(context.reader.snapshot))
      throw Object.assign(new Error('Semantic index returned a different source snapshot'), { code: 'snapshot_mismatch' });
    const identity = { model: indexed.model, modelVersion: indexed.modelVersion, dimensions: indexed.dimensions };
    return {
      identity,
      neighbors: async query => {
        if (context.signal.aborted) throw Object.assign(new Error('Corpus synonym mining was cancelled'), { code: 'job_cancelled' });
        try {
          const result = await lease.value.nearest(
            query,
            context.reader.snapshot,
            { limit: 24, excludeSceneIds: [...excludeSceneIds] },
            context.signal,
          );
          if (!result.snapshot || snapshotKey(result.snapshot) !== snapshotKey(context.reader.snapshot))
            throw Object.assign(new Error('Semantic lookup returned a different source snapshot'), { code: 'snapshot_mismatch' });
          if (
            result.model !== identity.model ||
            result.modelVersion !== identity.modelVersion ||
            result.dimensions !== identity.dimensions
          ) {
            throw Object.assign(new Error('Semantic lookup model identity differs from its index'), { code: 'model_identity_mismatch' });
          }
          return result.hits;
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (context.signal.aborted || (code !== 'semantic_index_missing' && code !== 'semantic_model_unavailable')) throw error;
          // Corpus mining is optional when the installed model/index is unavailable.
          return [];
        }
      },
      release: () => lease.release(),
    };
  } catch (error) {
    await lease.release();
    throw error;
  }
}

function extractGoalConflictText(data: RecordValue): string | undefined {
  const parts: string[] = [];
  if (typeof data.goal === 'string' && data.goal.length > 0) parts.push(data.goal);
  if (typeof data.conflict === 'string' && data.conflict.length > 0) parts.push(data.conflict);
  return parts.length ? parts.join('。') : undefined;
}

function canonicalRevisionValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalRevisionValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalRevisionValue(item)]),
    );
  }
  return value;
}

/** Matches Story's sourceEntityRevision for a manuscript loaded from this pinned snapshot. */
function sourceManuscriptRevision(raw: RecordValue, body: string): string {
  const canonical = canonicalRevisionValue({ raw, body });
  return `"sha256-${createHash('sha256').update(JSON.stringify(canonical)).digest('hex')}"`;
}

interface SourceNarrativeChangeSet {
  schemaVersion: 1;
  id: string;
  projectId: string;
  goal: string;
  status: 'proposed';
  assessment: { confidence: 1; risk: 'low' };
  operations: Array<{
    id: string;
    kind: 'manuscript.replace-range';
    target: { manuscriptId: string; sceneId: string };
    precondition: { kind: 'revision'; value: string };
    range: { start: number; end: number };
    replacement: string;
    evidenceIds: string[];
    assessment: { confidence: 1; risk: 'low' };
  }>;
  evidence: Array<{
    id: string;
    sourceKind: 'manuscript';
    sourceId: string;
    revision: string;
    range: { start: number; end: number };
  }>;
  diagnostics: { before: null; after: null };
}

function sourceFormatterProposal(input: {
  projectId: string;
  sceneId: string;
  manuscriptId: string;
  manuscriptRevision: string;
  text: string;
  formattedText: string;
}): { resultId: string; proposalId: string | null; proposal: SourceNarrativeChangeSet | null } {
  const resultId = `na-${createHash('sha256')
    .update(
      JSON.stringify({
        action: 'format-manuscript',
        projectId: input.projectId,
        sceneId: input.sceneId,
        manuscriptId: input.manuscriptId,
        manuscriptRevision: input.manuscriptRevision,
        manuscriptContentHash: fnv1aHash(input.text),
        text: input.text,
      }),
    )
    .digest('hex')}`;
  if (input.formattedText === input.text) return { resultId, proposalId: null, proposal: null };
  const proposalId = `cs-${resultId.slice(3)}`;
  const assessment = { confidence: 1, risk: 'low' } as const;
  const evidenceId = `${proposalId}-source`;
  const range = { start: 0, end: input.text.length };
  return {
    resultId,
    proposalId,
    proposal: {
      schemaVersion: 1,
      id: proposalId,
      projectId: input.projectId,
      goal: 'Format manuscript',
      status: 'proposed',
      assessment,
      operations: [
        {
          id: `${proposalId}-replace`,
          kind: 'manuscript.replace-range',
          target: { manuscriptId: input.manuscriptId, sceneId: input.sceneId },
          precondition: { kind: 'revision', value: input.manuscriptRevision },
          range,
          replacement: input.formattedText,
          evidenceIds: [evidenceId],
          assessment,
        },
      ],
      evidence: [
        {
          id: evidenceId,
          sourceKind: 'manuscript',
          sourceId: input.manuscriptId,
          revision: input.manuscriptRevision,
          range,
        },
      ],
      diagnostics: { before: null, after: null },
    },
  };
}

function operation(context: ModuleActionContext, path: string, revision: string, content: string, operationId: string): ChangeOperation {
  return {
    id: operationId,
    generation: 0,
    projectId: context.reader.snapshot.projectId,
    baseProjectVersion: context.reader.snapshot.projectVersion,
    effect: 'manuscript',
    reads: [{ path, revision }],
    writes: [{ path, revision, content }],
    message: 'Apply reviewed manuscript lint fixes',
  };
}

async function analyzeAction(value: unknown, context: ModuleActionContext, moduleContext: ModuleContext): Promise<ActionResult> {
  const input = value as ReturnType<typeof analyzeInput.parse>;
  return withModuleCapability(moduleContext, NLP_TOKENIZER_CAPABILITY, context.signal, async (tokenizer: NlpTokenizerCapability) => {
    const entities = await readSnapshotAnalysisEntities(context);
    const morphology: MorphologyAnalysis = await analyzeDisplayText(tokenizer, input.text, context.reader.snapshot, context.signal);
    const scene = input.sceneId ? entities.find(entity => entity.id === input.sceneId && entity.kind === 'scene') : undefined;
    const intendedTone =
      input.intendedTone ??
      (typeof scene?.data.intended_tone === 'string' && scene.data.intended_tone.length > 0 ? scene.data.intended_tone : undefined);
    const goalConflictText = input.goalConflictText ?? (scene ? extractGoalConflictText(scene.data) : undefined);
    const goalMorphology = goalConflictText
      ? await tokenizer.analyze(goalConflictText, context.reader.snapshot, context.signal)
      : undefined;
    const [lintConfig, toneLexicon, plotLexicon, synonymData] = await Promise.all([
      loadLintRulesConfig(context.reader),
      loadToneLexiconConfig(context.reader),
      loadPlotLexiconConfig(context.reader),
      readYaml(context, NLP_SYNONYM_DICTIONARY_PATH),
    ]);
    const workerInput: DiagnosticsWorkerInput = {
      text: input.text,
      knownTerms: [
        ...new Set([
          ...entities
            .flatMap(entity => [entity.name, ...(entity.aliases ?? [])])
            .filter((term): term is string => typeof term === 'string' && term.length > 0),
          ...input.knownTerms,
        ]),
      ],
      morphology,
      lintConfig,
      toneLexicon,
      plotLexicon,
      ...(intendedTone ? { intendedTone } : {}),
      ...(goalConflictText ? { goalConflictText } : {}),
      ...(goalMorphology ? { goalMorphology } : {}),
    };
    const data: DiagnosticsWorkerOutput = await runDiagnosticsWorker(moduleContext, context, 'diagnostics.analyze', workerInput);
    const corpus =
      data.analysis.habitualPhraseWarnings.length > 0
        ? await createCorpusNeighborLookup(moduleContext, context, new Set(input.sceneId ? [input.sceneId] : []))
        : {};
    try {
      const synonyms = await suggestSynonyms(input.text, data.analysis.rhythmWarnings, data.analysis.habitualPhraseWarnings, {
        snapshot: context.reader.snapshot,
        signal: context.signal,
        tokenizer,
        toneLexicon,
        synonymsConfig: {
          groups:
            synonymData === undefined
              ? []
              : parseSynonymGroups(
                  parseRecord(synonymData, NLP_SYNONYM_DICTIONARY_PATH),
                  `${NLP_SYNONYM_DICTIONARY_PATH}.groups must be an array`,
                ),
        },
        ...(corpus.neighbors ? { corpusNeighbors: corpus.neighbors } : {}),
        ...(input.sceneId ? { excludeSceneIds: new Set([input.sceneId]) } : {}),
      });
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: {
          ...data,
          synonymSuggestions: synonyms,
          issues: addSynonymDiagnosticIssues(data.issues, synonyms),
          model: NLP_MODEL_ID,
          modelVersion: NLP_MODEL_VERSION,
          ...(corpus.identity ? { semanticEmbedding: corpus.identity } : {}),
          diagnosticsEngine: DIAGNOSTICS_ENGINE_ID,
          diagnosticsEngineVersion: DIAGNOSTICS_ENGINE_VERSION,
        },
      };
    } finally {
      await corpus.release?.();
    }
  });
}

async function checkPlotSemanticsAction(value: unknown, context: ModuleActionContext, moduleContext: ModuleContext): Promise<ActionResult> {
  const input = value as ReturnType<typeof sceneTextInput.parse>;
  const entities = await readSnapshotAnalysisEntities(context);
  const scene = entities.find(entity => entity.id === input.sceneId && entity.kind === 'scene');
  if (!scene) throw Object.assign(new Error(`Scene not found: ${input.sceneId}`), { code: 'not_found' });
  const goalConflictText = extractGoalConflictText(scene.data);
  if (!goalConflictText)
    return {
      ok: true,
      snapshot: context.reader.snapshot,
      data: {
        warnings: [],
        model: NLP_MODEL_ID,
        modelVersion: NLP_MODEL_VERSION,
        diagnosticsEngine: DIAGNOSTICS_ENGINE_ID,
        diagnosticsEngineVersion: DIAGNOSTICS_ENGINE_VERSION,
      },
    };

  let text = input.text;
  if (text === undefined) {
    const manuscriptPath = scene.data.manuscript;
    if (typeof manuscriptPath !== 'string')
      throw Object.assign(new Error(`Scene has no manuscript body: ${input.sceneId}`), { code: 'not_found' });
    assertProjectPath(manuscriptPath);
    if (!isSupportedManuscriptPath(manuscriptPath))
      throw Object.assign(new Error('Scene manuscript path is invalid'), { code: 'invalid_path' });
    const file = await context.reader.read(manuscriptPath);
    if (!file) throw Object.assign(new Error(`Scene manuscript not found: ${input.sceneId}`), { code: 'not_found' });
    if (!isCanonicalSceneBodyDocument(manuscriptPath, file))
      throw Object.assign(new Error('Scene manuscript path does not identify a canonical scene body'), { code: 'invalid_path' });
    text = splitManuscriptMarkdown(file.content).body;
  }
  const bodyText: string = text;
  return withModuleCapability(moduleContext, NLP_TOKENIZER_CAPABILITY, context.signal, async (tokenizer: NlpTokenizerCapability) => {
    const [goal, body, plotLexicon] = await Promise.all([
      tokenizer.analyze(goalConflictText, context.reader.snapshot, context.signal),
      tokenizer.analyze(displayText(bodyText).text, context.reader.snapshot, context.signal),
      loadPlotLexiconConfig(context.reader),
    ]);
    const workerInput: PlotSemanticWorkerInput = { goalTokens: goal.tokens, bodyTokens: body.tokens, plotLexicon };
    const result = await runDiagnosticsWorker<{ warnings: DiagnosticsWorkerOutput['plotSemanticWarnings'] }>(
      moduleContext,
      context,
      'diagnostics.checkPlotSemantics',
      workerInput,
    );
    return {
      ok: true,
      snapshot: context.reader.snapshot,
      data: {
        ...result,
        model: NLP_MODEL_ID,
        modelVersion: NLP_MODEL_VERSION,
        diagnosticsEngine: DIAGNOSTICS_ENGINE_ID,
        diagnosticsEngineVersion: DIAGNOSTICS_ENGINE_VERSION,
      },
    };
  });
}

function makeActions(moduleContext: ModuleContext): ModuleAction[] {
  return [
    defineModuleAction('diagnostics.checkConsistency', 'read', inspectionScopeInput, async (value, context) => {
      const { scope } = value as ReturnType<typeof inspectionScopeInput.parse>;
      const issues = await checkProjectConsistency(context.reader, context.signal, scope);
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: { ok: issues.every(issue => issue.severity !== 'error'), scope: scope?.trim() || null, issues },
      };
    }),
    defineModuleAction('diagnostics.checkContinuity', 'read', inspectionScopeInput, async (value, context) => {
      const { scope } = value as ReturnType<typeof inspectionScopeInput.parse>;
      const warnings = await checkProjectContinuity(context.reader, context.signal, scope);
      return { ok: true, snapshot: context.reader.snapshot, data: { scope: scope?.trim() || null, warnings } };
    }),
    defineModuleAction('diagnostics.voiceConsistency', 'read', declaredVoiceInput, async (value, context) => {
      if (context.signal.aborted) throw Object.assign(new Error('Voice consistency check was cancelled'), { code: 'job_cancelled' });
      const input = value as ReturnType<typeof declaredVoiceInput.parse>;
      const warnings = checkDeclaredVoiceConsistency(input.attributions, input.speakerDefinitions, input.sceneMetadata);
      return { ok: true, snapshot: context.reader.snapshot, data: { warnings } };
    }),
    defineModuleAction('diagnostics.analyze', 'compute', analyzeInput, (value, context) => analyzeAction(value, context, moduleContext)),
    defineModuleAction('diagnostics.scene', 'compute', sceneTextInput, async (value, context) => {
      const result = await composeSceneDiagnostics(value as ReturnType<typeof sceneTextInput.parse>, context);
      return { ok: true, snapshot: context.reader.snapshot, data: result };
    }),
    defineModuleAction('diagnostics.checkPlotSemantics', 'compute', sceneTextInput, (value, context) =>
      checkPlotSemanticsAction(value, context, moduleContext),
    ),
    defineModuleAction('diagnostics.lint', 'compute', lintInput, async (value, context) => {
      const { text } = value as ReturnType<typeof lintInput.parse>;
      const config = await loadLintRulesConfig(context.reader);
      const { warnings, transformed } = await runDiagnosticsWorker<{ warnings: LintWarning[]; transformed: string }>(
        moduleContext,
        context,
        'diagnostics.lint',
        { text, rules: config.rules },
      );
      return { ok: true, snapshot: context.reader.snapshot, data: { warnings, fixed: transformed !== text, body: transformed } };
    }),
    defineModuleAction('diagnostics.proposeLintFix', 'propose', fixInput, async (value, context) => {
      const { path, baseRevision, requestRevision, replayOnly, operationId } = value as ReturnType<typeof fixInput.parse>;
      // A retry with the same operation ID and request returns the proposal it already registered.
      const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const retry = operationId
        ? {
            id: digest([context.reader.snapshot.projectId, 'diagnostics.proposeLintFix', operationId]),
            request: digest([path, requestRevision ?? baseRevision ?? null]),
          }
        : undefined;
      const existing = retry ? await context.findProposal?.(`diagnostics-lint-fix-${retry.id}`) : undefined;
      if (existing) {
        if (!existing.evidence?.some(item => (item.details as { request?: unknown } | null)?.request === retry?.request))
          throw Object.assign(new Error('The operation ID was already used for a different request'), {
            code: 'proposal_identity_conflict',
          });
        return {
          ok: true,
          snapshot: context.reader.snapshot,
          data: { path, fixed: true, replayed: true, operationId, proposal: existing },
          proposals: [existing],
        };
      }
      if (replayOnly) return { ok: true, snapshot: context.reader.snapshot, data: { path, replayed: false } };
      const file = await context.reader.read(path);
      if (!file) throw Object.assign(new Error(`Manuscript not found: ${path}`), { code: 'not_found' });
      if (file.documentKind !== 'scene') {
        throw Object.assign(new Error('Only canonical scene manuscript bodies can receive lint-fix proposals'), { code: 'invalid_path' });
      }
      if (baseRevision !== undefined && baseRevision !== file.revision)
        throw Object.assign(new Error('Manuscript revision changed; reload before formatting'), { code: 'revision_conflict' });
      if (context.signal.aborted) throw Object.assign(new Error('Snapshot entity read was cancelled'), { code: 'job_cancelled' });
      const linkedScene = context.reader.nativeStoryDocuments?.some(document => {
        const { type, manuscript } = document.metadata;
        return (
          document.kind === 'scene' &&
          manuscript === path &&
          (typeof type !== 'string' || type === 'scene') &&
          !isModulePreservationArchivePath(document.metadataPath)
        );
      });
      if (!linkedScene) {
        throw Object.assign(new Error('Lint-fix path is not the manuscript body of a canonical scene'), { code: 'invalid_path' });
      }
      if (file.content.length > MAX_TEXT_LENGTH + 100_000) throw moduleActionInputError('Manuscript exceeds the lint size limit');
      const config = await loadLintRulesConfig(context.reader);
      const { prefix, body } = splitManuscriptMarkdown(file.content);
      const { warnings, transformed } = await runDiagnosticsWorker<{ warnings: LintWarning[]; transformed: string }>(
        moduleContext,
        context,
        'diagnostics.lint',
        { text: body, rules: config.rules },
      );
      if (transformed === body) return { ok: true, snapshot: context.reader.snapshot, data: { path, warnings, fixed: false, body } };
      const updated = prefix + transformed;
      const proposedOperationId = operationId ?? randomUUID();
      const proposal = await context.propose(
        [operation(context, path, file.revision, updated, proposedOperationId)],
        [
          {
            id: retry ? `lint-fix-${retry.id}` : randomUUID(),
            snapshot: context.reader.snapshot,
            module: 'diagnostics',
            kind: 'lint_fix',
            paths: [{ path, revision: file.revision }],
            details: {
              warningCount: warnings.length,
              analyzerVersion: DIAGNOSTICS_MODULE_VERSION,
              ...(retry ? { request: retry.request } : {}),
            },
          },
        ],
        retry && `diagnostics-lint-fix-${retry.id}`,
      );
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: { path, warnings, fixed: true, body: transformed, operationId: proposedOperationId, baseRevision: file.revision, proposal },
      };
    }),
    defineModuleAction('diagnostics.formatManuscript', 'propose', formatManuscriptInput, async (value, context) => {
      const { sceneId, registerProposal } = value as ReturnType<typeof formatManuscriptInput.parse>;
      if (context.signal.aborted) throw Object.assign(new Error('Manuscript formatting was cancelled'), { code: 'job_cancelled' });
      const entities = await readSnapshotAnalysisEntities(context);
      const scene = entities.find(entity => entity.id === sceneId && entity.kind === 'scene');
      if (!scene) throw Object.assign(new Error(`Scene not found: ${sceneId}`), { code: 'not_found' });
      const path = scene.data.manuscript;
      if (typeof path !== 'string') throw Object.assign(new Error(`Scene has no manuscript: ${sceneId}`), { code: 'not_found' });
      assertProjectPath(path);
      if (!isSupportedManuscriptPath(path)) throw Object.assign(new Error('Scene manuscript path is invalid'), { code: 'invalid_path' });
      const file = await context.reader.read(path);
      if (!file) throw Object.assign(new Error(`Scene manuscript not found: ${sceneId}`), { code: 'not_found' });
      const nativeSceneBody = NATIVE_SCENE_BODY_PATH.test(path);
      if (!isCanonicalSceneBodyDocument(path, file)) {
        throw Object.assign(new Error('Scene manuscript path does not identify a canonical scene body'), { code: 'invalid_path' });
      }
      const manuscript = entities.find(
        entity =>
          entity.filePath === path &&
          (entity.type === 'manuscript' || (nativeSceneBody && entity.type === 'scene')) &&
          typeof entity.body === 'string',
      );
      if (!manuscript) throw Object.assign(new Error(`Scene manuscript not found: ${sceneId}`), { code: 'not_found' });
      if (file.content.length > MAX_TEXT_LENGTH + 100_000)
        throw Object.assign(new Error('Manuscript exceeds the formatting size limit'), { code: 'too_large' });

      const { prefix, body } = splitManuscriptMarkdown(file.content);
      const sourceText = manuscript.body ?? body;
      if (sourceText.length > 100_000)
        throw Object.assign(new Error('Manuscript exceeds the formatting input limit'), { code: 'too_large' });
      const formattedText = formatManuscript(sourceText);
      if (formattedText.length > 100_000)
        throw Object.assign(new Error('Formatted manuscript exceeds the output limit'), { code: 'too_large' });
      const source = sourceFormatterProposal({
        projectId: context.projectId,
        sceneId,
        manuscriptId: storyManuscriptId(path, manuscript.id),
        manuscriptRevision: sourceManuscriptRevision(manuscript.data, sourceText),
        text: sourceText,
        formattedText,
      });
      const updated = prefix + formattedText;
      let proposal: ChangeProposal | null = null;
      if (source.proposal && registerProposal) {
        const coreProposal = await context.propose(
          [operation(context, path, file.revision, updated, source.proposal.operations[0].id)],
          [
            {
              id: `${source.proposal.id}-source`,
              snapshot: context.reader.snapshot,
              module: 'diagnostics',
              kind: 'format_manuscript',
              paths: [{ path, revision: file.revision }],
              details: { sceneId, manuscriptId: manuscript.id, resultId: source.resultId },
            },
          ],
          source.proposal.id,
          context.signal,
        );
        if (coreProposal.id !== source.proposal.id)
          throw Object.assign(new Error('Core returned a different proposal identity for the formatter result'), {
            code: 'proposal_identity_mismatch',
          });
        proposal = coreProposal;
      }
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: {
          actionId: 'format-manuscript',
          resultId: source.resultId,
          proposalId: source.proposalId,
          formattedText,
          proposal,
          sourceProposal: source.proposal,
        },
      } as ActionResult;
    }),
    defineModuleAction('diagnostics.voiceProfiles', 'compute', voiceInput, async (value, context) => {
      const { dialoguesByCharacter } = value as ReturnType<typeof voiceInput.parse>;
      return withModuleCapability(moduleContext, NLP_TOKENIZER_CAPABILITY, context.signal, async (tokenizer: NlpTokenizerCapability) => {
        const tokenized: VoiceWorkerInput['dialoguesByCharacter'] = {};
        for (const [entityId, dialogues] of Object.entries(dialoguesByCharacter)) {
          tokenized[entityId] = [];
          for (const text of dialogues) {
            const morphology = await tokenizer.analyze(removeDialogueBrackets(text), context.reader.snapshot, context.signal);
            tokenized[entityId].push({ text, tokens: morphology.tokens });
          }
        }
        const result = await runDiagnosticsWorker<ReturnType<typeof import('./analysis.js').analyzeVoiceProfiles>>(
          moduleContext,
          context,
          'diagnostics.voiceProfiles',
          { dialoguesByCharacter: tokenized },
        );
        return {
          ok: true,
          snapshot: context.reader.snapshot,
          data: {
            ...result,
            model: NLP_MODEL_ID,
            modelVersion: NLP_MODEL_VERSION,
            diagnosticsEngine: DIAGNOSTICS_ENGINE_ID,
            diagnosticsEngineVersion: DIAGNOSTICS_ENGINE_VERSION,
          },
        };
      });
    }),
    defineModuleAction('diagnostics.voiceDeviations', 'compute', voiceDeviationsInput, async (value, context) => {
      const input = value as ReturnType<typeof voiceDeviationsInput.parse>;
      return withModuleCapability(moduleContext, NLP_TOKENIZER_CAPABILITY, context.signal, async (tokenizer: NlpTokenizerCapability) => {
        const attributions: StyleAttribution[] = [];
        for (const attribution of input.attributions) {
          const morphology = await tokenizer.analyze(removeDialogueBrackets(attribution.text), context.reader.snapshot, context.signal);
          attributions.push({ ...attribution, tokens: morphology.tokens });
        }
        const workerInput: VoiceDeviationWorkerInput = { attributions, fingerprints: input.fingerprints };
        const result = await runDiagnosticsWorker<ReturnType<typeof import('./analysis.js').analyzeVoiceDeviations>>(
          moduleContext,
          context,
          'diagnostics.voiceDeviations',
          workerInput,
        );
        return {
          ok: true,
          snapshot: context.reader.snapshot,
          data: {
            ...result,
            model: NLP_MODEL_ID,
            modelVersion: NLP_MODEL_VERSION,
            diagnosticsEngine: DIAGNOSTICS_ENGINE_ID,
            diagnosticsEngineVersion: DIAGNOSTICS_ENGINE_VERSION,
          },
        };
      });
    }),
    defineModuleAction('diagnostics.stylometricDeviations', 'compute', stylometricDeviationsInput, async (value, context) => {
      const input = value as ReturnType<typeof stylometricDeviationsInput.parse>;
      return withModuleCapability(moduleContext, NLP_TOKENIZER_CAPABILITY, context.signal, async (tokenizer: NlpTokenizerCapability) => {
        const attributions: StyleAttribution[] = [];
        for (const attribution of input.attributions) {
          const morphology = await tokenizer.analyze(removeDialogueBrackets(attribution.text), context.reader.snapshot, context.signal);
          attributions.push({ ...attribution, tokens: morphology.tokens });
        }
        const workerInput: StylometricDeviationWorkerInput = { attributions, profiles: input.profiles };
        const result = await runDiagnosticsWorker<ReturnType<typeof import('./analysis.js').analyzeStylometricDeviations>>(
          moduleContext,
          context,
          'diagnostics.stylometricDeviations',
          workerInput,
        );
        return {
          ok: true,
          snapshot: context.reader.snapshot,
          data: {
            ...result,
            model: NLP_MODEL_ID,
            modelVersion: NLP_MODEL_VERSION,
            diagnosticsEngine: DIAGNOSTICS_ENGINE_ID,
            diagnosticsEngineVersion: DIAGNOSTICS_ENGINE_VERSION,
          },
        };
      });
    }),
  ];
}

export async function createModule(moduleContext: ModuleContext): Promise<ModuleDefinition> {
  return {
    manifest,
    actions: makeActions(moduleContext),
    ui: [
      {
        id: 'diagnostics.consistency',
        module: 'diagnostics',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '設定整合性',
        category: 'story',
        summary: '作品の設定と参照の食い違いを調べる',
        action: 'diagnostics.checkConsistency',
      },
      {
        id: 'diagnostics.continuity',
        module: 'diagnostics',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '連続性チェック',
        category: 'story',
        summary: '時間・移動などの前後関係を調べる',
        action: 'diagnostics.checkContinuity',
      },
      {
        id: 'diagnostics.analysis',
        module: 'diagnostics',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '文章診断',
        category: 'proofreading',
        summary: '文末のリズムや言い回しを診断する',
        action: 'diagnostics.analyze',
      },
      {
        id: 'diagnostics.scene',
        module: 'diagnostics',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: 'シーン統合診断',
        category: 'proofreading',
        summary: '開いている場面を話者と文体を含めて診断する',
        action: 'diagnostics.scene',
      },
      {
        id: 'diagnostics.lint',
        module: 'diagnostics',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '組版チェック',
        category: 'proofreading',
        summary: '組版の決まりに合っているか確認する',
        action: 'diagnostics.lint',
      },
      {
        id: 'diagnostics.voice',
        module: 'diagnostics',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '文体プロファイル',
        category: 'speaker',
        summary: '話者ごとの文体の特徴を比べる',
        action: 'diagnostics.voiceProfiles',
      },
    ],
    async dispose() {},
  };
}
