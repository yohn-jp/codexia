import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  ModuleActionContext,
  ModuleChangeOperation,
  ModuleChangeSetProposal,
  ModuleContext,
  ProposalEvidence,
  SnapshotId,
} from '@codexia/contracts';
import type { CandidateTerm, CanonicalSnapshotEntity } from '@codexia/module-nlp';
import { buildEmbeddablePassages } from '@codexia/module-nlp';
import { WorkerSupervisor } from '@codexia/module-runtime';
import type { StoryEntity } from '@codexia/module-story';
import { createSemanticActions } from './actions.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID, EMBEDDING_MODEL_VERSION, type SemanticEmbeddingCapability } from './contracts.js';
import { collectMentionGroups, detectSourceRuleContradictions, embeddingContradictionsToCandidates } from './contradictions.js';
import { invalidateSemanticIndexes, semanticIndexDirectory } from './index-storage.js';
import { buildSearchDocuments, combineHybridScores, searchSnapshotLexically } from './search.js';
import { clusterSimilarTerms } from './termClustering.js';
import { openVectorCollection, readVectors, writeVectorCollection } from './vector-store.js';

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

test('semantic task status, cancellation and caller-chosen task IDs are scoped to the admitted work', async () => {
  const actions = createSemanticActions({
    async acquireCapability() {
      return {
        value: {
          async status() {
            return { indexAvailable: false };
          },
        },
        async release() {},
      };
    },
  } as unknown as ModuleContext);
  const get = (id: string) => {
    const action = actions.find(item => item.id === id);
    assert.ok(action);
    return action;
  };
  const rebuild = get('semantic.index.rebuild');
  const status = get('semantic.task.status');
  const cancel = get('semantic.task.cancel');
  assert.equal(cancel.authorOnly, true);
  const indexStatus = get('semantic.index.status');
  const taskId = 'same-client-task';
  const fixture = (projectId: string) => {
    let resolve!: () => void;
    const promise = new Promise<void>(release => {
      resolve = release;
    });
    const gate = { promise, resolve };
    const readerSnapshot = { ...snapshot, projectId };
    const context = {
      projectId,
      reader: {
        ...makeSemanticReader(readerSnapshot, new Map()),
        async list() {
          await gate.promise;
          return [];
        },
      },
      signal: new AbortController().signal,
    } as unknown as ModuleActionContext;
    return { context, gate };
  };
  const a = fixture('work-a');
  const b = fixture('work-b');
  const aTask = rebuild.invoke({ taskId }, a.context);
  const running = [aTask];
  const data = async (action: typeof status, input: object, context: ModuleActionContext) => {
    const result = await action.invoke(input, context);
    assert.ok(result.ok);
    return result.data;
  };
  try {
    assert.deepEqual(await data(status, {}, b.context), { activeTasks: [] });
    assert.deepEqual(((await data(indexStatus, {}, b.context)) as { activeTasks: unknown }).activeTasks, []);
    assert.deepEqual(await data(cancel, { taskId }, b.context), { taskId, cancelled: false });
    const bTask = rebuild.invoke({ taskId }, b.context);
    running.push(bTask);
    for (const { context } of [a, b]) {
      assert.deepEqual(await data(status, {}, context), {
        activeTasks: [{ taskId, phase: 'reading_snapshot', completed: 0, total: 0 }],
      });
    }
    assert.deepEqual(await data(cancel, { taskId }, b.context), { taskId, cancelled: true });
    b.gate.resolve();
    await assert.rejects(bTask, { code: 'job_cancelled' });
    assert.deepEqual(await data(status, {}, b.context), { activeTasks: [] });
    assert.deepEqual(await data(status, {}, a.context), {
      activeTasks: [{ taskId, phase: 'reading_snapshot', completed: 0, total: 0 }],
    });
    assert.deepEqual(await data(cancel, { taskId }, a.context), { taskId, cancelled: true });
    a.gate.resolve();
    await assert.rejects(aTask, { code: 'job_cancelled' });
  } finally {
    a.gate.resolve();
    b.gate.resolve();
    await Promise.allSettled(running);
  }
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

  // A native result may re-read its one immutable body, but cannot assign a metadata sentence a body position.
  const sourcePath = 'documents/native-scene.md';
  const content = '---\nname: Scene\n---\n  波が走る。';
  const nativeReader = {
    ...makeSemanticReader(snapshot, new Map([[sourcePath, content]])),
    nativeStoryDocuments: [{ id: 'native-scene', kind: 'scene', metadata: { manuscript: sourcePath } }],
  };
  const nativeList = t.mock.method(nativeReader, 'list');
  hits.splice(
    0,
    hits.length,
    ...['波が走る。', 'metadata note'].map((text, i) => ({
      entityId: 'native-scene',
      sceneId: 'native-scene',
      sentenceIndex: i,
      text,
      score: 1 - i / 2,
      filePath: sourcePath,
    })),
  );
  const nativeResult = await search.invoke(search.inputSchema.parse({ query: '波', limit: 2 }), {
    ...context,
    reader: nativeReader,
  } as unknown as ModuleActionContext);
  assert.ok(nativeResult.ok);
  const nativeHits = (nativeResult.data as { results: import('./search.js').SemanticSearchHit[] }).results;
  const body = nativeHits.find(hit => hit.sentenceIndex === 0);
  assert.equal(body?.documentId, 'native-scene');
  assert.deepEqual(body?.manuscriptRange, {
    revision: { kind: 'hash', value: createHash('sha256').update(content).digest('hex') },
    start: content.indexOf('波'),
    end: content.length,
    quote: '波が走る。',
  });
  assert.equal(nativeHits.find(hit => hit.sentenceIndex === 1)?.manuscriptRange, undefined);
  assert.equal(nativeList.mock.callCount(), 0);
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

    // A valid membership with no native row cannot be accepted as a healthy cache.
    const missingRow = JSON.parse(stored);
    const vectorKey = createHash('sha256')
      .update(JSON.stringify(['scene-1', 0, 'A scene.']))
      .digest('hex');
    const passage = { entityId: 'scene-1', sceneId: 'scene-1', sentenceIndex: 0 };
    missingRow.snapshots[key].passages = [{ ...passage, text: 'A scene.', reference: { key: vectorKey } }];
    await writeFile(cacheFile, JSON.stringify(missingRow));
    assert.equal((await reopen('missing-vector-status')).indexAvailable, false);
    await writeFile(cacheFile, stored);
    await rm(`${cacheFile}.${JSON.parse(stored).generation}.zvec`, { recursive: true });
    assert.equal((await reopen('missing-native-index-status')).indexAvailable, false);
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
  const vectorKeyOf = (text: string) =>
    createHash('sha256')
      .update(JSON.stringify(['scene-1', 0, text]))
      .digest('hex');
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
    const seedRows: Array<{ key: string; versions: string[] }> = [];
    const seedVectors = new Map<string, Float32Array>();
    for (const [projectVersion, text] of [
      [1, 'first'],
      [2, 'second'],
    ] as const) {
      seeded.snapshots[keyOf(projectVersion)] = {
        snapshot: { projectId, projectVersion },
        passages: [{ ...passage(text), reference: { key: vectorKeyOf(text) } }],
        updatedAt: new Date().toISOString(),
      };
      const key = vectorKeyOf(text);
      seedRows.push({ key, versions: [String(projectVersion)] });
      const vector = new Float32Array(EMBEDDING_DIMENSIONS);
      vector[0] = 1;
      seedVectors.set(key, vector);
    }
    // A fresh worker reads the seeded file; the next commits reuse its vectors without loading a model.
    await service.dispose();
    const seedDirectory = `${cacheFile}.${seeded.generation}.zvec`;
    await rm(seedDirectory, { recursive: true });
    await writeVectorCollection(seedDirectory, EMBEDDING_DIMENSIONS, seedRows, undefined, seedVectors, new AbortController().signal);
    await writeFile(cacheFile, JSON.stringify(seeded));
    service = await supervisor.createService('semantic', '0.1.0', workerEntry);
    // The read-only collection used by point lookup must be released before the next generation can commit.
    assert.deepEqual(
      await run(2, 'semantic.contradiction-pairs', {
        key: keyOf(2),
        groups: [{ entityId: 'character', anchors: [{ sceneId: 'scene-1', sentenceIndex: 0 }] }],
        minimum: -1,
        maximum: 1,
      }),
      { pairs: [] },
    );
    const stored = async () => {
      const store = JSON.parse(await readFile(cacheFile, 'utf8'));
      const directory = `${cacheFile}.${store.generation}.zvec`;
      const collection = openVectorCollection(directory, 1);
      try {
        const retained = [...readVectors(collection, [vectorKeyOf('second')], EMBEDDING_DIMENSIONS).keys()];
        assert.throws(() => readVectors(collection, [vectorKeyOf('first')], EMBEDDING_DIMENSIONS));
        const candidates = (await readdir(path.dirname(cacheFile))).filter(name => name.endsWith('.zvec'));
        assert.deepEqual(candidates, [path.basename(directory)], 'superseded candidates must be removed');
        return { snapshots: Object.keys(store.snapshots).sort(), passages: retained };
      } finally {
        collection.closeSync();
      }
    };

    await index(3, [passage('second')]);
    assert.deepEqual(await stored(), { snapshots: [keyOf(2), keyOf(3)], passages: [vectorKeyOf('second')] });
    const committedMarker = await readFile(cacheFile, 'utf8');
    await run(4, 'semantic.index.begin', { indexId: 'incomplete', key: keyOf(4), total: 1 });
    const incomplete = await service.request(
      {
        id: randomUUID(),
        module: 'semantic',
        task: 'semantic.index.commit',
        snapshot: { projectId, projectVersion: 4 },
        model: EMBEDDING_MODEL_ID,
        modelVersion: EMBEDDING_MODEL_VERSION,
        moduleVersion: '0.1.0',
        deadline: Date.now() + 5_000,
        input: { cacheDirectory, indexId: 'incomplete' },
      },
      new AbortController().signal,
    );
    assert.equal(incomplete.ok, false);
    assert.equal(await readFile(cacheFile, 'utf8'), committedMarker);
    const unpublished = (await run(4, 'semantic.status', { key: keyOf(4) })) as { indexAvailable: boolean };
    assert.equal(unpublished.indexAvailable, false);

    // An older build that commits last stays available beside the newest version.
    await index(1, []);
    assert.deepEqual(await stored(), { snapshots: [keyOf(1), keyOf(3)], passages: [vectorKeyOf('second')] });

    // A same-count corrupt marker cannot poison every rebuild through stale reuse.
    const corrupt = JSON.parse(await readFile(cacheFile, 'utf8'));
    corrupt.snapshots[keyOf(3)].passages = [{ ...passage('wrong'), reference: { key: vectorKeyOf('wrong') } }];
    await writeFile(cacheFile, JSON.stringify(corrupt));
    await index(5, []);
    const recovered = JSON.parse(await readFile(cacheFile, 'utf8'));
    assert.deepEqual(Object.keys(recovered.snapshots), [keyOf(5)]);
    const recoveredCollection = openVectorCollection(`${cacheFile}.${recovered.generation}.zvec`, 0);
    recoveredCollection.closeSync();

    // A PG restore can reuse the same project ID and version on a different history.
    // The old native cache is a valid index for the discarded v10, not for the new v10.
    await service.dispose();
    const discarded = passage('discarded manuscript from the old v10');
    const discardedKey = vectorKeyOf(discarded.text);
    const oldVector = new Float32Array(EMBEDDING_DIMENSIONS);
    oldVector[0] = 1;
    recovered.snapshots = {
      [keyOf(10)]: {
        snapshot: { projectId, projectVersion: 10 },
        passages: [{ ...discarded, reference: { key: discardedKey } }],
        updatedAt: new Date().toISOString(),
      },
    };
    const oldGeneration = `${cacheFile}.${recovered.generation}.zvec`;
    await rm(oldGeneration, { recursive: true });
    await writeVectorCollection(
      oldGeneration,
      EMBEDDING_DIMENSIONS,
      [{ key: discardedKey, versions: ['10'] }],
      undefined,
      new Map([[discardedKey, oldVector]]),
      new AbortController().signal,
    );
    await writeFile(cacheFile, JSON.stringify(recovered));
    service = await supervisor.createService('semantic', '0.1.0', workerEntry);
    const old = (await run(10, 'semantic.status', { key: keyOf(10) })) as { indexAvailable: boolean; passageCount: number };
    assert.equal(old.indexAvailable, true);
    assert.equal(old.passageCount, 1);
    await service.dispose();
    const keptModels = path.join(cacheDirectory, 'semantic', 'models');
    const sibling = path.join(cacheDirectory, 'other-module-cache');
    await mkdir(keptModels, { recursive: true });
    await mkdir(sibling);
    await writeFile(path.join(keptModels, 'keep'), 'pinned model');
    await writeFile(path.join(sibling, 'keep'), 'other data');
    await invalidateSemanticIndexes(cacheDirectory);
    await invalidateSemanticIndexes(cacheDirectory);
    assert.equal(await readFile(path.join(keptModels, 'keep'), 'utf8'), 'pinned model');
    assert.equal(await readFile(path.join(sibling, 'keep'), 'utf8'), 'other data');
    // Simulate returning to v8, then saving a different v10 after a protected restore.
    service = await supervisor.createService('semantic', '0.1.0', workerEntry);
    const rewound = (await run(8, 'semantic.status', { key: keyOf(8) })) as { indexAvailable: boolean };
    assert.equal(rewound.indexAvailable, false);
    const repeated = (await run(10, 'semantic.status', { key: keyOf(10) })) as { indexAvailable: boolean };
    assert.equal(repeated.indexAvailable, false, 'a protected restore must invalidate discarded-history indexes before version reuse');
    await index(10, []);
    const rebuilt = (await run(10, 'semantic.status', { key: keyOf(10) })) as { indexAvailable: boolean; passageCount: number };
    assert.deepEqual([rebuilt.indexAvailable, rebuilt.passageCount], [true, 0]);
    await service.dispose();
    await rm(semanticIndexDirectory(cacheDirectory), { recursive: true });
    await symlink(sibling, semanticIndexDirectory(cacheDirectory));
    await assert.rejects(invalidateSemanticIndexes(cacheDirectory));
    assert.equal(await readFile(path.join(sibling, 'keep'), 'utf8'), 'other data');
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
  let proposed: ModuleChangeOperation[] = [];
  let evidence: ProposalEvidence[] = [];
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
    async proposeChangeSet(input: ModuleChangeSetProposal, signal?: AbortSignal) {
      proposed = [...input.operations];
      evidence = [...(input.evidence ?? [])];
      proposalSignal = signal;
      return { id: 'change-semantic-1', projectId: snapshot.projectId };
    },
  } as unknown as ModuleActionContext;
  const actions = createSemanticActions({} as ModuleContext);
  const update = actions.find(action => action.id === 'semantic.settings.update');
  assert.ok(update);
  assert.equal(update.effect, 'propose');
  const result = await update.invoke({ rerankerEnabled: true }, context);
  assert.equal(result.ok, true);
  assert.equal(proposed.length, 1);
  assert.equal(proposed[0]?.effect, 'project-settings');
  assert.deepEqual(evidence[0]?.paths, [{ path: 'meta/scriptorium/modules/semantic/settings.json', revision: 'settings-rev-1' }]);
  const [saved] = proposed;
  assert.ok(saved?.type === 'module.artifact.save' && saved.content !== null);
  assert.equal(saved.path, 'meta/scriptorium/modules/semantic/settings.json');
  assert.equal(JSON.parse(saved.content).rerankerEnabled, true);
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
