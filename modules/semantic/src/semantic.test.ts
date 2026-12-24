import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ChangeOperation, ModuleActionContext, ModuleContext, ModuleManifest, SnapshotId } from '@codexia/contracts';
import { fnv1aHash } from '@codexia/contracts/text-hash';
import type { CandidateTerm, CanonicalSnapshotEntity } from '@codexia/module-nlp';
import { buildEmbeddablePassages } from '@codexia/module-nlp';
import { ModuleRuntime, WorkerSupervisor } from '@codexia/module-runtime';
import type { StoryEntity } from '@codexia/module-story';
import { createSemanticActions } from './actions.js';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL_ID,
  EMBEDDING_MODEL_VERSION,
  RERANKER_MODEL_ID,
  type SemanticEmbeddingCapability,
} from './contracts.js';
import { collectMentionGroups, detectSourceRuleContradictions, embeddingContradictionsToCandidates } from './contradictions.js';
import { buildSearchDocuments, combineHybridScores, searchSnapshotLexically } from './search.js';
import { clusterSimilarTerms } from './termClustering.js';

const snapshot: SnapshotId = {
  projectId: 'semantic-production-fixture',
  projectVersion: 11,
};

function requiredAction(context: ModuleContext, id: string) {
  const action = createSemanticActions(context).find(item => item.id === id);
  assert.ok(action);
  return action;
}

test('source sentence rows preserve embeddable types, body/description/notes order, and trimmed indexes', () => {
  const entities: CanonicalSnapshotEntity[] = [
    {
      id: 'sc-1',
      type: 'scene',
      filePath: 'plot/scene.yaml',
      name: 'Station',
      aliases: [],
      raw: { description: ' description. ', notes: { lead: [{ type: 'paragraph', text: ' note.' }], sections: [] } },
      body: ' First sentence. Second sentence.',
    },
    { id: 'arc-1', type: 'arc', filePath: 'plot/arc.yaml', raw: {}, body: 'must not be embedded' },
    {
      id: 'char-1',
      type: 'character',
      filePath: 'bible/characters/a.yaml',
      raw: { notes: { lead: [{ type: 'paragraph', text: 'Alone.' }], sections: [] } },
    },
  ];
  const rows = buildEmbeddablePassages(entities);
  assert.deepEqual(
    rows.map(({ entityId, sentenceIndex, text }) => ({ entityId, sentenceIndex, text })),
    [
      { entityId: 'sc-1', sentenceIndex: 0, text: 'First sentence.' },
      { entityId: 'sc-1', sentenceIndex: 1, text: 'Second sentence.' },
      { entityId: 'sc-1', sentenceIndex: 2, text: 'description.' },
      { entityId: 'sc-1', sentenceIndex: 3, text: 'note.' },
      { entityId: 'char-1', sentenceIndex: 0, text: 'Alone.' },
    ],
  );
});

test('structured notes index step descriptions and definition terms', () => {
  const documents = buildSearchDocuments([
    {
      id: 'note-owner',
      type: 'character',
      filePath: 'bible/characters/a.yaml',
      name: 'A',
      aliases: [],
      raw: {
        notes: {
          lead: [],
          sections: [
            {
              heading: 'Notes',
              body: [
                { type: 'steps', items: [{ term: '', description: 'First step' }] },
                { type: 'definitions', items: [{ term: 'Term', description: 'Description' }] },
              ],
              children: [],
            },
          ],
        },
      },
    },
  ]);
  const notes = documents.find(item => item.field === 'notes');
  assert.equal(notes?.content, 'First step\nTerm\nDescription');
});

test('snapshot lexical projection supplies source field weighting and classic RRF ranks', () => {
  const entities: CanonicalSnapshotEntity[] = [
    {
      id: 'scene-direct',
      type: 'scene',
      filePath: 'plot/a.yaml',
      name: 'Blue harbor',
      aliases: [],
      raw: {},
      body: 'The blue harbor glows.',
    },
    { id: 'scene-body', type: 'scene', filePath: 'plot/b.yaml', name: 'Quiet', aliases: [], raw: {}, body: 'A blue harbor appears here.' },
  ];
  const lexical = searchSnapshotLexically(entities, 'blue harbor', 10);
  assert.equal(lexical[0]?.id, 'scene-direct');
  assert.equal(lexical[0]?.field, 'name');
  assert.equal(combineHybridScores(1, 1), 2 / 61);
  assert.equal(combineHybridScores(1, null), 1 / 61);
});

test("semantic search caps vector overfetch at the provider's 100-hit contract", async () => {
  const requestedLimits: number[] = [];
  const embedding: SemanticEmbeddingCapability = {
    model: { id: EMBEDDING_MODEL_ID, version: EMBEDDING_MODEL_VERSION, dimensions: EMBEDDING_DIMENSIONS },
    async index(): Promise<never> {
      throw new Error('unused');
    },
    async nearest(_query, readerSnapshot, options) {
      requestedLimits.push(options.limit ?? 0);
      return {
        snapshot: readerSnapshot,
        model: EMBEDDING_MODEL_ID,
        modelVersion: EMBEDDING_MODEL_VERSION,
        dimensions: EMBEDDING_DIMENSIONS,
        hits: [],
      };
    },
    async status(): Promise<never> {
      throw new Error('unused');
    },
    async contradictionPairs(): Promise<never> {
      throw new Error('unused');
    },
    async embed(): Promise<never> {
      throw new Error('unused');
    },
    async rerank(): Promise<never> {
      throw new Error('unused');
    },
  };
  const moduleContext = {
    async acquireCapability(id: string) {
      assert.equal(id, 'semantic.embedding');
      return { value: embedding, async release() {} };
    },
  } as unknown as ModuleContext;
  const search = requiredAction(moduleContext, 'semantic.search');
  for (const limit of [34, 100]) {
    const context = {
      reader: makeSemanticReader(snapshot, new Map()),
      signal: new AbortController().signal,
    } as unknown as ModuleActionContext;
    const result = await search.invoke({ query: '駅', mode: 'scene', limit }, context);
    assert.equal(result.ok, true);
  }
  assert.deepEqual(requestedLimits, [100, 100]);
});

test('expression search orders indexed passages without scanning the manuscript', async t => {
  const reader = makeSemanticReader(snapshot, new Map([['manuscript/a.md', '波が走る。']]));
  const list = t.mock.method(reader, 'list');
  const read = t.mock.method(reader, 'read');
  const hits = ['波', '走る'].map((text, i) => ({
    entityId: 'sea',
    sceneId: 'sea',
    sentenceIndex: i,
    text,
    score: 1 - i / 2,
    filePath: 'manuscript/a.md',
  }));
  const moduleContext = {
    async acquireCapability(id: string) {
      if (id === 'nlp.tokenizer')
        return {
          value: {
            async analyze(text: string) {
              return { tokens: [{ pos: text === '走る' ? '動詞' : '名詞' }] };
            },
          },
          async release() {},
        };
      assert.equal(id, 'semantic.embedding');
      return {
        value: {
          async nearest(_query: string, indexSnapshot: SnapshotId) {
            assert.deepEqual(indexSnapshot, snapshot);
            return { hits };
          },
        },
        async release() {},
      };
    },
  } as unknown as ModuleContext;
  const search = requiredAction(moduleContext, 'semantic.expressions.search');
  const context = { reader, signal: new AbortController().signal } as unknown as ModuleActionContext;
  const result = await search.invoke(search.inputSchema.parse({ query: '波', limit: 2 }), context);
  assert.ok(result.ok);
  const { results } = result.data as { results: Array<{ text: string; sentenceIndex: number }> };
  assert.deepEqual(
    results.map(({ text, sentenceIndex }) => [text, sentenceIndex]),
    [
      ['走る', 1],
      ['波', 0],
    ],
  );
  assert.equal(list.mock.callCount(), 0);
  assert.equal(
    read.mock.calls.some(({ arguments: [path] }) => path === 'manuscript/a.md'),
    false,
  );
});

test('semantic search scopes lexical and vector results to files and path segments', async () => {
  const receivedScopes: Array<string | undefined> = [];
  const embedding: SemanticEmbeddingCapability = {
    model: { id: EMBEDDING_MODEL_ID, version: EMBEDDING_MODEL_VERSION, dimensions: EMBEDDING_DIMENSIONS },
    async index(): Promise<never> {
      throw new Error('unused');
    },
    async nearest(_query, readerSnapshot, options) {
      receivedScopes.push(options.scope);
      const hits = [
        {
          entityId: 'outside',
          sceneId: 'outside',
          sentenceIndex: 0,
          text: 'harbor',
          score: 1,
          filePath: 'plot/volumes/chapter-1-extra/scenes/outside.yaml',
        },
        {
          entityId: 'inside',
          sceneId: 'inside',
          sentenceIndex: 0,
          text: 'harbor',
          score: 0.5,
          filePath: 'plot/volumes/chapter-1/scenes/inside.yaml',
        },
      ];
      return {
        snapshot: readerSnapshot,
        model: EMBEDDING_MODEL_ID,
        modelVersion: EMBEDDING_MODEL_VERSION,
        dimensions: EMBEDDING_DIMENSIONS,
        hits,
      };
    },
    async status(): Promise<never> {
      throw new Error('unused');
    },
    async contradictionPairs(): Promise<never> {
      throw new Error('unused');
    },
    async embed(): Promise<never> {
      throw new Error('unused');
    },
    async rerank(): Promise<never> {
      throw new Error('unused');
    },
  };
  const moduleContext = {
    async acquireCapability() {
      return { value: embedding, async release() {} };
    },
  } as unknown as ModuleContext;
  const search = requiredAction(moduleContext, 'semantic.search');
  const reader = makeSemanticReader(
    snapshot,
    new Map([
      ['plot/volumes/chapter-1/scenes/inside.yaml', 'id: inside\ntype: scene\nname: Harbor\ndescription: harbor\n'],
      ['plot/volumes/chapter-1-extra/scenes/outside.yaml', 'id: outside\ntype: scene\nname: Harbor\ndescription: harbor\n'],
    ]),
  );
  const context = { reader, signal: new AbortController().signal } as unknown as ModuleActionContext;
  for (const scope of ['plot/volumes/chapter-1', 'plot/volumes/chapter-1/scenes/inside.yaml']) {
    const result = await search.invoke({ query: 'harbor', mode: 'scene', limit: 1, scope }, context);
    assert.equal(result.ok, true);
    if (result.ok) {
      const results = (result.data as { results: Array<{ filePath?: string }> }).results;
      assert.deepEqual(
        results.map(hit => hit.filePath),
        ['plot/volumes/chapter-1/scenes/inside.yaml'],
      );
    }
  }
  assert.deepEqual(receivedScopes, ['plot/volumes/chapter-1', 'plot/volumes/chapter-1/scenes/inside.yaml']);
});

test('semantic workers can reopen a healthy empty cache but reject corrupt persisted memberships', async () => {
  const workerEntry = fileURLToPath(new URL('../dist/worker.js', import.meta.url));
  const supervisor = new WorkerSupervisor({ maxJobDurationMs: 5_000 });
  const cacheDirectory = await mkdtemp(path.join(os.tmpdir(), 'codexia-semantic-cache-'));
  const selected = { projectId: 'semantic-cache-restart', projectVersion: 11 };
  const key = JSON.stringify([selected.projectId, selected.projectVersion]);
  const signal = new AbortController().signal;
  const request = (id: string, task: string, input: Record<string, unknown>) => ({
    id,
    module: 'semantic' as const,
    task,
    snapshot: selected,
    model: EMBEDDING_MODEL_ID,
    modelVersion: EMBEDDING_MODEL_VERSION,
    moduleVersion: '0.1.0',
    deadline: Date.now() + 5_000,
    input,
  });
  try {
    const service = await supervisor.createService('semantic', '0.1.0', workerEntry);
    try {
      const begin = await service.request(
        request('empty-begin', 'semantic.index.begin', {
          cacheDirectory,
          indexId: 'empty-build',
          key,
          total: 0,
        }),
        signal,
      );
      assert.equal(begin.ok, true);
      const commit = await service.request(
        request('empty-commit', 'semantic.index.commit', {
          indexId: 'empty-build',
        }),
        signal,
      );
      assert.equal(commit.ok, true);
    } finally {
      await service.dispose();
    }

    const reopen = async (id: string) => {
      const status = await supervisor.run(request(id, 'semantic.status', { cacheDirectory, key }), workerEntry);
      assert.ok(status.ok);
      return status.result.output as { indexAvailable: boolean; passageCount: number };
    };
    const healthy = await reopen('empty-status');
    assert.equal(healthy.indexAvailable, true);
    assert.equal(healthy.passageCount, 0);

    const files = (await readdir(cacheDirectory, { recursive: true })).filter(entry => entry.endsWith('.json'));
    assert.equal(files.length, 1, 'the committed empty index supplies one persisted artifact');
    assert.ok(files[0]);
    const cacheFile = path.join(cacheDirectory, files[0]);
    const stored = await readFile(cacheFile, 'utf8');
    const corruptPassages = [
      {},
      [
        {
          entityId: 'scene-1',
          sceneId: 'scene-1',
          sentenceIndex: 0,
          text: 'A scene.',
          reference: { key: 'not-a-real-passage-key' },
        },
      ],
    ];
    for (const [index, passages] of corruptPassages.entries()) {
      const corrupted = JSON.parse(stored);
      corrupted.snapshots[key].passages = passages;
      await writeFile(cacheFile, JSON.stringify(corrupted));
      assert.equal((await reopen(`corrupt-status-${index}`)).indexAvailable, false);
    }

    // Invalid base64 characters keep the string length but decode to fewer floats.
    const truncated = JSON.parse(stored);
    const vectorKey = `scene-1\x000\x00${fnv1aHash('A scene.')}`;
    const passage = { entityId: 'scene-1', sceneId: 'scene-1', sentenceIndex: 0 };
    truncated.snapshots[key].passages = [{ ...passage, text: 'A scene.', reference: { key: vectorKey } }];
    truncated.passages[vectorKey] = {
      ...passage,
      textHash: fnv1aHash('A scene.'),
      modelId: EMBEDDING_MODEL_ID,
      modelVersion: EMBEDDING_MODEL_VERSION,
      dimensions: EMBEDDING_DIMENSIONS,
      embedding: '*'.repeat(16) + Buffer.from(new Float32Array(EMBEDDING_DIMENSIONS).buffer).toString('base64').slice(16),
    };
    await writeFile(cacheFile, JSON.stringify(truncated));
    assert.equal((await reopen('truncated-vector-status')).indexAvailable, false);
  } finally {
    await supervisor.shutdown();
    await rm(cacheDirectory, { recursive: true, force: true });
  }
});

test('semantic index commit retains the committed and newest other snapshot and reclaims their unused vectors', async () => {
  const workerEntry = fileURLToPath(new URL('../dist/worker.js', import.meta.url));
  const supervisor = new WorkerSupervisor({ maxJobDurationMs: 5_000 });
  const cacheDirectory = await mkdtemp(path.join(os.tmpdir(), 'codexia-semantic-retention-'));
  const projectId = 'semantic-retention';
  const keyOf = (projectVersion: number) => JSON.stringify([projectId, projectVersion]);
  const passage = (text: string) => ({ entityId: 'scene-1', sceneId: 'scene-1', sentenceIndex: 0, text });
  const vectorKeyOf = (text: string) => `scene-1\x000\x00${fnv1aHash(text)}`;
  try {
    let service = await supervisor.createService('semantic', '0.1.0', workerEntry);
    const run = async (projectVersion: number, task: string, input: Record<string, unknown>) => {
      const outcome = await service.request(
        {
          id: randomUUID(),
          module: 'semantic',
          task,
          snapshot: { projectId, projectVersion },
          model: EMBEDDING_MODEL_ID,
          modelVersion: EMBEDDING_MODEL_VERSION,
          moduleVersion: '0.1.0',
          deadline: Date.now() + 5_000,
          input: { cacheDirectory, ...input },
        },
        new AbortController().signal,
      );
      assert.ok(outcome.ok);
      return outcome.result.output;
    };
    const index = async (projectVersion: number, passages: unknown[]) => {
      const indexId = `build-${projectVersion}`;
      await run(projectVersion, 'semantic.index.begin', { indexId, key: keyOf(projectVersion), total: passages.length });
      if (passages.length) await run(projectVersion, 'semantic.index.batch', { indexId, passages });
      await run(projectVersion, 'semantic.index.commit', { indexId });
    };
    await index(1, []);
    const file = (await readdir(cacheDirectory, { recursive: true })).find(entry => entry.endsWith('.json'));
    assert.ok(file);
    const cacheFile = path.join(cacheDirectory, file);
    const seeded = JSON.parse(await readFile(cacheFile, 'utf8'));
    for (const [projectVersion, text] of [
      [1, 'first'],
      [2, 'second'],
    ] as const) {
      seeded.snapshots[keyOf(projectVersion)] = {
        snapshot: { projectId, projectVersion },
        passages: [{ ...passage(text), reference: { key: vectorKeyOf(text) } }],
        updatedAt: new Date().toISOString(),
      };
      seeded.passages[vectorKeyOf(text)] = {
        entityId: 'scene-1',
        sceneId: 'scene-1',
        sentenceIndex: 0,
        textHash: fnv1aHash(text),
        modelId: EMBEDDING_MODEL_ID,
        modelVersion: EMBEDDING_MODEL_VERSION,
        dimensions: EMBEDDING_DIMENSIONS,
        embedding: Buffer.from(new Float32Array(EMBEDDING_DIMENSIONS).buffer).toString('base64'),
      };
    }
    // A fresh worker reads the seeded file; the next commits reuse its vectors without loading a model.
    await service.dispose();
    await writeFile(cacheFile, JSON.stringify(seeded));
    service = await supervisor.createService('semantic', '0.1.0', workerEntry);
    const stored = async () => {
      const store = JSON.parse(await readFile(cacheFile, 'utf8'));
      return { snapshots: Object.keys(store.snapshots).sort(), passages: Object.keys(store.passages).sort() };
    };

    await index(3, [passage('second')]);
    assert.deepEqual(await stored(), { snapshots: [keyOf(2), keyOf(3)], passages: [vectorKeyOf('second')] });

    // An older build that commits last stays available beside the newest version.
    await index(1, []);
    assert.deepEqual(await stored(), { snapshots: [keyOf(1), keyOf(3)], passages: [vectorKeyOf('second')] });
  } finally {
    await supervisor.shutdown();
    await rm(cacheDirectory, { recursive: true, force: true });
  }
});

test('term expansion uses NLP rules and keeps the typed term matching at any length', () => {
  const lexical = searchSnapshotLexically(
    [{ id: 'station', type: 'location', filePath: 'bible/locations/station.yaml', name: 'stations', aliases: [], raw: {} }],
    'station',
    10,
    ['stations'],
  );
  assert.equal(lexical[0]?.id, 'station');

  const entities = [
    { id: 'nearby', type: 'location', filePath: 'bible/locations/nearby.yaml', raw: {}, body: '駅前に着いた' },
    { id: 'harbor', type: 'location', filePath: 'bible/locations/harbor.yaml', raw: {}, body: 'moonlit harbor' },
  ];
  const ids = (query: string, known: string[] = []) => searchSnapshotLexically(entities, query, 10, known).map(hit => hit.id);
  assert.deepEqual(ids('駅前'), ['nearby']);
  assert.deepEqual(ids('駅前', ['駅前夜']), ['nearby']);
  // A short token mixed with a long one, and several tokens, still require every token.
  assert.deepEqual(ids('駅前 着いた', ['駅前夜']), ['nearby']);
  assert.deepEqual(ids('駅前 harbor', ['駅前夜']), []);
  assert.deepEqual(ids('空港', ['駅前夜']), []);
});

test('snapshot lexical notes follow source normalization and do not index malformed legacy strings', () => {
  const base = { id: 'char-a', type: 'character', filePath: 'bible/characters/a.yaml', name: 'A', raw: {} };
  const structured = {
    ...base,
    raw: {
      notes: {
        lead: [{ type: 'paragraph', text: 'Lead phrase' }],
        sections: [
          {
            heading: 'ignored heading',
            body: [{ type: 'definitions', items: [{ term: 'key', description: 'definition phrase' }] }],
            children: [],
          },
        ],
      },
    },
  };
  const legacyString = { ...base, id: 'char-b', raw: { notes: 'source normalization ignores a bare notes string' } };
  const notes = buildSearchDocuments([structured, legacyString]).filter(document => document.field === 'notes');
  assert.deepEqual(
    notes.map(({ id, content }) => ({ id, content })),
    [{ id: 'char-a', content: 'Lead phrase\nkey\ndefinition phrase' }],
  );
});

test('semantic reranker setting is returned as a revision-guarded author proposal', async () => {
  let proposed: ChangeOperation[] = [];
  let proposalSignal: AbortSignal | undefined;
  const controller = new AbortController();
  const context = {
    projectId: 'project-semantic',
    reader: {
      snapshot,
      async read(path: string) {
        return path === 'meta/scriptorium/modules/semantic/settings.json'
          ? { content: '{"schemaVersion":1,"rerankerEnabled":false}\n', revision: 'settings-rev-1' }
          : null;
      },
      async list() {
        return [];
      },
    },
    signal: controller.signal,
    async propose(operations: ChangeOperation[], _evidence: unknown, _proposalId?: string, signal?: AbortSignal) {
      proposed = operations;
      proposalSignal = signal;
      return { id: 'proposal-semantic-1', snapshot, operations, source: 'module' as const };
    },
  } as unknown as ModuleActionContext;
  const actions = createSemanticActions({} as ModuleContext);
  const update = actions.find(action => action.id === 'semantic.settings.update');
  assert.ok(update);
  assert.equal(update.effect, 'propose');
  const result = await update.invoke({ rerankerEnabled: true }, context);
  assert.equal(result.ok, true);
  assert.equal(proposed.length, 1);
  assert.equal(proposed[0]?.effect, 'settings');
  assert.deepEqual(proposed[0]?.reads, [{ path: 'meta/scriptorium/modules/semantic/settings.json', revision: 'settings-rev-1' }]);
  assert.equal(proposed[0]?.writes[0]?.path, 'meta/scriptorium/modules/semantic/settings.json');
  assert.equal(proposed[0]?.writes[0]?.revision, 'settings-rev-1');
  const written = proposed[0]?.writes[0]?.content;
  assert.ok(written);
  assert.equal(JSON.parse(written).rerankerEnabled, true);
  assert.equal(proposalSignal, controller.signal);
});

test('term clustering retains source reading, edit distance, canonical ordering, and opt-in semantic edges', async () => {
  const candidates: CandidateTerm[] = [
    { term: '駅前', reading: 'エキマエ', sourceEntityIds: ['a'], occurrenceCount: 2 },
    { term: '駅前広場', reading: 'エキマエヒロバ', sourceEntityIds: ['b', 'c'], occurrenceCount: 9 },
    { term: '海岸', reading: null, sourceEntityIds: ['d'], occurrenceCount: 4 },
  ];
  const lexical = await clusterSimilarTerms(candidates);
  assert.deepEqual(lexical, [{ canonical: '駅前広場', variants: ['駅前'] }]);

  const vectors = new Map([
    ['海岸', [1, 0]],
    ['浜辺', [0.999, 0.01]],
  ]);
  const embedding: SemanticEmbeddingCapability = {
    model: { id: EMBEDDING_MODEL_ID, version: EMBEDDING_MODEL_VERSION, dimensions: EMBEDDING_DIMENSIONS },
    async index(): Promise<never> {
      throw new Error('unused');
    },
    async nearest(): Promise<never> {
      throw new Error('unused');
    },
    async status(): Promise<never> {
      throw new Error('unused');
    },
    async contradictionPairs(): Promise<never> {
      throw new Error('unused');
    },
    async rerank(): Promise<never> {
      throw new Error('unused');
    },
    async embed(texts) {
      return {
        snapshot,
        model: EMBEDDING_MODEL_ID,
        modelVersion: EMBEDDING_MODEL_VERSION,
        dimensions: EMBEDDING_DIMENSIONS,
        vectors: texts.map(text => vectors.get(text) ?? [0, 1]),
      };
    },
  };
  const coast = candidates[2];
  assert.ok(coast);
  const semantic = await clusterSimilarTerms([coast, { term: '浜辺', reading: null, sourceEntityIds: ['e'], occurrenceCount: 3 }], {
    useEmbedding: true,
    embedding,
    snapshot,
    signal: new AbortController().signal,
  });
  assert.deepEqual(semantic, [{ canonical: '海岸', variants: ['浜辺'], semanticOnly: true }]);
});

test('mention groups use the source name trie and only retain prose entity mentions', () => {
  const char: StoryEntity = {
    id: 'char-1',
    type: 'character',
    name: '青い騎士',
    aliases: ['騎士'],
    filePath: 'bible/characters/knight.yaml',
    raw: {},
  };
  const scene: StoryEntity = { id: 'sc-1', type: 'scene', name: 'Scene', filePath: 'plot/scene.yaml', raw: {} };
  const groups = collectMentionGroups(
    new Map([
      [char.id, char],
      [scene.id, scene],
    ]),
    [
      { entityId: 'sc-1', sceneId: 'sc-1', sentenceIndex: 0, text: '青い騎士は東へ歩いた。', type: 'scene' },
      { entityId: 'char-1', sceneId: 'char-1', sentenceIndex: 0, text: '青い騎士は赤い。', type: 'character' },
    ],
  );
  assert.deepEqual(groups, [{ entityId: 'char-1', anchors: [{ sceneId: 'sc-1', sentenceIndex: 0, text: '青い騎士は東へ歩いた。' }] }]);
  const [candidate] = embeddingContradictionsToCandidates([
    {
      entityId: 'char-1',
      evidenceA: { sceneId: 'sc-1', sentenceIndex: 0, text: 'A' },
      evidenceB: { sceneId: 'sc-2', sentenceIndex: 1, text: 'B' },
      score: 0.5,
    },
  ]);
  assert.ok(candidate);
  assert.equal(candidate.id, 'embed:char-1:sc-1:0:sc-2:1');
  assert.equal(candidate.evidenceA.quote, 'A');
});

test('source rule contradictions preserve pre-scene ownership boundaries and validated empty-string effects', () => {
  const entities: StoryEntity[] = [
    { id: 'vol-1', type: 'volume', filePath: 'plot/volumes/v/volume.yaml', raw: { order: 0 } },
    { id: 'ch-1', type: 'chapter', filePath: 'plot/volumes/v/chapter.yaml', raw: { volume: 'vol-1', order: 0 } },
    {
      id: 'sc-1',
      type: 'scene',
      filePath: 'plot/volumes/v/scenes/a.yaml',
      raw: { chapter: 'ch-1', order: 0, effects: [{ action: 'acquire_item', itemId: '', characterId: 'owner' }] },
    },
    {
      id: 'sc-2',
      type: 'scene',
      filePath: 'plot/volumes/v/scenes/b.yaml',
      raw: { chapter: 'ch-1', order: 1, effects: [{ action: 'use_item', itemId: '', characterId: 'thief' }] },
    },
  ];
  const contradictions = detectSourceRuleContradictions({
    snapshot,
    entities: new Map(entities.map(entity => [entity.id, entity])),
    links: [],
  });
  assert.equal(contradictions.length, 1);
  assert.equal(contradictions[0]?.reason, 'item-owner-mismatch');
  assert.equal(contradictions[0]?.itemId, '');
  assert.equal(contradictions[0]?.previousSceneId, 'sc-1');
});

test('default ModuleRuntime composes semantic status, real CPU rebuild/search/rerank, and cache recovery', {
  skip: !process.env.CODEXIA_SEMANTIC_MODEL_CACHE,
  timeout: 300_000,
}, async () => {
  const modelCache = process.env.CODEXIA_SEMANTIC_MODEL_CACHE;
  assert.ok(modelCache);
  const cacheDirectory = await mkdtemp(path.join(os.tmpdir(), 'codexia-semantic-p09-'));
  const modelDirectory = path.join(cacheDirectory, 'semantic', 'semantic', 'models');
  await mkdir(path.dirname(modelDirectory), { recursive: true });
  await symlink(modelCache, modelDirectory, 'dir');
  const [storyPackage, nlpPackage, semanticPackage] = await Promise.all([
    readFile(new URL('../../story/package.json', import.meta.url), 'utf8').then(
      value => JSON.parse(value) as { codexiaModule: ModuleManifest },
    ),
    readFile(new URL('../../nlp/package.json', import.meta.url), 'utf8').then(
      value => JSON.parse(value) as { codexiaModule: ModuleManifest },
    ),
    readFile(new URL('../package.json', import.meta.url), 'utf8').then(value => JSON.parse(value) as { codexiaModule: ModuleManifest }),
  ]);
  const storyEntry = new URL('../../story/dist/index.js', import.meta.url).href;
  const nlpEntry = new URL('../../nlp/dist/index.js', import.meta.url).href;
  const semanticEntry = new URL('../dist/index.js', import.meta.url).href;
  const runtime = new ModuleRuntime({
    manifests: [storyPackage.codexiaModule, nlpPackage.codexiaModule, semanticPackage.codexiaModule],
    enabled: ['semantic'],
    cacheDirectory,
    workerEntries: {
      nlp: fileURLToPath(new URL('../../nlp/dist/worker.js', import.meta.url)),
      semantic: fileURLToPath(new URL('../dist/worker.js', import.meta.url)),
    },
    loaders: {
      story: async context => (await import(storyEntry)).createModule(context),
      nlp: async context => (await import(nlpEntry)).createModule(context),
      semantic: async context => (await import(semanticEntry)).createModule(context),
    },
  });
  try {
    const initialFiles = new Map([
      [
        'plot/volumes/v/scenes/station.yaml',
        'id: sc-station\ntype: scene\nname: Station\ndescription: 夜遅く駅に着き、青い切符を握りしめた。\n',
      ],
      ['plot/volumes/v/scenes/sea.yaml', 'id: sc-sea\ntype: scene\nname: Sea\ndescription: 昼の海で泳ぎ、白い波を眺めた。\n'],
      ['plot/volumes/v/scenes/market.yaml', 'id: sc-market\ntype: scene\nname: Market\ndescription: 朝の市場で赤い林檎を買った。\n'],
      ['plot/volumes/v/scenes/book.yaml', 'id: sc-book\ntype: scene\nname: Book\ndescription: 静かな部屋で小説を読んだ。\n'],
    ]);
    const initialReader = makeSemanticReader(snapshot, initialFiles);
    const initialHost = semanticActionHost(initialReader);
    assert.equal(runtime.status('semantic').availability, 'enabled-idle');
    assert.deepEqual(runtime.workerSupervisor.activeWorkerPids, [], 'enabling semantic must not start a worker or import a model');

    const before = await runtime.invokeAction('semantic', 'semantic.index.status', {}, initialHost);
    assert.equal(before.ok, true, `semantic.index.status failed: ${JSON.stringify(before.ok ? null : before.error)}`);
    const beforeData = before.data as { modelVersion: string; indexAvailable: boolean; modelLoaded: boolean };
    assert.equal(before.snapshot.projectVersion, snapshot.projectVersion);
    assert.equal(beforeData.modelVersion, EMBEDDING_MODEL_VERSION);
    assert.equal(beforeData.indexAvailable, false);
    assert.equal(beforeData.modelLoaded, false);

    const indexed = await runtime.invokeAction('semantic', 'semantic.index.rebuild', { taskId: 'runtime-index' }, initialHost);
    assert.equal(indexed.ok, true, `semantic.index.rebuild failed: ${JSON.stringify(indexed.ok ? null : indexed.error)}`);
    const indexedData = indexed.data as { model: string; modelVersion: string; scanned: number; embedded: number; reused: number };
    assert.equal(indexedData.model, EMBEDDING_MODEL_ID);
    assert.equal(indexedData.modelVersion, EMBEDDING_MODEL_VERSION);
    assert.equal(indexedData.scanned, 4);
    assert.equal(indexedData.embedded, 4);
    assert.equal(indexedData.reused, 0);

    const searched = await runtime.invokeAction(
      'semantic',
      'semantic.search',
      { query: '夜遅く 駅', mode: 'scene', limit: 5 },
      initialHost,
    );
    assert.equal(searched.ok, true, `semantic.search failed: ${JSON.stringify(searched.ok ? null : searched.error)}`);
    const searchData = searched.data as {
      modelVersion: string;
      results: Array<{ sceneId: string; snippet?: string; scores: { vectorRank?: number } }>;
    };
    assert.equal(searchData.modelVersion, EMBEDDING_MODEL_VERSION);
    assert.equal(searchData.results[0]?.sceneId, 'sc-station');
    assert.equal(searchData.results[0]?.scores.vectorRank, 1);
    assert.match(searchData.results[0]?.snippet ?? '', /青い切符/);

    const reranked = await runtime.invokeAction(
      'semantic',
      'semantic.search',
      {
        query: '夜の駅の情景',
        mode: 'scene',
        limit: 5,
        rerank: true,
      },
      initialHost,
    );
    assert.equal(reranked.ok, true, `semantic.search with reranker failed: ${JSON.stringify(reranked.ok ? null : reranked.error)}`);
    const rerankedData = reranked.data as {
      reranker: { id: string; version: string } | null;
      results: Array<{ scores: { rerank?: number } }>;
    };
    assert.equal(rerankedData.reranker?.id, RERANKER_MODEL_ID);
    assert.ok(rerankedData.results.length > 1);
    assert.ok(rerankedData.results.every(result => Number.isFinite(result.scores.rerank)));
    const [first, second] = rerankedData.results.map(result => result.scores.rerank ?? Number.NaN);
    assert.ok(first !== undefined && second !== undefined && first > second);

    const nextSnapshot: SnapshotId = { ...snapshot, projectVersion: 12 };
    const nextFiles = new Map(initialFiles);
    nextFiles.set(
      'plot/volumes/v/scenes/station.yaml',
      'id: sc-station\ntype: scene\nname: Updated Station\ndescription: 夜明けに駅から遠ざかり、白い切符を手放した。\n',
    );
    const nextReader = makeSemanticReader(nextSnapshot, nextFiles);
    const changed = await runtime.invokeAction(
      'semantic',
      'semantic.index.rebuild',
      { taskId: 'runtime-index-next' },
      semanticActionHost(nextReader),
    );
    assert.equal(changed.ok, true, `second semantic.index.rebuild failed: ${JSON.stringify(changed.ok ? null : changed.error)}`);
    const changedData = changed.data as { embedded: number; reused: number };
    assert.equal(changedData.embedded, 1);
    assert.equal(changedData.reused, 3);
    const oldSnapshotHit = await runtime.invokeAction(
      'semantic',
      'semantic.search',
      { query: '駅の切符', mode: 'scene', limit: 10 },
      initialHost,
    );
    const newSnapshotHit = await runtime.invokeAction(
      'semantic',
      'semantic.search',
      { query: '駅の切符', mode: 'scene', limit: 10 },
      semanticActionHost(nextReader),
    );
    assert.equal(oldSnapshotHit.ok, true, `old snapshot search failed: ${JSON.stringify(oldSnapshotHit.ok ? null : oldSnapshotHit.error)}`);
    assert.equal(newSnapshotHit.ok, true, `new snapshot search failed: ${JSON.stringify(newSnapshotHit.ok ? null : newSnapshotHit.error)}`);
    const oldStation = (oldSnapshotHit.data as { results: Array<{ sceneId: string; snippet?: string; name?: string }> }).results.find(
      hit => hit.sceneId === 'sc-station',
    );
    const newStation = (newSnapshotHit.data as { results: Array<{ sceneId: string; snippet?: string; name?: string }> }).results.find(
      hit => hit.sceneId === 'sc-station',
    );
    assert.equal(oldStation?.snippet, '夜遅く駅に着き、青い切符を握りしめた。');
    assert.equal(oldStation?.name, 'Station');
    assert.equal(newStation?.snippet, '夜明けに駅から遠ざかり、白い切符を手放した。');
    assert.equal(newStation?.name, 'Updated Station');

    const indexDirectory = path.join(cacheDirectory, 'semantic', 'semantic', 'indexes');
    const files = (await readdir(indexDirectory)).filter(entry => entry.endsWith('.json'));
    assert.equal(files.length, 1, 'both snapshots of the selected project share one persisted cache');
    assert.ok(files[0]);
    await rm(path.join(indexDirectory, files[0]));
    const missing = await runtime.invokeAction('semantic', 'semantic.index.status', {}, initialHost);
    assert.equal(
      missing.ok,
      true,
      `semantic.index.status after cache deletion failed: ${JSON.stringify(missing.ok ? null : missing.error)}`,
    );
    assert.equal((missing.data as { indexAvailable: boolean }).indexAvailable, false);
    const rebuilt = await runtime.invokeAction('semantic', 'semantic.index.rebuild', { taskId: 'runtime-index-recovered' }, initialHost);
    assert.equal(
      rebuilt.ok,
      true,
      `semantic.index.rebuild after cache deletion failed: ${JSON.stringify(rebuilt.ok ? null : rebuilt.error)}`,
    );
    assert.equal((rebuilt.data as { embedded: number }).embedded, 4);
    const restored = await runtime.invokeAction('semantic', 'semantic.index.status', {}, initialHost);
    assert.equal(restored.ok, true);
    assert.equal((restored.data as { indexAvailable: boolean }).indexAvailable, true);
  } finally {
    await runtime.shutdown();
    await rm(cacheDirectory, { recursive: true, force: true });
  }
});

function makeSemanticReader(readerSnapshot: SnapshotId, files: Map<string, string>) {
  return {
    snapshot: readerSnapshot,
    async list(prefix: string) {
      return [...files.keys()].filter(file => file.startsWith(`${prefix}/`));
    },
    async read(filePath: string) {
      const content = files.get(filePath);
      return content === undefined ? null : { content, revision: createHash('sha256').update(content).digest('hex') };
    },
  };
}

function semanticActionHost(reader: ReturnType<typeof makeSemanticReader>) {
  return {
    projectId: 'semantic-production-fixture',
    reader,
    signal: new AbortController().signal,
    access: 'owner' as const,
    async propose() {
      throw new Error('unexpected proposal');
    },
  };
}

test('semantic lexical snippets map lowercase expansion to original text', () => {
  const body = `${'İ'.repeat(100)}検索対象`;
  const hits = searchSnapshotLexically([{ id: 'sc-unicode', type: 'scene', filePath: 'plot/scene.yaml', raw: {}, body }], '検索対象', 10);
  assert.equal(hits[0]?.id, 'sc-unicode');
  assert.match(hits[0]?.snippet ?? '', /検索対象/u);
});

test('semantic lexical snippets never split a surrogate pair at either edge', () => {
  for (const edge of ['𠮷', '😀', '駅']) {
    const body = `${edge}${'あ'.repeat(39)}検索${'い'.repeat(79)}${edge}`;
    const [hit] = searchSnapshotLexically([{ id: 'sc', type: 'scene', filePath: 'plot/scene.yaml', raw: {}, body }], '検索', 10);
    assert.equal(hit?.snippet, body);
  }
});

test('automatic term candidates are capped with an explicit omission count', async () => {
  const candidate = (term: string, occurrenceCount: number): CandidateTerm => ({
    term,
    reading: null,
    sourceEntityIds: ['a'],
    occurrenceCount,
  });
  const discovered = [
    candidate('長'.repeat(257), 9),
    // 互いにまとまらない2,000件の後ろに、出現回数の多い1件を置く。
    ...Array.from({ length: 2000 }, (_, index) => candidate(String.fromCharCode(0x4e00 + index).repeat(8), 1)),
    candidate('頻出語', 5),
  ];
  const context = {
    reader: { snapshot },
    signal: new AbortController().signal,
    async invoke() {
      return { ok: true, snapshot, data: { candidates: discovered } };
    },
  } as unknown as ModuleActionContext;
  const result = await requiredAction({} as ModuleContext, 'semantic.terms.clusters').invoke({}, context);
  assert.ok(result.ok);
  assert.deepEqual(result.data, { candidates: 2000, omittedCandidates: 2, clusters: [], model: null, modelVersion: null });
});

test('term clustering does not complete when cancelled before or during the pair scan', async () => {
  const candidates = Array.from(
    { length: 200 },
    (_, index): CandidateTerm => ({ term: `語${index}`, reading: null, sourceEntityIds: ['a'], occurrenceCount: 1 }),
  );
  await assert.rejects(clusterSimilarTerms(candidates, { signal: AbortSignal.abort() }));
  const controller = new AbortController();
  const running = clusterSimilarTerms(candidates, { signal: controller.signal });
  setImmediate(() => controller.abort());
  await assert.rejects(running);
});
