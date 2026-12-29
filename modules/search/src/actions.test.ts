import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertChangeOperation,
  type ChangeOperation,
  type KnowledgeProjectionEntry,
  MODULE_SEARCH_QUERY_MAX_LENGTH,
  type ModuleAction,
  type ModuleActionContext,
  type ModuleContext,
  type SnapshotId,
  type SnapshotReader,
} from '@codexia/contracts';
import { createSearchActions, createSearchDefinition } from './actions.js';
import { SnapshotIndexCache } from './index-cache.js';
import { parseTermRegistry, TERM_REGISTRY_PATH } from './terminology.js';

const snapshot: SnapshotId = {
  projectId: 'search-fixture',
  projectVersion: 11,
};

function revision(value: string): string {
  let hash = 0x811c9dc5;
  for (const character of value) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0').repeat(8);
}

function first<Item>(items: readonly Item[]): Item {
  const [item] = items;
  assert.ok(item !== undefined);
  return item;
}

function makeReader(values: Record<string, string>, selectedSnapshot = snapshot): SnapshotReader {
  const files = new Map(Object.entries(values).map(([path, content]) => [path, { content, revision: revision(content) }]));
  return {
    snapshot: selectedSnapshot,
    async read(path) {
      return files.get(path) ?? null;
    },
    async list(prefix) {
      return [...files.keys()].filter(path => path === prefix || path.startsWith(`${prefix}/`));
    },
    async listRevisions(prefix) {
      return [...files]
        .filter(([path]) => path === prefix || path.startsWith(`${prefix}/`))
        .map(([path, file]) => ({ path, revision: file.revision }));
    },
  };
}

function actionContext(
  reader: SnapshotReader,
  options: {
    invoke?: ModuleActionContext['invoke'];
    propose?: ModuleActionContext['propose'];
  } = {},
): ModuleActionContext {
  return {
    projectId: 'search-fixture',
    reader,
    signal: new AbortController().signal,
    async invoke(id, input, signal) {
      return options.invoke
        ? options.invoke(id, input, signal)
        : { ok: false, snapshot, error: { code: 'missing_action', message: 'missing', retryable: false } };
    },
    async listActions() {
      return [];
    },
    async linkedReader() {
      throw new Error('unused');
    },
    async propose(operations, evidence, proposalId) {
      if (options.propose) return options.propose(operations, evidence, proposalId);
      throw new Error('unexpected proposal');
    },
    async runJob() {
      throw new Error('unused');
    },
  };
}

function findAction(actions: ModuleAction[], id: string): ModuleAction {
  const action = actions.find(candidate => candidate.id === id);
  assert.ok(action, `expected action ${id}`);
  return action;
}

function moduleContext(onAcquire: ModuleContext['acquireCapability']): ModuleContext {
  return {
    cacheDirectory: '/tmp/search-test',
    signal: new AbortController().signal,
    acquireCapability: onAcquire,
    async createWorkerService() {
      throw new Error('search is model-free');
    },
  };
}

test('lexical search does not activate optional NLP or Semantic providers unless requested', async () => {
  let capabilityRequests = 0;
  const module = createSearchDefinition(
    moduleContext(async () => {
      capabilityRequests += 1;
      throw new Error('provider is disabled');
    }),
  );
  assert.equal(capabilityRequests, 0, 'module registration must not load optional capabilities');
  assert.deepEqual(module.manifest.dependencies, []);
  assert.deepEqual(module.manifest.optionalRequires, ['nlp.tokenizer', 'semantic.embedding']);
  assert.equal(module.ui.find(({ id }) => id === 'search.terms')?.contexts?.includes('workspace'), true);
  assert.equal(module.ui.find(({ id }) => id === 'search.terms.adornment')?.kind, 'editor-adornment');
  let semanticRequests = 0;
  const context = actionContext(makeReader({ 'manuscript/vol-main/ch-main-1/sc-1.md': 'The moonlit harbor is quiet.' }), {
    async invoke(id, input, signal) {
      semanticRequests += 1;
      assert.equal(id, 'semantic.search');
      assert.equal((input as { query: string }).query, 'moonlit harbor');
      assert.equal(signal?.aborted, false);
      return { ok: false, snapshot, error: { code: 'missing_action', message: 'disabled', retryable: false } };
    },
  });
  const query = findAction(module.actions, 'search.query');
  assert.throws(() => query.inputSchema.parse({ query: 'harbor', scope: ' ../outside' }), /Unsafe project path/u);
  const basic = await query.invoke(query.inputSchema.parse({ query: 'moonlit harbor' }), context);
  assert.equal(basic.ok, true);
  if (basic.ok) assert.equal((basic.data as { results: unknown[] }).results.length, 1);
  assert.equal(capabilityRequests, 0);
  assert.equal(semanticRequests, 0);

  const enhanced = await query.invoke(query.inputSchema.parse({ query: 'moonlit harbor', useNlp: true }), context);
  assert.equal(enhanced.ok, true);
  if (enhanced.ok) assert.deepEqual((enhanced.data as { warnings: string[] }).warnings, ['nlp_tokenizer_unavailable']);
  assert.equal(capabilityRequests, 1);
  assert.equal(semanticRequests, 0);

  let semanticScope: unknown;
  const originalInvoke = context.invoke;
  context.invoke = async (id, input, signal) => {
    if (id === 'semantic.search') semanticScope = (input as { scope?: unknown }).scope;
    return originalInvoke(id, input, signal);
  };
  const semantic = await query.invoke(
    query.inputSchema.parse({ query: 'moonlit harbor', scope: 'manuscript/vol-main', includeSemantic: true }),
    context,
  );
  assert.equal(semantic.ok, true);
  if (semantic.ok) assert.deepEqual((semantic.data as { warnings: string[] }).warnings, ['semantic_unavailable:missing_action']);
  assert.equal(semanticRequests, 1);
  assert.equal(semanticScope, 'manuscript/vol-main');

  const candidate = { sceneId: 'sc-1' };
  for (const { warning, semanticResults, warnings } of [
    { warning: undefined, semanticResults: [candidate], warnings: [] },
    {
      warning: 'semantic_index_missing_or_model_unavailable',
      semanticResults: [],
      warnings: ['semantic_unavailable:semantic_index_missing_or_model_unavailable'],
    },
  ]) {
    context.invoke = async () => ({ ok: true, snapshot, data: { results: [candidate], ...(warning ? { warning } : {}) } });
    const answered = await query.invoke(query.inputSchema.parse({ query: 'moonlit harbor', includeSemantic: true }), context);
    assert.ok(answered.ok);
    const data = answered.data as { results: unknown[]; semanticResults: unknown[]; warnings: string[] };
    assert.equal(data.results.length, 1);
    assert.deepEqual(data.semanticResults, semanticResults);
    assert.deepEqual(data.warnings, warnings);
  }
  await module.dispose();
});

test('terminology changes are emitted only as revision-guarded dictionary proposals', async () => {
  const reader = makeReader({ 'manuscript/vol-main/ch-main-1/sc-1.md': 'A blue harbor.' });
  let proposed: ChangeOperation[] = [];
  let evidence: Parameters<ModuleActionContext['propose']>[1];
  const context = actionContext(reader, {
    propose: async (operations, rows) => {
      proposed = operations;
      evidence = rows;
      return { id: 'proposal-1', snapshot, operations, source: 'module' };
    },
  });
  const actions = createSearchActions(
    moduleContext(async () => {
      throw new Error('unused');
    }),
    new SnapshotIndexCache(),
  );
  const proposal = await findAction(actions, 'search.terms.propose').invoke(
    findAction(actions, 'search.terms.propose').inputSchema.parse({
      canonical: 'Blue Harbor',
      aliases: [' Harbor ', 'Harbor', 'Blue Harbor'],
      targetPath: 'manuscript/vol-main/ch-main-1/sc-1.md',
    }),
    context,
  );
  assert.equal(proposal.ok, true);
  assert.equal(proposed.length, 1);
  assert.deepEqual(
    first(proposed).writes.map(({ path }) => path),
    [TERM_REGISTRY_PATH],
  );
  assert.deepEqual(first(proposed).reads, [
    { path: TERM_REGISTRY_PATH, revision: null },
    { path: 'manuscript/vol-main/ch-main-1/sc-1.md', revision: revision('A blue harbor.') },
  ]);
  assert.equal(first(proposed).effect, 'metadata');
  assert.doesNotThrow(() => assertChangeOperation(proposed[0]));
  const written = parseTermRegistry(JSON.parse(first(first(proposed).writes).content ?? '')).terms;
  assert.deepEqual(first(written).aliases, ['Harbor']);
  assert.deepEqual((proposal.ok && (proposal.data as { term: unknown }).term) || null, first(written));
  assert.equal(
    evidence?.[0]?.paths.some(({ path }) => path === 'manuscript/vol-main/ch-main-1/sc-1.md'),
    true,
  );
});

test('term and query lengths count Unicode code points through proposal and registry reload', async () => {
  const target = 'manuscript/vol-main/ch-main-1/sc-1.md';
  let written = '';
  const actions = createSearchActions(
    moduleContext(async () => {
      throw new Error('unused');
    }),
    new SnapshotIndexCache(),
  );
  const propose = findAction(actions, 'search.terms.propose');
  // Supplementary-plane characters take two UTF-16 units each.
  const longest = '𠮷'.repeat(256);
  await propose.invoke(
    propose.inputSchema.parse({ canonical: longest, aliases: [longest], targetPath: target }),
    actionContext(makeReader({ [target]: 'A blue harbor.' }), {
      propose: async operations => {
        written = first(first(operations).writes).content ?? '';
        return { id: 'proposal-1', snapshot, operations, source: 'module' };
      },
    }),
  );
  assert.deepEqual(
    parseTermRegistry(JSON.parse(written)).terms.map(term => term.canonical),
    [longest],
  );
  assert.throws(() => propose.inputSchema.parse({ canonical: `${longest}𠮷`, targetPath: target }), /256 characters/u);
  const query = findAction(actions, 'search.query').inputSchema;
  const longestQuery = '𠮷'.repeat(MODULE_SEARCH_QUERY_MAX_LENGTH);
  assert.doesNotThrow(() => query.parse({ query: longestQuery }));
  assert.throws(() => query.parse({ query: `${longestQuery}𠮷` }), new RegExp(`${MODULE_SEARCH_QUERY_MAX_LENGTH} characters`, 'u'));
});

test('a term registry never grows past 1 MiB and an oversized one can still be listed and shrunk', async () => {
  const targetPath = 'documents/a.md';
  const limit = 1024 * 1024;
  const serialize = (terms: unknown[]) => `${JSON.stringify({ schemaVersion: 1, terms }, null, 2)}\n`;
  const term = (index: number, aliases: string[]) => ({ id: `term-${index}`, canonical: `用語${index}`, aliases, targetPath });
  const wide = Array.from({ length: 160 }, (_, index) =>
    term(
      index,
      Array.from({ length: 8 }, (_, alias) => 'あ'.repeat(250) + alias),
    ),
  );
  const added = { id: 'term-last', canonical: 'last', targetPath };
  // Pad with ASCII aliases until adding `added` with one alias of `size` characters lands on the wanted byte count.
  const fill = Array.from({ length: 1000 }, (_, index) => term(1000 + index, ['a']));
  let count = 0;
  while (Buffer.byteLength(serialize([...wide, ...fill.slice(0, count + 1), { ...added, aliases: ['x'] }])) < limit) count += 1;
  const current = [...wide, ...fill.slice(0, count)];
  const exact = limit - Buffer.byteLength(serialize([...current, { ...added, aliases: ['x'] }])) + 1;
  assert.ok(exact > 0 && exact < 256);

  const actions = () =>
    createSearchActions(
      moduleContext(async () => {
        throw new Error('unused');
      }),
      new SnapshotIndexCache(),
    );
  let proposed: ChangeOperation[] = [];
  const run = (registry: string, id: string, input: unknown) => {
    const action = findAction(actions(), id);
    return action.invoke(
      action.inputSchema.parse(input),
      actionContext(makeReader({ [targetPath]: 'a', [TERM_REGISTRY_PATH]: registry }), {
        async propose(operations) {
          proposed = operations;
          return { id: 'proposal', snapshot, operations, source: 'module' };
        },
      }),
    );
  };

  await run(serialize(current), 'search.terms.propose', { ...added, aliases: ['b'.repeat(exact)] });
  const stored = first(first(proposed).writes).content ?? '';
  assert.equal(Buffer.byteLength(stored), limit);
  const reread = await run(stored, 'search.terms.list', {});
  assert.ok(reread.ok);
  assert.equal((reread.data as { warning?: string }).warning, undefined);

  proposed = [];
  await assert.rejects(
    () => run(serialize(current), 'search.terms.propose', { ...added, aliases: ['b'.repeat(exact + 1)] }),
    (error: unknown) => (error as { code?: string }).code === 'invalid_input',
  );
  assert.equal(proposed.length, 0);

  const oversized = serialize([...wide, ...Array.from({ length: 16 }, (_, index) => term(2000 + index, first(wide).aliases))]);
  assert.ok(Buffer.byteLength(oversized) > limit);
  const listed = await run(oversized, 'search.terms.list', {});
  assert.ok(listed.ok);
  const data = listed.data as { terms: unknown[]; warning?: string };
  assert.equal(data.terms.length, 176);
  assert.equal(data.warning, 'term_registry_oversized');
  const removed = await run(oversized, 'search.terms.remove', { id: 'term-0' });
  assert.ok(removed.ok);
  const shrunk = first(first(proposed).writes).content ?? '';
  assert.ok(Buffer.byteLength(shrunk) < Buffer.byteLength(oversized));
  assert.ok(Buffer.byteLength(shrunk) > limit, 'a single removal is accepted even when it is not yet enough');

  // Stored compactly, this registry would grow if the removal result were indented.
  const short = Array.from({ length: 32 }, (_, alias) => `a${alias}`);
  const compact = JSON.stringify({ schemaVersion: 1, terms: Array.from({ length: 4800 }, (_, index) => term(index, short)) });
  assert.ok(Buffer.byteLength(compact) > limit);
  assert.ok((await run(compact, 'search.terms.remove', { id: 'term-0' })).ok);
  assert.ok(Buffer.byteLength(first(first(proposed).writes).content ?? '') < Buffer.byteLength(compact));
});

async function resolveTermSpans(text: string, terms: Array<{ id: string; canonical: string }>) {
  const targetPath = 'manuscript/vol-main/ch-main-1/sc-1.md';
  const reader = makeReader({
    [targetPath]: text,
    [TERM_REGISTRY_PATH]: JSON.stringify({
      schemaVersion: 1,
      terms: terms.map(term => ({ ...term, aliases: [], targetPath })),
    }),
  });
  const actions = createSearchActions(
    moduleContext(async () => {
      throw new Error('unused');
    }),
    new SnapshotIndexCache(),
  );
  const resolve = findAction(actions, 'search.terms.resolve');
  const out = await resolve.invoke(resolve.inputSchema.parse({ text }), actionContext(reader));
  assert.ok(out.ok);
  return out.data as { spans: Array<{ start: number; end: number; termId: string }>; ambiguities: unknown[] };
}

test('search.terms.resolve applies whole-string Unicode normalization and preserves original UTF-16 spans', async () => {
  const text = 'ΟΣ / ος / 😀ΟΣ';
  const data = await resolveTermSpans(text, [{ id: 'greek-term', canonical: 'ΟΣ' }]);
  assert.deepEqual(
    data.spans.map(({ start, end }) => ({ start, end })),
    [
      { start: 0, end: 2 },
      { start: 5, end: 7 },
      { start: 12, end: 14 },
    ],
  );
  assert.deepEqual(
    data.spans.map(({ start, end, termId }) => [termId, text.slice(start, end)]),
    [
      ['greek-term', 'ΟΣ'],
      ['greek-term', 'ος'],
      ['greek-term', 'ΟΣ'],
    ],
  );
  assert.deepEqual(data.ambiguities, []);
});

test('search.terms.resolve preserves source spans after compatibility composition across graphemes', async () => {
  const text = 'ㄱㅏ / 東京 / 😀東京 / ㍿';
  const data = await resolveTermSpans(text, [
    { id: 'hangul', canonical: '가' },
    { id: 'tokyo', canonical: '東京' },
    { id: 'company', canonical: '株式会社' },
  ]);
  assert.deepEqual(
    data.spans.map(({ start, end, termId }) => [termId, text.slice(start, end)]),
    [
      ['hangul', 'ㄱㅏ'],
      ['tokyo', '東京'],
      ['tokyo', '東京'],
      ['company', '㍿'],
    ],
  );
});

test('module disposal aborts and invalidates active index work', async () => {
  let release!: () => void;
  let started!: () => void;
  const blocked = new Promise<void>(resolve => {
    release = resolve;
  });
  const readStarted = new Promise<void>(resolve => {
    started = resolve;
  });
  const reader = makeReader({ 'manuscript/vol-main/ch-main-1/sc-1.md': 'A blue harbor.' });
  const originalReadMany = reader.read.bind(reader);
  reader.read = async path => {
    if (path.startsWith('manuscript/')) {
      started();
      await blocked;
    }
    return originalReadMany(path);
  };
  const definition = createSearchDefinition(
    moduleContext(async () => {
      throw new Error('unused');
    }),
  );
  const query = findAction(definition.actions, 'search.query');
  const pending = query.invoke(query.inputSchema.parse({ query: 'harbor' }), actionContext(reader));
  await readStarted;
  await definition.dispose();
  release();
  await assert.rejects(pending, (error: unknown) => (error as { code?: string }).code === 'job_cancelled');
});

function knowledgeEntry(
  id: string,
  name: string,
  status = 'confirmed',
  aliases: Array<{ surface: string; status: string; scope: string | null }> = [],
  aliasLimitReached = false,
): KnowledgeProjectionEntry {
  return {
    node: { id, name, status, deletedAt: null, type: 'lore', attributes: {} },
    aliases: aliases.map(alias => ({ ...alias, nodeId: id })),
    aliasLimitReached,
    relations: [],
    evidence: [],
    relationLimitReached: false,
    evidenceLimitReached: false,
  };
}

function withKnowledge(reader: SnapshotReader, entries: readonly KnowledgeProjectionEntry[], digest: string): SnapshotReader {
  return {
    ...reader,
    knowledge: {
      source: { kind: 'knowledge-projection', snapshot: reader.snapshot, revision: digest },
      entries,
      documentMappings: [],
      nodeLimitReached: false,
    },
  };
}

test('native Knowledge references store only identity and path, resolve aliases from pinned snapshot, and retain ambiguity', async () => {
  const a = '11111111-1111-4111-8111-111111111111',
    b = '22222222-2222-4222-8222-222222222222',
    retired = '33333333-3333-4333-8333-333333333333';
  const path = 'documents/scene.md';
  const entries = [
    knowledgeEntry(a, '青い塔', 'confirmed', [
      { surface: '塔', status: 'confirmed', scope: null },
      { surface: '北塔', status: 'ambiguous', scope: null },
      { surface: '司令塔', status: 'confirmed', scope: 'chapter' },
    ]),
    knowledgeEntry(b, '赤い塔', 'confirmed', [{ surface: '塔', status: 'confirmed', scope: null }]),
    knowledgeEntry(retired, '退役', 'retired'),
  ];
  const registry = { schemaVersion: 1, terms: [], knowledgeReferences: [{ knowledgeId: a, targetPath: path }] };
  const values = { [path]: '青い塔', [TERM_REGISTRY_PATH]: JSON.stringify(registry) };
  const knowledgeRevision = 'a'.repeat(64);
  const actions = createSearchActions(
    moduleContext(async () => {
      throw Error('unused');
    }),
    new SnapshotIndexCache(),
  );
  let proposed: ChangeOperation[] = [];
  const reader = withKnowledge(makeReader(values), entries, knowledgeRevision);
  const context = actionContext(reader, {
    async propose(operations) {
      proposed = operations;
      return { id: 'link', snapshot, operations, source: 'module' };
    },
  });
  const resolve = findAction(actions, 'search.terms.resolve');
  const out = await resolve.invoke(resolve.inputSchema.parse({ text: '😀青い塔、塔、北塔、司令塔、赤い塔、退役' }), context);
  assert.equal(out.ok, true);
  if (out.ok) {
    const result = out.data as {
      spans: Array<{ start: number; end: number; termId: string }>;
      ambiguities: Array<{ alias: string; termIds: string[] }>;
      candidates: Array<{ termId: string }>;
    };
    assert.deepEqual(
      result.spans.map(s => s.termId),
      [`knowledge-${a}`],
    );
    assert.equal(first(result.spans).start, 2);
    assert.equal(result.ambiguities.find(x => x.alias === '塔')?.termIds.length, 2);
    assert.ok(result.ambiguities.some(x => x.alias === '北塔'));
    assert.ok(result.ambiguities.some(x => x.alias === '司令塔'));
    assert.deepEqual(
      result.candidates.map(x => x.termId),
      [`knowledge-${b}`],
    );
  }
  const link = findAction(actions, 'search.terms.linkKnowledge');
  const linked = await link.invoke(link.inputSchema.parse({ knowledgeId: b, targetPath: path }), context);
  assert.equal(linked.ok, true);
  const stored = JSON.parse(first(first(proposed).writes).content ?? '');
  assert.deepEqual(stored.knowledgeReferences, [
    { knowledgeId: a, targetPath: path },
    { knowledgeId: b, targetPath: path },
  ]);
  assert.doesNotMatch(JSON.stringify(stored), /青い塔|赤い塔|aliases/);
  assert.equal(first(proposed).readKnowledgeRevision, knowledgeRevision);
  assert.deepEqual(
    first(proposed).reads.map(({ path }) => path),
    [TERM_REGISTRY_PATH, path],
  );
  assert.doesNotThrow(() => assertChangeOperation(proposed[0]));
  await assert.rejects(
    () => link.invoke(link.inputSchema.parse({ knowledgeId: retired, targetPath: path }), context),
    /Confirmed Knowledge unavailable/,
  );
  // New snapshot changes the authoritative aliases; the reference stays unchanged.
  const nextSnapshot = { ...snapshot, projectVersion: 12 };
  const changed = withKnowledge(makeReader(values, nextSnapshot), [knowledgeEntry(a, '新しい塔'), ...entries.slice(1, 2)], 'b'.repeat(64));
  const text = '青い塔、新しい塔';
  const result = await resolve.invoke(resolve.inputSchema.parse({ text }), actionContext(changed));
  assert.ok(result.ok);
  assert.deepEqual(result.snapshot, nextSnapshot);
  const resultSpans = (result.data as { spans: Array<{ start: number; end: number }> }).spans;
  assert.deepEqual(
    resultSpans.map(({ start, end }) => text.slice(start, end)),
    ['新しい塔'],
  );
});

test('incomplete bounded alias inventory fails closed for automatic Knowledge links', async () => {
  const a = '11111111-1111-4111-8111-111111111111',
    b = '22222222-2222-4222-8222-222222222222';
  const path = 'documents/scene.md';
  const values = {
    [path]: '塔',
    [TERM_REGISTRY_PATH]: JSON.stringify({ schemaVersion: 1, terms: [], knowledgeReferences: [{ knowledgeId: a, targetPath: path }] }),
  };
  const entries = [
    knowledgeEntry(a, '青い塔', 'confirmed', [{ surface: '塔', status: 'confirmed', scope: null }]),
    knowledgeEntry(b, '赤い塔', 'confirmed', [], true),
  ];
  const actions = createSearchActions(
    moduleContext(async () => {
      throw Error('unused');
    }),
    new SnapshotIndexCache(),
  );
  const resolve = findAction(actions, 'search.terms.resolve');
  let proposed: ChangeOperation[] = [];
  const context = actionContext(withKnowledge(makeReader(values), entries, 'c'.repeat(64)), {
    async propose(operations) {
      proposed = operations;
      return { id: 'link', snapshot, operations, source: 'module' };
    },
  });
  const out = await resolve.invoke(resolve.inputSchema.parse({ text: '塔' }), context);
  assert.equal(out.ok, true);
  if (out.ok) {
    const result = out.data as { spans: Array<unknown>; candidates: Array<{ termId: string }> };
    assert.deepEqual(result.spans, []);
    assert.deepEqual(
      result.candidates.map(term => term.termId),
      [`knowledge-${a}`],
    );
  }
  const link = findAction(actions, 'search.terms.linkKnowledge');
  const linked = await link.invoke(link.inputSchema.parse({ knowledgeId: b, targetPath: path }), context);
  assert.equal(linked.ok, true, 'explicit UUID linking remains available when only aliases are truncated');
  assert.equal(proposed.length, 1);
});

test('a Knowledge projection from another project or snapshot cannot resolve aliases or bind a proposal', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const path = 'documents/scene.md';
  const reader = withKnowledge(
    makeReader({
      [path]: '塔',
      [TERM_REGISTRY_PATH]: JSON.stringify({ schemaVersion: 1, terms: [], knowledgeReferences: [{ knowledgeId: id, targetPath: path }] }),
    }),
    [knowledgeEntry(id, '青い塔', 'confirmed', [{ surface: '塔', status: 'confirmed', scope: null }])],
    'd'.repeat(64),
  );
  const actions = createSearchActions(
    moduleContext(async () => {
      throw Error('unused');
    }),
    new SnapshotIndexCache(),
  );
  const resolve = findAction(actions, 'search.terms.resolve');
  const link = findAction(actions, 'search.terms.linkKnowledge');
  for (const selected of [
    { ...snapshot, projectId: 'different-project' },
    { ...snapshot, projectVersion: 12 },
  ]) {
    const context = actionContext({ ...reader, snapshot: selected });
    const result = await resolve.invoke(resolve.inputSchema.parse({ text: '塔' }), context);
    assert.ok(result.ok);
    const data = result.data as { spans: unknown[]; warning?: string };
    assert.deepEqual(data.spans, []);
    assert.equal(data.warning, 'knowledge_terminology_unavailable');
    await assert.rejects(
      () => link.invoke(link.inputSchema.parse({ knowledgeId: id, targetPath: path }), context),
      /Invalid native Knowledge snapshot/u,
    );
  }
  const unavailable = await link.invoke(
    link.inputSchema.parse({ knowledgeId: id, targetPath: path }),
    actionContext(makeReader({ [path]: '塔' })),
  );
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, 'snapshot_unavailable');
});

test('native documents are found by their authored title and their metadata projections are not results', async () => {
  const body = 'documents/11111111-1111-4111-8111-111111111111.md';
  const metadata = 'plot/scenes/11111111-1111-4111-8111-111111111111.yaml';
  const reader: SnapshotReader = {
    ...makeReader({ [body]: 'かもめが鳴いた。', [metadata]: 'title: 出港の朝\n' }),
    nativeStoryDocuments: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        kind: 'scene',
        title: '出港の朝',
        orderKey: 'a',
        documentOrder: 0,
        metadataPath: metadata,
        metadataRevision: revision('title: 出港の朝\n'),
        metadataContent: 'title: 出港の朝\n',
        metadata: { title: '出港の朝', manuscript: body },
      },
    ],
  };
  const module = createSearchDefinition(
    moduleContext(async () => {
      throw new Error('provider is disabled');
    }),
  );
  const query = findAction(module.actions, 'search.query');
  for (const mode of ['fulltext', 'exact', 'prefix']) {
    const result = await query.invoke(query.inputSchema.parse({ query: '出港の朝', mode }), actionContext(reader));
    assert.ok(result.ok);
    const { results } = result.data as { results: Array<{ path: string; title: string }> };
    assert.deepEqual(
      results.map(({ path, title }) => ({ path, title })),
      [{ path: body, title: '出港の朝' }],
      mode,
    );
  }
  await module.dispose();
});
