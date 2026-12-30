import { randomUUID } from 'node:crypto';
import {
  type ActionResult,
  assertProjectPath,
  type ChangeOperation,
  MODULE_SEARCH_QUERY_MAX_LENGTH,
  type ModuleAction,
  type ModuleActionContext,
  type ModuleContext,
  type ModuleDefinition,
  type ModuleManifest,
  type SnapshotReader,
  snapshotKey,
} from '@codexia/contracts';
import { declaredInput, defineModuleAction, moduleActionInputError } from '@codexia/module-runtime/module-actions';
import { z } from 'zod/v4';
import { SnapshotIndexCache } from './index-cache.js';
import { MAX_STATE_FILE_BYTES, MAX_TERM_LENGTH } from './limits.js';
import { combineTerms, nativeTerms, searchableTerms } from './native-terms.js';
import { createReadingActions } from './reading-actions.js';
import { type SearchMode, searchDocuments, searchTerms } from './search-ranking.js';
import {
  normalizeTerm,
  parseTermRegistry,
  resolveTermSpans,
  type SearchTerm,
  TERM_REGISTRY_PATH,
  type TermRegistry,
} from './terminology.js';

const MAX_VISIBLE_TEXT = 24_000;
const NLP_TOKENIZER_CAPABILITY = 'nlp.tokenizer';
const SEMANTIC_EMBEDDING_CAPABILITY = 'semantic.embedding';

interface NlpTokenizerPort {
  analyze(
    text: string,
    snapshot: ModuleActionContext['reader']['snapshot'],
    signal: AbortSignal,
  ): Promise<{ tokens: Array<{ surface: string; pos?: string }> }>;
}

const queryMessage = `query must contain 1 to ${MODULE_SEARCH_QUERY_MAX_LENGTH} characters`;
const scopeMessage = 'scope must be a repository path of at most 1024 characters';
const queryInput = declaredInput(
  z
    .object({
      query: z
        .string({ error: queryMessage })
        .max(MODULE_SEARCH_QUERY_MAX_LENGTH, queryMessage)
        .refine(query => query.trim() !== '', queryMessage),
      mode: z.enum(['fulltext', 'exact', 'prefix'], { error: 'mode must be fulltext, exact, or prefix' }).nullish(),
      limit: z
        .int({ error: 'limit must be between 1 and 100' })
        .min(1, 'limit must be between 1 and 100')
        .max(100, 'limit must be between 1 and 100')
        .nullish(),
      scope: z
        .string({ error: scopeMessage })
        .max(1024, scopeMessage)
        .refine(scope => !scope.trim() || isProjectPath(scope.trim()), 'Unsafe project path')
        .optional()
        .describe('Repository path to search within'),
      useNlp: z.boolean({ error: 'useNlp must be a boolean' }).optional(),
      includeSemantic: z.boolean({ error: 'includeSemantic must be a boolean' }).optional(),
    })
    .transform(({ query, mode, limit, scope, useNlp, includeSemantic }) => ({
      query: query.trim(),
      mode: (mode ?? 'fulltext') as SearchMode,
      limit: limit ?? 20,
      ...(scope?.trim() ? { scope: scope.trim() } : {}),
      useNlp: useNlp === true,
      includeSemantic: includeSemantic === true,
    })),
);

function isProjectPath(value: string): boolean {
  try {
    assertProjectPath(value);
    return true;
  } catch {
    return false;
  }
}

const textMessage = `text must be at most ${MAX_VISIBLE_TEXT} characters`;
const resolveInput = declaredInput(
  z.object({
    text: z.string({ error: textMessage }).max(MAX_VISIBLE_TEXT, textMessage).describe(`At most ${MAX_VISIBLE_TEXT} Unicode code points`),
  }),
);
const emptyInput = declaredInput(z.looseObject({}));

const termId = z.string({ error: 'id is invalid' }).regex(/^[A-Za-z0-9_-]{1,96}$/u, 'id is invalid');
const canonicalMessage = `canonical must contain 1 to ${MAX_TERM_LENGTH} characters`;
const aliasMessage = `aliases must contain at most 32 non-empty strings of at most ${MAX_TERM_LENGTH} characters`;
const projectPath = z
  .string({ error: 'targetPath is required' })
  .refine(isProjectPath, 'Unsafe project path')
  .describe('Repository path of the document that introduces the term');
const termProposalInput = declaredInput(
  z
    .object({
      id: termId.optional(),
      canonical: z
        .string({ error: canonicalMessage })
        .max(MAX_TERM_LENGTH, canonicalMessage)
        .refine(value => value.trim() !== '', canonicalMessage),
      aliases: z
        .array(
          z
            .string({ error: aliasMessage })
            .max(MAX_TERM_LENGTH, aliasMessage)
            .refine(value => value.trim() !== '', aliasMessage),
          { error: aliasMessage },
        )
        .max(32, aliasMessage)
        .optional(),
      targetPath: projectPath,
    })
    .transform(({ id, canonical, aliases, targetPath }) => ({
      ...(id === undefined ? {} : { id }),
      canonical: canonical.trim(),
      aliases: aliases ?? [],
      targetPath,
    })),
);
const termRemovalInput = declaredInput(z.object({ id: termId }));
const knowledgeLinkInput = declaredInput(
  z.object({
    knowledgeId: z.string({ error: 'Knowledge ID and target path required' }),
    targetPath: projectPath,
  }),
  'Knowledge terminology reference',
);

function serializeRegistry(registry: TermRegistry): string {
  return `${JSON.stringify(registry, null, 2)}\n`;
}

function utf8Bytes(content: string): number {
  return new TextEncoder().encode(content).byteLength;
}

/**
 * A removal must shrink the stored bytes even while the registry stays over the limit. Indenting a compactly stored
 * registry can grow it, so an indented form over the limit is replaced by the compact one.
 */
function removalRegistryContent(registry: TermRegistry): string {
  const content = serializeRegistry(registry);
  return utf8Bytes(content) <= MAX_STATE_FILE_BYTES ? content : `${JSON.stringify(registry)}\n`;
}

/** An addition or update must stay readable: the stored bytes are checked before anything is proposed. */
function boundedRegistryContent(registry: TermRegistry): string {
  const content = serializeRegistry(registry);
  if (utf8Bytes(content) > MAX_STATE_FILE_BYTES)
    throw moduleActionInputError('Search term registry would exceed its 1 MiB limit; remove terms first');
  return content;
}

/** Listing and removal pass no limit so an oversized registry can be shrunk; Core bounds what can be proposed. */
async function readRegistry(
  reader: SnapshotReader,
  maxBytes = MAX_STATE_FILE_BYTES,
): Promise<{ registry: TermRegistry; revision: string | null }> {
  const file = await reader.read(TERM_REGISTRY_PATH);
  if (!file) return { registry: { schemaVersion: 1, terms: [] }, revision: null };
  if (utf8Bytes(file.content) > maxBytes) throw new TypeError('Search term registry exceeds its 1 MiB limit');
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    throw new TypeError('Search term registry is invalid JSON');
  }
  return { registry: parseTermRegistry(parsed), revision: file.revision };
}

async function optionalNlpTokens(
  moduleContext: ModuleContext,
  context: ModuleActionContext,
  query: string,
): Promise<{ tokens: string[]; warning?: string }> {
  if (context.signal.aborted) throw context.signal.reason ?? Object.assign(new Error('Search was cancelled'), { code: 'job_cancelled' });
  try {
    const lease = await moduleContext.acquireCapability<NlpTokenizerPort>(NLP_TOKENIZER_CAPABILITY);
    try {
      const analysis = await lease.value.analyze(query, context.reader.snapshot, context.signal);
      const tokens = analysis.tokens
        .filter(
          token => typeof token.surface === 'string' && token.surface.trim().length > 1 && (!token.pos || token.pos.startsWith('名詞')),
        )
        .map(token => token.surface);
      return { tokens };
    } finally {
      await lease.release();
    }
  } catch (error) {
    if (context.signal.aborted) throw error;
    return { tokens: [], warning: 'nlp_tokenizer_unavailable' };
  }
}

/**
 * Native documents are stored under IDs. Their body is found by the authored title, and their metadata files are
 * internal projections that are not results of their own.
 */
function nativeDocumentIndex(reader: SnapshotReader): { titles: Map<string, string>; projections: Set<string> } {
  const titles = new Map<string, string>();
  const projections = new Set<string>();
  for (const document of reader.nativeStoryDocuments ?? []) {
    projections.add(document.metadataPath);
    if (typeof document.metadata.manuscript === 'string') titles.set(document.metadata.manuscript, document.title);
  }
  return { titles, projections };
}

export function createSearchActions(
  moduleContext: ModuleContext,
  indexes: SnapshotIndexCache,
  registries = new Map<string, Promise<TermRegistry>>(),
): ModuleAction[] {
  const registryFor = (reader: SnapshotReader): Promise<TermRegistry> => {
    const key = snapshotKey(reader.snapshot);
    const cached = registries.get(key);
    if (cached) return cached;
    const pending = readRegistry(reader).then(({ registry }) => registry);
    registries.set(key, pending);
    for (const oldest of registries.keys()) {
      if (registries.size <= 4) break;
      registries.delete(oldest);
    }
    void pending.catch(() => {
      if (registries.get(key) === pending) registries.delete(key);
    });
    return pending;
  };

  return [
    ...createReadingActions(),
    defineModuleAction('search.query', 'compute', queryInput, async (raw, context) => {
      const input = raw as ReturnType<typeof queryInput.parse>;
      const index = await indexes.get(context.reader, context.signal);
      const warnings: string[] = [];
      let queryHints: string[] = [];
      if (input.useNlp) {
        const enhanced = await optionalNlpTokens(moduleContext, context, input.query);
        queryHints = enhanced.tokens;
        if (enhanced.warning) warnings.push(enhanced.warning);
      }
      let registry: TermRegistry = { schemaVersion: 1, terms: [] };
      try {
        registry = await registryFor(context.reader);
      } catch {
        warnings.push('term_registry_unavailable');
      }
      if (index.oversizedPaths.size > 0) warnings.push(`search_documents_skipped_oversized:${index.oversizedPaths.size}`);
      const native = nativeDocumentIndex(context.reader);
      const documents = [...index.documents.values()].filter(document => !native.projections.has(document.path));
      const lexical = searchDocuments(documents, input.query, input.mode, input.limit, input.scope, queryHints, native.titles);
      let termHits: ReturnType<typeof searchTerms> = [];
      try {
        const knowledge = await nativeTerms(context.reader, registry);
        termHits = searchTerms(searchableTerms(combineTerms(registry, knowledge)), index.revisions, input.query, input.mode, input.scope);
        if (knowledge.truncated) warnings.push('knowledge_inventory_truncated');
      } catch {
        warnings.push('knowledge_terminology_unavailable');
      }
      let semanticResults: unknown[] = [];
      if (input.includeSemantic) {
        const result = await context.invoke(
          'semantic.search',
          { query: input.query, mode: 'scene', limit: input.limit, ...(input.scope ? { scope: input.scope } : {}) },
          context.signal,
        );
        if (result.ok) {
          const data = result.data as { results?: unknown[]; warning?: unknown };
          // Without vectors semantic.search still succeeds with lexical matches, which are not semantic candidates.
          if (data.warning === 'semantic_index_missing_or_model_unavailable') warnings.push(`semantic_unavailable:${data.warning}`);
          else semanticResults = Array.isArray(data.results) ? data.results : [];
        } else warnings.push(`semantic_unavailable:${result.error.code}`);
      }
      const hits = [...lexical, ...termHits]
        .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path) || left.title.localeCompare(right.title))
        .slice(0, input.limit);
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: {
          indexSnapshot: index.snapshot,
          results: hits,
          semanticResults,
          warnings,
          indexedDocuments: documents.length,
          indexBytes: index.bytes,
        },
      } as ActionResult;
    }),
    defineModuleAction('search.terms.list', 'read', emptyInput, async (_raw, context) => {
      let registry: TermRegistry;
      let warning: string | undefined;
      try {
        registry = await registryFor(context.reader);
      } catch {
        try {
          ({ registry } = await readRegistry(context.reader, Number.POSITIVE_INFINITY));
          warning = 'term_registry_oversized';
        } catch {
          registry = { schemaVersion: 1, terms: [] };
          warning = 'term_registry_unavailable';
        }
      }
      const paths = await indexes.documentPaths(context.reader, context.signal);
      let terms: ReturnType<typeof combineTerms> = registry.terms;
      let nativeAvailable = false;
      try {
        const native = await nativeTerms(context.reader, registry);
        nativeAvailable = native.available;
        terms = combineTerms(registry, native);
        if (native.truncated) warning ??= 'knowledge_inventory_truncated';
      } catch {
        warning ??= 'knowledge_terminology_unavailable';
        terms = registry.terms.map(term => ({ ...term, candidateOnly: true }));
      }
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: {
          terms: terms.map(term => ({ ...term, targetAvailable: !term.candidateOnly && paths.has(term.targetPath) })),
          knowledgeAvailable: nativeAvailable,
          knowledgeReferences: registry.knowledgeReferences ?? [],
          ...(warning ? { warning } : {}),
        },
      } as ActionResult;
    }),
    defineModuleAction('search.terms.resolve', 'read', resolveInput, async (raw, context) => {
      const input = raw as ReturnType<typeof resolveInput.parse>;
      let registry: TermRegistry;
      let warning: string | undefined;
      try {
        registry = await registryFor(context.reader);
      } catch {
        registry = { schemaVersion: 1, terms: [] };
        warning = 'term_registry_unavailable';
      }
      const paths = await indexes.documentPaths(context.reader, context.signal);
      let terms: ReturnType<typeof combineTerms> = registry.terms;
      try {
        const native = await nativeTerms(context.reader, registry);
        terms = combineTerms(registry, native);
        if (native.truncated) warning = 'knowledge_inventory_truncated';
      } catch {
        warning = 'knowledge_terminology_unavailable';
        terms = registry.terms.map(term => ({ ...term, candidateOnly: true }));
      }
      const resolved = resolveTermSpans(input.text, terms, paths);
      return { ok: true, snapshot: context.reader.snapshot, data: { ...resolved, ...(warning ? { warning } : {}) } } as ActionResult;
    }),
    defineModuleAction('search.terms.propose', 'propose', termProposalInput, async (raw, context) => {
      const input = raw as ReturnType<typeof termProposalInput.parse>;
      const paths = await indexes.documentPaths(context.reader, context.signal);
      if (!paths.has(input.targetPath))
        throw Object.assign(new Error('Term target is not an available document in this snapshot'), { code: 'term_target_unavailable' });
      const { registry, revision } = await readRegistry(context.reader);
      if (input.id?.startsWith('knowledge-')) throw moduleActionInputError('Knowledge aliases are managed in the Knowledge inspector');
      const id =
        input.id ??
        registry.terms.find(term => normalizeTerm(term.canonical) === normalizeTerm(input.canonical))?.id ??
        `term-${randomUUID()}`;
      const target = await context.reader.read(input.targetPath);
      if (!target) throw Object.assign(new Error('Term target is unavailable in this snapshot'), { code: 'term_target_unavailable' });
      const nextTerm: SearchTerm = { id, canonical: input.canonical, aliases: input.aliases, targetPath: input.targetPath };
      const terms = [...registry.terms.filter(term => term.id !== id), nextTerm].sort((left, right) => left.id.localeCompare(right.id));
      const next = parseTermRegistry({ ...registry, terms });
      const content = boundedRegistryContent(next);
      const term = next.terms.find(candidate => candidate.id === id);
      if (!term) throw new Error('Term was not retained in the normalized registry');
      const operation: ChangeOperation = {
        id: `search-${randomUUID()}`,
        generation: 0,
        projectId: context.reader.snapshot.projectId,
        baseProjectVersion: context.reader.snapshot.projectVersion,
        effect: 'metadata',
        reads: [
          { path: TERM_REGISTRY_PATH, revision },
          { path: input.targetPath, revision: target.revision },
        ],
        writes: [{ path: TERM_REGISTRY_PATH, revision, content }],
        message: `Update terminology entry: ${term.canonical}`,
      };
      const proposal = await context.propose(
        [operation],
        [
          {
            id: randomUUID(),
            snapshot: context.reader.snapshot,
            module: 'search',
            kind: 'term_registry_update',
            paths: [
              { path: TERM_REGISTRY_PATH, revision },
              { path: input.targetPath, revision: target.revision },
            ],
            details: { termId: id, canonical: term.canonical, aliases: term.aliases, targetPath: term.targetPath },
          },
        ],
      );
      registries.delete(snapshotKey(context.reader.snapshot));
      return { ok: true, snapshot: context.reader.snapshot, data: { term, proposal } } as ActionResult;
    }),
    defineModuleAction('search.terms.linkKnowledge', 'propose', knowledgeLinkInput, async (raw, context) => {
      const input = raw as { knowledgeId: string; targetPath: string };
      if (!context.reader.knowledge) {
        return {
          ok: false,
          snapshot: context.reader.snapshot,
          error: {
            code: 'snapshot_unavailable',
            message: 'Knowledge terminology is unavailable for this snapshot',
            retryable: false,
          },
        };
      }
      const { registry, revision } = await readRegistry(context.reader);
      const native = await nativeTerms(context.reader, registry);
      if (!native.revision || native.nodeTruncated || !native.terms.some(term => term.knowledgeId === input.knowledgeId))
        throw moduleActionInputError('Confirmed Knowledge unavailable');
      if (!(await indexes.documentPaths(context.reader, context.signal)).has(input.targetPath))
        throw moduleActionInputError('Target document unavailable');
      const target = await context.reader.read(input.targetPath);
      if (!target) throw moduleActionInputError('Target document unavailable');
      const next = parseTermRegistry({
        ...registry,
        knowledgeReferences: [...(registry.knowledgeReferences ?? []).filter(ref => ref.knowledgeId !== input.knowledgeId), input],
      });
      const reads = [
        { path: TERM_REGISTRY_PATH, revision },
        { path: input.targetPath, revision: target.revision },
      ];
      const operation: ChangeOperation = {
        id: `search-${randomUUID()}`,
        generation: 0,
        projectId: context.reader.snapshot.projectId,
        baseProjectVersion: context.reader.snapshot.projectVersion,
        effect: 'metadata',
        reads,
        readKnowledgeRevision: native.revision,
        writes: [{ path: TERM_REGISTRY_PATH, revision, content: boundedRegistryContent(next) }],
        message: 'Link Knowledge terminology to document',
      };
      const proposal = await context.propose([operation]);
      return { ok: true, snapshot: context.reader.snapshot, data: { reference: input, proposal } } as ActionResult;
    }),
    defineModuleAction('search.terms.remove', 'propose', termRemovalInput, async (raw, context) => {
      const input = raw as ReturnType<typeof termRemovalInput.parse>;
      const { registry, revision } = await readRegistry(context.reader, Number.POSITIVE_INFINITY);
      const existing = registry.terms.find(term => term.id === input.id);
      const ref = registry.knowledgeReferences?.find(ref => `knowledge-${ref.knowledgeId}` === input.id);
      const canonical = existing?.canonical ?? ref?.knowledgeId;
      if (canonical === undefined) throw Object.assign(new Error('Search term was not found'), { code: 'term_not_found' });
      const next = parseTermRegistry({
        ...registry,
        terms: registry.terms.filter(term => term.id !== input.id),
        knowledgeReferences: (registry.knowledgeReferences ?? []).filter(item => item !== ref),
      });
      const content = removalRegistryContent(next);
      const operation: ChangeOperation = {
        id: `search-${randomUUID()}`,
        generation: 0,
        projectId: context.reader.snapshot.projectId,
        baseProjectVersion: context.reader.snapshot.projectVersion,
        effect: 'metadata',
        reads: [{ path: TERM_REGISTRY_PATH, revision }],
        writes: [{ path: TERM_REGISTRY_PATH, revision, content }],
        message: `Remove terminology entry: ${canonical}`,
      };
      const proposal = await context.propose(
        [operation],
        [
          {
            id: randomUUID(),
            snapshot: context.reader.snapshot,
            module: 'search',
            kind: 'term_registry_remove',
            paths: [{ path: TERM_REGISTRY_PATH, revision }],
            details: { termId: input.id, canonical },
          },
        ],
      );
      registries.delete(snapshotKey(context.reader.snapshot));
      return { ok: true, snapshot: context.reader.snapshot, data: { removed: input.id, proposal } } as ActionResult;
    }),
  ];
}

export const searchManifest: ModuleManifest = {
  id: 'search',
  version: '0.1.0',
  contractVersion: 1,
  dependencies: [],
  provides: [],
  requires: [],
  optionalRequires: [NLP_TOKENIZER_CAPABILITY, SEMANTIC_EMBEDDING_CAPABILITY],
  serverEntry: './dist/index.js',
  browserEntry: './dist/browser.js',
  statePaths: ['meta/scriptorium/modules/search'],
  locality: 'local',
};

export function createSearchDefinition(context: ModuleContext): ModuleDefinition {
  const indexes = new SnapshotIndexCache();
  const registries = new Map<string, Promise<TermRegistry>>();
  return {
    manifest: searchManifest,
    actions: createSearchActions(context, indexes, registries),
    ui: [
      {
        id: 'search.panel',
        module: 'search',
        title: '全文検索',
        category: 'research',
        summary: '作品全体の本文を検索する',
        action: 'search.query',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace', 'editor'],
        multipleInstances: false,
      },
      {
        id: 'search.terms',
        module: 'search',
        title: '用語辞典',
        category: 'research',
        summary: '用語と別名、読みを管理する',
        action: 'search.terms.list',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace', 'editor', 'reading'],
        multipleInstances: false,
      },
      {
        id: 'search.terms.adornment',
        module: 'search',
        title: '用語リンク',
        category: 'research',
        summary: '本文の用語に参照を付ける',
        action: 'search.terms.resolve',
        contractVersion: 1,
        kind: 'editor-adornment',
        contexts: ['editor', 'reading'],
        multipleInstances: false,
      },
    ],
    async dispose() {
      indexes.clear();
      registries.clear();
    },
  };
}
