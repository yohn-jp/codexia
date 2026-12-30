import { randomUUID } from 'node:crypto';
import type {
  ActionResult,
  ChangeOperation,
  JobRequest,
  ModuleAction,
  ModuleActionContext,
  ModuleContext,
  ModuleDefinition,
  ModuleManifest,
  WorkerService,
} from '@codexia/contracts';
import {
  declaredInput,
  defineModuleAction,
  moduleActionInputError,
  parseRecord,
  withModuleCapability,
} from '@codexia/module-runtime/module-actions';
import YAML from 'yaml';
import { z } from 'zod/v4';
import { analyzeDisplayText } from './analyze/primitives.js';
import { aggregateCandidateTerms, type CandidateEntityInput, collectEntityTexts } from './candidateDiscovery.js';
import { readCanonicalSnapshotEntities } from './canonicalSnapshot.js';
import {
  NLP_APPROX_TOKEN_COUNTER_VERSION,
  NLP_MODEL_ID,
  NLP_MODEL_VERSION,
  NLP_MODULE_VERSION,
  NLP_TOKEN_COUNTER_CAPABILITY,
  NLP_TOKEN_COUNTER_CAPABILITY_VERSION,
  NLP_TOKENIZER_CAPABILITY,
  NLP_TOKENIZER_CAPABILITY_VERSION,
  NLP_TOKENIZER_ENGINE_VERSION,
  type NlpTokenCountBatch,
  type NlpTokenCounterCapability,
  type NlpTokenizerCapability,
} from './contracts.js';
import { MAX_TEXT_LENGTH } from './limits.js';
import { suggestTermVariants } from './termVariants.js';
import {
  isSafeHuggingFaceModelId,
  MAX_TOKEN_COUNT_BATCH_BYTES,
  MAX_TOKEN_COUNT_TEXT_BYTES,
  MAX_TOKEN_COUNT_TEXTS,
  resolveTokenCountConfiguration,
  validateTokenCountTexts,
} from './tokenCount.js';
import type { MorphologyAnalysis } from './tokenizer/types.js';

export { analyzeDisplayText, assignTokensToSentences, buildMorphologyAnalysis } from './analyze/primitives.js';
export type { CandidateTerm } from './candidateDiscovery.js';
export { aggregateCandidateTerms, extractCompoundNouns, extractCompoundNounsWithReading, isEligibleTerm } from './candidateDiscovery.js';
export { type CanonicalSnapshotEntity, readCanonicalSnapshotEntities } from './canonicalSnapshot.js';
export type { NlpTokenCountBatch, NlpTokenCounterCapability, NlpTokenCounterIdentity, NlpTokenizerCapability } from './contracts.js';
export {
  NLP_APPROX_TOKEN_COUNTER_VERSION,
  NLP_MODEL_ID,
  NLP_MODEL_VERSION,
  NLP_MODULE_VERSION,
  NLP_TOKEN_COUNTER_CAPABILITY,
  NLP_TOKEN_COUNTER_CAPABILITY_VERSION,
  NLP_TOKENIZER_CAPABILITY,
  NLP_TOKENIZER_CAPABILITY_VERSION,
  NLP_TOKENIZER_ENGINE_VERSION,
} from './contracts.js';
export { buildEmbeddablePassages, type EmbeddablePassage } from './embeddablePassages.js';
export type { SentenceOffset } from './sentenceSplit.js';
export { splitIntoSentenceOffsets, splitIntoSentences } from './sentenceSplit.js';
export type { TermVariantSuggestion } from './termVariants.js';
export { expandSearchTerms, shouldClusterByString, suggestTermVariants } from './termVariants.js';
export {
  isSafeHuggingFaceModelId,
  MAX_TOKEN_COUNT_BATCH_BYTES,
  MAX_TOKEN_COUNT_TEXT_BYTES,
  MAX_TOKEN_COUNT_TEXTS,
  sourceApproxTokenCount,
} from './tokenCount.js';
export {
  isAdjective,
  isAdverb,
  isAuxiliaryVerb,
  isComma,
  isFinalParticle,
  isNoun,
  isNumeral,
  isParticle,
  isPronoun,
  isProperNoun,
  isSymbol,
  isTaConjunctive,
  isUnknown,
  isVerb,
} from './tokenizer/pos.js';
export type { MorphologyAnalysis, MorphToken, SentenceSpan, Token, Tokenizer } from './tokenizer/types.js';
export { tokenBase, tokenPosDetail1 } from './tokenizer/types.js';
export { UnionFind } from './utils/disjointSet.js';

const manifest: ModuleManifest = {
  id: 'nlp',
  version: NLP_MODULE_VERSION,
  contractVersion: 1,
  dependencies: [],
  provides: [NLP_TOKENIZER_CAPABILITY, NLP_TOKEN_COUNTER_CAPABILITY],
  requires: [],
  serverEntry: './dist/index.js',
  browserEntry: './dist/browser.js',
  workerEntry: './dist/worker.js',
  statePaths: ['meta/scriptorium/modules/nlp'],
  locality: 'local',
};

export const NLP_SYNONYM_DICTIONARY_PATH = 'meta/scriptorium/modules/nlp/synonyms.yaml';
const IGNORED_PATH = 'meta/scriptorium/modules/nlp/candidate-ignore-list.yaml';

type ObjectValue = Record<string, unknown>;
const textMessage = `text must be a string of at most ${MAX_TEXT_LENGTH} characters`;
const textInput = declaredInput(z.object({ text: z.string({ error: textMessage }).max(MAX_TEXT_LENGTH, textMessage) }));
const textsMessage = `texts must contain between 1 and ${MAX_TOKEN_COUNT_TEXTS} strings`;
const modelIdMessage = 'modelId must be a safe Hugging Face model identifier of at most 128 characters';
const tokenCountInput = declaredInput(
  z.object({
    texts: z
      .array(z.string({ error: 'texts must contain only strings' }), { error: textsMessage })
      .min(1, textsMessage)
      .max(MAX_TOKEN_COUNT_TEXTS, textsMessage)
      .superRefine((texts, context) => {
        try {
          validateTokenCountTexts(texts);
        } catch (error) {
          context.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) });
        }
      })
      .describe(`At most ${MAX_TOKEN_COUNT_TEXT_BYTES} UTF-8 bytes each and ${MAX_TOKEN_COUNT_BATCH_BYTES} in total`),
    modelId: z
      .string({ error: modelIdMessage })
      .refine(value => isSafeHuggingFaceModelId(value.trim()), modelIdMessage)
      .transform(value => value.trim())
      .optional(),
  }),
);
const emptyInput = declaredInput(z.looseObject({}));
const candidatesMessage = 'candidates must be term/count records';
const knownTermsMessage = 'knownTerms must be a string array';
const termVariantsInput = declaredInput(
  z.object({
    candidates: z.array(z.looseObject({ term: z.string(), count: z.number() }, { error: candidatesMessage }), { error: candidatesMessage }),
    knownTerms: z.array(z.string({ error: knownTermsMessage }), { error: knownTermsMessage }),
  }),
);
const dictionaryInput = declaredInput(z.object({ term: z.string({ error: 'term must be a string' }) }));
const wordsMessage = `words must contain between 1 and ${MAX_TOKEN_COUNT_TEXTS} non-empty strings`;
const mergeIndexMessage = 'mergeGroupIndex must be a non-negative integer';
const synonymGroupInput = declaredInput(
  z.object({
    words: z
      .array(
        z
          .string({ error: wordsMessage })
          .max(128, wordsMessage)
          .refine(word => word.trim() !== '', wordsMessage),
        { error: wordsMessage },
      )
      .min(1, wordsMessage)
      .max(MAX_TOKEN_COUNT_TEXTS, wordsMessage)
      .transform(words => [...new Set(words.map(word => word.trim()))]),
    context: z.enum(['negative', 'positive'], { error: 'context must be negative or positive' }).optional(),
    mergeGroupIndex: z.int({ error: mergeIndexMessage }).min(0, mergeIndexMessage).optional(),
  }),
);
const termsMessage = 'terms must be a non-empty string array';
const ignoreCandidatesInput = declaredInput(
  z.object({
    terms: z
      .array(
        z
          .string({ error: termsMessage })
          .max(256, termsMessage)
          .refine(term => term.trim() !== '', termsMessage),
        { error: termsMessage },
      )
      .min(1, termsMessage)
      .transform(terms => [...new Set(terms.map(term => term.trim()))]),
  }),
);
async function withTokenCounter<T>(
  moduleContext: ModuleContext,
  signal: AbortSignal,
  fn: (counter: NlpTokenCounterCapability) => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw Object.assign(new Error('NLP token-count action was cancelled'), { code: 'job_cancelled' });
  const lease = await moduleContext.acquireCapability<NlpTokenCounterCapability>(NLP_TOKEN_COUNTER_CAPABILITY);
  try {
    return await fn(lease.value);
  } finally {
    await lease.release();
  }
}

interface TokenCounterWorkerInput {
  texts: string[];
  backend: 'auto' | 'approx';
  modelId?: string;
  modelsDir: string;
  fallbackReason?: 'backend_approx' | 'model_unconfigured' | 'tokenizer_unavailable';
}

function workerCapability(worker: WorkerService): NlpTokenizerCapability & NlpTokenCounterCapability & { dispose(): Promise<void> } {
  return {
    model: { id: NLP_MODEL_ID, version: NLP_MODEL_VERSION },
    async analyze(text, snapshot, signal) {
      const request: JobRequest<{ text: string }> = {
        id: randomUUID(),
        module: 'nlp',
        task: 'nlp.analyze',
        snapshot,
        model: NLP_MODEL_ID,
        modelVersion: NLP_MODEL_VERSION,
        moduleVersion: NLP_MODULE_VERSION,
        deadline: Date.now() + 120_000,
        input: { text },
      };
      const outcome = await worker.request<MorphologyAnalysis>(request, signal);
      if (!outcome.ok) throw Object.assign(new Error(outcome.error.message), outcome.error);
      return outcome.result.output;
    },
    async countMany(texts, snapshot, signal, options) {
      if (signal.aborted) throw Object.assign(new Error('NLP token-count action was cancelled'), { code: 'job_cancelled' });
      const inputTexts = validateTokenCountTexts(texts);
      const configuration = resolveTokenCountConfiguration(process.env, options);
      const input: TokenCounterWorkerInput = {
        ...configuration,
        texts: inputTexts,
      };
      const model = configuration.modelId ?? 'approx';
      const modelVersion = configuration.modelId ? NLP_TOKENIZER_ENGINE_VERSION : NLP_APPROX_TOKEN_COUNTER_VERSION;
      const request: JobRequest<TokenCounterWorkerInput> = {
        id: randomUUID(),
        module: 'nlp',
        task: 'nlp.countTokens',
        snapshot,
        model,
        modelVersion,
        moduleVersion: NLP_MODULE_VERSION,
        deadline: Date.now() + 120_000,
        input,
      };
      const outcome = await worker.request<NlpTokenCountBatch>(request, signal);
      if (!outcome.ok) throw Object.assign(new Error(outcome.error.message), outcome.error);
      return outcome.result.output;
    },
    dispose: () => worker.dispose(),
  };
}

async function readYaml(reader: ModuleActionContext['reader'], path: string): Promise<{ value: ObjectValue; revision: string | null }> {
  const file = await reader.read(path);
  if (!file) return { value: {}, revision: null };
  const parsed = YAML.parse(file.content);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError(`${path} must contain a YAML object`);
  return { value: parsed as ObjectValue, revision: file.revision };
}

function parseIgnored(value: ObjectValue): Set<string> {
  const ignored = value.ignored ?? [];
  if (!Array.isArray(ignored) || ignored.some(term => typeof term !== 'string'))
    throw new TypeError('candidate ignore list must contain string terms');
  return new Set(ignored as string[]);
}

export function parseSynonymGroups(
  value: ObjectValue,
  invalidGroupsMessage = 'synonym dictionary groups must be an array',
): Array<ObjectValue & { words: string[]; context?: 'negative' | 'positive' }> {
  const groups = value.groups ?? [];
  if (!Array.isArray(groups)) throw new TypeError(invalidGroupsMessage);
  return groups.map((item, index) => {
    const group = parseRecord(item, `synonym group ${index + 1}`);
    if (!Array.isArray(group.words) || group.words.length < 2 || group.words.some(word => typeof word !== 'string' || !word.trim())) {
      throw new TypeError(`synonym group ${index + 1} must contain at least two words`);
    }
    if (group.context !== undefined && group.context !== 'negative' && group.context !== 'positive')
      throw new TypeError(`synonym group ${index + 1} has invalid context`);
    return { ...group, words: group.words as string[], ...(group.context !== undefined ? { context: group.context } : {}) };
  });
}

function operation(context: ModuleActionContext, path: string, revision: string | null, content: string, message: string): ChangeOperation {
  return {
    id: randomUUID(),
    generation: 0,
    projectId: context.reader.snapshot.projectId,
    baseProjectVersion: context.reader.snapshot.projectVersion,
    effect: 'metadata',
    reads: [{ path, revision }],
    writes: [{ path, revision, content }],
    message,
  };
}

function makeActions(moduleContext: ModuleContext): ModuleAction[] {
  return [
    defineModuleAction('nlp.analyze', 'compute', textInput, async (value, context) => {
      const { text } = value as { text: string };
      const analysis = await withModuleCapability(
        moduleContext,
        NLP_TOKENIZER_CAPABILITY,
        context.signal,
        (tokenizer: NlpTokenizerCapability) => analyzeDisplayText(tokenizer, text, context.reader.snapshot, context.signal),
      );
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: { analysis, engine: NLP_MODEL_ID, engineVersion: NLP_MODEL_VERSION },
      } as ActionResult;
    }),
    defineModuleAction('nlp.countTokens', 'compute', tokenCountInput, async (value, context) => {
      const input = value as { texts: string[]; modelId?: string };
      const batch = await withTokenCounter(moduleContext, context.signal, counter =>
        counter.countMany(input.texts, context.reader.snapshot, context.signal, input.modelId ? { modelId: input.modelId } : undefined),
      );
      return { ok: true, snapshot: context.reader.snapshot, data: batch } as ActionResult;
    }),
    defineModuleAction('nlp.discoverCandidates', 'compute', emptyInput, async (_value, context) => {
      const snapshotEntities = await readCanonicalSnapshotEntities(context.reader, context.signal);
      const entities: CandidateEntityInput[] = snapshotEntities.map(entity => ({
        id: entity.id,
        name: entity.name,
        aliases: entity.aliases,
        raw: entity.raw,
        body: entity.body,
      }));
      const documents: Array<{ id: string; texts: string[] }> = entities.map(entity => ({
        id: entity.id,
        texts: collectEntityTexts(entity),
      }));
      const tokenized = await withModuleCapability(
        moduleContext,
        NLP_TOKENIZER_CAPABILITY,
        context.signal,
        async (tokenizer: NlpTokenizerCapability) => {
          const rows: Array<{ id: string; tokenizedTexts: MorphologyAnalysis['tokens'][] }> = [];
          for (const document of documents) {
            const tokenizedTexts: MorphologyAnalysis['tokens'][] = [];
            for (const text of document.texts) {
              if (context.signal.aborted) throw Object.assign(new Error('Candidate discovery was cancelled'), { code: 'job_cancelled' });
              if (text) tokenizedTexts.push((await tokenizer.analyze(text, context.reader.snapshot, context.signal)).tokens);
            }
            rows.push({ id: document.id, tokenizedTexts });
          }
          return rows;
        },
      );
      const knownTerms = new Set<string>();
      for (const entity of entities) {
        if (typeof entity.name === 'string' && entity.name) knownTerms.add(entity.name);
        if (Array.isArray(entity.aliases)) for (const alias of entity.aliases) if (typeof alias === 'string') knownTerms.add(alias);
      }
      const { value: ignoreConfig } = await readYaml(context.reader, IGNORED_PATH);
      const ignored = parseIgnored(ignoreConfig);
      const candidates = aggregateCandidateTerms(tokenized, knownTerms).filter(candidate => !ignored.has(candidate.term));
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: { candidates, sourceCount: documents.length, model: NLP_MODEL_ID, modelVersion: NLP_MODEL_VERSION },
      } as ActionResult;
    }),
    defineModuleAction('nlp.termVariants', 'compute', termVariantsInput, async (value, context) => {
      const input = value as { candidates: Array<{ term: string; count: number }>; knownTerms: string[] };
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: { suggestions: suggestTermVariants(input.candidates, new Set(input.knownTerms)) },
      } as ActionResult;
    }),
    defineModuleAction('nlp.dictionary', 'read', dictionaryInput, async (value, context) => {
      const { term } = value as { term: string };
      const { value: config } = await readYaml(context.reader, NLP_SYNONYM_DICTIONARY_PATH);
      const groups = parseSynonymGroups(config);
      const group = groups.find(item => item.words.includes(term));
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: { term, group: group ?? null, alternatives: group?.words.filter(word => word !== term) ?? [] },
      } as ActionResult;
    }),
    defineModuleAction('nlp.saveSynonymGroup', 'propose', synonymGroupInput, async (value, context) => {
      const input = value as { words: string[]; context?: 'negative' | 'positive'; mergeGroupIndex?: number };
      const { value: current, revision } = await readYaml(context.reader, NLP_SYNONYM_DICTIONARY_PATH);
      const groups = parseSynonymGroups(current);
      const existingIndex =
        input.mergeGroupIndex !== undefined && groups[input.mergeGroupIndex]
          ? input.mergeGroupIndex
          : groups.findIndex(group => input.words.some(word => group.words.includes(word)));
      if (existingIndex >= 0)
        groups[existingIndex] = { ...groups[existingIndex], words: [...new Set([...groups[existingIndex].words, ...input.words])] };
      else {
        if (input.words.length < 2) throw moduleActionInputError('synonym groups require at least two distinct non-empty words');
        groups.push({ words: input.words, ...(input.context ? { context: input.context } : {}) });
      }
      const content = YAML.stringify({ ...current, groups });
      const proposal = await context.propose(
        [operation(context, NLP_SYNONYM_DICTIONARY_PATH, revision, content, 'Update the NLP synonym dictionary')],
        [
          {
            id: randomUUID(),
            snapshot: context.reader.snapshot,
            module: 'nlp',
            kind: 'synonym_dictionary_update',
            paths: [{ path: NLP_SYNONYM_DICTIONARY_PATH, revision }],
            details: { words: input.words },
          },
        ],
      );
      return { ok: true, snapshot: context.reader.snapshot, data: { groups, proposal } } as ActionResult;
    }),
    defineModuleAction('nlp.ignoreCandidates', 'propose', ignoreCandidatesInput, async (value, context) => {
      const { terms } = value as { terms: string[] };
      const { value: current, revision } = await readYaml(context.reader, IGNORED_PATH);
      const ignored = parseIgnored(current);
      for (const term of terms) ignored.add(term);
      const content = YAML.stringify({ ...current, ignored: [...ignored].sort() });
      const proposal = await context.propose(
        [operation(context, IGNORED_PATH, revision, content, 'Ignore NLP candidate terms')],
        [
          {
            id: randomUUID(),
            snapshot: context.reader.snapshot,
            module: 'nlp',
            kind: 'candidate_ignore_update',
            paths: [{ path: IGNORED_PATH, revision }],
            details: { terms },
          },
        ],
      );
      return { ok: true, snapshot: context.reader.snapshot, data: { ignored: [...ignored].sort(), proposal } } as ActionResult;
    }),
  ];
}

export async function createModule(moduleContext: ModuleContext): Promise<ModuleDefinition> {
  return {
    manifest,
    capabilities: [
      {
        id: NLP_TOKENIZER_CAPABILITY,
        version: NLP_TOKENIZER_CAPABILITY_VERSION,
        async create(context) {
          return workerCapability(await context.createWorkerService());
        },
        async dispose(capability) {
          await (capability as NlpTokenizerCapability & NlpTokenCounterCapability & { dispose(): Promise<void> }).dispose();
        },
      },
      {
        id: NLP_TOKEN_COUNTER_CAPABILITY,
        version: NLP_TOKEN_COUNTER_CAPABILITY_VERSION,
        async create(context) {
          const lease = await context.acquireCapability<NlpTokenizerCapability & NlpTokenCounterCapability>(NLP_TOKENIZER_CAPABILITY);
          return {
            countMany: (texts, snapshot, signal, options) => lease.value.countMany(texts, snapshot, signal, options),
            async dispose() {
              await lease.release();
            },
          } satisfies NlpTokenCounterCapability & { dispose(): Promise<void> };
        },
        async dispose(capability) {
          await (capability as NlpTokenCounterCapability & { dispose(): Promise<void> }).dispose();
        },
      },
    ],
    actions: makeActions(moduleContext),
    ui: [
      {
        id: 'nlp.analyzer',
        module: 'nlp',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '日本語解析',
        category: 'proofreading',
        summary: '本文を語に分けて読みと品詞を見る',
        action: 'nlp.analyze',
      },
      {
        id: 'nlp.candidates',
        module: 'nlp',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '語句候補',
        category: 'research',
        summary: '本文から用語の候補を探す',
        action: 'nlp.discoverCandidates',
      },
      {
        id: 'nlp.dictionary',
        module: 'nlp',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '同義語辞書',
        category: 'proofreading',
        summary: '言い換えに使う語の組を登録する',
        action: 'nlp.dictionary',
      },
    ],
    async dispose() {},
  };
}
