import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

import { CoreStore } from '../../../packages/core/dist/index.js';
import { ModuleRuntime } from '../../../packages/module-runtime/dist/index.js';
import { createPostgresPersistence } from '../../../packages/persistence-postgres/dist/index.js';
import { postgresFixture } from '../../../tests/helpers/postgres-fixture.mjs';
import { EMBEDDING_MODEL_ID, EMBEDDING_MODEL_VERSION } from '../../semantic/src/contracts.ts';

const nlpPackageUrl = new URL('../../nlp/package.json', import.meta.url);
const diagnosticsPackageUrl = new URL('../package.json', import.meta.url);
const storyPackageUrl = new URL('../../story/package.json', import.meta.url);
const speakerPackageUrl = new URL('../../speaker/package.json', import.meta.url);
const nlpPackage = JSON.parse(await readFile(nlpPackageUrl, 'utf8'));
const diagnosticsPackage = JSON.parse(await readFile(diagnosticsPackageUrl, 'utf8'));
const storyPackage = JSON.parse(await readFile(storyPackageUrl, 'utf8'));
const speakerPackage = JSON.parse(await readFile(speakerPackageUrl, 'utf8'));
const nlpManifest = nlpPackage.codexiaModule;
const diagnosticsManifest = diagnosticsPackage.codexiaModule;
const storyManifest = storyPackage.codexiaModule;
const speakerManifest = speakerPackage.codexiaModule;
const nlpEntry = new URL('../../nlp/dist/index.js', import.meta.url).href;
const diagnosticsEntry = new URL('../dist/index.js', import.meta.url).href;
const storyEntry = new URL('../../story/dist/index.js', import.meta.url).href;
const speakerEntry = new URL('../../speaker/dist/index.js', import.meta.url).href;
const nlpWorker = fileURLToPath(new URL('../../nlp/dist/worker.js', import.meta.url));
const diagnosticsWorker = fileURLToPath(new URL('../dist/worker.js', import.meta.url));
const speakerWorker = fileURLToPath(new URL('../../speaker/dist/worker.js', import.meta.url));

const synonymsPath = 'meta/scriptorium/modules/nlp/synonyms.yaml';
const ignoredPath = 'meta/scriptorium/modules/nlp/candidate-ignore-list.yaml';
const consentKey = 'feature-settings';
const consentAuthor = 'p06-synthetic-owner';
const lintConfigPath = 'meta/scriptorium/modules/diagnostics/lint-rules.yaml';
const firstScenePath = 'manuscript/vol-one/ch-one/sc-one.md';

function syntheticFiles() {
  const files = {};
  const putYaml = (path, value) => {
    files[path] = YAML.stringify(value);
  };
  const putText = (path, content) => {
    files[path] = content;
  };

  putYaml('plot/volumes/vol-one/volume.yaml', { id: 'vol-one', name: '第一巻', order: 1 });
  putYaml('plot/volumes/vol-one/chapters/ch-one/chapter.yaml', { id: 'ch-one', title: '第一章', volume: 'vol-one', order: 1 });
  putYaml('plot/volumes/vol-one/chapters/ch-one/scenes/sc-one.yaml', {
    id: 'sc-one',
    type: 'scene',
    name: '遺跡',
    chapter: 'ch-one',
    order: 1,
    location: 'loc-a',
    appears: ['char-hero'],
    mentions: ['char-missing'],
    goal: '古文書を見つける',
    conflict: '黒い霧が道を塞ぐ',
    intended_tone: 'suspense',
    manuscript: firstScenePath,
  });
  putYaml('plot/volumes/vol-one/chapters/ch-one/scenes/sc-two.yaml', {
    id: 'sc-two',
    type: 'scene',
    name: '帰路',
    chapter: 'ch-one',
    order: 2,
    location: 'loc-b',
    appears: ['char-hero'],
    manuscript: 'manuscript/vol-one/ch-one/sc-two.md',
  });
  putYaml('plot/volumes/vol-one/chapters/ch-one/scenes/sc-three.yaml', {
    id: 'sc-three',
    type: 'scene',
    name: '夜明け',
    chapter: 'ch-one',
    order: 3,
    location: 'loc-b',
    appears: ['char-hero'],
    manuscript: 'manuscript/vol-one/ch-one/sc-three.md',
  });
  putYaml('plot/threads/thread-open.yaml', { id: 'thread-open', type: 'thread', name: '古い約束', status: 'open' });
  putYaml('bible/characters/hero/profile.yaml', {
    id: 'char-hero',
    type: 'character',
    name: '星野',
    aliases: ['星の剣士'],
    voicePatterns: { firstPerson: ['僕'] },
    notes: { lead: [{ type: 'paragraph', text: '星野は未知の古文書を探す。' }], sections: [] },
    ownerNote: 'preserve-character-metadata',
  });
  putYaml('bible/locations/loc-a.yaml', { id: 'loc-a', type: 'location', name: '遺跡' });
  putYaml('bible/locations/loc-b.yaml', { id: 'loc-b', type: 'location', name: '村' });
  putText(
    firstScenePath,
    '---\ntitle: 遺跡\nauthor_note: preserve-this\ncustom:\n  nested: true\n---\n星野は悲しい。星影列車の古文書を調べた…。\n「俺は行く。」\n',
  );
  putText(
    'manuscript/vol-one/ch-one/sc-two.md',
    '---\ntitle: 帰路\nauthor_note: preserve-formatting-metadata\ncustom:\n  nested: true\n---\n\t前日、星野は青い彗星を見上げた…。\n　「俺は行く。」\n',
  );
  putText(
    'manuscript/vol-one/ch-one/sc-three.md',
    '---\ntitle: 夜明け\nauthor_note: preserve-source-proposal-metadata\ncustom:\n  nested: true\n---\n\t星野は夜明けを待った…。\n　「もう大丈夫だ。」\n',
  );

  putYaml(synonymsPath, {
    ownerNote: 'preserve-synonym-root',
    groups: [{ id: 'source-group-1', words: ['強い', '力強い'], context: 'positive', ownerNote: 'preserve-synonym-group' }],
  });
  putYaml(ignoredPath, { ownerNote: 'preserve-ignore-root', ignored: ['既存語'] });
  putYaml(lintConfigPath, {
    ownerNote: 'preserve-diagnostics-config',
    rules: [
      {
        id: 'ellipsis-single-piece',
        kind: 'regex_sequence',
        pattern: '(?<!…)…(?!…)',
        flags: 'u',
        replacement: '……',
        message: '三点リーダーは二つ連続させてください。',
      },
      {
        id: 'dialogue-blank-line',
        kind: 'line_spacing',
        startPattern: '^[「『]',
        message: '会話文の前後に空行を入れてください。',
      },
    ],
  });

  return files;
}

async function createRuntime(cacheDirectory) {
  await mkdir(cacheDirectory, { recursive: true });
  const runtime = new ModuleRuntime({
    manifests: [nlpManifest, storyManifest, diagnosticsManifest, speakerManifest],
    enabled: ['diagnostics', 'speaker', 'story'],
    cacheDirectory,
    workerEntries: { nlp: nlpWorker, diagnostics: diagnosticsWorker, speaker: speakerWorker },
    loaders: {
      nlp: async context => (await import(nlpEntry)).createModule(context),
      story: async context => (await import(storyEntry)).createModule(context),
      diagnostics: async context => (await import(diagnosticsEntry)).createModule(context),
      speaker: async context => (await import(speakerEntry)).createModule(context),
    },
  });
  return runtime;
}

function actionHost(store, projectId, reader) {
  const passThrough = {
    parse(value) {
      return value;
    },
  };
  return {
    projectId,
    reader,
    signal: new AbortController().signal,
    access: 'owner',
    actions: [
      {
        module: 'core',
        action: {
          id: 'core.proposals.get',
          effect: 'read',
          inputSchema: passThrough,
          outputSchema: passThrough,
          async invoke(input, context) {
            const proposalId = input?.proposalId;
            if (typeof proposalId !== 'string') throw new TypeError('proposalId is required');
            const proposal = await store.getProposal(projectId, proposalId);
            if (!proposal) throw Object.assign(new Error('Proposal not found'), { code: 'PROPOSAL_NOT_FOUND' });
            return { ok: true, snapshot: context.reader.snapshot, data: { proposal } };
          },
        },
      },
    ],
    async propose(operations, evidence, proposalId, signal) {
      if (signal?.aborted) throw Object.assign(new Error('Acceptance proposal was cancelled'), { code: 'action_cancelled' });
      return store.propose(projectId, {
        id: proposalId ?? `p06_${randomUUID().replaceAll('-', '')}`,
        snapshot: reader.snapshot,
        operations,
        source: 'module',
        ...(evidence ? { evidence } : {}),
      });
    },
    async readOwnModuleRecord(scope, key) {
      assert.equal(scope.moduleId, 'nlp');
      assert.equal(key, consentKey);
      assert.deepEqual(scope.snapshot, reader.snapshot);
      return store.readNlpFeatureSettingsSnapshotRecord(projectId, scope.snapshot);
    },
    async proposeOwnModuleRecord(scope, input) {
      assert.equal(scope.moduleId, 'nlp');
      assert.equal(input.key, consentKey);
      assert.deepEqual(scope.snapshot, reader.snapshot);
      return store.proposeNlpFeatureSettingsSnapshotRecord(projectId, scope.snapshot, input, consentAuthor);
    },
  };
}

function actionData(result, name, reader) {
  assert.equal(result.ok, true, `${name} failed: ${JSON.stringify(result.error)}`);
  assert.deepEqual(result.snapshot, reader.snapshot, `${name} must report the Core-pinned snapshot`);
  return result.data;
}

function proposalFor(result, name) {
  const proposal = result.proposals?.[0] ?? result.data?.proposal;
  assert.ok(proposal && Array.isArray(proposal.operations) && proposal.operations.length > 0, `${name} did not return a Core proposal`);
  assert.equal(proposal.source, 'module');
  return proposal;
}

async function approveAndApply(store, projectId, proposal) {
  const operationIds = proposal.operations.map(operation => operation.id);
  await store.approve(projectId, { proposalId: proposal.id, operationIds, authorScope: 'p06-synthetic-owner' });
  const receipts = [];
  for (const operation of proposal.operations) receipts.push(await store.apply(projectId, operation));
  return receipts;
}

async function currentReader(store, projectId) {
  const observed = await store.observe(projectId);
  assert.equal(observed.state, 'fresh');
  return store.reader(projectId, observed.snapshot);
}

test('the supervised NLP tokenizer uses the pinned model and releases its child on success and fallback', { timeout: 60_000 }, async t => {
  const model = EMBEDDING_MODEL_ID;
  const cachedTokenizerModels = process.env.CODEXIA_TOKENIZER_MODELS_DIR;
  assert.ok(cachedTokenizerModels, 'CODEXIA_TOKENIZER_MODELS_DIR must provide the pinned tokenizer');
  await stat(join(cachedTokenizerModels, model, EMBEDDING_MODEL_VERSION, 'tokenizer.json'));

  const root = await mkdtemp(join(tmpdir(), 'codexia-tokenizer-acceptance-'));
  const fixture = await postgresFixture({}, 'Tokenizer worker acceptance');
  const runtime = await createRuntime(join(root, 'runtime-cache'));
  const reader = await currentReader(fixture.store, fixture.project.id);
  const host = actionHost(fixture.store, fixture.project.id, reader);
  const envNames = ['CODEXIA_TOKENIZER_MODELS_DIR', 'ARCADIA_TOKENIZER_BACKEND', 'ARCADIA_TOKENIZER_MODEL', 'ARCADIA_LLM_MODEL'];
  const originalEnv = new Map(envNames.map(name => [name, process.env[name]]));
  t.after(async () => {
    for (const [name, value] of originalEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await runtime.shutdown();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  });
  delete process.env.ARCADIA_TOKENIZER_BACKEND;
  process.env.ARCADIA_TOKENIZER_MODEL = model;
  delete process.env.ARCADIA_LLM_MODEL;

  const exact = await runtime.invokeAction(
    'nlp',
    'nlp.countTokens',
    {
      texts: ['駅で別れた。', 'A quiet station.', '星野は遺跡へ向かう。'],
      modelId: model,
    },
    host,
  );
  const exactTokens = actionData(exact, 'nlp.countTokens exact E5', reader);
  assert.deepEqual(exactTokens.counts, [8, 6, 11], 'the supervised worker uses the cached E5 AutoTokenizer output');
  assert.deepEqual(exactTokens.snapshot, reader.snapshot);
  assert.deepEqual(exactTokens.counter, {
    modelId: model,
    exact: true,
    engine: 'huggingface-transformers',
    engineVersion: nlpPackage.dependencies['@huggingface/transformers'],
  });
  assert.deepEqual(runtime.workerSupervisor.activeWorkerPids, [], 'the exact tokenizer child exits after its lease is released');

  const emptyModels = join(root, 'empty-model-cache');
  await mkdir(emptyModels);
  process.env.CODEXIA_TOKENIZER_MODELS_DIR = emptyModels;
  const unavailable = 'codexia-p06/no-such-tokenizer';
  const fallback = await runtime.invokeAction(
    'nlp',
    'nlp.countTokens',
    {
      texts: ['駅abc', 'abcdef', ''],
      modelId: unavailable,
    },
    host,
  );
  const fallbackTokens = actionData(fallback, 'nlp.countTokens unavailable fallback', reader);
  assert.deepEqual(fallbackTokens.counts, [2, 2, 0], 'an unavailable local tokenizer uses the source CJK/three-character formula');
  assert.deepEqual(fallbackTokens.counter, {
    modelId: 'approx',
    exact: false,
    engine: 'source-approx',
    engineVersion: 'source-approx-v1',
    requestedModelId: unavailable,
    fallbackReason: 'tokenizer_unavailable',
  });
  assert.deepEqual(runtime.workerSupervisor.activeWorkerPids, [], 'the unavailable-tokenizer child exits after its lease is released');
});

test('P06 public actions apply and recover durable PostgreSQL project changes', { timeout: 180_000 }, async t => {
  assert.ok(nlpManifest && diagnosticsManifest, 'installed NLP and diagnostics module metadata must be present');
  assert.deepEqual(
    diagnosticsManifest.optionalRequires,
    ['semantic.embedding'],
    'diagnostics retains its optional semantic provider contract',
  );

  const root = await mkdtemp(join(tmpdir(), 'codexia-p06-production-'));
  let fixture;
  let runtime;
  let restartedRuntime;
  let persistence;
  try {
    fixture = await postgresFixture(syntheticFiles(), 'P06 Synthetic Work');
    let store = fixture.store;
    const project = fixture.project;
    runtime = await createRuntime(join(root, 'runtime-cache-before'));
    let reader = await currentReader(store, project.id);
    const initialConsent = await store.proposeNlpFeatureSettingsSnapshotRecord(
      project.id,
      reader.snapshot,
      {
        key: consentKey,
        expectedVersion: null,
        idempotencyKey: randomUUID(),
        value: { externalEnabled: { 'setting-qa': false, rewrite: false }, ownerNote: 'preserve-feature-settings' },
      },
      consentAuthor,
    );
    const seed = await fixture.persistence.read(tx => tx.getChangeSet(project.id, initialConsent.id));
    assert.ok(seed);
    const approvedSeed = await fixture.persistence.transaction(tx =>
      tx.approveChangeSet({
        projectId: project.id,
        changeSetId: seed.id,
        expectedVersion: seed.version,
        approvedBy: consentAuthor,
      }),
    );
    await fixture.persistence.transaction(tx =>
      tx.applyChangeSet({
        projectId: project.id,
        changeSetId: seed.id,
        expectedVersion: approvedSeed.version,
      }),
    );
    reader = await currentReader(store, project.id);
    let host = actionHost(store, project.id, reader);

    assert.equal(runtime.status('nlp').availability, 'enabled-idle');
    assert.equal(runtime.status('diagnostics').availability, 'enabled-idle');
    assert.deepEqual(runtime.workerSupervisor.activeWorkerPids, [], 'enabled-idle production modules start no worker or model process');

    const analyzed = await runtime.invokeAction('nlp', 'nlp.analyze', { text: '😀猫が走る。東京へ行く。' }, host);
    const nlp = actionData(analyzed, 'nlp.analyze', reader).analysis;
    assert.equal(analyzed.data.engine, 'lindera-wasm-nodejs-ipadic');
    assert.equal(analyzed.data.engineVersion, '2.0.0');
    assert.equal(nlp.text, '😀猫が走る。東京へ行く。');
    assert.ok(nlp.tokens.length > 3);
    for (const token of nlp.tokens)
      assert.equal(
        nlp.text.slice(token.start, token.end),
        token.surface,
        'real Lindera output retains UTF-16 token offsets after a surrogate pair',
      );
    for (const sentence of nlp.sentences) assert.equal(nlp.text.slice(sentence.start, sentence.end), sentence.text);
    assert.deepEqual(runtime.workerSupervisor.activeWorkerPids, [], 'the actual NLP child exits after its final tokenizer lease');

    const dictionaryResult = await runtime.invokeAction('nlp', 'nlp.dictionary', { term: '強い' }, host);
    const dictionary = actionData(dictionaryResult, 'nlp.dictionary', reader);
    assert.deepEqual(dictionary.alternatives, ['力強い']);
    assert.equal(dictionary.group.ownerNote, 'preserve-synonym-group');

    const featuresResult = await runtime.invokeAction('nlp', 'nlp.features', {}, host);
    const initialFeatures = actionData(featuresResult, 'nlp.features', reader);
    assert.equal(initialFeatures.features.find(feature => feature.id === 'setting-qa')?.enabled, false);
    assert.equal(initialFeatures.features.find(feature => feature.id === 'rewrite')?.enabled, false);

    const candidateResult = await runtime.invokeAction('nlp', 'nlp.discoverCandidates', {}, host);
    const candidates = actionData(candidateResult, 'nlp.discoverCandidates', reader).candidates;
    assert.ok(candidates.length > 0, 'synthetic Japanese work should produce real dictionary-backed lexical candidates');
    const ignoredTerm = candidates[0].term;
    assert.ok(candidates[0].sourceEntityIds.length > 0);

    const diagnosticsResult = await runtime.invokeAction(
      'diagnostics',
      'diagnostics.analyze',
      {
        text: '星野は悲しい。星野は走る。',
        sceneId: 'sc-one',
      },
      host,
    );
    const diagnostics = actionData(diagnosticsResult, 'diagnostics.analyze', reader);
    assert.equal(diagnostics.model, 'lindera-wasm-nodejs-ipadic');
    assert.equal(diagnostics.modelVersion, '2.0.0');
    assert.equal(diagnostics.diagnosticsEngine, 'codexia-diagnostics-cpu');
    assert.ok(diagnostics.analysis.sentimentArc.points.length > 0);
    assert.ok(diagnostics.semanticEmbedding === undefined, 'this P06 acceptance run does not claim P09 embedding-engine certification');

    const draftText = '星野は古文書を見つけた。\n『俺は行く。』';
    const fullResult = await runtime.invokeAction('diagnostics', 'diagnostics.scene', { sceneId: 'sc-one', text: draftText }, host);
    const full = actionData(fullResult, 'diagnostics.scene', reader);
    assert.deepEqual(
      Object.keys(full),
      [
        'textHash',
        'tier',
        'meta',
        'analysis',
        'speakerAttributions',
        'estimatedN',
        'clusterTrails',
        'voiceWarnings',
        'styleDeviations',
        'stylometricDeviations',
        'plotSemanticWarnings',
        'proseBalance',
        'synonymSuggestions',
        'issues',
      ],
      'the composed action retains the source SceneDiagnosticsResult DTO without transport/model fields',
    );
    assert.equal(full.tier, 'full');
    assert.equal(full.analysis.charCount, draftText.length, 'the optional draft text override is used by the complete analysis');
    assert.equal(typeof full.textHash, 'string');
    assert.equal(typeof full.estimatedN, 'number');
    for (const key of [
      'speakerAttributions',
      'clusterTrails',
      'voiceWarnings',
      'styleDeviations',
      'stylometricDeviations',
      'plotSemanticWarnings',
      'synonymSuggestions',
      'issues',
    ]) {
      assert.ok(Array.isArray(full[key]), `full diagnostics includes source field ${key}`);
    }
    assert.ok(
      full.issues.some(issue => issue.kind === 'voice' && issue.meta?.basis === 'profile' && issue.meta?.found === '俺'),
      'actual speaker attribution and declared voice profile findings reach the source-normalized issue list',
    );
    assert.equal(
      full.semanticEmbedding,
      undefined,
      'the source DTO does not gain provider fields when optional semantic modules are unavailable',
    );

    const continuityResult = await runtime.invokeAction('diagnostics', 'diagnostics.checkContinuity', {}, host);
    const continuity = actionData(continuityResult, 'diagnostics.checkContinuity', reader);
    assert.ok(continuity.warnings.some(warning => warning.reason === 'non-adjacent-location'));
    assert.ok(continuity.warnings.some(warning => warning.reason === 'unrecorded-teleport'));
    assert.ok(continuity.warnings.some(warning => warning.reason === 'timeline-reversal'));

    const characterFile = await reader.read('bible/characters/hero/profile.yaml');
    assert.ok(characterFile);
    const character = YAML.parse(characterFile.content);
    const voiceResult = await runtime.invokeAction(
      'diagnostics',
      'diagnostics.voiceConsistency',
      {
        attributions: [{ speakerEntityId: character.id, confidence: 'high', text: '『俺は行く』', sentenceIndex: 1 }],
        speakerDefinitions: { [character.id]: character },
      },
      host,
    );
    const voice = actionData(voiceResult, 'diagnostics.voiceConsistency', reader);
    assert.ok(
      voice.warnings.some(warning => warning.issue === 'unexpected-first-person' && warning.basis === 'profile' && warning.found === '俺'),
    );

    const proposals = [];
    const appliedReceipts = [];
    const assertCurrentUnchanged = async (paths, beforeReader) => {
      const unchangedReader = await currentReader(store, project.id);
      assert.deepEqual(
        unchangedReader.snapshot,
        beforeReader.snapshot,
        'module proposal creation leaves the PostgreSQL project unchanged until author approval',
      );
      for (const path of paths)
        assert.equal(
          (await unchangedReader.read(path))?.content,
          (await beforeReader.read(path))?.content,
          `${path} remains unchanged while its proposal is pending`,
        );
    };

    const manuscript = await reader.read(firstScenePath);
    assert.ok(manuscript);
    const lintResult = await runtime.invokeAction(
      'diagnostics',
      'diagnostics.proposeLintFix',
      {
        path: firstScenePath,
        baseRevision: manuscript.revision,
        operationId: 'p06-lint-fix',
      },
      host,
    );
    const lint = actionData(lintResult, 'diagnostics.proposeLintFix', reader);
    assert.equal(lint.fixed, true);
    assert.ok(lint.body.includes('……'));
    const lintProposal = proposalFor(lintResult, 'diagnostics.proposeLintFix');
    assert.equal(lintProposal.operations[0].writes[0].path, firstScenePath);
    assert.equal(lintProposal.operations[0].reads[0].revision, manuscript.revision);
    await assertCurrentUnchanged([firstScenePath], reader);
    proposals.push(lintProposal);
    appliedReceipts.push(...(await approveAndApply(store, project.id, lintProposal)));
    reader = await currentReader(store, project.id);
    host = actionHost(store, project.id, reader);

    const formatResult = await runtime.invokeAction('diagnostics', 'diagnostics.formatManuscript', { sceneId: 'sc-two' }, host);
    const formatted = actionData(formatResult, 'diagnostics.formatManuscript', reader);
    assert.equal(formatted.actionId, 'format-manuscript');
    assert.equal(formatted.formattedText, '前日、星野は青い彗星を見上げた……。\n\n「俺は行く。」');
    assert.match(formatted.resultId, /^na-[a-f0-9]{64}$/u);
    const formatProposal = proposalFor(formatResult, 'diagnostics.formatManuscript');
    assert.equal(formatProposal.id, formatted.proposalId);
    assert.equal(formatProposal.operations[0].id, `${formatted.proposalId}-replace`);
    assert.equal(formatProposal.operations[0].writes[0].path, 'manuscript/vol-one/ch-one/sc-two.md');
    await assertCurrentUnchanged(['manuscript/vol-one/ch-one/sc-two.md'], reader);
    proposals.push(formatProposal);
    appliedReceipts.push(...(await approveAndApply(store, project.id, formatProposal)));
    reader = await currentReader(store, project.id);
    host = actionHost(store, project.id, reader);

    const storyContextResult = await runtime.invokeAction('story', 'story.scene.context', { sceneId: 'sc-three' }, host);
    const storyContext = actionData(storyContextResult, 'story.scene.context', reader);
    assert.equal(storyContext.manuscriptPath, 'manuscript/vol-one/ch-one/sc-three.md');
    assert.equal(typeof storyContext.manuscriptRevision, 'string');
    const sourceFormatResult = await runtime.invokeAction(
      'diagnostics',
      'diagnostics.formatManuscript',
      {
        sceneId: 'sc-three',
        registerProposal: false,
      },
      host,
    );
    const sourceFormatted = actionData(sourceFormatResult, 'diagnostics.formatManuscript source adapter', reader);
    assert.equal(sourceFormatted.actionId, 'format-manuscript');
    assert.equal(sourceFormatted.formattedText, '星野は夜明けを待った……。\n\n「もう大丈夫だ。」');
    assert.match(sourceFormatted.resultId, /^na-[a-f0-9]{64}$/u);
    const repeatedSourceFormat = actionData(
      await runtime.invokeAction(
        'diagnostics',
        'diagnostics.formatManuscript',
        {
          sceneId: 'sc-three',
          registerProposal: false,
        },
        host,
      ),
      'same-revision format replay',
      reader,
    );
    assert.equal(repeatedSourceFormat.resultId, sourceFormatted.resultId);
    assert.equal(repeatedSourceFormat.proposalId, sourceFormatted.proposalId);
    assert.equal(sourceFormatted.proposalId, sourceFormatted.sourceProposal.id);
    assert.equal(sourceFormatted.proposal, null, 'registerProposal:false does not create a canonical Core proposal');
    assert.equal(sourceFormatResult.proposals, undefined, 'the adapter leaves source submission to the author-facing Story route');
    const sourceNcs = sourceFormatted.sourceProposal;
    assert.equal(sourceNcs.schemaVersion, 1);
    assert.equal(sourceNcs.status, 'proposed');
    assert.equal(sourceNcs.projectId, project.id);
    assert.equal(sourceNcs.goal, 'Format manuscript');
    assert.equal(sourceNcs.operations.length, 1);
    assert.deepEqual(
      sourceNcs.operations[0],
      {
        id: `${sourceNcs.id}-replace`,
        kind: 'manuscript.replace-range',
        target: { manuscriptId: storyContext.manuscript.id, sceneId: 'sc-three' },
        precondition: { kind: 'revision', value: storyContext.manuscriptRevision },
        range: { start: 0, end: storyContext.manuscriptBody.length },
        replacement: sourceFormatted.formattedText,
        evidenceIds: [`${sourceNcs.id}-source`],
        assessment: { confidence: 1, risk: 'low' },
      },
      'source replacement operation uses the semantic Story revision, not the Core file revision',
    );
    assert.deepEqual(sourceNcs.evidence, [
      {
        id: `${sourceNcs.id}-source`,
        sourceKind: 'manuscript',
        sourceId: storyContext.manuscript.id,
        revision: storyContext.manuscriptRevision,
        range: { start: 0, end: storyContext.manuscriptBody.length },
      },
    ]);
    assert.deepEqual(sourceNcs.diagnostics, { before: null, after: null });
    const sourceSubmitResult = await runtime.invokeAction('story', 'story.changes.propose', sourceNcs, host);
    const sourceSubmit = actionData(sourceSubmitResult, 'story.changes.propose formatted NCS', reader);
    const sourceCoreProposal = proposalFor(sourceSubmitResult, 'story.changes.propose formatted NCS');
    assert.equal(sourceSubmit.changeSetId, sourceNcs.id, 'the emitted source NarrativeChangeSet is accepted by Story submission');
    assert.ok(
      sourceCoreProposal.operations.some(operation =>
        operation.writes.some(write => write.path === 'manuscript/vol-one/ch-one/sc-three.md'),
      ),
    );
    await assertCurrentUnchanged(['manuscript/vol-one/ch-one/sc-three.md'], reader);
    proposals.push(sourceCoreProposal);
    appliedReceipts.push(...(await approveAndApply(store, project.id, sourceCoreProposal)));
    reader = await currentReader(store, project.id);
    host = actionHost(store, project.id, reader);

    const afterApply = actionData(
      await runtime.invokeAction(
        'diagnostics',
        'diagnostics.formatManuscript',
        {
          sceneId: 'sc-three',
          registerProposal: false,
        },
        host,
      ),
      'format preview after changing the stored manuscript',
      reader,
    );
    assert.notEqual(afterApply.resultId, sourceFormatted.resultId);
    assert.equal(afterApply.proposalId, null, 'formatting the applied body again has no changes to propose');

    const synonymResult = await runtime.invokeAction('nlp', 'nlp.saveSynonymGroup', { words: ['剛健'], mergeGroupIndex: 0 }, host);
    const synonymData = actionData(synonymResult, 'nlp.saveSynonymGroup', reader);
    assert.ok(synonymData.groups[0].words.includes('剛健'));
    const synonymProposal = proposalFor(synonymResult, 'nlp.saveSynonymGroup');
    await assertCurrentUnchanged([synonymsPath], reader);
    proposals.push(synonymProposal);
    appliedReceipts.push(...(await approveAndApply(store, project.id, synonymProposal)));
    reader = await currentReader(store, project.id);
    host = actionHost(store, project.id, reader);

    const ignoredResult = await runtime.invokeAction('nlp', 'nlp.ignoreCandidates', { terms: [ignoredTerm] }, host);
    actionData(ignoredResult, 'nlp.ignoreCandidates', reader);
    const ignoredProposal = proposalFor(ignoredResult, 'nlp.ignoreCandidates');
    await assertCurrentUnchanged([ignoredPath], reader);
    proposals.push(ignoredProposal);
    appliedReceipts.push(...(await approveAndApply(store, project.id, ignoredProposal)));
    reader = await currentReader(store, project.id);
    host = actionHost(store, project.id, reader);

    const consentResult = await runtime.invokeAction(
      'nlp',
      'nlp.updateExternalConsent',
      {
        externalEnabled: { 'setting-qa': true },
      },
      host,
    );
    const { changeSet } = actionData(consentResult, 'nlp.updateExternalConsent', reader);
    assert.equal(changeSet.projectId, project.id);
    assert.deepEqual(consentResult.proposals ?? [], []);
    const pinnedConsent = reader.snapshot;
    const currentConsent = async () => {
      const current = await currentReader(store, project.id);
      const result = await runtime.invokeAction('nlp', 'nlp.features', {}, actionHost(store, project.id, current));
      return actionData(result, 'nlp.features', current).features.find(feature => feature.id === 'setting-qa')?.enabled;
    };
    const proposedConsent = await fixture.persistence.read(tx => tx.getChangeSet(project.id, changeSet.id));
    assert.equal(proposedConsent?.status, 'proposed');
    assert.equal(proposedConsent?.authorId, consentAuthor);
    assert.equal(await currentConsent(), false);
    const approvedConsent = await fixture.persistence.transaction(tx =>
      tx.approveChangeSet({
        projectId: project.id,
        changeSetId: changeSet.id,
        expectedVersion: proposedConsent.version,
        approvedBy: consentAuthor,
      }),
    );
    assert.equal(approvedConsent.approvedBy, consentAuthor);
    assert.equal(await currentConsent(), false);
    const consentReceipt = await fixture.persistence.transaction(tx =>
      tx.applyChangeSet({
        projectId: project.id,
        changeSetId: changeSet.id,
        expectedVersion: approvedConsent.version,
      }),
    );
    assert.equal(consentReceipt.changeSet.status, 'applied');
    assert.equal(await currentConsent(), true);
    assert.equal((await store.readNlpFeatureSettingsSnapshotRecord(project.id, pinnedConsent)).value.externalEnabled['setting-qa'], false);
    reader = await currentReader(store, project.id);
    host = actionHost(store, project.id, reader);

    assert.equal(proposals.length, 5);
    assert.equal(appliedReceipts.length, 5);
    const proposalStatuses = await store.listProposals(project.id);
    for (const proposal of proposals) assert.equal(proposalStatuses.find(status => status.proposal.id === proposal.id)?.state, 'applied');
    assert.deepEqual(runtime.workerSupervisor.activeWorkerPids, [], 'all NLP and diagnostics workers have exited before Core reconnect');
    await runtime.disable('speaker');
    await runtime.disable('story');
    await runtime.disable('diagnostics');
    assert.equal(runtime.status('nlp').availability, 'disabled', 'the final NLP consumer disable releases its owned child service');
    assert.deepEqual(runtime.workerSupervisor.activeWorkerPids, [], 'disabling the final NLP consumer leaves no tokenizer child process');
    await runtime.shutdown();
    runtime = undefined;

    const committedReader = await currentReader(store, project.id);
    const committedSynonyms = YAML.parse((await committedReader.read(synonymsPath)).content);
    assert.equal(committedSynonyms.ownerNote, 'preserve-synonym-root');
    assert.equal(committedSynonyms.groups[0].ownerNote, 'preserve-synonym-group');
    assert.ok(committedSynonyms.groups[0].words.includes('剛健'));
    const committedIgnored = YAML.parse((await committedReader.read(ignoredPath)).content);
    assert.equal(committedIgnored.ownerNote, 'preserve-ignore-root');
    assert.ok(committedIgnored.ignored.includes('既存語'));
    assert.ok(committedIgnored.ignored.includes(ignoredTerm));
    assert.equal(await committedReader.read('meta/scriptorium/modules/nlp/feature-settings.json'), null);
    const committedFeatures = (await store.readNlpFeatureSettingsSnapshotRecord(project.id, committedReader.snapshot)).value;
    assert.equal(committedFeatures.ownerNote, 'preserve-feature-settings');
    assert.equal(committedFeatures.externalEnabled['setting-qa'], true);
    const committedManuscript = (await committedReader.read(firstScenePath)).content;
    assert.ok(committedManuscript.startsWith('---\ntitle: 遺跡\nauthor_note: preserve-this\ncustom:\n  nested: true\n---\n'));
    assert.ok(committedManuscript.includes('……'));
    assert.ok(committedManuscript.includes('\n\n「俺は行く。」'));
    const committedFormatted = (await committedReader.read('manuscript/vol-one/ch-one/sc-two.md')).content;
    assert.ok(committedFormatted.startsWith('---\ntitle: 帰路\nauthor_note: preserve-formatting-metadata\ncustom:\n  nested: true\n---\n'));
    assert.ok(committedFormatted.endsWith('前日、星野は青い彗星を見上げた……。\n\n「俺は行く。」'));
    const committedSourceFormatted = (await committedReader.read('manuscript/vol-one/ch-one/sc-three.md')).content;
    assert.ok(
      committedSourceFormatted.startsWith(
        '---\ntitle: 夜明け\nauthor_note: preserve-source-proposal-metadata\ncustom:\n  nested: true\n---\n',
      ),
    );
    assert.ok(committedSourceFormatted.endsWith('星野は夜明けを待った……。\n\n「もう大丈夫だ。」\n'));

    const appliedVersion = committedReader.snapshot.projectVersion;
    await fixture.close();
    fixture = undefined;
    persistence = createPostgresPersistence(process.env.CODEXIA_TEST_DATABASE_URL);
    store = new CoreStore({ persistence });
    const rebuiltReader = await currentReader(store, project.id);
    assert.equal(
      rebuiltReader.snapshot.projectVersion,
      appliedVersion,
      'a new Core instance reconnects to the same durable PostgreSQL project revision',
    );
    const rebuiltStatuses = await store.listProposals(project.id);
    for (const proposal of proposals) {
      const rebuilt = rebuiltStatuses.find(status => status.proposal.id === proposal.id);
      assert.ok(rebuilt, `applied proposal ${proposal.id} remains durable after Core reconnect`);
      assert.equal(rebuilt.state, 'applied');
      assert.deepEqual(new Set(rebuilt.appliedOperationIds), new Set(proposal.operations.map(operation => operation.id)));
    }

    restartedRuntime = await createRuntime(join(root, 'runtime-cache-after'));
    host = actionHost(store, project.id, rebuiltReader);
    assert.equal(restartedRuntime.status('nlp').availability, 'enabled-idle');
    assert.equal(restartedRuntime.status('diagnostics').availability, 'enabled-idle');
    assert.equal(restartedRuntime.status('speaker').availability, 'enabled-idle');
    assert.deepEqual(
      restartedRuntime.workerSupervisor.activeWorkerPids,
      [],
      're-enabled modules remain idle until the rebuilt snapshot is queried',
    );

    const rebuiltDictionary = actionData(
      await restartedRuntime.invokeAction('nlp', 'nlp.dictionary', { term: '強い' }, host),
      'reconnected nlp.dictionary',
      rebuiltReader,
    );
    assert.ok(rebuiltDictionary.alternatives.includes('剛健'));
    assert.equal(rebuiltDictionary.group.ownerNote, 'preserve-synonym-group');
    const rebuiltFeatures = actionData(
      await restartedRuntime.invokeAction('nlp', 'nlp.features', {}, host),
      'reconnected nlp.features',
      rebuiltReader,
    );
    assert.equal(rebuiltFeatures.features.find(feature => feature.id === 'setting-qa')?.enabled, true);
    assert.equal(rebuiltFeatures.settings.ownerNote, 'preserve-feature-settings');
    const previousReader = await store.reader(project.id, pinnedConsent);
    const priorFeatures = actionData(
      await restartedRuntime.invokeAction('nlp', 'nlp.features', {}, actionHost(store, project.id, previousReader)),
      'reconnected historical nlp.features',
      previousReader,
    );
    assert.equal(priorFeatures.features.find(feature => feature.id === 'setting-qa')?.enabled, false);
    const rebuiltContinuity = actionData(
      await restartedRuntime.invokeAction('diagnostics', 'diagnostics.checkContinuity', {}, host),
      'reconnected diagnostics.checkContinuity',
      rebuiltReader,
    );
    assert.ok(rebuiltContinuity.warnings.some(warning => warning.reason === 'unrecorded-teleport'));
    const rebuiltNoOp = actionData(
      await restartedRuntime.invokeAction(
        'diagnostics',
        'diagnostics.formatManuscript',
        {
          sceneId: 'sc-three',
          registerProposal: false,
        },
        host,
      ),
      'reconnected diagnostics.formatManuscript no-op',
      rebuiltReader,
    );
    assert.equal(rebuiltNoOp.sourceProposal, null);
    assert.equal(rebuiltNoOp.proposalId, null);
    assert.equal(rebuiltNoOp.proposal, null);

    const rebuiltCandidatesResult = await restartedRuntime.invokeAction('nlp', 'nlp.discoverCandidates', {}, host);
    const rebuiltCandidates = actionData(rebuiltCandidatesResult, 'reconnected nlp.discoverCandidates', rebuiltReader);
    assert.ok(
      !rebuiltCandidates.candidates.some(candidate => candidate.term === ignoredTerm),
      'the applied ignored-term decision remains durable and is honored by a rebuilt candidate index',
    );
    assert.equal(rebuiltCandidates.model, 'lindera-wasm-nodejs-ipadic');
    assert.equal(rebuiltCandidates.modelVersion, '2.0.0');

    const rebuiltAnalysis = await restartedRuntime.invokeAction(
      'diagnostics',
      'diagnostics.analyze',
      {
        text: '星野は悲しい。',
        sceneId: 'sc-one',
      },
      host,
    );
    const rebuiltDiagnostics = actionData(rebuiltAnalysis, 'reconnected diagnostics.analyze', rebuiltReader);
    assert.equal(rebuiltDiagnostics.model, 'lindera-wasm-nodejs-ipadic');
    assert.equal(rebuiltDiagnostics.diagnosticsEngine, 'codexia-diagnostics-cpu');
    assert.ok(
      rebuiltDiagnostics.analysis.sentimentArc.points.length > 0,
      'diagnostics recompute from the reconnected PostgreSQL snapshot with the actual CPU engines',
    );
    assert.deepEqual(
      restartedRuntime.workerSupervisor.activeWorkerPids,
      [],
      'the rebuilt real tokenizer child exits after its final action lease',
    );

    t.diagnostic(
      'Verified real NLP and Diagnostics actions, individually reviewed PostgreSQL applies, and Core/module recovery after closing and reopening the database connection.',
    );
  } finally {
    await runtime?.shutdown().catch(() => undefined);
    await restartedRuntime?.shutdown().catch(() => undefined);
    await fixture?.close().catch(() => undefined);
    await persistence?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('Diagnostics consistency and continuity resolve PostgreSQL UUID scopes by canonical type', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'codexia-diagnostics-scopes-'));
  const volumeBefore = randomUUID();
  const volumeScope = randomUUID();
  const volumeAfter = randomUUID();
  const chapterBefore = randomUUID();
  const chapterScope = randomUUID();
  const chapterSibling = randomUUID();
  const chapterAfter = randomUUID();
  const sceneBefore = randomUUID();
  const sceneScope = randomUUID();
  const sceneSibling = randomUUID();
  const sceneAfter = randomUUID();
  const characterId = randomUUID();
  const openThreadId = randomUUID();
  let fixture;
  let runtime;
  try {
    const files = {};
    const put = (path, value) => {
      files[path] = YAML.stringify(value);
    };
    const volumePath = id => `plot/volumes/${id}`;
    put(`${volumePath(volumeBefore)}/volume.yaml`, { id: volumeBefore, name: '前巻', order: 1 });
    put(`${volumePath(volumeScope)}/volume.yaml`, { id: volumeScope, name: '対象巻', order: 2 });
    put(`${volumePath(volumeAfter)}/volume.yaml`, { id: volumeAfter, name: '後巻', order: 3 });
    put(`${volumePath(volumeBefore)}/chapters/${chapterBefore}/chapter.yaml`, { id: chapterBefore, volume: volumeBefore, order: 1 });
    put(`${volumePath(volumeScope)}/chapters/${chapterScope}/chapter.yaml`, { id: chapterScope, volume: volumeScope, order: 1 });
    put(`${volumePath(volumeScope)}/chapters/${chapterSibling}/chapter.yaml`, { id: chapterSibling, volume: volumeScope, order: 2 });
    put(`${volumePath(volumeAfter)}/chapters/${chapterAfter}/chapter.yaml`, { id: chapterAfter, volume: volumeAfter, order: 1 });
    const scene = (id, chapter, order, location, mentions) => ({
      id,
      type: 'scene',
      chapter,
      order,
      location,
      appears: [characterId],
      ...(mentions ? { mentions } : {}),
    });
    put(`${volumePath(volumeBefore)}/chapters/${chapterBefore}/scenes/${sceneBefore}.yaml`, scene(sceneBefore, chapterBefore, 1, 'loc-a'));
    put(
      `${volumePath(volumeScope)}/chapters/${chapterScope}/scenes/${sceneScope}.yaml`,
      scene(sceneScope, chapterScope, 1, 'loc-b', ['missing-from-selected-scene']),
    );
    put(
      `${volumePath(volumeScope)}/chapters/${chapterSibling}/scenes/${sceneSibling}.yaml`,
      scene(sceneSibling, chapterSibling, 1, 'loc-a', ['missing-from-sibling-scene']),
    );
    put(`${volumePath(volumeAfter)}/chapters/${chapterAfter}/scenes/${sceneAfter}.yaml`, scene(sceneAfter, chapterAfter, 1, 'loc-b'));
    put(`bible/characters/${characterId}/profile.yaml`, { id: characterId, type: 'character', name: '主人公' });
    put('bible/locations/loc-a.yaml', { id: 'loc-a', type: 'location', name: '場所A' });
    put('bible/locations/loc-b.yaml', { id: 'loc-b', type: 'location', name: '場所B' });
    put(`plot/threads/${openThreadId}.yaml`, { id: openThreadId, type: 'thread', status: 'open' });

    fixture = await postgresFixture(files, 'UUID scope acceptance');
    runtime = await createRuntime(join(root, 'runtime-cache'));
    const { store, project } = fixture;
    const reader = await currentReader(store, project.id);
    const host = actionHost(store, project.id, reader);
    const invoke = (action, scope) => runtime.invokeAction('diagnostics', action, { scope }, host);
    const actionDataFor = async (action, scope) => actionData(await invoke(action, scope), `${action} scope ${scope}`, reader);

    const projectConsistency = await actionDataFor('diagnostics.checkConsistency', project.id);
    const unscopedConsistency = await actionDataFor('diagnostics.checkConsistency', undefined);
    assert.equal(projectConsistency.scope, project.id, 'the PostgreSQL project UUID selects the complete pinned snapshot');
    for (const { issues } of [projectConsistency, unscopedConsistency]) {
      assert.ok(issues.some(issue => issue.code === 'THREAD_NO_PLANT' && issue.entityId === openThreadId));
      assert.ok(issues.some(issue => issue.code === 'MISSING_LINK_TARGET' && issue.entityId === sceneScope));
      assert.ok(issues.some(issue => issue.code === 'MISSING_LINK_TARGET' && issue.entityId === sceneSibling));
    }
    const projectContinuity = await actionDataFor('diagnostics.checkContinuity', project.id);
    const unscopedContinuity = await actionDataFor('diagnostics.checkContinuity', undefined);
    assert.equal(projectContinuity.scope, project.id);
    const expectedBoundaries = [`${sceneBefore}->${sceneScope}`, `${sceneScope}->${sceneSibling}`, `${sceneSibling}->${sceneAfter}`];
    const teleportBoundaries = ({ warnings }) =>
      new Set(
        warnings
          .filter(warning => warning.reason === 'unrecorded-teleport')
          .map(warning => `${warning.previousSceneId}->${warning.sceneId}`),
      );
    assert.deepEqual(teleportBoundaries(projectContinuity), new Set(expectedBoundaries));
    assert.deepEqual(teleportBoundaries(unscopedContinuity), new Set(expectedBoundaries));

    const sceneConsistency = await actionDataFor('diagnostics.checkConsistency', sceneScope);
    assert.equal(sceneConsistency.scope, sceneScope);
    assert.ok(sceneConsistency.issues.some(issue => issue.code === 'MISSING_LINK_TARGET' && issue.entityId === sceneScope));
    assert.ok(
      !sceneConsistency.issues.some(issue => issue.entityId === sceneSibling),
      'scene scope excludes issues sourced from a sibling scene',
    );
    assert.ok(
      !sceneConsistency.issues.some(issue => issue.code === 'THREAD_NO_PLANT'),
      'scene scope excludes project-wide findings unrelated to the selected scene',
    );

    const chapterConsistency = await actionDataFor('diagnostics.checkConsistency', chapterScope);
    assert.deepEqual(
      chapterConsistency.issues.map(issue => issue.entityId),
      [sceneScope],
    );
    const volumeConsistency = await actionDataFor('diagnostics.checkConsistency', volumeScope);
    assert.deepEqual(new Set(volumeConsistency.issues.map(issue => issue.entityId)), new Set([sceneScope, sceneSibling]));

    const sceneContinuity = await actionDataFor('diagnostics.checkContinuity', sceneScope);
    assert.deepEqual(
      teleportBoundaries(sceneContinuity),
      new Set(expectedBoundaries),
      "scene scope includes its adjacent scene context and the context's continuity boundary",
    );

    const chapterContinuity = await actionDataFor('diagnostics.checkContinuity', chapterScope);
    assert.deepEqual(teleportBoundaries(chapterContinuity), new Set(expectedBoundaries));
    const volumeContinuity = await actionDataFor('diagnostics.checkContinuity', volumeScope);
    assert.deepEqual(
      teleportBoundaries(volumeContinuity),
      new Set(expectedBoundaries),
      'volume scope covers its scenes and the continuity boundary at each end',
    );

    for (const action of ['diagnostics.checkConsistency', 'diagnostics.checkContinuity']) {
      for (const invalidId of [characterId, randomUUID()]) {
        const invalid = await invoke(action, invalidId);
        assert.equal(invalid.ok, false, `${action} must fail closed for entity types other than volume/chapter/scene and unknown IDs`);
        assert.equal(invalid.error.code, 'scope_invalid');
      }
    }
    t.diagnostic(
      'Verified project, volume, chapter, and scene UUID scopes plus continuity boundaries and fail-closed invalid IDs on PostgreSQL.',
    );
  } finally {
    await runtime?.shutdown().catch(() => undefined);
    await fixture?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('native PostgreSQL scene body diagnostics and revision-bound proposals', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'codexia-native-diagnostics-'));
  let fixture;
  let runtime;
  try {
    fixture = await postgresFixture(syntheticFiles(), 'Native Diagnostics Work');
    const { store, project } = fixture;
    const volumeId = randomUUID();
    const chapterId = randomUUID();
    const sceneId = randomUUID();
    const noteId = randomUUID();
    const foreignProject = await store.createProject({ title: 'Foreign Diagnostics Work' });
    const foreignDocumentId = randomUUID();
    const nativeScenePath = `documents/${sceneId}.md`;
    const nativeNotePath = `documents/${noteId}.md`;
    const foreignPath = `documents/${foreignDocumentId}.md`;
    const originalBody = '星野は夜明けを待った…。\n\t「もう大丈夫だ。」';
    const noteBody = 'Do not edit this note…';
    const authorId = 'native-diagnostics-fixture';
    await fixture.persistence.transaction(async transaction => {
      await transaction.createDocument({
        projectId: project.id,
        documentId: volumeId,
        kind: 'volume',
        title: 'Native volume',
        orderKey: '0001',
        markdown: '',
        authorId,
        idempotencyKey: `native-diagnostics-volume-${volumeId}`,
      });
      await transaction.createDocument({
        projectId: project.id,
        documentId: chapterId,
        parentId: volumeId,
        kind: 'chapter',
        title: 'Native chapter',
        orderKey: '0001',
        markdown: '',
        authorId,
        idempotencyKey: `native-diagnostics-chapter-${chapterId}`,
      });
      await transaction.createDocument({
        projectId: project.id,
        documentId: sceneId,
        parentId: chapterId,
        kind: 'scene',
        title: 'Native scene',
        orderKey: '0001',
        markdown: originalBody,
        authorId,
        idempotencyKey: `native-diagnostics-scene-${sceneId}`,
      });
      await transaction.createDocument({
        projectId: project.id,
        documentId: noteId,
        kind: 'note',
        title: 'Unrelated note',
        orderKey: '0001',
        markdown: noteBody,
        authorId,
        idempotencyKey: `native-diagnostics-note-${noteId}`,
      });
      await transaction.createDocument({
        projectId: foreignProject.id,
        documentId: foreignDocumentId,
        kind: 'scene',
        title: 'Foreign scene',
        orderKey: '0001',
        markdown: 'foreign scene text…',
        authorId,
        idempotencyKey: `native-diagnostics-foreign-${foreignDocumentId}`,
      });
    });

    const reader = await currentReader(store, project.id);
    let host = actionHost(store, project.id, reader);
    runtime = await createRuntime(join(root, 'runtime-cache'));
    const nativeFile = await reader.read(nativeScenePath);
    assert.equal(nativeFile?.documentKind, 'scene');
    assert.equal(await reader.read(foreignPath), null, 'a PostgreSQL document from another project is absent from the selected snapshot');

    const fullResult = await runtime.invokeAction('diagnostics', 'diagnostics.scene', { sceneId }, host);
    const full = actionData(fullResult, 'diagnostics.scene saved native body', reader);
    assert.equal(full.analysis.charCount, originalBody.length);
    assert.equal(full.textHash, '8dac6325', 'the complete saved fixture body has this compatibility fingerprint');

    const lintResult = await runtime.invokeAction(
      'diagnostics',
      'diagnostics.proposeLintFix',
      {
        path: nativeScenePath,
        baseRevision: nativeFile.revision,
        operationId: 'native-pg-lint-fix',
      },
      host,
    );
    const lint = actionData(lintResult, 'diagnostics.proposeLintFix native body', reader);
    const lintProposal = proposalFor(lintResult, 'diagnostics.proposeLintFix native body');
    assert.equal(lint.fixed, true);
    assert.equal(lintProposal.operations[0].reads[0].revision, nativeFile.revision);
    assert.equal(lintProposal.operations[0].writes[0].path, nativeScenePath);
    assert.equal((await store.listProposals(project.id)).find(item => item.proposal.id === lintProposal.id)?.state, 'proposed');
    assert.equal(
      (await currentReader(store, project.id)).snapshot.projectVersion,
      reader.snapshot.projectVersion,
      'an unapproved native lint proposal does not advance the PostgreSQL project version',
    );
    assert.equal((await reader.read(nativeScenePath)).content, originalBody);
    assert.equal((await runtime.invokeAction('diagnostics', 'diagnostics.proposeLintFix', { path: nativeNotePath }, host)).ok, false);
    const foreignLint = await runtime.invokeAction('diagnostics', 'diagnostics.proposeLintFix', { path: foreignPath }, host);
    assert.equal(foreignLint.ok, false, 'a foreign-project document cannot be resolved through this project action context');

    await approveAndApply(store, project.id, lintProposal);
    let appliedReader = await currentReader(store, project.id);
    host = actionHost(store, project.id, appliedReader);
    assert.notEqual((await appliedReader.read(nativeScenePath)).revision, nativeFile.revision);
    const staleLint = await runtime.invokeAction(
      'diagnostics',
      'diagnostics.proposeLintFix',
      {
        path: nativeScenePath,
        baseRevision: nativeFile.revision,
      },
      host,
    );
    assert.equal(staleLint.ok, false);
    if (!staleLint.ok) assert.equal(staleLint.error.code, 'revision_conflict');

    const storyContext = actionData(
      await runtime.invokeAction('story', 'story.scene.context', { sceneId }, host),
      'story.scene.context native body',
      appliedReader,
    );
    const formatResult = await runtime.invokeAction('diagnostics', 'diagnostics.formatManuscript', { sceneId }, host);
    const formatted = actionData(formatResult, 'diagnostics.formatManuscript native body', appliedReader);
    assert.equal(formatted.formattedText, '星野は夜明けを待った……。\n\n「もう大丈夫だ。」');
    const formatProposal = proposalFor(formatResult, 'diagnostics.formatManuscript native body');
    assert.equal(formatProposal.operations[0].reads[0].revision, (await appliedReader.read(nativeScenePath)).revision);
    assert.equal(formatProposal.operations[0].writes[0].path, nativeScenePath);
    assert.equal(formatted.sourceProposal.operations[0].target.manuscriptId, storyContext.manuscript.id);
    assert.equal(formatted.sourceProposal.operations[0].precondition.value, storyContext.manuscriptRevision);
    assert.equal((await store.listProposals(project.id)).find(item => item.proposal.id === formatProposal.id)?.state, 'proposed');
    assert.equal(
      (await currentReader(store, project.id)).snapshot.projectVersion,
      appliedReader.snapshot.projectVersion,
      'an unapproved native format proposal does not advance the PostgreSQL project version',
    );
    assert.equal((await appliedReader.read(nativeScenePath)).content, '星野は夜明けを待った……。\n\n\t「もう大丈夫だ。」');

    await approveAndApply(store, project.id, formatProposal);
    appliedReader = await currentReader(store, project.id);
    assert.equal((await appliedReader.read(nativeScenePath)).content, formatted.formattedText);
    assert.equal((await appliedReader.read(nativeNotePath)).content, noteBody);
    t.diagnostic(
      'Verified saved native-scene diagnostics, scene-only revision-bound proposals, note/foreign-project rejection, stale-revision protection, and PostgreSQL application after approval.',
    );
  } finally {
    await runtime?.shutdown().catch(() => undefined);
    await fixture?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
