import { randomUUID } from 'node:crypto';
import type { ActionResult, ModuleAction, ModuleActionContext, ModuleContext, ProposalEvidence, SnapshotId } from '@codexia/contracts';
import { assertProjectPath, codePointLength, registerChangeSet } from '@codexia/contracts';
import { splitManuscriptMarkdown } from '@codexia/contracts/manuscript';
import {
  buildEmbeddablePassages,
  type CandidateTerm,
  isAdjective,
  isAdverb,
  isVerb,
  NLP_TOKENIZER_CAPABILITY,
  type NlpTokenizerCapability,
  readCanonicalSnapshotEntities,
  splitIntoSentenceOffsets,
} from '@codexia/module-nlp';
import { declaredInput, defineModuleAction, parseRecord, withModuleCapability } from '@codexia/module-runtime/module-actions';
import type { StoryEntity } from '@codexia/module-story';
import { readStorySnapshot } from '@codexia/module-story';
import { z } from 'zod/v4';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL_ID,
  EMBEDDING_MODEL_VERSION,
  RERANKER_MODEL_ID,
  RERANKER_MODEL_VERSION,
  SEMANTIC_EMBEDDING_CAPABILITY,
  type SemanticEmbeddingCapability,
  type SemanticPassageHit,
} from './contracts.js';
import {
  CONTRADICTION_MID_BAND_MAX,
  CONTRADICTION_MID_BAND_MIN,
  type ContradictionCandidate,
  type ContradictionEvidence,
  collectMentionGroups,
  detectSourceRuleContradictions,
  embeddingContradictionsToCandidates,
  mergeContradictionCandidates,
  ruleContradictionsToCandidates,
} from './contradictions.js';
import { MAX_QUERY_LENGTH } from './limits.js';
import { type LexicalHit, type SemanticSearchHit, type SemanticSearchMode, scoreBreakdown, searchSnapshotLexically } from './search.js';
import { clusterSimilarTerms } from './termClustering.js';

const STATE_ROOT = 'meta/scriptorium/modules/semantic';
const SETTINGS_PATH = `${STATE_ROOT}/settings.json`;
const DISMISSALS_PATH = `${STATE_ROOT}/contradiction-dismissals.jsonl`;
const MAX_CANDIDATES = 2000;
const MAX_TERM_LENGTH = 256;
const DEFAULT_RERANKER_ENABLED = process.env.CODEXIA_RERANK === '1';

interface SemanticSettings {
  schemaVersion: 1;
  rerankerEnabled: boolean;
}
interface TaskState {
  projectId: string;
  taskId: string;
  phase: string;
  completed: number;
  total: number;
  controller: AbortController;
}

function codeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}
const emptyInput = declaredInput(z.looseObject({}));
const taskIdMessage = 'taskId must be 1 to 128 letters, numbers, underscores, or hyphens';
const taskId = z
  .string({ error: taskIdMessage })
  .regex(/^[A-Za-z0-9_-]{1,128}$/, taskIdMessage)
  .describe('ID used to follow or cancel this task');
const limitMessage = 'limit must be between 1 and 100';
const searchShape = {
  query: z
    .string({ error: `query must be at most ${MAX_QUERY_LENGTH} characters` })
    .max(MAX_QUERY_LENGTH, `query must be at most ${MAX_QUERY_LENGTH} characters`),
  limit: z.int({ error: limitMessage }).min(1, limitMessage).max(100, limitMessage).nullish(),
  scope: z
    .string({ error: 'scope must be a repository path' })
    .refine(scope => !scope.trim() || isProjectPath(scope.trim()), 'Unsafe project path')
    .optional()
    .describe('Repository path to search within'),
  rerank: z.boolean({ error: 'rerank must be a boolean' }).optional(),
  taskId: taskId.optional(),
};
function isProjectPath(value: string): boolean {
  try {
    assertProjectPath(value);
    return true;
  } catch {
    return false;
  }
}
function searchRequest(
  input: { query: string; limit?: number | null; scope?: string; rerank?: boolean; taskId?: string },
  mode: SemanticSearchMode,
) {
  const scope = input.scope?.trim();
  return {
    query: input.query,
    mode,
    limit: input.limit ?? 20,
    ...(scope ? { scope } : {}),
    ...(input.rerank === undefined ? {} : { rerank: input.rerank }),
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
  };
}
const searchInput = declaredInput(
  z
    .object({
      ...searchShape,
      mode: z.enum(['scene', 'sentence', 'expression'], { error: 'mode must be scene, sentence, or expression' }).nullish(),
    })
    .transform(input => searchRequest(input, input.mode ?? 'scene')),
);
const expressionSearchInput = declaredInput(z.object(searchShape).transform(input => searchRequest(input, 'expression')));
const taskInput = declaredInput(z.object({ taskId }));
const rebuildInput = declaredInput(z.object({ taskId: taskId.optional() }).transform(input => ({ taskId: input.taskId ?? randomUUID() })));
const optionalTaskInput = declaredInput(z.object({ taskId: taskId.optional() }));
const candidateTerm = z.object({
  term: z
    .string()
    .max(MAX_TERM_LENGTH)
    .refine(term => term.trim() !== '', 'term must not be empty'),
  reading: z.string().nullable(),
  sourceEntityIds: z.array(z.string()),
  occurrenceCount: z.int().min(0),
});
const clustersInput = declaredInput(
  z.object({
    candidates: z
      .array(candidateTerm)
      .max(MAX_CANDIDATES, `candidates must contain at most ${MAX_CANDIDATES} entries`)
      .optional()
      .describe('Source terms to cluster; discovered from the snapshot when omitted'),
    useEmbedding: z
      .boolean({ error: 'useEmbedding must be a boolean' })
      .optional()
      .transform(value => value === true),
    taskId: taskId.optional(),
  }),
);
/**
 * 自動抽出した候補を明示指定と同じ上限へ収める。件数超過時は出現回数と出現元が多い順に残し、
 * 残した候補の並びは抽出順のままにする。
 */
function limitDiscoveredCandidates(discovered: CandidateTerm[]): { candidates: CandidateTerm[]; omittedCandidates: number } {
  let candidates = discovered.filter(candidate => codePointLength(candidate.term) <= MAX_TERM_LENGTH);
  if (candidates.length > MAX_CANDIDATES) {
    const kept = new Set(
      [...candidates]
        .sort((a, b) => b.occurrenceCount - a.occurrenceCount || b.sourceEntityIds.length - a.sourceEntityIds.length)
        .slice(0, MAX_CANDIDATES),
    );
    candidates = candidates.filter(candidate => kept.has(candidate));
  }
  return { candidates, omittedCandidates: discovered.length - candidates.length };
}
const candidateIdMessage = 'candidateId must be a non-empty string of at most 1024 characters';
const dismissalInput = declaredInput(
  z.object({
    candidateId: z
      .string({ error: candidateIdMessage })
      .max(1024, candidateIdMessage)
      .refine(value => value.trim() !== '', candidateIdMessage)
      .transform(value => value.trim()),
  }),
);
const settingsUpdateInput = declaredInput(z.object({ rerankerEnabled: z.boolean({ error: 'rerankerEnabled must be a boolean' }) }));

function createTaskRegistry() {
  const active = new Map<string, TaskState>();
  const keyFor = (projectId: string, taskId: string) => JSON.stringify([projectId, taskId]);
  function begin(
    context: ModuleActionContext,
    taskId: string,
    phase: string,
    total = 0,
  ): { signal: AbortSignal; update(phase: string, completed?: number, total?: number): void; finish(): void } {
    if (context.signal.aborted) throw context.signal.reason ?? codeError('job_cancelled', 'Semantic action was cancelled');
    const { projectId } = context.reader.snapshot;
    const key = keyFor(projectId, taskId);
    if (active.has(key)) throw codeError('semantic_task_exists', `Semantic task ${taskId} is already running`);
    const controller = new AbortController();
    const task: TaskState = { projectId, taskId, phase, completed: 0, total, controller };
    active.set(key, task);
    const signal = AbortSignal.any([context.signal, controller.signal]);
    return {
      signal,
      update(nextPhase, completed = task.completed, nextTotal = task.total) {
        task.phase = nextPhase;
        task.completed = completed;
        task.total = nextTotal;
      },
      finish() {
        if (active.get(key) === task) active.delete(key);
      },
    };
  }
  return {
    begin,
    cancel(projectId: string, taskId: string): boolean {
      const task = active.get(keyFor(projectId, taskId));
      if (!task) return false;
      task.controller.abort(codeError('job_cancelled', 'Semantic task was cancelled'));
      return true;
    },
    list(projectId: string) {
      return [...active.values()]
        .filter(task => task.projectId === projectId)
        .map(({ taskId, phase, completed, total }) => ({ taskId, phase, completed, total }));
    },
  };
}

async function withCapability<T>(moduleContext: ModuleContext, fn: (capability: SemanticEmbeddingCapability) => Promise<T>): Promise<T> {
  const lease = await moduleContext.acquireCapability<SemanticEmbeddingCapability>(SEMANTIC_EMBEDDING_CAPABILITY);
  try {
    return await fn(lease.value);
  } finally {
    await lease.release();
  }
}
function getKnownTerms(entities: readonly { name?: string; aliases?: string[] }[]): Set<string> {
  const terms = new Set<string>();
  for (const entity of entities) {
    if (entity.name) terms.add(entity.name);
    for (const alias of entity.aliases ?? []) if (alias) terms.add(alias);
  }
  return terms;
}
function inSearchScope(filePath: string | undefined, scope: string): boolean {
  return filePath === scope || filePath?.startsWith(`${scope}/`) === true;
}
function buildSentenceHits(lexical: LexicalHit[], passages: readonly SemanticPassageHit[], limit: number): SemanticSearchHit[] {
  const ftsByEntity = new Map<string, { rank: number; hit: LexicalHit }>();
  lexical.forEach((hit, index) => {
    ftsByEntity.set(hit.id, { rank: index + 1, hit });
  });
  const output = passages.slice(0, Math.max(limit * 3, 30)).map((passage, index): SemanticSearchHit => {
    const fts = ftsByEntity.get(passage.entityId);
    const scores = scoreBreakdown(fts?.rank, index + 1, fts?.hit.score, passage.score);
    return {
      sceneId: passage.entityId,
      entityId: passage.entityId,
      sentenceIndex: passage.sentenceIndex,
      snippet: passage.text,
      text: passage.text,
      score: scores.rrf,
      scores,
      ...(passage.type ? { type: passage.type } : {}),
      ...(passage.name ? { name: passage.name } : {}),
      ...(passage.filePath ? { filePath: passage.filePath } : {}),
    };
  });
  // Source returns FTS-only entity hits only when the vector path has no hits.
  if (passages.length === 0)
    for (const [entityId, fts] of ftsByEntity) {
      const scores = scoreBreakdown(fts.rank, null, fts.hit.score);
      output.push({
        sceneId: entityId,
        snippet: fts.hit.snippet,
        score: scores.rrf,
        scores,
        type: fts.hit.type,
        ...(fts.hit.name ? { name: fts.hit.name } : {}),
        filePath: fts.hit.filePath,
      });
    }
  return output.sort((a, b) => b.score - a.score || a.sceneId.localeCompare(b.sceneId)).slice(0, limit);
}

function sceneHits(lexical: LexicalHit[], nearest: SemanticPassageHit[], limit: number): SemanticSearchHit[] {
  const ftsByEntity = new Map(lexical.map((hit, index) => [hit.id, { rank: index + 1, hit }]));
  const bestByEntity = new Map<string, { hit: SemanticPassageHit; rank: number }>();
  nearest.forEach(hit => {
    const previous = bestByEntity.get(hit.entityId);
    if (!previous || hit.score > previous.hit.score) bestByEntity.set(hit.entityId, { hit, rank: 0 });
  });
  const vectorOrdered = [...bestByEntity.entries()].sort((a, b) => b[1].hit.score - a[1].hit.score || a[0].localeCompare(b[0]));
  vectorOrdered.forEach(([, value], index) => {
    value.rank = index + 1;
  });
  const ids = new Set([...ftsByEntity.keys(), ...bestByEntity.keys()]);
  return [...ids]
    .map((id): SemanticSearchHit => {
      const fts = ftsByEntity.get(id);
      const vector = bestByEntity.get(id);
      const source = fts?.hit;
      const passage = vector?.hit;
      const scores = scoreBreakdown(fts?.rank, vector?.rank, source?.score, passage?.score);
      return {
        sceneId: id,
        ...(passage ? { sentenceIndex: passage.sentenceIndex } : {}),
        ...(passage ? { snippet: passage.text, text: passage.text } : source?.snippet ? { snippet: source.snippet } : {}),
        score: scores.rrf,
        scores,
        ...((source?.type ?? passage?.type) ? { type: source?.type ?? passage?.type } : {}),
        ...((source?.name ?? passage?.name) ? { name: source?.name ?? passage?.name } : {}),
        ...((source?.filePath ?? passage?.filePath) ? { filePath: source?.filePath ?? passage?.filePath } : {}),
      };
    })
    .sort((a, b) => b.score - a.score || a.sceneId.localeCompare(b.sceneId))
    .slice(0, limit);
}

/** The vector membership includes metadata sentences. Only an independently matched body sentence is navigable. */
async function attachManuscriptRanges(results: SemanticSearchHit[], context: ModuleActionContext, signal: AbortSignal): Promise<void> {
  const files = new Map<string, Awaited<ReturnType<typeof context.reader.read>>>();
  for (const hit of results) {
    signal.throwIfAborted();
    const path = hit.filePath;
    if (!path) continue;
    const document = context.reader.nativeStoryDocuments?.find(item => item.metadata.manuscript === path);
    if (document) hit.documentId = document.id;
    if (!document || hit.sentenceIndex === undefined || !hit.text) continue;
    if (!files.has(path)) files.set(path, await context.reader.read(path));
    signal.throwIfAborted();
    const file = files.get(path);
    if (!file) continue;
    const { body, prefix } = splitManuscriptMarkdown(file.content);
    const trimmed = body.trim();
    const offset = prefix.length + body.length - body.trimStart().length;
    const sentences = splitIntoSentenceOffsets(trimmed).filter(({ start, end }) => trimmed.slice(start, end).trim().length > 0);
    const sentence = sentences[hit.sentenceIndex];
    if (!sentence) continue;
    const raw = trimmed.slice(sentence.start, sentence.end);
    const quote = raw.trim();
    if (quote !== hit.text) continue;
    const start = offset + sentence.start + raw.length - raw.trimStart().length;
    hit.manuscriptRange = { revision: { kind: 'hash', value: file.revision }, start, end: start + quote.length, quote };
  }
}

async function applyRerank(
  query: string,
  hits: SemanticSearchHit[],
  snapshot: SnapshotId,
  signal: AbortSignal,
  moduleContext: ModuleContext,
): Promise<{ hits: SemanticSearchHit[]; warning?: string; diagnostic?: string }> {
  const pool = hits.slice(0, 30);
  const rest = hits.slice(30);
  const withText = pool.filter(hit => (hit.snippet ?? hit.text)?.trim());
  const withoutText = pool.filter(hit => !(hit.snippet ?? hit.text)?.trim());
  if (!withText.length) return { hits: [...pool.map(hit => ({ ...hit, scores: { ...hit.scores, rerank: 0 } })), ...rest] };
  try {
    const scores = await withCapability(moduleContext, embedding =>
      embedding.rerank(
        query,
        withText.map(hit => (hit.snippet ?? hit.text ?? '').trim()),
        snapshot,
        signal,
      ),
    );
    const ranked = withText.map((hit, index) => ({
      hit: { ...hit, scores: { ...hit.scores, rerank: scores.scores[index] ?? 0 } },
      score: scores.scores[index] ?? 0,
      index,
    }));
    ranked.sort((a, b) => b.score - a.score || a.index - b.index);
    return {
      hits: [...ranked.map(entry => entry.hit), ...withoutText.map(hit => ({ ...hit, scores: { ...hit.scores, rerank: 0 } })), ...rest],
    };
  } catch (error) {
    if (signal.aborted) throw error;
    if (process.env.CODEXIA_MODEL_ACCEPTANCE_DIAGNOSTICS === '1') {
      console.error('[model-acceptance] BGE rerank:', error instanceof Error ? (error.stack ?? error.message) : String(error));
    }
    return {
      hits: [...pool.map(hit => ({ ...hit, scores: { ...hit.scores, rerank: 0 } })), ...rest],
      warning: 'semantic_reranker_unavailable',
      ...(process.env.CODEXIA_MODEL_ACCEPTANCE_DIAGNOSTICS === '1'
        ? { diagnostic: error instanceof Error ? error.message : String(error) }
        : {}),
    };
  }
}

async function readSettings(context: ModuleActionContext): Promise<{ settings: SemanticSettings; revision: string | null }> {
  const file = await context.reader.read(SETTINGS_PATH);
  if (!file) return { settings: { schemaVersion: 1, rerankerEnabled: DEFAULT_RERANKER_ENABLED }, revision: null };
  let value: unknown;
  try {
    value = JSON.parse(file.content);
  } catch {
    throw new TypeError('Semantic settings are invalid JSON');
  }
  const settings = parseRecord(value, 'semantic settings');
  if (settings.schemaVersion !== 1 || typeof settings.rerankerEnabled !== 'boolean')
    throw new TypeError('Semantic settings have an unsupported schema');
  return { settings: { schemaVersion: 1, rerankerEnabled: settings.rerankerEnabled }, revision: file.revision };
}

function parseDismissals(content: string): Set<string> {
  const ids = new Set<string>();
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const value = parseRecord(JSON.parse(line), 'dismissal record');
      if (
        typeof value.candidateId === 'string' &&
        value.candidateId.trim() &&
        typeof value.timestamp === 'string' &&
        value.timestamp.trim()
      )
        ids.add(value.candidateId);
    } catch {
      /* Match the source reader: malformed JSONL rows are skipped. */
    }
  }
  return ids;
}

function storyEntities(story: Awaited<ReturnType<typeof readStorySnapshot>>): StoryEntity[] {
  return [...story.entities.values()];
}

async function rebuildCandidates(
  moduleContext: ModuleContext,
  context: ModuleActionContext,
  signal: AbortSignal,
  onProgress?: (phase: string, completed?: number, total?: number) => void,
): Promise<{ candidates: ContradictionCandidate[]; indexAvailable: boolean; sourceEntities: ReadonlyMap<string, StoryEntity> }> {
  onProgress?.('reading_snapshot');
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  onProgress?.('checking_rules');
  const ruleCandidates = ruleContradictionsToCandidates(detectSourceRuleContradictions(story));
  const canonical = await readCanonicalSnapshotEntities(context.reader, signal);
  const passages = buildEmbeddablePassages(canonical);
  const entities = new Map(storyEntities(story).map(entity => [entity.id, entity]));
  onProgress?.('checking_embeddings', 0, passages.length);
  const candidates = await withCapability(moduleContext, async embedding => {
    const status = await embedding.status(context.reader.snapshot, signal);
    if (!status.indexAvailable) return { candidates: ruleCandidates, indexAvailable: false };
    const groups = collectMentionGroups(entities, passages).map(group => ({
      entityId: group.entityId,
      anchors: group.anchors.map(({ sceneId, sentenceIndex }) => ({ sceneId, sentenceIndex })),
    }));
    const result = await embedding.contradictionPairs(
      groups,
      context.reader.snapshot,
      {
        minimum: CONTRADICTION_MID_BAND_MIN,
        maximum: CONTRADICTION_MID_BAND_MAX,
      },
      signal,
    );
    onProgress?.('merging_candidates', result.pairs.length, result.pairs.length);
    return {
      candidates: mergeContradictionCandidates(ruleCandidates, embeddingContradictionsToCandidates(result.pairs)),
      indexAvailable: true,
    };
  });
  onProgress?.('filtering_dismissals');
  const dismissalFile = await context.reader.read(DISMISSALS_PATH);
  const dismissed = dismissalFile ? parseDismissals(dismissalFile.content) : new Set<string>();
  return {
    candidates: candidates.candidates.filter(candidate => !dismissed.has(candidate.id)),
    indexAvailable: candidates.indexAvailable,
    sourceEntities: story.entities,
  };
}

export function createSemanticActions(moduleContext: ModuleContext): ModuleAction[] {
  const tasks = createTaskRegistry();
  const actions: ModuleAction[] = [
    defineModuleAction('semantic.index.rebuild', 'compute', rebuildInput, async (raw, context) => {
      const { taskId } = raw as { taskId: string };
      const task = tasks.begin(context, taskId, 'reading_snapshot');
      try {
        const entities = await readCanonicalSnapshotEntities(context.reader, task.signal);
        const passages = buildEmbeddablePassages(entities);
        task.update('embedding', 0, passages.length);
        const result = await withCapability(moduleContext, embedding =>
          embedding.index(passages, context.reader.snapshot, task.signal, (completed, total) => task.update('embedding', completed, total)),
        );
        task.update('complete', result.scanned, result.scanned);
        return { ok: true, snapshot: context.reader.snapshot, data: { ...result, taskId } } as ActionResult;
      } finally {
        task.finish();
      }
    }),
    defineModuleAction('semantic.index.status', 'read', emptyInput, async (_raw, context) => {
      const status = await withCapability(moduleContext, embedding => embedding.status(context.reader.snapshot, context.signal));
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: {
          ...status,
          taskId: null,
          activeTasks: tasks.list(context.reader.snapshot.projectId),
          privacy: {
            locality: 'local',
            projectDataTransmission: 'none',
            modelArtifactDownloads: 'pinned artifacts may be fetched if missing',
            modelExecution: 'supervised CPU worker',
            indexStorage: 'local module cache',
          },
        },
      } as ActionResult;
    }),
    defineModuleAction('semantic.search', 'compute', searchInput, async (raw, context) => {
      const input = raw as ReturnType<typeof searchInput.parse>;
      const taskId = input.taskId ?? randomUUID();
      const task = tasks.begin(context, taskId, 'reading_snapshot');
      try {
        if (!input.query.trim())
          return {
            ok: true,
            snapshot: context.reader.snapshot,
            data: { query: input.query, mode: input.mode, results: [], taskId },
          } as ActionResult;
        let lexical: LexicalHit[] = [];
        if (input.mode !== 'expression') {
          const allEntities = await readCanonicalSnapshotEntities(context.reader, task.signal);
          const { scope } = input;
          const entities = scope ? allEntities.filter(entity => inSearchScope(entity.filePath, scope)) : allEntities;
          lexical = searchSnapshotLexically(entities, input.query, input.limit * 2, getKnownTerms(allEntities));
        }
        let nearest: SemanticPassageHit[] = [];
        let vectorUnavailable = false;
        if (input.mode === 'expression' || input.mode === 'sentence' || input.mode === 'scene') {
          task.update('embedding_query');
          try {
            const result = await withCapability(moduleContext, embedding =>
              embedding.nearest(
                input.query,
                context.reader.snapshot,
                {
                  limit: Math.min(100, Math.max(input.limit * 3, 30)),
                  ...(input.scope ? { scope: input.scope } : {}),
                },
                task.signal,
              ),
            );
            const { scope } = input;
            nearest = scope ? result.hits.filter(hit => inSearchScope(hit.filePath, scope)) : result.hits;
          } catch (error) {
            if (task.signal.aborted) throw error;
            vectorUnavailable = true;
          }
        }
        task.update(input.mode === 'expression' ? 'ordering_expressions' : 'ranking_results');
        let results: SemanticSearchHit[];
        if (input.mode === 'expression') {
          const ordered = await withModuleCapability(
            moduleContext,
            NLP_TOKENIZER_CAPABILITY,
            task.signal,
            async (tokenizer: NlpTokenizerCapability) => {
              const described: SemanticPassageHit[] = [];
              const other: SemanticPassageHit[] = [];
              for (const hit of nearest) {
                if (task.signal.aborted) throw task.signal.reason ?? codeError('job_cancelled', 'Expression search was cancelled');
                const analysis = await tokenizer.analyze(hit.text, context.reader.snapshot, task.signal);
                (analysis.tokens.some(token => isVerb(token) || isAdjective(token) || isAdverb(token)) ? described : other).push(hit);
              }
              return [...described, ...other];
            },
          );
          results = ordered.slice(0, input.limit).map((hit, index) => {
            const scores = scoreBreakdown(null, index + 1, undefined, hit.score);
            return {
              sceneId: hit.entityId,
              entityId: hit.entityId,
              sentenceIndex: hit.sentenceIndex,
              snippet: hit.text,
              text: hit.text,
              score: scores.rrf,
              scores,
              ...(hit.type ? { type: hit.type } : {}),
              ...(hit.name ? { name: hit.name } : {}),
              ...(hit.filePath ? { filePath: hit.filePath } : {}),
            };
          });
        } else if (input.mode === 'sentence') {
          results = buildSentenceHits(lexical, nearest, input.limit);
        } else {
          results = sceneHits(lexical, nearest, input.limit);
        }
        const { settings } = await readSettings(context);
        const shouldRerank = input.rerank ?? settings.rerankerEnabled;
        let rerankWarning: string | undefined;
        let rerankDiagnostic: string | undefined;
        if (shouldRerank && input.mode !== 'expression' && results.length > 0) {
          task.update('reranking', 0, Math.min(30, results.length));
          const reranked = await applyRerank(input.query, results, context.reader.snapshot, task.signal, moduleContext);
          results = reranked.hits;
          rerankWarning = reranked.warning;
          rerankDiagnostic = reranked.diagnostic;
        }
        await attachManuscriptRanges(results, context, task.signal);
        return {
          ok: true,
          snapshot: context.reader.snapshot,
          data: {
            query: input.query,
            mode: input.mode,
            results,
            model: EMBEDDING_MODEL_ID,
            modelVersion: EMBEDDING_MODEL_VERSION,
            reranker: shouldRerank && input.mode !== 'expression' ? { id: RERANKER_MODEL_ID, version: RERANKER_MODEL_VERSION } : null,
            ...(vectorUnavailable ? { warning: 'semantic_index_missing_or_model_unavailable' } : {}),
            ...(rerankWarning ? { rerankWarning } : {}),
            ...(rerankDiagnostic ? { rerankDiagnostic } : {}),
            taskId,
          },
        } as ActionResult;
      } finally {
        task.finish();
      }
    }),
    defineModuleAction('semantic.expressions.search', 'compute', expressionSearchInput, async (raw, context) => {
      const input = raw as ReturnType<typeof searchInput.parse>;
      const search = actions.find(item => item.id === 'semantic.search');
      if (!search) throw new Error('semantic.search is not registered');
      return search.invoke(input, context);
    }),
    defineModuleAction('semantic.terms.clusters', 'compute', clustersInput, async (raw, context) => {
      const input = raw as ReturnType<typeof clustersInput.parse>;
      const task = input.taskId ? tasks.begin(context, input.taskId, 'discovering_candidates') : undefined;
      try {
        const signal = task?.signal ?? context.signal;
        let candidates = input.candidates;
        let omittedCandidates = 0;
        if (!candidates) {
          const result = await context.invoke('nlp.discoverCandidates', {}, signal);
          if (!result.ok) throw codeError(result.error.code, result.error.message);
          const data = parseRecord(result.data, 'nlp.discoverCandidates result');
          if (!Array.isArray(data.candidates)) throw new TypeError('NLP candidate action returned an invalid candidate list');
          ({ candidates, omittedCandidates } = limitDiscoveredCandidates(data.candidates as CandidateTerm[]));
        }
        const clusterInput = candidates;
        const clusters = input.useEmbedding
          ? await withCapability(moduleContext, embedding =>
              clusterSimilarTerms(clusterInput, {
                useEmbedding: true,
                snapshot: context.reader.snapshot,
                signal,
                embedding,
              }),
            )
          : await clusterSimilarTerms(candidates, { signal });
        return {
          ok: true,
          snapshot: context.reader.snapshot,
          data: {
            candidates: candidates.length,
            omittedCandidates,
            clusters,
            model: input.useEmbedding ? EMBEDDING_MODEL_ID : null,
            modelVersion: input.useEmbedding ? EMBEDDING_MODEL_VERSION : null,
          },
        } as ActionResult;
      } finally {
        task?.finish();
      }
    }),
    defineModuleAction('semantic.contradictions.rebuild', 'compute', optionalTaskInput, async (raw, context) => {
      const taskId = (raw as { taskId?: string }).taskId ?? randomUUID();
      const task = tasks.begin(context, taskId, 'checking_rules');
      try {
        const result = await rebuildCandidates(moduleContext, context, task.signal, (phase, completed, total) =>
          task.update(phase, completed, total),
        );
        const withSourceTitle = (evidence: ContradictionEvidence) => {
          const source = result.sourceEntities.get(evidence.sceneId);
          const title = typeof source?.raw.title === 'string' ? source.raw.title.trim() : '';
          const sourceTitle = title || source?.name?.trim();
          return sourceTitle ? { ...evidence, sourceTitle } : evidence;
        };
        const candidates = result.candidates.map(candidate => ({
          ...candidate,
          evidenceA: withSourceTitle(candidate.evidenceA),
          evidenceB: withSourceTitle(candidate.evidenceB),
        }));
        task.update('complete', candidates.length, candidates.length);
        return {
          ok: true,
          snapshot: context.reader.snapshot,
          data: { candidates, count: candidates.length, indexAvailable: result.indexAvailable, taskId },
        } as ActionResult;
      } finally {
        task.finish();
      }
    }),
    defineModuleAction('semantic.contradictions.dismiss', 'propose', dismissalInput, async (raw, context) => {
      const { candidateId } = raw as { candidateId: string };
      const current = await rebuildCandidates(moduleContext, context, context.signal);
      const candidate = current.candidates.find(item => item.id === candidateId);
      if (!candidate) throw codeError('stale_contradiction_candidate', 'The contradiction candidate no longer exists in this snapshot');
      const file = await context.reader.read(DISMISSALS_PATH);
      const content = file?.content ?? '';
      const revision = file?.revision ?? null;
      const recordLine = JSON.stringify({ candidateId, timestamp: new Date().toISOString() });
      const next = `${content}${content && !content.endsWith('\n') ? '\n' : ''}${recordLine}\n`;
      const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
      const uniquePaths = [
        ...new Set(
          [candidate.evidenceA.sceneId, candidate.evidenceB.sceneId]
            .map(entityId => story.entities.get(entityId)?.filePath)
            .filter((path): path is string => typeof path === 'string'),
        ),
      ];
      const sourceReads = await Promise.all(
        uniquePaths.map(async path => ({ path, revision: (await context.reader.read(path))?.revision ?? null })),
      );
      const evidence: ProposalEvidence = {
        id: randomUUID(),
        snapshot: context.reader.snapshot,
        module: 'semantic',
        kind: 'contradiction_dismissal',
        paths: [{ path: DISMISSALS_PATH, revision }, ...sourceReads],
        details: {
          candidateId,
          kind: candidate.kind,
          score: candidate.score,
          evidenceA: candidate.evidenceA,
          evidenceB: candidate.evidenceB,
        },
      };
      const changeSet = await registerChangeSet(
        context,
        {
          operations: [{ type: 'module.artifact.save', effect: 'metadata', path: DISMISSALS_PATH, content: next }],
          evidence: [evidence],
        },
        context.signal,
      );
      return { ok: true, snapshot: context.reader.snapshot, data: { candidateId, dismissed: true, changeSet } } as ActionResult;
    }),
    defineModuleAction('semantic.settings.read', 'read', emptyInput, async (_raw, context) => {
      const { settings } = await readSettings(context);
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: {
          settings,
          privacy: {
            locality: 'local',
            projectDataTransmission: 'none',
            modelArtifactDownloads: 'pinned artifacts may be fetched if missing',
            externalProviders: false,
          },
          models: {
            embedding: { id: EMBEDDING_MODEL_ID, version: EMBEDDING_MODEL_VERSION, dimensions: EMBEDDING_DIMENSIONS },
            reranker: { id: RERANKER_MODEL_ID, version: RERANKER_MODEL_VERSION },
          },
        },
      } as ActionResult;
    }),
    defineModuleAction('semantic.settings.update', 'propose', settingsUpdateInput, async (raw, context) => {
      const input = raw as { rerankerEnabled: boolean };
      const { revision } = await readSettings(context);
      const settings: SemanticSettings = { schemaVersion: 1, rerankerEnabled: input.rerankerEnabled };
      const content = `${JSON.stringify(settings, null, 2)}\n`;
      const changeSet = await registerChangeSet(
        context,
        {
          operations: [{ type: 'module.artifact.save', effect: 'project-settings', path: SETTINGS_PATH, content }],
          evidence: [
            {
              id: randomUUID(),
              snapshot: context.reader.snapshot,
              module: 'semantic',
              kind: 'semantic_settings_update',
              paths: [{ path: SETTINGS_PATH, revision }],
              details: settings,
            },
          ],
        },
        context.signal,
      );
      return { ok: true, snapshot: context.reader.snapshot, data: { settings, changeSet } } as ActionResult;
    }),
    defineModuleAction(
      'semantic.task.status',
      'read',
      emptyInput,
      async (_raw, context) =>
        ({
          ok: true,
          snapshot: context.reader.snapshot,
          data: { activeTasks: tasks.list(context.reader.snapshot.projectId) },
        }) as ActionResult,
    ),
    defineModuleAction(
      'semantic.task.cancel',
      'compute',
      taskInput,
      async (raw, context) => {
        const { taskId } = raw as { taskId: string };
        return {
          ok: true,
          snapshot: context.reader.snapshot,
          data: { taskId, cancelled: tasks.cancel(context.reader.snapshot.projectId, taskId) },
        } as ActionResult;
      },
      { authorOnly: true },
    ),
  ];
  return actions;
}
