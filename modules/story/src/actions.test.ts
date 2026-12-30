import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type {
  ActionResult,
  ChangeOperation,
  ChangeProposal,
  KnowledgeProjectionData,
  KnowledgeProjectionEntry,
  KnowledgeProjectionEvidence,
  ModuleActionContext,
  ModuleContext,
  ProposalStatus,
  SnapshotId,
  SnapshotReader,
} from '@codexia/contracts';
import { orderKeyAt } from '@codexia/contracts';
import { readAllStoryEntities } from '@codexia/contracts/story-entities';
import YAML from 'yaml';
import { createStoryActions } from './actions.js';
import type { StoryVolumeTree } from './domain/graph.js';
import { orderChapterScenesWithInsertion } from './operations.js';
import { readStorySnapshot } from './snapshot.js';

interface ZukanSuggestion {
  id: string;
  entityRevision?: string;
}

const SERIES_PATH = 'meta/scriptorium/modules/story/v1/series.json';
const STATE_PROPOSALS_PATH = 'meta/scriptorium/modules/story/state-proposals.jsonl';
const ZUKAN_SUGGESTIONS_PATH = 'meta/scriptorium/modules/story/zukan-suggestions.jsonl';

function revision(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function requiredValue<T>(value: T | null | undefined): NonNullable<T> {
  if (value === undefined || value === null) throw new Error('Expected a test fixture value');
  return value;
}

function yaml(value: unknown): string {
  return YAML.stringify(value);
}

function repository(projectId: string): string {
  return projectId;
}

function fixtureFiles(extra: Record<string, string> = {}): Map<string, string> {
  return new Map(
    Object.entries({
      'bible/characters/char-uma/profile.yaml': yaml({
        id: 'char-uma',
        name: 'Uma',
        type: 'character',
        aliases: ['U'],
        tags: ['lead'],
        notes: { lead: [{ type: 'paragraph', text: 'Keep the promise' }], sections: [] },
        relations: [],
      }),
      'bible/characters/char-uma/voice.yaml': yaml({ cadence: 'short' }),
      'bible/locations/loc-cafe.yaml': yaml({ id: 'loc-cafe', name: 'Cafe', type: 'location' }),
      'plot/volumes/vol-main/volume.yaml': yaml({ id: 'vol-main', title: 'Main', type: 'volume', order: 1 }),
      'plot/volumes/vol-main/chapters/ch-main-1/chapter.yaml': yaml({
        id: 'ch-main-1',
        title: 'Arrival',
        type: 'chapter',
        volume: 'vol-main',
        order: 1,
      }),
      'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-1.yaml': yaml({
        id: 'sc-1',
        title: 'Door',
        type: 'scene',
        volume: 'vol-main',
        chapter: 'ch-main-1',
        order: 1,
        location: 'loc-cafe',
        appears: ['char-uma'],
        manuscript: 'manuscript/vol-main/ch-main-1/sc-1.md',
      }),
      'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-2.yaml': yaml({
        id: 'sc-2',
        title: 'Table',
        type: 'scene',
        volume: 'vol-main',
        chapter: 'ch-main-1',
        order: 2,
        manuscript: 'manuscript/vol-main/ch-main-1/sc-2.md',
      }),
      'manuscript/vol-main/ch-main-1/sc-1.md': '---\ntitle: Door\n---\nUma enters the cafe.\n',
      'manuscript/vol-main/ch-main-1/sc-2.md': '---\ntitle: Table\n---\nUma sits down.\n',
      ...extra,
    }),
  );
}

function makeReader(files: Map<string, string>, repositoryId = 'repo-work', documentKinds: Record<string, string> = {}): SnapshotReader {
  const snapshot: SnapshotId = { projectId: repository(repositoryId), projectVersion: 11 };
  return {
    snapshot,
    async read(path) {
      const content = files.get(path);
      return content === undefined
        ? null
        : {
            content,
            revision: revision(content),
            ...(documentKinds[path] ? { documentKind: documentKinds[path] } : {}),
          };
    },
    async list(prefix) {
      return [...files.keys()].filter(path => path === prefix || path.startsWith(`${prefix}/`)).sort();
    },
  };
}

test('Story keeps native notes as manuscripts and preserves native and mapped scenes', async () => {
  const nativeSceneId = '11111111-1111-4111-8111-111111111111';
  const nativeNoteId = '22222222-2222-4222-8222-222222222222';
  const scenePath = `plot/volumes/vol-main/chapters/ch-main-1/scenes/${nativeSceneId}.yaml`;
  const notePath = `plot/volumes/vol-main/chapters/ch-main-1/scenes/${nativeNoteId}.yaml`;
  const files = fixtureFiles({
    [scenePath]: yaml({ id: nativeSceneId, title: 'Native scene', chapter: 'ch-main-1', order: '0003' }),
    [notePath]: yaml({ id: nativeNoteId, title: 'Author note', chapter: 'ch-main-1', order: '0004' }),
    [`documents/${nativeSceneId}.md`]: 'Native scene body.',
    [`documents/${nativeNoteId}.md`]: 'Private note body.',
  });
  const reader = makeReader(files, 'repo-story-note-filter', {
    [scenePath]: 'scene',
    [notePath]: 'note',
    [`documents/${nativeNoteId}.md`]: 'note',
  });
  const context = makeActionContext(reader);

  const scenes = (await invoke<{ entities: Array<{ id: string }> }>('story.entities.list', { type: 'scene', detail: true }, context)).data
    .entities;
  assert.deepEqual(new Set(scenes.map(entity => entity.id)), new Set(['sc-1', 'sc-2', nativeSceneId]));

  const allEntities = (
    await invoke<{ entities: Array<{ id: string; type: string; body?: string }> }>('story.entities.list', { detail: true }, context)
  ).data.entities;
  assert.equal(
    allEntities.some(entity => entity.id === nativeNoteId),
    false,
  );
  const note = allEntities.find(entity => entity.id === `doc-ms-${nativeNoteId}`);
  assert.equal(note?.type, 'manuscript');
  assert.equal(note?.body, 'Private note body.');
  assert.ok(allEntities.some(entity => entity.id === 'sc-1'));

  const snapshot = await readStorySnapshot(reader);
  assert.equal(snapshot.files.get(notePath)?.documentKind, 'note');
  assert.equal(snapshot.files.get(scenePath)?.documentKind, 'scene');
});

test('Story entity pages preserve name order and filters and return summaries by default', async () => {
  const context = makeActionContext(makeReader(fixtureFiles(), 'repo-entity-pages'));
  const list = (input: Record<string, unknown>) => invoke('story.entities.list', input, context);
  const first = (await list({ type: 'scene', limit: 1 })).data as {
    total: number;
    entities: { id: string; name: string; revision: string }[];
    next_offset: number;
  };
  assert.equal(first.total, 2);
  assert.equal(first.next_offset, 1);
  assert.equal(first.entities[0]?.id, 'sc-1');
  assert.equal(first.entities[0]?.name, 'Door');
  assert.ok(first.entities[0]?.revision);
  assert.equal(Object.hasOwn(requiredValue(first.entities[0]), 'raw'), false);
  const second = (await list({ type: 'scene', offset: 1, limit: 1, detail: true })).data as {
    total: number;
    entities: { id: string; raw: unknown }[];
    next_offset?: number;
  };
  assert.equal(second.total, 2);
  assert.equal(second.entities[0]?.id, 'sc-2');
  assert.ok(second.entities[0]?.raw);
  assert.equal(second.next_offset, undefined);
  const tagged = (await list({ tag: 'lead' })).data as { total: number; entities: { id: string }[] };
  assert.equal(tagged.total, 1);
  assert.equal(tagged.entities[0]?.id, 'char-uma');
  const invalid = async (input: Record<string, unknown>) => {
    const result = await actionById('story.entities.list').invoke(input, context);
    assert.equal(result.ok ? undefined : result.error.code, 'invalid_input');
  };
  await invalid({ page: {} });
  await invalid({ limit: 501 });
});

test('reading every Story entity pages past 500 and restarts from the first page when the project changes', async () => {
  const characters = (prefix: string) =>
    new Map(
      Array.from({ length: 501 }, (_, index) => {
        const id = `${prefix}-${String(index).padStart(3, '0')}`;
        return [`bible/characters/${id}/profile.yaml`, yaml({ id, name: id, type: 'character' })];
      }),
    );
  const before = makeReader(characters('old'), 'repo-entity-walk');
  const after = { ...makeReader(characters('new'), 'repo-entity-walk'), snapshot: { ...before.snapshot, projectVersion: 12 } };
  const offsets: number[] = [];
  const result = await readAllStoryEntities(input => {
    offsets.push(input.offset);
    return actionById('story.entities.list').invoke(input, makeActionContext(offsets.length === 1 ? before : after));
  });
  assert.ok(result.ok);
  assert.deepEqual(offsets, [0, 500, 0, 500]);
  assert.equal(result.data.length, 501);
  assert.ok((result.data as { id: string }[]).every(entity => entity.id.startsWith('new-')));
});

test('Story actions reject the retired snake_case input names instead of dropping them', async () => {
  const context = makeActionContext(makeReader(fixtureFiles(), 'repo-legacy-input'));
  for (const legacy of ['operation_id', 'base_revision', 'entity_revision'] as const) {
    const result = await actionById('story.zukan-suggestions.approve').invoke({ id: 'z', [legacy]: 'x' }, context);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'invalid_input');
  }
});

test('Story consumes the pinned typed native hierarchy while preserving its file adapter metadata', async () => {
  const metadataPath = 'plot/imported/s1.yaml';
  const bodyPath = 'documents/11111111-1111-4111-8111-111111111111.md';
  const missingPath = 'documents/00000000-0000-4000-8000-000000000000.md';
  const locationPath = 'bible/locations/cafe.yaml';
  const metadata = {
    id: 's1',
    title: 'Typed scene',
    order: '0001',
    chapter: 'c1',
    volume: 'v1',
    manuscript: bodyPath,
    importedFields: { translation: '草稿' },
  };
  const metadataContent = yaml(metadata);
  const nativeScene = {
    id: 's1',
    kind: 'scene',
    title: 'Typed scene',
    orderKey: '0001',
    metadataPath,
    metadataRevision: revision(metadataContent),
    metadataContent,
    documentOrder: 2,
    metadata,
  };
  const reader: SnapshotReader = {
    snapshot: { projectId: 'native-story', projectVersion: 17 },
    nativeStoryDocuments: [nativeScene],
    async read() {
      assert.fail('the pinned file selection uses the available batch reader');
    },
    async readMany(paths: readonly string[]) {
      assert.deepEqual(paths, [locationPath, missingPath, bodyPath]);
      return [
        { content: 'id: cafe\nname: Café\n', revision: 'cafe-revision' },
        null,
        { content: 'Scene body', revision: revision('Scene body'), documentKind: 'scene', documentOrder: 2 },
      ];
    },
    async list(prefix) {
      if (prefix === 'documents') return [bodyPath, missingPath];
      return prefix === 'bible' ? [locationPath] : [];
    },
  };
  const story = await readStorySnapshot(reader);
  assert.equal(story.snapshot, reader.snapshot);
  assert.equal(story.entities.get('s1')?.type, 'scene', 'native kind is independent of the adapter path convention');
  assert.equal(story.documentOrderByEntityId?.get('s1'), 2, 'hierarchy ordering comes from the selected native projection');
  assert.equal(story.entities.get('s1')?.name, undefined, 'native and YAML readers preserve the same optional name field');
  assert.equal(story.entities.get('s1')?.raw.title, 'Typed scene');
  assert.equal(story.entities.get('s1')?.raw.chapter, 'c1');
  assert.deepEqual(story.entities.get('s1')?.raw.importedFields, { translation: '草稿' });
  assert.equal(story.files.get(metadataPath)?.revision, revision(metadataContent));
  assert.equal(
    story.files.get(metadataPath)?.content,
    metadataContent,
    'the adapter retains exact file bytes for existing Story change-set consumers',
  );
  assert.equal(story.files.get(metadataPath)?.documentOrder, 2);
  assert.deepEqual([...story.files.keys()], [locationPath, bodyPath, metadataPath]);
  assert.equal(story.files.get(bodyPath)?.revision, revision('Scene body'));
  assert.equal(story.entities.get('doc-ms-11111111-1111-4111-8111-111111111111')?.body, 'Scene body');
});

function makeModuleContext(): ModuleContext {
  return {
    cacheDirectory: '/unused/story-cache',
    signal: new AbortController().signal,
    async acquireCapability() {
      throw new Error('capability unavailable');
    },
    async createWorkerService() {
      throw new Error('Story has no worker');
    },
  };
}

function makeActionContext(
  reader: SnapshotReader,
  options: {
    proposals?: Array<{ id: string; operations: ChangeOperation[] }>;
    linkedReader?: (projectId: string) => Promise<SnapshotReader>;
    projectId?: string;
  } = {},
): ModuleActionContext {
  return {
    projectId: options.projectId ?? 'transient-registry-project-id',
    reader,
    async invoke() {
      return { ok: false, snapshot: reader.snapshot, error: { code: 'missing_action', message: 'not wired', retryable: false } };
    },
    async listActions() {
      return [];
    },
    async linkedReader(repositoryId) {
      if (!options.linkedReader) throw new Error(`Unexpected linked projectId: ${repositoryId}`);
      return options.linkedReader(repositoryId);
    },
    signal: new AbortController().signal,
    async propose(operations, evidence, proposalId) {
      const proposal: ChangeProposal = {
        id: proposalId ?? `proposal-${(options.proposals?.length ?? 0) + 1}`,
        snapshot: reader.snapshot,
        operations,
        source: 'module',
        ...(evidence ? { evidence } : {}),
      };
      options.proposals?.push(proposal);
      return proposal;
    },
    async runJob() {
      throw new Error('Story has no worker jobs');
    },
  };
}

function actionById(id: string) {
  const action = createStoryActions(makeModuleContext()).find(candidate => candidate.id === id);
  assert.ok(action, `missing Story action ${id}`);
  return action;
}

async function invoke<T>(id: string, input: unknown, context: ModuleActionContext): Promise<Extract<ActionResult<T>, { ok: true }>> {
  const result = await actionById(id).invoke(input, context);
  assert.equal(result.ok, true, result.ok ? undefined : `${result.error.code}: ${result.error.message}`);
  return result as Extract<ActionResult<T>, { ok: true }>;
}

test('reference reads can leave the manuscript text unread', async () => {
  const base = makeReader(fixtureFiles());
  const listed: string[] = [];
  const context = makeActionContext({
    ...base,
    list: async prefix => {
      listed.push(prefix);
      return base.list(prefix);
    },
  });
  const entities = await invoke<{ entities: Array<{ id: string; type: string }> }>(
    'story.entities.list',
    { detail: true, includeManuscripts: false },
    context,
  );
  assert.equal(
    entities.data.entities.some(entity => entity.type === 'manuscript'),
    false,
  );
  const [first] = entities.data.entities;
  assert.ok(first);
  await invoke('story.entities.backlinks', { id: first.id, includeManuscripts: false }, context);
  await invoke('story.entities.appearances', { id: first.id }, context);
  assert.deepEqual(
    listed.filter(prefix => prefix === 'manuscript' || prefix === 'documents'),
    [],
  );
});

test('scenario save reuses proposal and operation identities for the same operation ID', async () => {
  const reader = makeReader(fixtureFiles());
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(reader, { proposals });
  const alternatives = [
    { label: 'A', events: [] },
    { label: 'B', events: [] },
  ];
  const comparison = await invoke<{ sourceFingerprint: string }>(
    'story.scenario.compare',
    {
      sceneId: 'sc-1',
      alternatives,
    },
    context,
  );
  const input = {
    sceneId: 'sc-1',
    label: 'Replay',
    alternatives,
    sourceFingerprint: comparison.data.sourceFingerprint,
    operationId: 'scenario-save-replay-1',
  };

  const first = await invoke<{ id: string }>('story.scenario.save', input, context);
  const replay = await invoke<{ id: string }>(
    'story.scenario.save',
    {
      ...input,
      operationId: `story-${input.operationId}`,
    },
    context,
  );

  assert.equal(first.data.id, replay.data.id);
  assert.equal(proposals.length, 2, 'the test host records both calls before Core deduplicates them');
  assert.equal(requiredValue(proposals[0]).id, requiredValue(proposals[1]).id, 'a replay must use the same Core proposal ID');
  assert.deepEqual(
    requiredValue(proposals[0]).operations,
    requiredValue(proposals[1]).operations,
    'a replay must submit the same operation payload',
  );
  assert.equal(requiredValue(requiredValue(proposals[0]).operations[0]).id, requiredValue(requiredValue(proposals[1]).operations[0]).id);

  const changed = await invoke<{ id: string }>('story.scenario.save', { ...input, label: 'Changed' }, context);
  assert.equal(changed.data.id, first.data.id, 'one operation ID must retain its scenario identity');
  assert.equal(requiredValue(proposals[2]).id, requiredValue(proposals[0]).id, 'one operation ID must retain its proposal identity');
  assert.notDeepEqual(
    requiredValue(proposals[2]).operations,
    requiredValue(proposals[0]).operations,
    'changed content must remain distinguishable for Core conflict detection',
  );

  const independent = await invoke<{ id: string }>('story.scenario.save', { ...input, operationId: 'scenario-save-replay-2' }, context);
  assert.notEqual(independent.data.id, first.data.id, 'different operations must not share a scenario identity');
  assert.notEqual(
    requiredValue(proposals[3]).id,
    requiredValue(proposals[0]).id,
    'different operations must have independent Core proposals',
  );
});

test('entity reads expose source revision and preserve nested notes and character voice', async () => {
  const reader = makeReader(fixtureFiles());
  const context = makeActionContext(reader);
  const entities = await invoke<{ entities: Array<{ id: string; revision: string; raw: Record<string, unknown> }> }>(
    'story.entities.list',
    { detail: true },
    context,
  );
  const character = entities.data.entities.find(entity => entity.id === 'char-uma');
  assert.ok(character);
  assert.equal(character.revision.length, 73);
  assert.deepEqual(character.raw.notes, { lead: [{ type: 'paragraph', text: 'Keep the promise' }], sections: [] });
  assert.deepEqual(character.raw.voice, { cadence: 'short' });
  assert.equal((await invoke<{ revision: string }>('story.entities.collection-revision', {}, context)).data.revision.length, 73);
  assert.equal(
    (await invoke<{ revision: string } | null>('story.entities.get', { id: 'char-uma' }, context)).data?.revision,
    character.revision,
  );
});

test('native PostgreSQL manuscript projections are visible to scene context alongside legacy manuscripts', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const manuscriptPath = `documents/${id}.md`;
  const markdown = '三日後、扉が開いた。😀\n';
  const files = fixtureFiles({
    [`plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`]: yaml({
      id,
      title: 'Native scene',
      order: '0003',
      manuscript: manuscriptPath,
    }),
    [manuscriptPath]: markdown,
    'documents/not-a-document.md': 'must not be included',
    'documents/hidden.yaml': yaml({ id: 'hidden', type: 'character' }),
  });
  const reader = makeReader(files);
  const context = makeActionContext(reader);
  const result = await invoke<{
    manuscript?: { id: string; filePath: string; body?: string };
    manuscriptPath: string | null;
    manuscriptFileRevision: string | null;
  }>('story.scene.context', { sceneId: id }, context);
  assert.equal(result.data.manuscript?.id, `doc-ms-${id}`);
  assert.equal(result.data.manuscript?.filePath, manuscriptPath);
  assert.equal(result.data.manuscript?.body, markdown);
  assert.equal('manuscriptBody' in result.data, false);
  assert.equal(result.data.manuscriptPath, manuscriptPath);
  assert.equal(result.data.manuscriptFileRevision, revision(markdown));
  assert.deepEqual(result.snapshot, reader.snapshot);

  const legacy = await invoke<{ manuscript?: { id: string; body?: string } }>('story.scene.context', { sceneId: 'sc-1' }, context);
  assert.equal(legacy.data.manuscript?.id, 'ms-vol-main-ch-main-1-sc-1');
  assert.equal(legacy.data.manuscript?.body, 'Uma enters the cafe.\n');

  const full = await readStorySnapshot(reader);
  assert.equal(full.files.get(manuscriptPath)?.content, markdown);
  assert.equal(full.files.has('documents/not-a-document.md'), false);
  assert.equal(full.files.has('documents/hidden.yaml'), false);
  const metadataOnly = await readStorySnapshot(reader, { includeManuscripts: false });
  assert.equal(metadataOnly.files.has(manuscriptPath), false);
  assert.equal(metadataOnly.files.has('manuscript/vol-main/ch-main-1/sc-1.md'), false);
  assert.equal(metadataOnly.entities.has(id), true);
});

test('bulk scene manuscripts preserve single-scene bodies and read each manuscript once', async () => {
  const files = fixtureFiles();
  for (let i = 3; i <= 24; i++) {
    const id = i === 22 ? '11111111-1111-4111-8111-111111111111' : `sc-${i}`;
    const path = i === 22 ? `documents/${id}.md` : `manuscript/vol-main/ch-main-1/${id}.md`;
    files.set(`plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`, yaml({ id, title: id, type: 'scene', manuscript: path }));
    if (i !== 24) files.set(path, i === 23 ? '' : `本文${i}。\n`);
  }
  const reader = makeReader(files);
  const originalRead = reader.read.bind(reader);
  let manuscriptReads = 0;
  reader.read = async path => {
    if (path.startsWith('manuscript/') || path.startsWith('documents/')) manuscriptReads++;
    return originalRead(path);
  };
  const context = makeActionContext(reader);
  const listed = await invoke<{ entities: Array<{ id: string }> }>('story.entities.list', { type: 'scene' }, context);
  const expected: Array<{ sceneId: string; body: string }> = [];
  for (const scene of listed.data.entities) {
    const single = await invoke<{ manuscript?: { body?: string } }>('story.scene.context', { sceneId: scene.id }, context);
    if (single.data.manuscript?.body !== undefined) expected.push({ sceneId: scene.id, body: single.data.manuscript.body });
  }
  const formerReads = manuscriptReads;
  manuscriptReads = 0;
  const bulk = await invoke<{ sceneCount: number; manuscripts: Array<{ sceneId: string; body: string }> }>(
    'story.scene.context',
    { allManuscripts: true },
    context,
  );
  assert.deepEqual(bulk.data, { sceneCount: 24, manuscripts: expected });
  assert.equal(bulk.snapshot, reader.snapshot);
  assert.equal(manuscriptReads, 23);
  assert.equal(formerReads, 25 * manuscriptReads);
});

test('native scene context preserves Markdown horizontal rules and parses explicit YAML frontmatter', async () => {
  const ordinaryId = '33333333-3333-4333-8333-333333333333';
  const unclosedRuleId = '44444444-4444-4444-8444-444444444444';
  const frontmatterId = '55555555-5555-4555-8555-555555555555';
  const ordinaryMarkdown = '---\n普通の回想\n---\n「すぐに戻ります。」';
  const unclosedRuleMarkdown = '---\n\n水平線の後に続く本文です。';
  const frontmatterMarkdown = '---\ntitle: Explicit title\nstatus: draft\n---\n本文です。';
  const scenePath = (id: string) => `plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`;
  const documentPath = (id: string) => `documents/${id}.md`;
  const files = fixtureFiles({
    [scenePath(ordinaryId)]: yaml({ id: ordinaryId, title: 'Ordinary Markdown', manuscript: documentPath(ordinaryId) }),
    [scenePath(unclosedRuleId)]: yaml({ id: unclosedRuleId, title: 'Unclosed rule', manuscript: documentPath(unclosedRuleId) }),
    [scenePath(frontmatterId)]: yaml({ id: frontmatterId, title: 'Explicit frontmatter', manuscript: documentPath(frontmatterId) }),
    [documentPath(ordinaryId)]: ordinaryMarkdown,
    [documentPath(unclosedRuleId)]: unclosedRuleMarkdown,
    [documentPath(frontmatterId)]: frontmatterMarkdown,
  });
  const reader = makeReader(files);
  const context = makeActionContext(reader);

  for (const [id, markdown] of [
    [ordinaryId, ordinaryMarkdown],
    [unclosedRuleId, unclosedRuleMarkdown],
  ] as const) {
    const result = await invoke<{ manuscript?: { id: string; body?: string } }>('story.scene.context', { sceneId: id }, context);
    assert.equal(result.data.manuscript?.id, `doc-ms-${id}`);
    assert.equal(result.data.manuscript?.body, markdown);
    assert.deepEqual(result.snapshot, reader.snapshot);
  }

  const explicit = await invoke<{ manuscript?: { id: string; name?: string; status?: string; body?: string } }>(
    'story.scene.context',
    { sceneId: frontmatterId },
    context,
  );
  assert.equal(explicit.data.manuscript?.id, `doc-ms-${frontmatterId}`);
  assert.equal(explicit.data.manuscript?.name, 'Explicit title');
  assert.equal(explicit.data.manuscript?.status, 'draft');
  assert.equal(explicit.data.manuscript?.body, '本文です。');
});

test('a Story proposal edits prose between Markdown rules at the original UTF-16 offsets', async () => {
  const path = 'manuscript/vol-main/ch-main-1/sc-1.md';
  const content = '---\r\n回想。\r\n---\r\n現在。\r\n';
  const reader = makeReader(fixtureFiles({ [path]: content }));
  const context = makeActionContext(reader);
  context.invoke = async () => ({
    ok: false,
    snapshot: reader.snapshot,
    error: { code: 'PROPOSAL_NOT_FOUND', message: 'missing', retryable: false },
  });
  const assessment = { confidence: 1, risk: 'low' };
  const start = content.indexOf('回想');
  const proposal = await invoke(
    'story.changes.propose',
    {
      schemaVersion: 1,
      id: 'horizontal-rule-edit',
      projectId: context.projectId,
      goal: 'Correct the opening scene',
      status: 'proposed',
      assessment,
      evidence: [],
      diagnostics: { before: null, after: null },
      operations: [
        {
          id: 'replace-opening',
          kind: 'manuscript.replace-range',
          assessment,
          evidenceIds: [],
          target: { manuscriptId: 'ms-vol-main-ch-main-1-sc-1', sceneId: 'sc-1' },
          precondition: { kind: 'content-hash', value: '6e43755e' },
          range: { start, end: start + 2 },
          replacement: '記憶',
        },
      ],
    },
    context,
  );
  const write = proposal.proposals?.[0]?.operations[0]?.writes.find(entry => entry.path === path);
  assert.equal(write?.content, content.replace('回想', '記憶'));
  assert.deepEqual(write?.textChanges, [{ fromUtf16: start, toUtf16: start + 2, insert: '記憶' }]);
});

test('thread status follows a root scene into the next chapter scene in document order', async () => {
  const rootId = '11111111-1111-4111-8111-111111111111';
  const files = fixtureFiles({
    [`plot/volumes/root/chapters/root/scenes/${rootId}.yaml`]: yaml({
      id: rootId,
      type: 'scene',
      order: 0,
      manuscript: `documents/${rootId}.md`,
    }),
    [`documents/${rootId}.md`]: 'An unopened door.',
    'plot/threads/thread-door.yaml': yaml({ id: 'thread-door', type: 'thread', planted: [rootId], payoff: ['sc-2'] }),
  });
  const context = makeActionContext(makeReader(files));
  for (const [at, expected] of [
    [rootId, 'planted'],
    ['sc-1', 'planted'],
    ['sc-2', 'resolved'],
  ]) {
    const result = await invoke<{ threads: Array<{ status: string; plantedSceneId: string }> }>(
      'story.threads.status',
      { at, threadId: 'thread-door' },
      context,
    );
    assert.equal(result.data.threads[0]?.status, expected);
    assert.equal(result.data.threads[0]?.plantedSceneId, rootId);
  }
  const lifecycle = await invoke<{ snapshots: Array<{ state: string; plantedSceneId: string }> }>(
    'story.threads.lifecycle',
    { threadId: 'thread-door' },
    context,
  );
  assert.equal(lifecycle.data.snapshots[0]?.state, 'resolved');
  assert.equal(lifecycle.data.snapshots[0]?.plantedSceneId, rootId);
});

test('thread lifecycle lists only registered payoff scenes for a changing presentation without reading manuscripts', async () => {
  const scene = (id: string, order: number, extra = '') =>
    [
      `plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`,
      `id: ${id}\nvolume: vol-main\nchapter: ch-main-1\norder: ${order}\ntitle: ${id}\n${extra}`,
    ] as const;
  const files = fixtureFiles(
    Object.fromEntries([
      scene('sc-hide', 1, 'relations:\n  - target: thread-letter\n    kind: plants\n'),
      scene('sc-find', 4, 'relations:\n  - target: thread-letter\n    kind: payoff\n'),
      scene('sc-read', 3),
      scene('sc-word', 2),
      [
        'plot/threads/thread-letter.yaml',
        'id: thread-letter\nname: 手紙\nkeywords: [手紙]\nresolution: sc-find\nrelations:\n  - target: sc-read\n    kind: payoff\n  - target: sc-gone\n    kind: payoff\n  - target: char-uma\n    kind: planted\n',
      ],
      ['manuscript/sc-word.md', '手紙を書いた。'],
    ]),
  );
  const reader = makeReader(files);
  const read: string[] = [];
  const context = makeActionContext({
    ...reader,
    read(path) {
      read.push(path);
      return reader.read(path);
    },
  });

  const { data } = await invoke<{
    impact: { projectVersion: number; candidates: Array<{ sceneId: string; reasons: string[] }>; missing: Array<{ sceneId: string }> };
  }>('story.threads.lifecycle', { threadId: 'thread-letter', plantSceneId: 'sc-hide' }, context);

  assert.equal(data.impact.projectVersion, 11);
  assert.deepEqual(
    data.impact.candidates.map(({ sceneId, reasons }) => [sceneId, reasons]),
    [
      ['sc-read', ['thread-payoff']],
      ['sc-find', ['thread-resolution', 'scene-payoff']],
    ],
  );
  assert.deepEqual(
    data.impact.missing.map(item => item.sceneId),
    ['sc-gone'],
  );
  assert.deepEqual(
    read.filter(path => path.startsWith('manuscript/')),
    [],
  );
  const nonScene = await invoke<{ impact: { source: object; candidates: unknown[] } }>(
    'story.threads.lifecycle',
    { threadId: 'thread-letter', plantSceneId: 'char-uma' },
    context,
  );
  assert.deepEqual(nonScene.data.impact.source, { sceneId: 'char-uma' });
  assert.equal(nonScene.data.impact.candidates.length, 2);
  const unrelated = await actionById('story.threads.lifecycle').invoke({ threadId: 'thread-letter', plantSceneId: 'sc-word' }, context);
  assert.equal(unrelated.ok, false);
});

test('world-state impact preview separates affected, unverified and unrelated scenes without writing', async () => {
  const path = (id: string) => `plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`;
  const scene = (id: string, order: number, day: number | null, extra: Record<string, unknown> = {}) =>
    [
      path(id),
      yaml({
        id,
        type: 'scene',
        chapter: 'ch-main-1',
        volume: 'vol-main',
        order: String(order).padStart(10, '0'),
        title: id,
        ...(day === null ? {} : { world_time: { earliest: day, latest: day } }),
        ...extra,
      }),
    ] as const;
  const rank = (sceneId: string, value: string, eventId: string) => ({
    sceneId,
    kind: 'attribute',
    subject: 'char-uma',
    object: null,
    payload: { predicate: 'rank', value },
    eventId,
    status: 'confirmed',
  });
  const uma = { appears: ['char-uma'] };
  const files = fixtureFiles(
    Object.fromEntries([
      scene('sc-base', 1, 1, { ...uma, state_events: [rank('sc-base', 'Recruit', 'recruit')] }),
      scene('sc-promote', 2, 5, { ...uma, state_events: [rank('sc-promote', 'Captain', 'captain')] }),
      scene('sc-early', 3, 3, uma),
      scene('sc-later', 4, 8, uma),
      scene('sc-undated', 5, null, uma),
      scene('sc-other', 6, 9),
    ]),
  );
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(makeReader(files), { proposals });
  type Cell = { status: string; values: string[]; facts: Array<{ eventId?: string; evidence: { sceneId: string; revision: string } }> };
  type Change = { subject: string; predicate: string; certainty: string; before: Cell; after: Cell };
  type Impact = {
    impact: {
      projectVersion: number;
      source: { sceneId: string; revision: string; changes: Change[] };
      changedSubjects: string[];
      affected: Array<{ sceneId: string; certainty: string; revision: string; changes: Change[] }>;
      unverified: Array<{ sceneId: string; reason: string }>;
      coverage: { referencingScenes: number; unreferencedScenes: number };
      totals: { affected: number };
      nextOffset: number | null;
    };
  };
  const preview = (patch: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    invoke<Impact>('story.world-state.impact', { sceneId: 'sc-promote', patch, ...extra }, context);

  // Delaying the promotion past sc-later changes what is true there, but not before it happened.
  const moved = (await preview({ world_time: { earliest: 10, latest: 10 } })).data.impact;
  assert.deepEqual(moved.changedSubjects, ['char-uma']);
  assert.deepEqual(
    moved.affected.map(item => [item.sceneId, item.certainty]),
    [['sc-later', 'confirmed']],
  );
  const change = requiredValue(moved.affected[0]?.changes.find(item => item.predicate === 'rank'));
  assert.deepEqual([change.before.values, change.after.values], [['Captain'], ['Recruit']]);
  assert.equal(change.before.facts[0]?.evidence.sceneId, 'sc-promote');
  assert.equal(change.after.facts[0]?.evidence.sceneId, 'sc-base');
  assert.match(change.after.facts[0]?.evidence.revision ?? '', /./);
  assert.deepEqual(
    moved.unverified.map(item => [item.sceneId, item.reason]),
    // sc-1 comes from the shared fixture: it shows Uma and has no in-world time.
    [
      ['sc-undated', 'scene-world-time-missing'],
      ['sc-1', 'scene-world-time-missing'],
    ],
  );
  assert.ok(moved.coverage.unreferencedScenes >= 1);
  assert.ok(![...moved.affected, ...moved.unverified].some(item => item.sceneId === 'sc-other'));

  // Changing the registered value reaches every later scene; an undecidable order is only a candidate.
  const changed = (await preview({ state_events: [rank('sc-promote', 'Major', 'captain')] })).data.impact;
  assert.deepEqual(
    // Scenes without a time cannot order the value, so its change is only a candidate there.
    changed.affected.map(item => [item.sceneId, item.certainty]),
    [
      ['sc-later', 'confirmed'],
      ['sc-undated', 'candidate'],
      ['sc-1', 'candidate'],
    ],
  );
  assert.deepEqual(changed.source.changes[0]?.after.values, ['Major']);
  const vague = (await preview({ world_time: { earliest: 2, latest: 20 } })).data.impact;
  assert.deepEqual(
    vague.affected.map(item => [item.sceneId, item.certainty]),
    [
      ['sc-early', 'candidate'],
      ['sc-later', 'candidate'],
    ],
  );
  const paged = (await preview({ world_time: { earliest: 2, latest: 20 } }, { limit: 1 })).data.impact;
  assert.deepEqual([paged.affected.length, paged.totals.affected, paged.nextOffset], [1, 2, 1]);

  // Effects are not confirmed state; the work-order follow-up is reported as a candidate only.
  const effect = (await preview({ effects: [{ action: 'move_to', characterId: 'char-uma', toLocationId: 'loc-cafe' }] })).data.impact;
  assert.deepEqual(
    effect.affected.map(item => [item.sceneId, item.certainty]),
    [
      ['sc-early', 'candidate'],
      ['sc-later', 'candidate'],
      ['sc-undated', 'candidate'],
    ],
  );

  // The preview revision is the one story.scene.metadata.update accepts, and nothing was proposed.
  assert.equal(
    moved.source.revision,
    (await invoke<{ revision: string }>('story.entities.get', { id: 'sc-promote' }, context)).data.revision,
  );
  assert.equal(proposals.length, 0);
  for (const input of [
    { patch: { world_time: null }, baseRevision: '"stale"' },
    { patch: { state_events: [{ kind: 'attribute', subject: 'char-uma', object: null }] } },
    { patch: { state_events: [rank('sc-promote', 'Major', 'captain'), { ...rank('sc-promote', 'Major', 'other'), subject: 'missing' }] } },
    {
      patch: {
        state_events: [{ ...rank('sc-promote', 'Major', 'captain'), payload: { predicate: 'rank', value: 'Major', layer: 'invalid' } }],
      },
    },
    { patch: { state_events: [{ ...rank('sc-promote', 'Major', 'captain'), object: 'loc-cafe' }] } },
    {
      patch: {
        state_events: [{ ...rank('sc-promote', 'Major', 'captain'), payload: { predicate: 'rank', value: 'Major', layer: ['objective'] } }],
      },
    },
    { patch: { world_time: { earliest: 5, latest: 1 } } },
    { patch: { title: 'x' } },
    { patch: {} },
  ]) {
    const result = await actionById('story.world-state.impact').invoke({ sceneId: 'sc-promote', ...input }, context);
    assert.equal(result.ok, false, JSON.stringify(input));
    if (!result.ok && !('baseRevision' in input)) assert.equal(result.error.code, 'invalid_input');
  }
});

test('world-state impact preview keeps unordered beliefs, effect order and source-only time changes honest', async () => {
  const scene = (id: string, order: number, day: number, extra: Record<string, unknown>) =>
    [
      `plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`,
      yaml({
        id,
        type: 'scene',
        chapter: 'ch-main-1',
        volume: 'vol-main',
        order: String(order).padStart(10, '0'),
        world_time: { earliest: day, latest: day },
        ...extra,
      }),
    ] as const;
  const event = (kind: string, object: string | null, payload: Record<string, unknown>) => ({
    sceneId: 'sc-a',
    kind,
    subject: 'char-uma',
    object,
    payload,
    status: 'confirmed',
  });
  const move = (toLocationId: string) => ({ action: 'move_to', characterId: 'char-uma', toLocationId });
  const files = fixtureFiles(
    Object.fromEntries([
      scene('sc-a', 1, 1, {
        state_events: [
          event('knowledge', 'loc-cafe', {}),
          event('attribute', null, { layer: 'character-belief', predicate: 'life', value: 'dead' }),
        ],
        effects: [move('loc-cafe'), move('loc-other')],
      }),
      scene('sc-b', 2, 5, { appears: ['char-uma'] }),
    ]),
  );
  const context = makeActionContext(makeReader(files));
  type Change = { layer: string; predicate: string; certainty: string; after: { status: string } };
  type Impact = { impact: { source: { changes: Change[] }; affected: Array<{ sceneId: string; changes: Change[] }> } };
  const preview = async (sceneId: string, patch: Record<string, unknown>) =>
    (await invoke<Impact>('story.world-state.impact', { sceneId, patch }, context)).data.impact;
  const summary = (changes: Change[] | undefined) =>
    changes?.map(change => [change.layer, change.predicate, change.certainty, change.after.status]);

  // Losing the order of a belief is not a confirmed removal, and never creates an objective fact.
  assert.deepEqual(summary((await preview('sc-a', { world_time: null })).affected[0]?.changes), [
    ['character-belief', 'knowledge', 'candidate', 'unknown'],
    ['character-belief', 'life', 'candidate', 'unknown'],
  ]);
  // Only the order of two effects changes, yet the later one wins afterwards.
  const reordered = await preview('sc-a', { effects: [move('loc-other'), move('loc-cafe')] });
  assert.deepEqual(summary(reordered.affected[0]?.changes), [['narrative-order', 'location', 'candidate', 'confirmed']]);
  // Moving a scene that registers nothing still changes what that scene itself can see.
  const earlier = await preview('sc-b', { world_time: { earliest: 0, latest: 0 } });
  assert.deepEqual(
    earlier.source.changes.map(change => [change.layer, change.after.status]),
    [
      ['character-belief', 'unregistered'],
      ['character-belief', 'unregistered'],
    ],
  );
});

test('world-state impact preview keeps the layer of unordered facts that share a value without event IDs', async () => {
  const scene = (id: string, order: number, extra: Record<string, unknown>) =>
    [
      `plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`,
      yaml({ id, type: 'scene', chapter: 'ch-main-1', volume: 'vol-main', order: String(order).padStart(10, '0'), ...extra }),
    ] as const;
  const rank = (value: string, layer?: string) => ({
    sceneId: 'sc-a',
    kind: 'attribute',
    subject: 'char-uma',
    object: null,
    payload: { predicate: 'rank', value, ...(layer ? { layer } : {}) },
    status: 'confirmed',
  });
  const both = (value: string) => [rank(value), rank(value, 'character-belief')];
  const day = (value: number) => ({ world_time: { earliest: value, latest: value } });
  const files = fixtureFiles(
    Object.fromEntries([
      scene('sc-a', 1, { ...day(1), state_events: both('Captain') }),
      // Neither referencing scene registers anything of its own.
      scene('sc-b', 2, { ...day(5), appears: ['char-uma'] }),
      scene('sc-c', 3, { appears: ['char-uma'] }),
    ]),
  );
  const context = makeActionContext(makeReader(files));
  type Cell = { status: string; unresolved: Array<{ value: string; evidence: { sceneId: string } }> };
  type Impact = {
    impact: {
      affected: Array<{ sceneId: string; certainty: string; changes: Array<{ layer: string; before: Cell; after: Cell }> }>;
      unverified: Array<{ sceneId: string; unresolved: Array<{ layer: string; value: string; evidence: { sceneId: string } }> }>;
    };
  };
  const preview = async (patch: Record<string, unknown>) =>
    (await invoke<Impact>('story.world-state.impact', { sceneId: 'sc-a', patch }, context)).data.impact;
  const summary = (scene: Awaited<ReturnType<typeof preview>>['affected'][number] | undefined) =>
    scene?.changes.map(change => [
      change.layer,
      change.before.status,
      change.after.status,
      change.after.unresolved.map(fact => [fact.value, fact.evidence.sceneId]),
    ]);

  const undated = (await preview({ world_time: null })).affected;
  const later = undated.find(item => item.sceneId === 'sc-b');
  assert.equal(later?.certainty, 'candidate');
  assert.deepEqual(summary(later), [
    ['character-belief', 'confirmed', 'unknown', [['Captain', 'sc-a']]],
    ['objective', 'confirmed', 'unknown', [['Captain', 'sc-a']]],
  ]);

  // An unchanged but unorderable registration stays listed with its layer.
  const vague = (await preview({ world_time: { earliest: 2, latest: 20 }, state_events: both('Captain') })).unverified;
  assert.deepEqual(
    vague.find(item => item.sceneId === 'sc-c')?.unresolved.map(fact => [fact.layer, fact.value, fact.evidence.sceneId]),
    [
      ['objective', 'Captain', 'sc-a'],
      ['character-belief', 'Captain', 'sc-a'],
    ],
  );

  // A scene without a time sees both values as unordered before and after; the change is still a candidate.
  const renamed = (await preview({ state_events: both('Major') })).affected.find(item => item.sceneId === 'sc-c');
  assert.equal(renamed?.certainty, 'candidate');
  assert.deepEqual(summary(renamed), [
    ['character-belief', 'unknown', 'unknown', [['Major', 'sc-a']]],
    ['objective', 'unknown', 'unknown', [['Major', 'sc-a']]],
  ]);
});

test('unordered registrations cannot contaminate objective state', async () => {
  const event = (kind: string, subject: string, object: string | null, payload: Record<string, unknown>) => ({
    sceneId: 'sc-2',
    kind,
    subject,
    object,
    payload,
    status: 'confirmed',
  });
  const objective = event('attribute', 'char-uma', null, { predicate: 'rank', value: 'Captain' });
  const scene = (id: string, time: number | null, state_events: unknown[]) =>
    yaml({
      id,
      type: 'scene',
      chapter: 'ch-main-1',
      volume: 'vol-main',
      order: id === 'sc-1' ? 1 : 2,
      ...(time === null ? {} : { world_time: { earliest: time, latest: time } }),
      state_events,
    });
  const path = (id: string) => `plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`;
  const files = fixtureFiles({
    'bible/items/item-key.yaml': yaml({ id: 'item-key', type: 'item', name: 'Key' }),
    [path('sc-1')]: scene('sc-1', 5, [{ ...objective, sceneId: 'sc-1' }]),
    [path('sc-2')]: scene('sc-2', null, [
      event('attribute', 'char-uma', null, { layer: 'character-belief', predicate: 'rank', value: 'Major' }),
      event('location', 'char-uma', 'loc-cafe', { layer: 'character-belief' }),
      event('ownership', 'item-key', 'char-uma', { action: 'use_item' }),
      event('attribute', 'char-uma', null, { layer: 'unrecognized', predicate: 'life', value: 'dead' }),
      event('attribute', 'loc-cafe', null, { layer: 'character-belief', predicate: 'life', value: 'dead' }),
    ]),
  });
  const context = makeActionContext(makeReader(files));
  type Projection = {
    state: Array<{ predicate: string; status: string; facts: Array<{ value: string }> }>;
    unresolved: Array<{ layer: string; predicate: string }>;
  };
  const temporal = async () => (await invoke<Projection>('story.world-state.temporal', { sceneId: 'sc-1' }, context)).data;
  const result = await temporal();
  assert.deepEqual(
    result.state.map(cell => [cell.predicate, cell.status, cell.facts.map(fact => fact.value)]),
    [['rank', 'confirmed', ['Captain']]],
  );
  assert.deepEqual(
    result.unresolved.map(fact => [fact.layer, fact.predicate]),
    [
      ['character-belief', 'rank'],
      ['character-belief', 'location'],
    ],
  );
  // Unrelated patches are not blocked by a pre-existing unsupported layer or subject in the saved event list.
  await invoke('story.world-state.impact', { sceneId: 'sc-2', patch: { appears: ['char-uma'] } }, context);
});

test('snapshot materialization reads each pinned Story snapshot without proposing writes', async () => {
  const counted = (files: Map<string, string>, projectId: string, projectVersion: number) => {
    const base = makeReader(files, projectId);
    const counts = { reads: 0, lists: 0 };
    const reader: SnapshotReader = {
      ...base,
      snapshot: { ...base.snapshot, projectVersion },
      async read(path, encoding) {
        counts.reads += 1;
        return base.read(path, encoding);
      },
      async list(prefix) {
        counts.lists += 1;
        return base.list(prefix);
      },
    };
    return { reader, counts };
  };
  const firstFiles = fixtureFiles();
  const first = counted(firstFiles, 'repo-materialize', 11);
  const firstProposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const firstContext = makeActionContext(first.reader, { proposals: firstProposals });
  const materialize = actionById('story.snapshot.materialize');
  assert.equal(materialize.effect, 'read');
  const firstResult = await invoke<{ entities: number; links: number }>('story.snapshot.materialize', {}, firstContext);
  assert.deepEqual(firstResult.data, { entities: 8, links: 3 });
  assert.deepEqual(firstResult.snapshot, first.reader.snapshot);
  assert.ok(first.counts.lists > 0 && first.counts.reads > 0);
  assert.deepEqual(firstProposals, []);

  const secondFiles = fixtureFiles({
    'bible/items/item-key.yaml': yaml({ id: 'item-key', name: 'Key', type: 'item', related: ['loc-cafe'] }),
  });
  const second = counted(secondFiles, 'repo-materialize', 12);
  const secondProposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const secondContext = makeActionContext(second.reader, { proposals: secondProposals });
  const secondResult = await invoke<{ entities: number; links: number }>('story.snapshot.materialize', {}, secondContext);
  assert.deepEqual(secondResult.data, { entities: 9, links: 4 });
  assert.deepEqual(secondResult.snapshot, second.reader.snapshot);
  assert.notDeepEqual(secondResult.snapshot, firstResult.snapshot);
  assert.ok(second.counts.lists > 0 && second.counts.reads > 0);
  assert.deepEqual(secondProposals, []);
});

test('graph query keeps native documents for manuscript graphs and skips them for explicit non-manuscript types', async () => {
  const noteId = '22222222-2222-4222-8222-222222222222';
  const notePath = `documents/${noteId}.md`;
  const reader = makeReader(
    fixtureFiles({
      [notePath]: '---\ntitle: Author note\n---\nAn editable author document.\n',
      'manuscript/source-entity.yaml': yaml({ id: 'char-source', type: 'character', name: 'Source character' }),
    }),
    'repo-graph',
    { [notePath]: 'note' },
  );
  const documentsRead: string[] = [];
  const context = makeActionContext({
    ...reader,
    async list(prefix) {
      if (prefix === 'documents') documentsRead.push(prefix);
      return reader.list(prefix);
    },
    async read(path) {
      if (path.startsWith('documents/')) documentsRead.push(path);
      return reader.read(path);
    },
  });
  type Graph = { nodes: Array<{ id: string; type: string; name: string }>; edges: Array<{ from: string; to: string; kind: string }> };
  const graph = await invoke<Graph>('story.graph.query', { types: ['character'] }, context);
  assert.deepEqual(graph.data.nodes, [
    { id: 'char-uma', type: 'character', name: 'Uma' },
    { id: 'char-source', type: 'character', name: 'Source character' },
  ]);
  assert.deepEqual(graph.snapshot, reader.snapshot);
  const empty = await invoke<Graph>('story.graph.query', { types: [] }, context);
  assert.deepEqual(empty.data, { nodes: [], edges: [] });
  assert.equal(documentsRead.length, 0, 'a graph with these explicit types does not need native document bodies');

  const defaults = await invoke<Graph>('story.graph.query', {}, context);
  assert.deepEqual(
    defaults.data.nodes.map(({ id }) => id),
    ['char-uma', 'loc-cafe', 'char-source'],
  );
  const manuscripts = await invoke<Graph>('story.graph.query', { types: ['scene', 'manuscript'] }, context);
  assert.ok(manuscripts.data.nodes.some(({ id, name }) => id === `doc-ms-${noteId}` && name === 'Author note'));
  assert.ok(manuscripts.data.nodes.some(({ id }) => id === 'ms-vol-main-ch-main-1-sc-1'));
  assert.ok(
    manuscripts.data.edges.some(({ from, to, kind }) => from === 'sc-1' && to === 'ms-vol-main-ch-main-1-sc-1' && kind === 'manuscript'),
  );
  assert.ok(documentsRead.includes(notePath));
  const invalid = await actionById('story.graph.query').invoke({ types: 'character' }, context);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.equal(invalid.error.code, 'invalid_input');
  }
});

test('declared action input is the single source of runtime validation and its JSON Schema', () => {
  const schema = actionById('story.entities.update').inputSchema;
  const published = schema.toJSONSchema?.() as { properties: Record<string, unknown>; required: string[] };
  assert.deepEqual(published.required, ['id', 'patch', 'baseRevision']);
  assert.throws(() => schema.parse({ id: ' ', patch: {}, baseRevision: 'r1' }), { code: 'invalid_input' });
  assert.throws(() => schema.parse({ id: 'char-a', baseRevision: 'r1' }), { code: 'invalid_input' });
  assert.throws(() => schema.parse({ id: 'char-a', patch: {} }), { code: 'invalid_input' });
  assert.throws(() => schema.parse({ id: 'char-a', patch: {}, baseRevision: ' ' }), { code: 'invalid_input' });
  // Unknown keys still reach the handler.
  const valid = { id: 'char-a', patch: {}, baseRevision: 'r1', operationId: 'op-1' };
  assert.deepEqual(schema.parse(valid), valid);
});

test('entity updates validate source revisions and return a reviewable Core proposal', async () => {
  const files = fixtureFiles();
  const reader = makeReader(files);
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(reader, { proposals });
  const entity = (await invoke<{ revision: string }>('story.entities.get', { id: 'char-uma' }, context)).data;
  const updated = await invoke<{ name?: string; raw: Record<string, unknown> }>(
    'story.entities.update',
    {
      id: 'char-uma',
      patch: { name: 'Uma Kato' },
      baseRevision: entity.revision,
      operationId: 'update-uma-1',
    },
    context,
  );
  assert.equal(updated.data.raw.name, 'Uma Kato');
  assert.equal(updated.data.name, 'Uma Kato', 'the projected fields follow the updated metadata');
  assert.match(updated.proposals?.[0]?.id ?? '', /^story-proposal-[0-9a-f]{64}$/u);
  // The same operation ID and request returns the registered proposal; a different request is refused.
  const registered = { ...context, findProposal: async () => updated.proposals?.[0] };
  const request = { id: 'char-uma', baseRevision: entity.revision, operationId: 'update-uma-1' };
  const retried = await invoke('story.entities.update', { ...request, patch: { name: 'Uma Kato' } }, registered);
  assert.deepEqual(retried.data, { replayed: true, proposalId: updated.proposals?.[0]?.id });
  assert.deepEqual(retried.proposals, updated.proposals);
  const changed = await actionById('story.entities.update').invoke({ ...request, patch: { name: 'Other' } }, registered);
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.error.code, 'proposal_identity_conflict');
  assert.equal(proposals.length, 1, 'neither retry registers another proposal');
  assert.equal(updated.proposals?.[0]?.operations[0]?.id, 'story-update-uma-1');
  assert.equal(updated.proposals?.[0]?.operations[0]?.writes[0]?.path, 'bible/characters/char-uma/profile.yaml');
  assert.equal(
    YAML.parse(requiredValue(files.get('bible/characters/char-uma/profile.yaml'))).name,
    'Uma',
    'proposing does not write the snapshot',
  );

  const stale = await actionById('story.entities.update').invoke(
    {
      id: 'char-uma',
      patch: { name: 'Stale' },
      baseRevision: 'stale-revision',
      operationId: 'update-uma-stale',
    },
    context,
  );
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.error.code, 'operation_precondition_conflict');
  assert.equal(proposals.length, 1);
});

test('manuscript text keeps its boundary whitespace and is never replaced by entity metadata', async () => {
  const context = makeActionContext(
    makeReader(fixtureFiles({ 'manuscript/vol-main/ch-main-1/sc-1.md': '---\ntitle: Door\n---\n\n\u3000Uma enters.\n\n' })),
  );
  const scene = await invoke<{ manuscript: { id: string; revision: string; body?: string } }>(
    'story.scene.context',
    { sceneId: 'sc-1' },
    context,
  );
  assert.equal(scene.data.manuscript.body, '\n\u3000Uma enters.\n\n');

  const { id } = scene.data.manuscript;
  const manuscript = (await invoke<{ revision: string }>('story.entities.get', { id }, context)).data;
  const rejected = await actionById('story.entities.update').invoke(
    { id, patch: { status: 'done' }, baseRevision: manuscript.revision },
    context,
  );
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.equal(rejected.error.code, 'invalid_input');
});

test('Story note writes reject untyped source shapes instead of converting them', async () => {
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(makeReader(fixtureFiles()), { proposals });
  const currentEntity = (await invoke<{ revision: string }>('story.entities.get', { id: 'char-uma' }, context)).data;
  const oldNotes = [
    'plain notes',
    { lead: 'old opening', sections: [] },
    {
      lead: [],
      sections: [{ heading: 'Old section', body: [{ text: 'old block' }], children: [] }],
    },
  ];
  for (const notes of oldNotes) {
    const create = await actionById('story.entities.create').invoke({ type: 'character', name: 'New person', notes }, context);
    const update = await actionById('story.entities.update').invoke(
      { id: 'char-uma', patch: { notes }, baseRevision: currentEntity.revision },
      context,
    );
    for (const result of [create, update]) {
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, 'story_action_failed');
    }
  }
  assert.equal(proposals.length, 0);
});

test('entity relationship proposals pin referenced entity revisions and participate in thread lifecycle reads', async () => {
  const files = fixtureFiles({
    'plot/threads/thread-promise.yaml': yaml({
      id: 'thread-promise',
      name: 'Promise',
      type: 'thread',
      keywords: ['promise'],
      relations: [],
    }),
  });
  const reader = makeReader(files);
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(reader, { proposals });
  const thread = (await invoke<{ revision: string }>('story.entities.get', { id: 'thread-promise' }, context)).data;
  const planted = await invoke(
    'story.entities.update',
    {
      id: 'thread-promise',
      patch: { relations: [{ target: 'sc-1', kind: 'planted' }] },
      baseRevision: thread.revision,
      operationId: 'plant-promise',
    },
    context,
  );
  const plantOperation = requiredValue(requiredValue(requiredValue(planted.proposals)[0]).operations[0]);
  const scenePath = 'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-1.yaml';
  assert.ok(plantOperation.reads.some(item => item.path === scenePath && item.revision === revision(requiredValue(files.get(scenePath)))));
  files.set(requiredValue(plantOperation.writes[0]).path, requiredValue(requiredValue(plantOperation.writes[0]).content));

  const scene = (await invoke<{ revision: string }>('story.entities.get', { id: 'sc-2' }, makeActionContext(makeReader(files)))).data;
  const advanced = await invoke(
    'story.entities.update',
    {
      id: 'sc-2',
      patch: { relations: [{ target: 'thread-promise', kind: 'advances' }] },
      baseRevision: scene.revision,
      operationId: 'advance-promise',
    },
    makeActionContext(makeReader(files), { proposals }),
  );
  const advanceOperation = requiredValue(requiredValue(requiredValue(advanced.proposals)[0]).operations[0]);
  const threadPath = 'plot/threads/thread-promise.yaml';
  assert.ok(
    advanceOperation.reads.some(item => item.path === threadPath && item.revision === revision(requiredValue(files.get(threadPath)))),
  );
  files.set(requiredValue(advanceOperation.writes[0]).path, requiredValue(requiredValue(advanceOperation.writes[0]).content));

  const lifecycle = await invoke<{
    snapshots: Array<{ threadId: string; state: string; plantedSceneId?: string; recalledSceneIds: string[] }>;
  }>('story.threads.lifecycle', { threadId: 'thread-promise' }, makeActionContext(makeReader(files)));
  assert.equal(lifecycle.data.snapshots[0]?.state, 'recalled');
  assert.equal(lifecycle.data.snapshots[0]?.plantedSceneId, 'sc-1');
  assert.deepEqual(lifecycle.data.snapshots[0]?.recalledSceneIds, ['sc-2']);

  const unsupported = await actionById('story.entities.update').invoke(
    {
      id: 'thread-promise',
      patch: { relations: [{ target: 'sc-1', kind: 'advances' }] },
      operationId: 'bad-thread-direction',
    },
    makeActionContext(makeReader(files), { proposals }),
  );
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok) assert.equal(unsupported.error.code, 'invalid_input');
  const unsupportedScene = await actionById('story.entities.update').invoke(
    {
      id: 'sc-2',
      patch: { relations: [{ target: 'thread-promise', kind: 'planted' }] },
      operationId: 'bad-scene-direction',
    },
    makeActionContext(makeReader(files), { proposals }),
  );
  assert.equal(unsupportedScene.ok, false);
  if (!unsupportedScene.ok) assert.equal(unsupportedScene.error.code, 'invalid_input');
});

function zukanRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'suggestion-1',
    entity_id: 'char-uma',
    block_path: 'lead.0',
    proposed_text: 'A newly approved fact.',
    evidence_json: JSON.stringify([{ quote: 'verified in the story', sceneId: 'sc-1' }]),
    status: 'pending',
    source: 'manuscript',
    kind: 'fact',
    source_session_id: null,
    source_turn_range_json: null,
    confidence: 'high',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    future_field: { preserve: true },
    migrationSource: { databaseSources: [{ databaseId: 'project-arcadia', table: 'zukan_suggestions' }] },
    ...overrides,
  };
}

test('Zukan suggestions list by status and approve/reject as snapshot-bound proposals', async () => {
  const profilePath = 'bible/characters/char-uma/profile.yaml';
  const original = YAML.parse(requiredValue(fixtureFiles().get(profilePath)));
  original.notes = {
    lead: [{ type: 'paragraph', text: 'Existing lead.' }],
    sections: [
      {
        heading: 'History',
        body: [{ type: 'paragraph', text: 'Earlier detail.' }],
        children: [{ heading: 'Family', body: [], children: [] }],
      },
    ],
  };
  const suggestionsPath = ZUKAN_SUGGESTIONS_PATH;
  const rows = [
    zukanRow(),
    zukanRow({ id: 'suggestion-2', status: 'rejected' }),
    zukanRow({ id: 'suggestion-same-block', proposed_text: 'Another note from this block.' }),
  ];
  const files = fixtureFiles({
    [profilePath]: yaml(original),
    [suggestionsPath]: `${rows.map(row => JSON.stringify(row)).join('\n')}\n`,
  });
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(makeReader(files), { proposals });
  const listed = await invoke<{ pendingCount: number; suggestions: Array<ZukanSuggestion> }>('story.zukan-suggestions.list', {}, context);
  assert.equal(listed.data.pendingCount, 2);
  assert.deepEqual(
    listed.data.suggestions.map(item => item.id),
    ['suggestion-1', 'suggestion-same-block'],
  );
  assert.equal(listed.data.suggestions[0]?.entityRevision?.length, 73);

  const approved = await invoke<{ suggestion: ZukanSuggestion; entityRevision: string }>(
    'story.zukan-suggestions.approve',
    {
      id: 'suggestion-1',
      entityRevision: requiredValue(listed.data.suggestions[0]).entityRevision,
      operationId: 'approve-suggestion-1',
    },
    context,
  );
  const approval = requiredValue(requiredValue(requiredValue(approved.proposals)[0]).operations[0]);
  assert.deepEqual(approval.writes.map(write => write.path).sort(), [profilePath, suggestionsPath].sort());
  assert.ok(approval.reads.some(item => item.path === profilePath && item.revision === revision(requiredValue(files.get(profilePath)))));
  assert.ok(
    approval.reads.some(item => item.path === suggestionsPath && item.revision === revision(requiredValue(files.get(suggestionsPath)))),
  );
  const updatedEntity = YAML.parse(requiredValue(requiredValue(approval.writes.find(write => write.path === profilePath)).content));
  assert.equal(updatedEntity.notes.lead[0].text, 'Existing lead.\nA newly approved fact.');
  assert.equal(updatedEntity.notes.sections[0].body[0].text, 'Earlier detail.');
  assert.equal(updatedEntity.notes.sections[0].children[0].heading, 'Family');
  const approvedRow = JSON.parse(
    requiredValue(requiredValue(requiredValue(approval.writes.find(write => write.path === suggestionsPath)).content).split('\n')[0]),
  ) as Record<string, unknown>;
  assert.equal(approvedRow.status, 'approved');
  assert.equal(approvedRow.updated_at, '2026-01-02T00:00:00.001Z');
  assert.deepEqual(approvedRow.future_field, { preserve: true });
  assert.deepEqual(approvedRow.migrationSource, zukanRow().migrationSource);
  const approvedRows = requiredValue(requiredValue(approval.writes.find(write => write.path === suggestionsPath)).content)
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>);
  assert.equal(
    approvedRows.find(row => row.id === 'suggestion-same-block')?.status,
    'stale',
    'approving an edit invalidates other pending suggestions based on the same changed note block',
  );
  assert.equal(
    YAML.parse(requiredValue(files.get(profilePath))).notes.lead[0].text,
    'Existing lead.',
    'proposing does not mutate the selected snapshot',
  );

  const rejected = await invoke<{ suggestion: ZukanSuggestion }>(
    'story.zukan-suggestions.reject',
    {
      id: 'suggestion-1',
      operationId: 'reject-suggestion-1',
    },
    context,
  );
  const rejection = requiredValue(requiredValue(requiredValue(rejected.proposals)[0]).operations[0]);
  assert.deepEqual(
    rejection.writes.map(write => write.path),
    [suggestionsPath],
  );
  const rejectedRow = JSON.parse(requiredValue(requiredValue(requiredValue(rejection.writes[0]).content).split('\n')[0])) as Record<
    string,
    unknown
  >;
  assert.equal(rejectedRow.status, 'rejected');
});

test('Zukan creation validates manuscript provenance and proposes a stable pending JSONL row', async () => {
  const oldRow = zukanRow({ sourceHash: 'a'.repeat(64) });
  const files = fixtureFiles({
    [ZUKAN_SUGGESTIONS_PATH]: `${JSON.stringify(oldRow)}\n`,
  });
  const proposals: Array<{ id: string; operations: ChangeOperation[]; evidence?: ChangeProposal['evidence'] }> = [];
  const context = makeActionContext(makeReader(files), { proposals });
  const input = {
    entityId: 'char-uma',
    blockPath: 'lead.0',
    proposedText: 'Uma enters the cafe.',
    evidence: [{ quote: 'Uma enters the cafe.', sceneId: 'sc-1' }],
    source: 'manuscript',
    kind: null,
    confidence: 'high',
    operationId: 'zukan-create-uma',
  };
  const created = await invoke<{ suggestion: Record<string, unknown>; created: boolean; staledPendingCount: number }>(
    'story.zukan-suggestions.create',
    input,
    context,
  );
  assert.equal(created.data.created, true);
  assert.equal(created.data.staledPendingCount, 1, 'a pending row with changed source freshness is staled atomically');
  const suggestion = created.data.suggestion;
  assert.match(String(suggestion.id), /^zukan-[a-f0-9]{64}$/u);
  assert.equal(suggestion.status, 'pending', 'creation only proposes a pending row and does not auto-approve it');
  assert.equal(suggestion.entityId, 'char-uma');
  assert.equal(suggestion.entityName, 'Uma');
  assert.equal(suggestion.sourceSnapshot, 11);
  assert.match(String(suggestion.sourceHash), /^[a-f0-9]{64}$/u);
  assert.equal(suggestion.createdAt, suggestion.updatedAt);

  const operation = requiredValue(requiredValue(requiredValue(created.proposals)[0]).operations[0]);
  const profilePath = 'bible/characters/char-uma/profile.yaml';
  const scenePath = 'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-1.yaml';
  const manuscriptPath = 'manuscript/vol-main/ch-main-1/sc-1.md';
  assert.deepEqual(
    operation.writes.map(write => write.path),
    [ZUKAN_SUGGESTIONS_PATH],
  );
  for (const path of [profilePath, scenePath, manuscriptPath, ZUKAN_SUGGESTIONS_PATH]) {
    assert.ok(
      operation.reads.some(
        read => read.path === path && read.revision === (files.has(path) ? revision(requiredValue(files.get(path))) : null),
      ),
      `missing current revision for ${path}`,
    );
  }
  assert.equal(operation.id, 'story-zukan-create-46624dfb54a3896a89895f153ed759abdb93bf85cacdfdfc15ec723ec6dd41cc');
  const proposedRows = requiredValue(requiredValue(operation.writes[0]).content)
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>);
  assert.equal(proposedRows[0]?.status, 'stale');
  assert.deepEqual(proposedRows[0]?.future_field, { preserve: true });
  assert.equal(proposedRows[1]?.id, suggestion.id);
  assert.equal(proposedRows[1]?.sourceHash, suggestion.sourceHash);
  assert.equal(files.get(ZUKAN_SUGGESTIONS_PATH), `${JSON.stringify(oldRow)}\n`, 'proposing does not mutate the selected snapshot');

  files.set(ZUKAN_SUGGESTIONS_PATH, requiredValue(requiredValue(operation.writes[0]).content));
  const duplicate = await invoke<{ suggestion: Record<string, unknown>; created: boolean }>(
    'story.zukan-suggestions.create',
    input,
    context,
  );
  assert.equal(duplicate.data.created, false);
  assert.equal(duplicate.data.suggestion.id, suggestion.id);
  assert.equal(duplicate.proposals, undefined, 'an already persisted stable suggestion is not proposed again');
  assert.equal(proposals.length, 1);
});

test('Zukan retries across an unrelated snapshot return the stored status without rebasing, while a new operation ID gets a new proposal identity', async () => {
  const files = fixtureFiles();
  const reader = makeReader(files);
  const firstProposals: ChangeProposal[] = [];
  const firstContext = makeActionContext(reader, { proposals: firstProposals });
  firstContext.listActions = async () => [{ id: 'core.proposals.get' } as Awaited<ReturnType<ModuleActionContext['listActions']>>[number]];
  let storedStatus: ProposalStatus | undefined;
  firstContext.invoke = async (_actionId, input) => {
    const proposalId = (input as { proposalId: string }).proposalId;
    return storedStatus
      ? { ok: true, snapshot: reader.snapshot, data: { proposal: storedStatus } }
      : { ok: false, snapshot: reader.snapshot, error: { code: 'PROPOSAL_NOT_FOUND', message: `missing ${proposalId}`, retryable: false } };
  };
  const input = {
    entityId: 'char-uma',
    blockPath: 'lead.0',
    proposedText: 'Uma enters the cafe.',
    evidence: [{ quote: 'Uma enters the cafe.', sceneId: 'sc-1' }],
    source: 'manuscript',
    kind: 'fact',
    confidence: 'high',
    operationId: 'logical-zukan-creation-1',
  };
  const first = await invoke<{ suggestion: Record<string, unknown>; created: boolean }>(
    'story.zukan-suggestions.create',
    input,
    firstContext,
  );
  assert.equal(first.data.created, true);
  assert.equal(first.proposals?.length, 1);
  const proposal = requiredValue(requiredValue(first.proposals)[0]);
  storedStatus = {
    proposal,
    payloadComplete: true,
    state: 'proposed',
    approvedOperationIds: [],
    applications: [],
    appliedOperationIds: [],
    stale: true,
  };

  const advancedReader: SnapshotReader = {
    ...makeReader(files),
    snapshot: { ...reader.snapshot, projectVersion: 12 },
  };
  const advancedProposals: ChangeProposal[] = [];
  const advancedContext = makeActionContext(advancedReader, { proposals: advancedProposals });
  advancedContext.listActions = firstContext.listActions;
  advancedContext.invoke = async (_actionId, inputValue) => {
    assert.equal((inputValue as { proposalId: string }).proposalId, proposal.id);
    return { ok: true, snapshot: advancedReader.snapshot, data: { proposal: requiredValue(storedStatus) } };
  };
  const retried = await invoke<{
    suggestion: Record<string, unknown>;
    created: boolean;
    replayed: boolean;
    proposalStatus: ProposalStatus;
  }>('story.zukan-suggestions.create', input, advancedContext);
  assert.equal(retried.data.created, false);
  assert.equal(retried.data.replayed, true);
  assert.equal(retried.data.proposalStatus.proposal.id, proposal.id);
  assert.equal(retried.data.proposalStatus.proposal.snapshot.projectVersion, reader.snapshot.projectVersion);
  assert.equal(retried.data.proposalStatus.stale, true);
  assert.equal(retried.proposals, undefined, 'an old-snapshot proposal is read back without proposing it against the newer snapshot');
  assert.equal(advancedProposals.length, 0);

  const changedMeaning = await actionById('story.zukan-suggestions.create').invoke(
    {
      ...input,
      proposedText: 'A changed fact under the same operation ID.',
    },
    advancedContext,
  );
  assert.equal(changedMeaning.ok, false);
  if (!changedMeaning.ok) assert.equal(changedMeaning.error.code, 'suggestion_identity_conflict');
  assert.equal(advancedProposals.length, 0);

  const newIntentProposals: ChangeProposal[] = [];
  const newIntentContext = makeActionContext(reader, { proposals: newIntentProposals });
  newIntentContext.listActions = firstContext.listActions;
  newIntentContext.invoke = async (_actionId, inputValue) => {
    assert.notEqual((inputValue as { proposalId: string }).proposalId, proposal.id);
    return { ok: false, snapshot: reader.snapshot, error: { code: 'PROPOSAL_NOT_FOUND', message: 'missing', retryable: false } };
  };
  const newIntent = await invoke<{ suggestion: Record<string, unknown>; created: boolean }>(
    'story.zukan-suggestions.create',
    { ...input, operationId: 'logical-zukan-creation-2' },
    newIntentContext,
  );
  assert.equal(newIntent.data.created, true);
  assert.equal(newIntent.proposals?.length, 1);
  assert.notEqual(newIntent.proposals?.[0]?.id, proposal.id);
  assert.notEqual(newIntent.data.suggestion.id, first.data.suggestion.id);
});

test('Zukan creation rejects stale manuscript quotes and validates sandbox source ranges', async () => {
  const files = fixtureFiles({
    'bible/dialogue_sketches/ds-uma.yaml': yaml({
      id: 'ds-uma',
      type: 'dialogue_sketch',
      participantEntityIds: ['char-uma'],
      lines: [{ speakerEntityId: 'char-uma', text: 'Uma likes tea.' }],
    }),
  });
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(makeReader(files), { proposals });
  const stale = await actionById('story.zukan-suggestions.create').invoke(
    {
      entityId: 'char-uma',
      proposedText: 'Uma visits the station.',
      source: 'manuscript',
      evidence: [{ quote: 'Uma visits the station.', sceneId: 'sc-1' }],
      operationId: 'stale-zukan-quote',
    },
    context,
  );
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.error.code, 'operation_precondition_conflict');
  assert.equal(proposals.length, 0);

  const sandbox = await invoke<{ suggestion: Record<string, unknown>; created: boolean }>(
    'story.zukan-suggestions.create',
    {
      entityId: 'char-uma',
      proposedText: 'Uma likes tea.',
      source: 'sandbox',
      sourceSessionId: 'ds-uma',
      sourceTurnRange: { start: 0, end: 0 },
      evidence: [{ quote: 'likes tea' }],
      kind: 'habit',
      confidence: 'high',
      operationId: 'sandbox-zukan-uma',
    },
    context,
  );
  const sandboxOperation = requiredValue(requiredValue(requiredValue(sandbox.proposals)[0]).operations[0]);
  assert.equal(sandbox.data.suggestion.sourceSessionId, 'ds-uma');
  assert.deepEqual(sandbox.data.suggestion.sourceTurnRange, { start: 0, end: 0 });
  assert.ok(
    sandboxOperation.reads.some(
      read =>
        read.path === 'bible/dialogue_sketches/ds-uma.yaml' &&
        read.revision === revision(requiredValue(files.get('bible/dialogue_sketches/ds-uma.yaml'))),
    ),
  );
  const staleRange = await actionById('story.zukan-suggestions.create').invoke(
    {
      entityId: 'char-uma',
      proposedText: 'Uma likes tea.',
      source: 'sandbox',
      sourceSessionId: 'ds-uma',
      sourceTurnRange: { start: 0, end: 2 },
      evidence: [{ quote: 'likes tea' }],
      operationId: 'stale-zukan-range',
    },
    context,
  );
  assert.equal(staleRange.ok, false);
  if (!staleRange.ok) assert.equal(staleRange.error.code, 'operation_precondition_conflict');
  assert.equal(proposals.length, 1);
});

test('manual note edits stale matching pending Zukan rows in the same Story proposal', async () => {
  const profilePath = 'bible/characters/char-uma/profile.yaml';
  const sourceEntity = YAML.parse(requiredValue(fixtureFiles().get(profilePath)));
  sourceEntity.notes = {
    lead: [
      { type: 'paragraph', text: 'Original lead.' },
      { type: 'paragraph', text: 'Unchanged lead.' },
    ],
    sections: [],
  };
  const rows = [
    zukanRow({ id: 'stale-matching-block', block_path: 'lead.0' }),
    zukanRow({ id: 'keep-other-block', block_path: 'lead.1' }),
    zukanRow({ id: 'keep-other-entity', entity_id: 'loc-cafe', block_path: 'lead.0' }),
    zukanRow({ id: 'keep-rejected', status: 'rejected', block_path: 'lead.0' }),
  ];
  const suggestionsContent = `${rows.map(row => JSON.stringify(row)).join('\n')}\n`;
  const files = fixtureFiles({
    [profilePath]: yaml(sourceEntity),
    [ZUKAN_SUGGESTIONS_PATH]: suggestionsContent,
  });
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(makeReader(files), { proposals });
  const currentEntity = (await invoke<{ revision: string }>('story.entities.get', { id: 'char-uma' }, context)).data;
  const updated = await invoke(
    'story.entities.update',
    {
      id: 'char-uma',
      baseRevision: currentEntity.revision,
      patch: {
        notes: {
          lead: [
            { type: 'paragraph', text: 'Rewritten lead.' },
            { type: 'paragraph', text: 'Unchanged lead.' },
          ],
          sections: [],
        },
      },
    },
    context,
  );
  const operation = requiredValue(requiredValue(requiredValue(updated.proposals)[0]).operations[0]);
  assert.deepEqual(operation.writes.map(write => write.path).sort(), [profilePath, ZUKAN_SUGGESTIONS_PATH].sort());
  assert.ok(operation.reads.some(read => read.path === ZUKAN_SUGGESTIONS_PATH && read.revision === revision(suggestionsContent)));
  const rewrittenRows = JSON.parse(
    `[${requiredValue(requiredValue(operation.writes.find(write => write.path === ZUKAN_SUGGESTIONS_PATH)).content)
      .trim()
      .split('\n')
      .join(',')}]`,
  ) as Array<Record<string, unknown>>;
  const statusById = new Map(rewrittenRows.map(row => [row.id, row.status]));
  assert.equal(statusById.get('stale-matching-block'), 'stale');
  assert.equal(statusById.get('keep-other-block'), 'pending');
  assert.equal(statusById.get('keep-other-entity'), 'pending');
  assert.equal(statusById.get('keep-rejected'), 'rejected');
  assert.equal(files.get(ZUKAN_SUGGESTIONS_PATH), suggestionsContent, 'proposing does not mutate the selected snapshot');
});

test('scene creation inserts by position in one proposal and includes every changed file precondition', async () => {
  const files = fixtureFiles();
  const reader = makeReader(files);
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(reader, { proposals });
  const tree = (await invoke<{ tree: StoryVolumeTree; revision: string }>('story.volumes.tree', {}, context)).data;
  const result = await invoke<{ id: string; filePath: string }>(
    'story.entities.create',
    {
      type: 'scene',
      slug: 'new-entry',
      title: 'New entry',
      chapter: 'ch-main-1',
      volume: 'vol-main',
      position: 2,
      characters: ['char-uma'],
      location: 'loc-cafe',
      baseRevision: tree.revision,
      operationId: 'insert-scene-1',
    },
    context,
  );
  assert.equal(result.data.id, 'sc-new-entry');
  assert.equal(result.proposals?.length, 1);
  const operation = requiredValue(requiredValue(requiredValue(result.proposals)[0]).operations[0]);
  assert.equal(operation.id, 'story-insert-scene-1');
  assert.deepEqual(
    operation.writes.map(write => write.path).sort(),
    [
      'manuscript/vol-main/ch-main-1/sc-new-entry.md',
      'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-new-entry.yaml',
      // The fixture's numeric keys are not canonical, so both siblings are rewritten.
      'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-1.yaml',
      'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-2.yaml',
    ].sort(),
  );
  const newScene = YAML.parse(
    requiredValue(requiredValue(operation.writes.find(write => write.path.endsWith('/sc-new-entry.yaml'))).content),
  );
  const shiftedSibling = YAML.parse(requiredValue(requiredValue(operation.writes.find(write => write.path.endsWith('sc-2.yaml'))).content));
  assert.equal(newScene.order, '0000000002');
  assert.deepEqual(newScene.relations, [{ target: 'char-uma', kind: 'appears' }]);
  assert.equal(shiftedSibling.order, '0000000003');
  assert.ok(
    operation.reads.some(
      item =>
        item.path.endsWith('sc-2.yaml') &&
        item.revision === revision(requiredValue(files.get('plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-2.yaml'))),
    ),
  );
  assert.deepEqual(operation.readScopes?.map(scope => scope.prefix).sort(), ['bible', 'plot']);
  assert.ok(operation.readScopes?.every(scope => /^[a-f0-9]{64}$/.test(scope.revision)));
  assert.equal(proposals.length, 1);
});

test('Story creation appends string order keys under the selected parent without rewriting siblings', async () => {
  const files = fixtureFiles();
  const chapterPath = 'plot/volumes/vol-main/chapters/ch-main-1/chapter.yaml';
  const firstScenePath = 'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-1.yaml';
  const secondScenePath = 'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-2.yaml';
  for (const [path, order] of [
    [chapterPath, '0000000009'],
    [firstScenePath, '0000000009'],
    [secondScenePath, '0000000010'],
  ] as const) {
    const metadata = YAML.parse(requiredValue(files.get(path))) as Record<string, unknown>;
    metadata.order = order;
    files.set(path, yaml(metadata));
  }
  const originalSiblings = new Map([chapterPath, firstScenePath, secondScenePath].map(path => [path, requiredValue(files.get(path))]));
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(makeReader(files), { proposals });

  const chapter = await invoke<{ id: string; filePath: string }>(
    'story.entities.create',
    {
      type: 'chapter',
      id: 'ch-appended',
      title: 'Appended chapter',
      volume: 'vol-main',
    },
    context,
  );
  const chapterWrite = requiredValue(
    requiredValue(requiredValue(proposals[0]).operations[0]).writes.find(write => write.path.endsWith('/ch-appended/chapter.yaml')),
  );
  assert.equal(chapter.data.filePath, 'plot/volumes/vol-main/chapters/ch-appended/chapter.yaml');
  assert.equal(YAML.parse(requiredValue(chapterWrite.content)).order, '0000000010');

  const scene = await invoke<{ id: string; filePath: string }>(
    'story.entities.create',
    {
      type: 'scene',
      id: 'sc-appended',
      title: 'Appended scene',
      chapter: 'ch-main-1',
      volume: 'vol-main',
    },
    context,
  );
  const sceneOperation = requiredValue(requiredValue(proposals[1]).operations[0]);
  const sceneWrite = requiredValue(sceneOperation.writes.find(write => write.path.endsWith('/sc-appended.yaml')));
  assert.equal(scene.data.filePath, 'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-appended.yaml');
  assert.equal(YAML.parse(requiredValue(sceneWrite.content)).order, '0000000011');
  assert.deepEqual(
    sceneOperation.writes.map(write => write.path).sort(),
    ['manuscript/vol-main/ch-main-1/sc-appended.md', 'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-appended.yaml'].sort(),
  );
  for (const [path, content] of originalSiblings) assert.equal(files.get(path), content);
});

test('NarrativeChangeSet defaults chapter and scene order from projected string keys', async () => {
  const files = fixtureFiles();
  const chapterPath = 'plot/volumes/vol-main/chapters/ch-main-1/chapter.yaml';
  const firstScenePath = 'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-1.yaml';
  const secondScenePath = 'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-2.yaml';
  for (const [path, order] of [
    [chapterPath, '0000000009'],
    [firstScenePath, '0000000009'],
    [secondScenePath, '0000000010'],
  ] as const) {
    const metadata = YAML.parse(requiredValue(files.get(path))) as Record<string, unknown>;
    metadata.order = order;
    files.set(path, yaml(metadata));
  }
  const reader = makeReader(files);
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(reader, { proposals });
  context.invoke = async actionId =>
    actionId === 'core.proposals.get'
      ? { ok: false, snapshot: reader.snapshot, error: { code: 'PROPOSAL_NOT_FOUND', message: 'missing', retryable: false } }
      : { ok: false, snapshot: reader.snapshot, error: { code: 'missing_action', message: 'not wired', retryable: false } };
  const entities = (await invoke<{ entities: Array<{ id: string; revision: string }> }>('story.entities.list', { detail: true }, context))
    .data.entities;
  const revisionFor = (id: string) => requiredValue(entities.find(entity => entity.id === id)).revision;
  const changeSet = {
    schemaVersion: 1,
    id: 'ncs-default-order',
    projectId: context.projectId,
    goal: 'Append hierarchy records',
    status: 'proposed',
    assessment: { confidence: 0.9, risk: 'low' },
    operations: [
      {
        id: 'chapter-create',
        kind: 'entity.create',
        precondition: { kind: 'absent' },
        target: { entityId: 'ch-appended', entityType: 'chapter' },
        values: { id: 'ch-appended', title: 'Appended chapter', volume: 'vol-main' },
        evidenceIds: ['evidence-one'],
        assessment: { confidence: 0.9, risk: 'low' },
      },
      {
        id: 'scene-create',
        kind: 'scene.create',
        precondition: { kind: 'absent' },
        target: { sceneId: 'sc-appended' },
        values: { id: 'sc-appended', title: 'Appended scene', volume: 'vol-main', chapter: 'ch-main-1' },
        evidenceIds: ['evidence-one'],
        assessment: { confidence: 0.9, risk: 'low' },
      },
    ],
    evidence: [{ id: 'evidence-one', sourceKind: 'entity', sourceId: 'char-uma', revision: revisionFor('char-uma') }],
    diagnostics: { before: null, after: null },
  };

  const result = await actionById('story.changes.propose').invoke(changeSet, context);
  assert.equal(result.ok, true, result.ok ? undefined : `${result.error.code}: ${result.error.message}`);
  if (!result.ok) return;
  const operations = result.proposals?.[0]?.operations ?? [];
  const chapterWrite = requiredValue(requiredValue(operations[0]).writes.find(write => write.path.endsWith('/ch-appended/chapter.yaml')));
  const sceneWrite = requiredValue(requiredValue(operations[1]).writes.find(write => write.path.endsWith('/sc-appended.yaml')));
  assert.equal(YAML.parse(requiredValue(chapterWrite.content)).order, '0000000010');
  assert.equal(YAML.parse(requiredValue(sceneWrite.content)).order, '0000000011');
  assert.equal(
    requiredValue(operations[0]).writes.some(write => write.path === chapterPath),
    false,
  );
  assert.equal(
    requiredValue(operations[1]).writes.some(write => write.path === firstScenePath || write.path === secondScenePath),
    false,
  );
  assert.equal(proposals.length, 1);
});

test('series bindings use stable repository identity and preserve unknown settings', async () => {
  const settings = {
    version: 1,
    series: [
      {
        id: 'series-main',
        name: 'Main',
        ownerId: 'owner:test',
        bibleProjectId: 'repo-bible',
        memberProjectIds: ['repo-work'],
        createdAt: '2026-01-01T00:00:00.000Z',
        futureSeriesField: 'keep',
      },
    ],
    bindings: [{ projectId: 'repo-work', seriesId: 'series-main', futureBindingField: 12 }],
    futureRootField: { keep: true },
  };
  const reader = makeReader(fixtureFiles({ [SERIES_PATH]: `${JSON.stringify(settings)}\n` }));
  const linkedReader = makeReader(
    fixtureFiles({
      'bible/characters/char-uma/profile.yaml': yaml({
        id: 'char-uma',
        name: 'Bible Uma',
        type: 'character',
        aliases: ['Bible-U'],
        notes: { lead: [{ type: 'paragraph', text: 'Bible source record.' }], sections: [] },
      }),
    }),
    'repo-bible',
  );
  const linkedIds: string[] = [];
  const context = makeActionContext(reader, {
    linkedReader: async id => {
      linkedIds.push(id);
      return linkedReader;
    },
  });
  const binding = await invoke<{ bibleProjectId: string }>('story.series.binding.get', {}, context);
  assert.equal(binding.data.bibleProjectId, 'repo-bible');
  const overlay = await invoke<{
    workSnapshot: SnapshotId;
    bibleSnapshot: SnapshotId;
    workEntities: Array<{ id: string; name: string }>;
    bibleEntities: Array<{ id: string; name: string; raw: Record<string, unknown> }>;
  }>('story.series.overlay', {}, context);
  assert.equal(overlay.data.workSnapshot.projectId, 'repo-work');
  assert.equal(overlay.data.bibleSnapshot.projectId, 'repo-bible');
  assert.equal(overlay.data.workEntities.find(entity => entity.id === 'char-uma')?.name, 'Uma');
  assert.equal(
    overlay.data.bibleEntities.find(entity => entity.id === 'char-uma')?.name,
    'Bible Uma',
    'the browser can inspect the actual Bible record even when a work record has the same ID',
  );
  const bibleEntity = overlay.data.bibleEntities.find(entity => entity.id === 'char-uma');
  assert.ok(bibleEntity);
  assert.equal((bibleEntity.raw.aliases as string[])[0], 'Bible-U');
  assert.deepEqual(linkedIds, ['repo-bible']);

  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const settingsContext = makeActionContext(reader, { proposals, projectId: 'different-transient-id' });
  const fileRevision = revision(`${JSON.stringify(settings)}\n`);
  const updated = await invoke(
    'story.series.update',
    { id: 'series-main', patch: { name: 'Renamed' }, baseRevision: fileRevision, operationId: 'series-update-1' },
    settingsContext,
  );
  const written = JSON.parse(
    requiredValue(requiredValue(requiredValue(requiredValue(requiredValue(updated.proposals)[0]).operations[0]).writes[0]).content),
  );
  assert.deepEqual(written.futureRootField, { keep: true });
  assert.equal(written.series[0].futureSeriesField, 'keep');
  assert.equal(written.bindings[0].futureBindingField, 12);
  assert.equal(written.bindings[0].projectId, 'repo-work');
  assert.equal('repositoryId' in written.bindings[0], false);
});

test('suggested tags do not allocate NLP at module load and report optional capability absence', async () => {
  let capabilityRequests = 0;
  const moduleContext: ModuleContext = {
    ...makeModuleContext(),
    async acquireCapability() {
      capabilityRequests++;
      throw new Error('not enabled');
    },
  };
  const actions = createStoryActions(moduleContext);
  assert.equal(capabilityRequests, 0);
  const result = await requiredValue(actions.find(item => item.id === 'story.entities.suggested-tags')).invoke(
    { id: 'char-uma' },
    makeActionContext(makeReader(fixtureFiles())),
  );
  assert.equal(capabilityRequests, 1);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'feature_unavailable');
});

// Compatibility hashes for the fixed Story fixtures.
const cafeManuscriptHash = '95e4bc83';

test('state-proposal lifecycle uses the source manuscript FNV hash', async () => {
  const reader = makeReader(fixtureFiles());
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(reader, { proposals });
  const created = await invoke<{ id: string; manuscriptHash: string }>(
    'story.state-proposals.create',
    {
      id: 'proposal-arrival',
      sceneId: 'sc-1',
      event: { kind: 'location', subject: 'char-uma', object: 'loc-cafe', payload: {} },
    },
    context,
  );
  assert.equal(created.data.manuscriptHash, cafeManuscriptHash);
  const row = JSON.parse(requiredValue(requiredValue(requiredValue(requiredValue(proposals[0]).operations[0]).writes[0]).content)) as {
    manuscript_hash: string;
  };
  assert.equal(row.manuscript_hash, cafeManuscriptHash);
});

test('NarrativeChangeSet preserves all nine source operation kinds in one identity-bound Core proposal', async () => {
  const stateProposal = {
    id: 'proposal-arrival',
    scene_id: 'sc-1',
    event_json: JSON.stringify({
      sceneId: 'sc-1',
      order: 1,
      kind: 'location',
      subject: 'char-uma',
      object: 'loc-cafe',
      payload: {},
      source: 'llm-draft',
      eventId: 'draft-arrival',
      status: 'proposed',
    }),
    manuscript_hash: cafeManuscriptHash,
    status: 'proposed',
    conflict_event_ids_json: '[]',
    duplicate_of_proposal_id: null,
    history_json: '[]',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
  const stateProposalContent = `${JSON.stringify(stateProposal)}\n`;
  const files = fixtureFiles({
    'plot/threads/thread-main.yaml': yaml({ id: 'thread-main', name: 'A promise', type: 'thread', relations: [] }),
    [STATE_PROPOSALS_PATH]: stateProposalContent,
  });
  // PostgreSQL projects the canonical order key as text, so unmoved siblings keep their revision.
  for (const [index, id] of ['sc-1', 'sc-2'].entries()) {
    const path = `plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`;
    files.set(path, yaml({ ...YAML.parse(requiredValue(files.get(path))), order: orderKeyAt(index + 1) }));
  }
  const reader = makeReader(files);
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(reader, { proposals });
  context.invoke = async actionId =>
    actionId === 'core.proposals.get'
      ? { ok: false, snapshot: reader.snapshot, error: { code: 'PROPOSAL_NOT_FOUND', message: 'missing', retryable: false } }
      : { ok: false, snapshot: reader.snapshot, error: { code: 'missing_action', message: 'not wired', retryable: false } };
  const entities = (
    await invoke<{ entities: Array<{ id: string; revision: string; filePath: string }> }>('story.entities.list', { detail: true }, context)
  ).data.entities;
  const rev = (id: string) => requiredValue(entities.find(entity => entity.id === id)).revision;
  const changeSet = {
    schemaVersion: 1,
    id: 'ncs-story-001',
    projectId: context.projectId,
    goal: 'Preserve the source change set',
    status: 'proposed',
    assessment: { confidence: 0.9, risk: 'medium' },
    operations: [
      {
        id: 'create-location',
        kind: 'entity.create',
        precondition: { kind: 'absent' },
        target: { entityId: 'loc-new', entityType: 'location' },
        values: { id: 'loc-new', type: 'location', name: 'Garden' },
        evidenceIds: ['evidence-one'],
        assessment: { confidence: 0.9, risk: 'low' },
      },
      {
        id: 'create-scene',
        kind: 'scene.create',
        precondition: { kind: 'absent' },
        target: { sceneId: 'sc-new' },
        values: { id: 'sc-new', type: 'scene', title: 'Garden', volume: 'vol-main', chapter: 'ch-main-1', order: 3 },
        evidenceIds: ['evidence-one'],
        assessment: { confidence: 0.9, risk: 'medium' },
      },
      {
        id: 'insert-scene',
        kind: 'scene.insert',
        precondition: { kind: 'revision', value: rev('ch-main-1') },
        target: { sceneId: 'sc-new', chapterId: 'ch-main-1' },
        position: 3,
        expectedSiblings: [
          { id: 'sc-1', revision: rev('sc-1') },
          { id: 'sc-2', revision: rev('sc-2') },
        ],
        evidenceIds: ['evidence-one'],
        assessment: { confidence: 0.9, risk: 'medium' },
      },
      {
        id: 'update-entity',
        kind: 'entity.update',
        precondition: { kind: 'revision', value: rev('char-uma') },
        target: { entityId: 'char-uma' },
        changes: { name: 'Uma Kato' },
        evidenceIds: ['evidence-one'],
        assessment: { confidence: 0.9, risk: 'low' },
      },
      {
        id: 'update-scene',
        kind: 'scene.update',
        precondition: { kind: 'revision', value: rev('sc-2') },
        target: { sceneId: 'sc-2' },
        changes: { title: 'The table' },
        evidenceIds: ['evidence-one'],
        assessment: { confidence: 0.8, risk: 'medium' },
      },
      {
        id: 'append-state',
        kind: 'state.append-event',
        precondition: { kind: 'revision', value: rev('sc-1') },
        target: { sceneId: 'sc-1', eventId: 'event-arrival' },
        event: {
          sceneId: 'sc-1',
          order: 1,
          kind: 'location',
          subject: 'char-uma',
          object: 'loc-cafe',
          payload: {},
          source: 'manual',
          eventId: 'event-arrival',
          evidence: [{ sceneId: 'sc-1', excerpt: 'enters the cafe' }],
          confidence: 0.9,
          createdAt: '2026-01-01T00:00:00.000Z',
          status: 'confirmed',
        },
        sourceProposal: { id: stateProposal.id, manuscriptHash: stateProposal.manuscript_hash },
        evidenceIds: ['evidence-one'],
        assessment: { confidence: 0.9, risk: 'medium' },
      },
      {
        id: 'link-thread',
        kind: 'thread.link-scene',
        precondition: { kind: 'revision', value: rev('thread-main') },
        target: { threadId: 'thread-main', sceneId: 'sc-1' },
        relation: 'planted',
        note: 'Promise introduced',
        evidenceIds: ['evidence-one'],
        assessment: { confidence: 0.8, risk: 'low' },
      },
      {
        id: 'link-reference',
        kind: 'reference.link',
        precondition: { kind: 'revision', value: rev('loc-cafe') },
        target: { from: 'loc-cafe', to: 'loc-new', kind: 'related' },
        note: 'Nearby places',
        evidenceIds: ['evidence-one'],
        assessment: { confidence: 0.8, risk: 'low' },
      },
      {
        id: 'replace-manuscript',
        kind: 'manuscript.replace-range',
        precondition: { kind: 'content-hash', value: cafeManuscriptHash },
        target: { manuscriptId: 'ms-vol-main-ch-main-1-sc-1', sceneId: 'sc-1' },
        range: { start: 0, end: 3 },
        replacement: 'She',
        evidenceIds: ['evidence-one'],
        assessment: { confidence: 0.8, risk: 'medium' },
      },
    ],
    evidence: [{ id: 'evidence-one', sourceKind: 'entity', sourceId: 'char-uma', revision: rev('char-uma') }],
    diagnostics: { before: null, after: null },
  };
  const result = await actionById('story.changes.propose').invoke(changeSet, context);
  assert.equal(result.ok, true, result.ok ? undefined : `${result.error.code}: ${result.error.message}`);
  if (!result.ok) return;
  assert.equal(result.proposals?.length, 1);
  assert.equal(result.proposals?.[0]?.id, changeSet.id);
  assert.equal(result.proposals?.[0]?.operations.length, 9);
  const data = result.data as {
    operationMap: Record<string, string>;
    dependencies: Record<string, string[]>;
    resultIds: Record<string, string>;
    resultPaths: Record<string, string[]>;
    resultRevisions: Record<string, string>;
    affectedEntities: Record<string, Array<{ id: string; revision: string }>>;
    sourceFingerprint: string;
  };
  assert.equal(Object.keys(data.operationMap).length, 9);
  assert.deepEqual(
    data.dependencies['create-scene'],
    ['create-location'],
    'a later create depends on earlier Story writes represented by its virtual scope revision',
  );
  assert.deepEqual(data.dependencies['insert-scene'], ['create-scene']);
  assert.equal(data.resultIds['link-reference'], JSON.stringify(['loc-cafe', 'loc-new', 'related']));
  const coreProposal = requiredValue(requiredValue(result.proposals)[0]);
  const sourceEvidence = requiredValue(requiredValue(coreProposal.evidence).find(item => item.kind === 'source.narrative-change-set.v1'));
  const details = sourceEvidence.details as { sourceChangeSet: unknown; sourceFingerprint: string; operationMap: Record<string, string> };
  assert.deepEqual(details.sourceChangeSet, changeSet);
  assert.match(details.sourceFingerprint, /^[0-9a-f]{64}$/, 'stored source evidence carries a SHA-256 fingerprint');
  assert.equal(data.sourceFingerprint, details.sourceFingerprint, 'the action reports the fingerprint stored in Core evidence');
  assert.deepEqual(details.operationMap, data.operationMap);
  const rangeOperation = coreProposal.operations.find(operation => operation.id === data.operationMap['replace-manuscript']);
  assert.deepEqual(rangeOperation?.writes[0]?.textChanges, [
    {
      fromUtf16: '---\ntitle: Door\n---\n'.length,
      toUtf16: '---\ntitle: Door\n---\n'.length + 3,
      insert: 'She',
    },
  ]);
  const persisted = details as unknown as Record<string, unknown>;
  assert.deepEqual(persisted.resultPaths, data.resultPaths);
  assert.deepEqual(persisted.resultRevisions, data.resultRevisions);
  assert.deepEqual(persisted.affectedEntities, data.affectedEntities);
  assert.ok(data.resultPaths['create-scene']?.includes('plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-new.yaml'));
  assert.ok(data.resultPaths['create-scene']?.includes('manuscript/vol-main/ch-main-1/sc-new.md'));
  assert.equal(data.resultRevisions['create-scene']?.startsWith('"sha256-'), true);
  assert.deepEqual(
    data.affectedEntities['insert-scene']?.map(item => item.id),
    ['sc-1', 'sc-2', 'sc-new'],
  );
  assert.deepEqual(
    coreProposal.operations.map(operation => operation.id),
    Object.values(data.operationMap),
  );
  const createLocation = requiredValue(coreProposal.operations[0]);
  const createScene = requiredValue(coreProposal.operations[1]);
  const createdScenePath = 'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-new.yaml';
  assert.equal(createScene.reads.find(read => read.path === createdScenePath)?.revision, null);
  assert.equal(
    createScene.writes.find(write => write.path === createdScenePath)?.revision,
    null,
    'rewriting a virtual scene within one source operation keeps its original Core absence precondition',
  );
  assert.deepEqual(createLocation.readScopes?.map(scope => scope.prefix).sort(), ['bible', 'plot']);
  assert.deepEqual(createScene.readScopes?.map(scope => scope.prefix).sort(), ['bible', 'plot']);
  const bibleScope = (operation: ChangeOperation) => operation.readScopes?.find(scope => scope.prefix === 'bible')?.revision;
  assert.notEqual(
    bibleScope(createScene),
    bibleScope(createLocation),
    'later source operations include earlier planned Story creates in their membership guard',
  );
  assert.equal(
    createScene.readScopes?.find(scope => scope.prefix === 'plot')?.revision,
    createLocation.readScopes?.find(scope => scope.prefix === 'plot')?.revision,
  );
  const stateCoreOperation = coreProposal.operations.find(operation => operation.id === data.operationMap['append-state']);
  assert.ok(stateCoreOperation?.reads.some(read => read.path === STATE_PROPOSALS_PATH && read.revision === revision(stateProposalContent)));
  assert.equal(coreProposal.operations[0]?.writes[0]?.path, 'bible/locations/loc-new.yaml');
  assert.equal(files.get('bible/locations/loc-new.yaml'), undefined, 'proposal conversion does not write to the snapshot');
  assert.equal(proposals.length, 1);
});

test('state.append-event rejects stale or mismatched source proposals', async () => {
  const manuscriptHash = cafeManuscriptHash;
  const row = {
    id: 'proposal-arrival',
    scene_id: 'sc-1',
    event_json: JSON.stringify({
      sceneId: 'sc-1',
      order: 1,
      kind: 'location',
      subject: 'char-uma',
      object: 'loc-cafe',
      payload: {},
      source: 'llm-draft',
      eventId: 'draft-arrival',
      status: 'proposed',
    }),
    manuscript_hash: manuscriptHash,
    status: 'proposed',
    conflict_event_ids_json: '[]',
    duplicate_of_proposal_id: null,
    history_json: '[]',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
  const submit = async (
    label: string,
    proposalRow: (Omit<typeof row, 'duplicate_of_proposal_id'> & { duplicate_of_proposal_id: string | null }) | null,
    operationHash = manuscriptHash,
  ) => {
    const files = fixtureFiles({
      [STATE_PROPOSALS_PATH]: proposalRow ? `${JSON.stringify(proposalRow)}\n` : '',
    });
    const reader = makeReader(files);
    const context = makeActionContext(reader);
    context.invoke = async () => ({
      ok: false,
      snapshot: reader.snapshot,
      error: { code: 'PROPOSAL_NOT_FOUND', message: 'missing', retryable: false },
    });
    const scene = (await invoke<{ revision: string }>('story.entities.get', { id: 'sc-1' }, context)).data;
    const changeSet = {
      schemaVersion: 1,
      id: `ncs-state-${label}`,
      projectId: context.projectId,
      goal: 'Append a proposed state event',
      status: 'proposed',
      assessment: { confidence: 0.9, risk: 'medium' },
      operations: [
        {
          id: 'append-state',
          kind: 'state.append-event',
          precondition: { kind: 'revision', value: scene.revision },
          target: { sceneId: 'sc-1', eventId: 'event-arrival' },
          event: {
            sceneId: 'sc-1',
            order: 1,
            kind: 'location',
            subject: 'char-uma',
            object: 'loc-cafe',
            payload: {},
            source: 'manual',
            eventId: 'event-arrival',
            status: 'confirmed',
          },
          sourceProposal: { id: row.id, manuscriptHash: operationHash },
          evidenceIds: [],
          assessment: { confidence: 0.9, risk: 'medium' },
        },
      ],
      evidence: [],
      diagnostics: { before: null, after: null },
    };
    const result = await actionById('story.changes.propose').invoke(changeSet, context);
    assert.equal(result.ok, false, `${label} should not be proposed`);
    if (!result.ok) assert.equal(result.error.code, 'operation_precondition_conflict', label);
  };

  await submit('missing', null);
  await submit('status', { ...row, status: 'stale' });
  await submit('conflicts', { ...row, conflict_event_ids_json: '["old-event"]' });
  await submit('duplicate', { ...row, duplicate_of_proposal_id: 'proposal-other' });
  await submit('event', {
    ...row,
    event_json: JSON.stringify({
      sceneId: 'sc-1',
      order: 1,
      kind: 'location',
      subject: 'char-uma',
      object: 'loc-cafe',
      payload: { reason: 'changed' },
      source: 'llm-draft',
      status: 'proposed',
    }),
  });
  await submit('manuscript', { ...row, manuscript_hash: 'deadbeef' }, 'deadbeef');
});

test('co-occurrence action projects the selected scene scope', async () => {
  const files = fixtureFiles({
    'bible/characters/char-two/profile.yaml': yaml({ id: 'char-two', name: 'Two', type: 'character' }),
    'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-1.yaml': yaml({
      id: 'sc-1',
      title: 'Door',
      type: 'scene',
      volume: 'vol-main',
      chapter: 'ch-main-1',
      order: 1,
      location: 'loc-cafe',
      appears: ['char-uma', 'char-two'],
      manuscript: 'manuscript/vol-main/ch-main-1/sc-1.md',
    }),
    'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-2.yaml': yaml({
      id: 'sc-2',
      title: 'Table',
      type: 'scene',
      volume: 'vol-main',
      chapter: 'ch-main-1',
      order: 2,
      appears: ['char-uma', 'char-two'],
      manuscript: 'manuscript/vol-main/ch-main-1/sc-2.md',
    }),
  });
  const context = makeActionContext(makeReader(files));
  const all = await invoke<{ edges: Array<{ a: string; b: string; sceneCount: number; jaccard: number; pmi: number }>; gaps: unknown[] }>(
    'story.cooccurrence',
    {},
    context,
  );
  assert.deepEqual(
    all.data.edges.map(({ a, b, sceneCount }) => [a, b, sceneCount]),
    [['char-two', 'char-uma', 2]],
  );
  const scoped = await invoke<typeof all.data>('story.cooccurrence', { sceneIds: ['sc-1'] }, context);
  assert.equal(scoped.data.edges[0]?.sceneCount, 1);
  assert.equal(scoped.data.edges[0]?.jaccard, 1);
  const invalid = await actionById('story.cooccurrence').invoke({ sceneIds: 'sc-1' }, context);
  assert.equal(invalid.ok, false);
});

test('reader model action derives chapter disclosures and knowledge checks from the selected snapshot', async () => {
  const context = makeActionContext(makeReader(fixtureFiles()));
  const result = await invoke<{
    chapterId: string;
    disclosures: Array<{ entityId: string; sceneId: string; evidence: string }>;
    knowledgeGaps: Array<{ kind: string }>;
    forgetRisks: Array<{ threadId: string; forgetRisk: number }>;
    firstReadReaction: null;
  }>('story.reader-model.build', { chapterId: 'ch-main-1' }, context);
  assert.equal(result.data.chapterId, 'ch-main-1');
  assert.ok(result.data.disclosures.some(item => item.entityId === 'char-uma' && item.sceneId === 'sc-1' && item.evidence === 'Uma'));
  assert.ok(Array.isArray(result.data.knowledgeGaps));
  assert.ok(Array.isArray(result.data.forgetRisks));
  assert.equal(result.data.firstReadReaction, null, 'the local Story action does not invoke an optional external assistant');
});

test('NarrativeChangeSet retries return the stored proposal and reject changed source meaning', async () => {
  const reader = makeReader(fixtureFiles());
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(reader, { proposals });
  let stored: ChangeProposal | undefined;
  context.invoke = async actionId => {
    if (actionId !== 'core.proposals.get')
      return { ok: false, snapshot: reader.snapshot, error: { code: 'missing_action', message: 'not wired', retryable: false } };
    return stored
      ? { ok: true, snapshot: reader.snapshot, data: { proposal: { proposal: stored } } }
      : { ok: false, snapshot: reader.snapshot, error: { code: 'PROPOSAL_NOT_FOUND', message: 'missing', retryable: false } };
  };
  const current = (await invoke<{ revision: string }>('story.entities.get', { id: 'char-uma' }, context)).data;
  const changeSet = {
    schemaVersion: 1,
    id: 'ncs-retry-1',
    projectId: context.projectId,
    goal: 'Update a name',
    status: 'proposed',
    assessment: { confidence: 0.8, risk: 'low' },
    operations: [
      {
        id: 'update-uma',
        kind: 'entity.update',
        precondition: { kind: 'revision', value: current.revision },
        target: { entityId: 'char-uma' },
        changes: { name: 'Uma Retry' },
        evidenceIds: [],
        assessment: { confidence: 0.8, risk: 'low' },
      },
    ],
    evidence: [],
    diagnostics: { before: null, after: null },
  };
  const first = await actionById('story.changes.propose').invoke(changeSet, context);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  stored = requiredValue(first.proposals)[0];
  const { schemaVersion, assessment, ...remaining } = changeSet;
  const reordered = {
    ...remaining,
    schemaVersion,
    assessment: { risk: assessment.risk, confidence: assessment.confidence },
  };
  assert.notEqual(
    JSON.stringify(reordered),
    JSON.stringify(changeSet),
    'the retry represents the same source with different JSON member order',
  );
  const retry = await actionById('story.changes.propose').invoke(reordered, context);
  assert.equal(retry.ok, true, retry.ok ? undefined : retry.error.message);
  if (retry.ok) {
    assert.equal(retry.proposals?.[0]?.id, changeSet.id);
    assert.equal((retry.data as { replayed: boolean }).replayed, true);
  }

  const changed = await actionById('story.changes.propose').invoke(
    {
      ...changeSet,
      operations: [{ ...changeSet.operations[0], changes: { name: 'A different name' } }],
    },
    context,
  );
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.error.code, 'change_set_identity_conflict');

  const changedGoal = await actionById('story.changes.propose').invoke({ ...changeSet, goal: 'Changed meaning under same ID' }, context);
  assert.equal(changedGoal.ok, false);
  if (!changedGoal.ok) assert.equal(changedGoal.error.code, 'change_set_identity_conflict');
  assert.equal(proposals.length, 1, 'replays and identity conflicts leave the original Core proposal in place');
});

test('NarrativeChangeSet refuses to reconstruct an incomplete recovered Core proposal', async () => {
  const reader = makeReader(fixtureFiles());
  const proposals: ChangeProposal[] = [];
  const context = makeActionContext(reader, { proposals });
  let recovered: unknown;
  context.invoke = async () =>
    recovered
      ? { ok: true, snapshot: reader.snapshot, data: { proposal: recovered } }
      : { ok: false, snapshot: reader.snapshot, error: { code: 'proposal_not_found', message: 'missing', retryable: false } };
  const current = (await invoke<{ revision: string }>('story.entities.get', { id: 'char-uma' }, context)).data;
  const changeSet = {
    schemaVersion: 1,
    id: 'ncs-incomplete-recovery',
    projectId: context.projectId,
    goal: 'Update a name',
    status: 'proposed',
    assessment: { confidence: 0.8, risk: 'low' },
    operations: [
      {
        id: 'update-uma',
        kind: 'entity.update',
        precondition: { kind: 'revision', value: current.revision },
        target: { entityId: 'char-uma' },
        changes: { name: 'Uma Recovery' },
        evidenceIds: [],
        assessment: { confidence: 0.8, risk: 'low' },
      },
    ],
    evidence: [],
    diagnostics: { before: null, after: null },
  };
  const first = await actionById('story.changes.propose').invoke(changeSet, context);
  assert.equal(first.ok, true, first.ok ? undefined : first.error.message);
  if (!first.ok) return;
  const fullProposal = requiredValue(requiredValue(first.proposals)[0]);
  recovered = {
    proposal: { ...fullProposal, evidence: undefined },
    payloadComplete: false,
    operationIds: fullProposal.operations.map(operation => operation.id),
  };
  const retry = await actionById('story.changes.propose').invoke(changeSet, context);
  assert.equal(retry.ok, false);
  if (!retry.ok) assert.equal(retry.error.code, 'PROPOSAL_PAYLOAD_UNAVAILABLE');
  assert.equal(proposals.length, 1, "Story does not fabricate a full source proposal from Core's accepted subset");
});

test('NarrativeChangeSet text and source JSON limits preserve accepted Unicode and reject overflow without proposing', async () => {
  const reader = makeReader(fixtureFiles());
  const proposals: ChangeProposal[] = [];
  const context = makeActionContext(reader, { proposals });
  context.invoke = async () => ({
    ok: false,
    snapshot: reader.snapshot,
    error: { code: 'proposal_not_found', message: 'missing', retryable: false },
  });
  const current = (await invoke<{ revision: string }>('story.entities.get', { id: 'char-uma' }, context)).data;
  const action = actionById('story.changes.propose');
  const changeSet = {
    schemaVersion: 1,
    id: 'ncs-code-points',
    projectId: context.projectId,
    goal: '𠮷'.repeat(10_000),
    status: 'proposed',
    assessment: { confidence: 0.8, risk: 'low' },
    operations: [
      {
        id: 'update-uma',
        kind: 'entity.update',
        precondition: { kind: 'revision', value: current.revision },
        target: { entityId: 'char-uma' },
        changes: { name: 'Uma', description: '𠮷'.repeat(100_000) },
        evidenceIds: [],
        assessment: { confidence: 0.8, risk: 'low' },
      },
    ],
    evidence: [],
    diagnostics: { before: null, after: null },
  };
  const fits = await action.invoke(changeSet, context);
  assert.equal(fits.ok, true, fits.ok ? undefined : fits.error.message);
  const over = await action.invoke({ ...changeSet, id: 'ncs-over', goal: '𠮷'.repeat(10_001) }, context);
  assert.equal(over.ok, false);
  const unsafe = await action.invoke(
    {
      ...changeSet,
      id: 'ncs-unsafe',
      operations: [{ ...changeSet.operations[0], changes: JSON.parse('{"__proto__":{"name":"hidden"},"name":"Uma"}') }],
    },
    context,
  );
  assert.equal(unsafe.ok, false);
  const overBytes = await action.invoke(
    {
      ...changeSet,
      id: 'ncs-over-bytes',
      operations: [
        { ...changeSet.operations[0], changes: { name: 'Uma', notes: ['𠮷'.repeat(100_000), '𠮷'.repeat(100_000), '𠮷'.repeat(100_000)] } },
      ],
    },
    context,
  );
  assert.equal(overBytes.ok, false);
  assert.equal(proposals.length, 1);
});

test('NarrativeChangeSet preserves unrestricted source IDs and maps unsafe IDs to Core-safe proposal IDs', async () => {
  const reader = makeReader(fixtureFiles());
  const proposals: ChangeProposal[] = [];
  const context = makeActionContext(reader, { proposals });
  let stored: ChangeProposal | undefined;
  context.invoke = async (actionId, input) => {
    assert.equal(actionId, 'core.proposals.get');
    if (stored) assert.equal((input as { proposalId: string }).proposalId, stored.id);
    return stored
      ? { ok: true, snapshot: reader.snapshot, data: { proposal: { proposal: stored } } }
      : { ok: false, snapshot: reader.snapshot, error: { code: 'proposal_not_found', message: 'missing', retryable: false } };
  };
  const current = (await invoke<{ revision: string }>('story.entities.get', { id: 'char-uma' }, context)).data;
  const sourceId = `legacy source / ${'作家'.repeat(30)}`;
  const changeSet = {
    schemaVersion: 1,
    id: sourceId,
    projectId: context.projectId,
    goal: 'Update a name',
    status: 'proposed',
    assessment: { confidence: 0.8, risk: 'low' },
    operations: [
      {
        id: 'update-uma-legacy',
        kind: 'entity.update',
        precondition: { kind: 'revision', value: current.revision },
        target: { entityId: 'char-uma' },
        changes: { name: 'Uma Legacy' },
        evidenceIds: [],
        assessment: { confidence: 0.8, risk: 'low' },
      },
    ],
    evidence: [],
    diagnostics: { before: null, after: null },
  };
  const first = await actionById('story.changes.propose').invoke(changeSet, context);
  assert.equal(first.ok, true, first.ok ? undefined : first.error.message);
  if (!first.ok) return;
  const data = first.data as { changeSetId: string; proposalId: string; coreProposalId: string; replayed: boolean };
  assert.equal(data.changeSetId, sourceId);
  assert.equal(data.coreProposalId, data.proposalId);
  assert.match(data.coreProposalId, /^story-cs-[a-f0-9]{64}$/);
  assert.ok(data.coreProposalId.length <= 128);
  assert.equal(first.proposals?.[0]?.id, data.coreProposalId);
  stored = first.proposals?.[0];
  assert.ok(stored);
  const sourceEvidence = stored.evidence?.find(item => item.kind === 'source.narrative-change-set.v1');
  assert.ok(sourceEvidence);
  const details = sourceEvidence.details as {
    coreProposalId?: string;
    sourceChangeSet?: { id?: string };
    resultRevisions?: Record<string, string>;
  };
  assert.equal(details.coreProposalId, data.coreProposalId);
  assert.equal(details.sourceChangeSet?.id, sourceId);
  const originalRevision = details.resultRevisions?.['update-uma-legacy'];
  assert.equal(typeof originalRevision, 'string');

  const changedSnapshotFiles = fixtureFiles();
  changedSnapshotFiles.set(
    'bible/characters/char-uma/profile.yaml',
    yaml({
      id: 'char-uma',
      name: 'A newer remote name',
      type: 'character',
      aliases: ['U'],
      tags: ['lead'],
      notes: { lead: [{ type: 'paragraph', text: 'Keep the promise' }], sections: [] },
      relations: [],
    }),
  );
  const newerReader: SnapshotReader = {
    ...makeReader(changedSnapshotFiles, 'repo-work'),
    snapshot: { ...reader.snapshot, projectVersion: reader.snapshot.projectVersion + 1 },
  };
  const newerContext = makeActionContext(newerReader);
  newerContext.invoke = context.invoke;
  const replay = await actionById('story.changes.propose').invoke(changeSet, newerContext);
  assert.equal(replay.ok, true, replay.ok ? undefined : replay.error.message);
  if (replay.ok) {
    assert.equal((replay.data as { replayed: boolean }).replayed, true);
    assert.equal((replay.data as { changeSetId: string }).changeSetId, sourceId);
    assert.equal((replay.data as { coreProposalId: string }).coreProposalId, data.coreProposalId);
    assert.equal(
      (replay.data as { resultRevisions: Record<string, string> }).resultRevisions['update-uma-legacy'],
      originalRevision,
      'replay returns persisted source results even if current snapshot has advanced',
    );
  }
  const changed = await actionById('story.changes.propose').invoke({ ...changeSet, goal: 'A different goal' }, newerContext);
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.error.code, 'change_set_identity_conflict');
  assert.equal(proposals.length, 1);
});

test('temporal context respects explicit world days, competing facts, reader scope and hypothetical isolation', async () => {
  const scenePath = (id: string) => `plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`;
  const scene = (id: string, order: number, day: number | null, events: unknown[]) =>
    yaml({
      id,
      type: 'scene',
      chapter: 'ch-main-1',
      volume: 'vol-main',
      order: String(order).padStart(10, '0'),
      ...(day === null ? {} : { world_time: { earliest: day, latest: day } }),
      appears: ['char-uma'],
      state_events: events,
      manuscript: `manuscript/vol-main/ch-main-1/${id}.md`,
    });
  const fact = (sceneId: string, value: string, eventId: string, extra: Record<string, unknown> = {}) => ({
    sceneId,
    order: 99,
    kind: 'attribute',
    subject: 'char-uma',
    object: null,
    payload: { predicate: 'rank', value },
    eventId,
    status: 'confirmed',
    ...extra,
  });
  const files = fixtureFiles({
    [scenePath('sc-1')]: scene('sc-1', 1, 10, [
      fact('sc-1', 'Captain', 'rank-captain'),
      {
        sceneId: 'sc-1',
        kind: 'knowledge',
        subject: 'char-uma',
        object: 'loc-cafe',
        payload: { layer: 'reader-knowledge' },
        status: 'confirmed',
      },
    ]),
    [scenePath('sc-2')]: scene('sc-2', 2, 1, [
      fact('sc-2', 'Recruit', 'rank-recruit'),
      fact('sc-2', 'Secret', 'rank-draft', { source: 'llm-draft', status: 'proposed' }),
    ]),
    [scenePath('sc-3')]: scene('sc-3', 3, 10, [fact('sc-3', 'Major', 'rank-major')]),
    [scenePath('sc-4')]: scene('sc-4', 4, null, [fact('sc-4', 'Lieutenant', 'rank-lieutenant')]),
    'manuscript/vol-main/ch-main-1/sc-2.md': 'Uma reads an unrevealed secret.',
    'manuscript/vol-main/ch-main-1/sc-3.md': 'Uma later sees a secret.',
  });
  const reader = makeReader(files);
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(reader, { proposals });
  type Projection = {
    worldTime: { earliest: number; latest: number } | null;
    narrativeOrder: number;
    state: Array<{
      subject: string;
      predicate: string;
      status: string;
      facts: Array<{ value: string; sceneId: string; evidence: { path: string; revision: string } }>;
    }>;
    candidates: unknown[];
    beliefs: unknown[];
    disclosed: unknown[];
  };
  const flashback = await invoke<Projection>('story.world-state.temporal', { sceneId: 'sc-2' }, context);
  assert.deepEqual(flashback.snapshot, reader.snapshot);
  assert.equal(flashback.data.narrativeOrder, 2);
  assert.deepEqual(flashback.data.worldTime, { earliest: 1, latest: 1 });
  assert.equal(flashback.data.state.find(cell => cell.predicate === 'rank')?.facts[0]?.value, 'Recruit');
  assert.equal(flashback.data.candidates.length > 0, true);
  assert.equal(flashback.data.beliefs.length, 0);
  assert.equal(flashback.data.disclosed.length, 1, 'reader order differs from world time');
  assert.equal(flashback.data.state[0]?.facts[0]?.evidence.revision, revision(requiredValue(files.get(scenePath('sc-2')))));
  const conflict = await invoke<Projection>('story.world-state.temporal', { sceneId: 'sc-3' }, context);
  assert.equal(conflict.data.state.find(cell => cell.predicate === 'rank')?.status, 'conflict');
  const unknown = await invoke<Projection>('story.world-state.temporal', { sceneId: 'sc-4' }, context);
  assert.equal(unknown.data.worldTime, null);
  assert.equal(unknown.data.state.find(cell => cell.predicate === 'rank')?.status, 'unknown');
  const limited = await invoke<{ parts: unknown[] }>(
    'story.context.package',
    { sceneId: 'sc-2', scope: 'character', characterId: 'char-uma' },
    context,
  );
  assert.deepEqual(limited.data.parts, []);
  const readerContext = await invoke<{ parts: unknown[] }>('story.context.package', { sceneId: 'sc-2', scope: 'reader' }, context);
  assert.equal(readerContext.data.parts.length, 1);
  assert.doesNotMatch(JSON.stringify(readerContext.data), /Captain|Recruit|unrevealed secret/);
  const scenario = await invoke<{ baseline: Projection; alternatives: Array<{ projection: Projection }>; sourceFingerprint: string }>(
    'story.scenario.compare',
    {
      sceneId: 'sc-4',
      alternatives: ['General', 'Civilian'].map(label => ({
        label,
        events: [
          {
            kind: 'attribute',
            subject: 'char-uma',
            object: null,
            payload: { predicate: 'rank', value: label },
            ...(label === 'General' ? { eventId: 'rank-general', replacesEventId: 'rank-lieutenant' } : {}),
          },
        ],
      })),
    },
    context,
  );
  assert.match(JSON.stringify(scenario.data.alternatives[0]), /General/);
  assert.deepEqual(
    requiredValue(scenario.data.alternatives[0])
      .projection.state.find(cell => cell.predicate === 'rank')
      ?.facts.map(fact => fact.value),
    ['General'],
    'replacement hypothesis should remove the event it replaces',
  );
  assert.doesNotMatch(JSON.stringify(scenario.data.alternatives[0]), /Civilian/);
  assert.match(JSON.stringify(scenario.data.alternatives[1]), /Civilian/);
  assert.deepEqual(scenario.data.baseline, unknown.data);
  assert.deepEqual((await invoke<Projection>('story.world-state.temporal', { sceneId: 'sc-4' }, context)).data, unknown.data);
  const invalidReplacement = await actionById('story.scenario.compare').invoke(
    {
      sceneId: 'sc-4',
      alternatives: [
        {
          label: 'Invalid',
          events: [
            {
              kind: 'attribute',
              subject: 'char-uma',
              object: null,
              payload: { predicate: 'rank', value: 'Marshal' },
              replacesEventId: 'missing-event',
            },
          ],
        },
        { label: 'Other', events: [] },
      ],
    },
    context,
  );
  assert.equal(invalidReplacement.ok, false, 'replacement must identify a confirmed canonical event');
  const unconfirmedReplacement = await actionById('story.scenario.compare').invoke(
    {
      sceneId: 'sc-4',
      alternatives: [
        {
          label: 'Invalid',
          events: [
            {
              kind: 'attribute',
              subject: 'char-uma',
              object: null,
              payload: { predicate: 'rank', value: 'Marshal' },
              replacesEventId: 'rank-draft',
            },
          ],
        },
        { label: 'Other', events: [] },
      ],
    },
    context,
  );
  assert.equal(unconfirmedReplacement.ok, false, 'replacement cannot target an unconfirmed canonical event');
  const event = { kind: 'attribute', subject: 'char-uma', object: null, payload: { predicate: 'rank', value: 'Marshal' } };
  for (const events of [
    [{ ...event, eventId: 'rank-lieutenant', replacesEventId: 'rank-lieutenant' }],
    [{ ...event, eventId: 'rank-recruit' }],
    [{ ...event, eventId: 'new-event', replacesEventId: 'new-event' }],
    [
      { ...event, eventId: 'new-event' },
      { ...event, eventId: 'new-event' },
    ],
  ]) {
    const alternatives = [
      { label: 'Invalid', events },
      { label: 'Other', events: [] },
    ];
    const comparison = await actionById('story.scenario.compare').invoke({ sceneId: 'sc-4', alternatives }, context);
    assert.equal(comparison.ok, false, 'colliding event identities must be rejected during comparison');
    const save = await actionById('story.scenario.save').invoke(
      { sceneId: 'sc-4', alternatives, label: 'Invalid', sourceFingerprint: scenario.data.sourceFingerprint },
      context,
    );
    assert.equal(save.ok, false, 'colliding event identities must be rejected during save');
    files.set(
      'meta/scriptorium/modules/story/v1/scenarios.json',
      JSON.stringify([
        { id: 'invalid-saved', label: 'Invalid', sceneId: 'sc-4', alternatives, sourceFingerprint: scenario.data.sourceFingerprint },
      ]),
    );
    const adoption = await actionById('story.scenario.adopt').invoke(
      { id: 'invalid-saved', alternativeIndex: 0, sourceFingerprint: scenario.data.sourceFingerprint },
      context,
    );
    assert.equal(adoption.ok, false, 'previously saved invalid identities must be rejected during adoption');
    files.delete('meta/scriptorium/modules/story/v1/scenarios.json');
  }
  const syntheticCollision = await invoke(
    'story.scenario.compare',
    {
      sceneId: 'sc-4',
      alternatives: [
        {
          label: 'Two facts',
          events: [{ ...event }, { ...event, eventId: 'hypothesis-0-0', payload: { predicate: 'rank', value: 'Colonel' } }],
        },
        { label: 'Other', events: [] },
      ],
    },
    context,
  );
  assert.match(JSON.stringify(syntheticCollision.data), /"eventId":"hypothesis-0-0-next"/);
  assert.match(JSON.stringify(syntheticCollision.data), /"eventId":"hypothesis-0-0"/);
  assert.equal(proposals.length, 0, 'compare and invalid hypotheses do not write canonical state');
  const staleSave = await actionById('story.scenario.save').invoke(
    {
      sceneId: 'sc-4',
      label: 'Stale',
      alternatives: [
        { label: 'A', events: [] },
        { label: 'B', events: [] },
      ],
      sourceFingerprint: 'stale-fingerprint',
    },
    context,
  );
  assert.equal(staleSave.ok, false);
  if (!staleSave.ok) assert.equal(staleSave.error.code, 'stale_source');
  assert.equal(proposals.length, 0, 'stale scenarios do not create saved rows');
  const saved = await invoke<{ id: string }>(
    'story.scenario.save',
    {
      id: 'scenario-replacement',
      sceneId: 'sc-4',
      label: 'Replacement',
      alternatives: [
        {
          label: 'General',
          events: [
            {
              kind: 'attribute',
              subject: 'char-uma',
              object: null,
              payload: { predicate: 'rank', value: 'General' },
              eventId: 'rank-general',
              replacesEventId: 'rank-lieutenant',
            },
          ],
        },
        {
          label: 'Civilian',
          events: [{ kind: 'attribute', subject: 'char-uma', object: null, payload: { predicate: 'rank', value: 'Civilian' } }],
        },
      ],
      sourceFingerprint: scenario.data.sourceFingerprint,
    },
    context,
  );
  files.set(
    'meta/scriptorium/modules/story/v1/scenarios.json',
    requiredValue(requiredValue(requiredValue(requiredValue(proposals.at(-1)).operations[0]).writes[0]).content),
  );
  const staleAdoption = await actionById('story.scenario.adopt').invoke(
    {
      id: saved.data.id,
      alternativeIndex: 0,
      sourceFingerprint: 'stale-fingerprint',
    },
    context,
  );
  assert.equal(staleAdoption.ok, false);
  if (!staleAdoption.ok) assert.equal(staleAdoption.error.code, 'stale_source');
  const adopted = await invoke<{ proposals: Array<{ id: string; event: Record<string, unknown> }> }>(
    'story.scenario.adopt',
    {
      id: saved.data.id,
      alternativeIndex: 0,
      sourceFingerprint: scenario.data.sourceFingerprint,
    },
    context,
  );
  assert.equal(requiredValue(adopted.data.proposals[0]).event.replacesEventId, 'rank-lieutenant');
  assert.equal(requiredValue(adopted.data.proposals[0]).event.eventId, 'rank-general');
  assert.equal(requiredValue(adopted.data.proposals[0]).event.order, 4);
  assert.match(JSON.stringify(scenario.data.alternatives[0]), /"eventId":"rank-general"/);
  assert.equal(
    requiredValue(adopted.data.proposals[0]).event.status,
    'proposed',
    'adoption submits an author review proposal without confirming canonical state',
  );
  const adoptedRow = JSON.parse(
    requiredValue(
      requiredValue(
        requiredValue(
          requiredValue(requiredValue(proposals.at(-1)).operations[0]).writes.find(write => write.path === STATE_PROPOSALS_PATH),
        ).content,
      )
        .trim()
        .split('\n')
        .at(-1),
    ),
  ) as { event_json: string; status: string };
  const adoptedEvent = JSON.parse(adoptedRow.event_json) as Record<string, unknown>;
  assert.equal(adoptedEvent.replacesEventId, 'rank-lieutenant');
  assert.equal(adoptedEvent.order, 4);
  assert.equal(adoptedRow.status, 'proposed');
  files.set(
    STATE_PROPOSALS_PATH,
    requiredValue(
      requiredValue(requiredValue(requiredValue(proposals.at(-1)).operations[0]).writes.find(write => write.path === STATE_PROPOSALS_PATH))
        .content,
    ),
  );
  const duplicateAdoption = await actionById('story.scenario.adopt').invoke(
    {
      id: saved.data.id,
      alternativeIndex: 0,
      sourceFingerprint: scenario.data.sourceFingerprint,
    },
    context,
  );
  assert.equal(duplicateAdoption.ok, false, 'pending identity must not be adopted twice');
  const otherScene = requiredValue(files.get(scenePath('sc-2')));
  files.set(scenePath('sc-2'), scene('sc-2', 2, 1, [fact('sc-2', 'General', 'rank-general')]));
  const collidedApproval = await actionById('story.state-proposals.approve').invoke(
    { id: requiredValue(adopted.data.proposals[0]).id },
    context,
  );
  assert.equal(collidedApproval.ok, false, 'a canonical event added after adoption must prevent duplicate approval');
  files.set(scenePath('sc-2'), otherScene);
  const approved = await invoke('story.state-proposals.approve', { id: requiredValue(adopted.data.proposals[0]).id }, context);
  const approvalOperation = requiredValue(requiredValue(proposals.at(-1)).operations[0]);
  for (const write of approvalOperation.writes) files.set(write.path, requiredValue(write.content));
  const applied = await invoke<Projection>('story.world-state.temporal', { sceneId: 'sc-4' }, context);
  const semanticState = (projection: Projection) =>
    projection.state
      .map(cell => ({
        subject: cell.subject,
        predicate: cell.predicate,
        status: cell.status,
        facts: cell.facts.map(fact => [fact.sceneId, fact.value]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      }))
      .sort((a, b) => `${a.subject}:${a.predicate}`.localeCompare(`${b.subject}:${b.predicate}`));
  assert.ok(approved.ok);
  assert.deepEqual(
    semanticState(applied.data),
    semanticState(requiredValue(scenario.data.alternatives[0]).projection),
    'author-approved adoption must produce the same semantic temporal state as its comparison hypothesis',
  );
  assert.equal(
    (await actionById('story.context.package').invoke({ sceneId: 'sc-2', scope: 'character', characterId: 'missing' }, context)).ok,
    false,
  );
});

test('direct-root scenes receive Story positions and keep their saved author context', async () => {
  const scenePath = 'plot/volumes/root/chapters/root/scenes/root-scene.yaml';
  const manuscriptPath = 'manuscript/root/root-scene.md';
  const files = new Map([
    ['bible/characters/char-uma/profile.yaml', yaml({ id: 'char-uma', name: 'Uma', type: 'character' })],
    [scenePath, yaml({ id: 'root-scene', title: 'First root scene', type: 'scene', order: '0001', manuscript: manuscriptPath })],
    [manuscriptPath, 'Saved root scene body.\n'],
  ]);
  const reader = makeReader(files, 'repo-root-scenes');
  const context = makeActionContext(reader);

  const temporal = await invoke<{ narrativeOrder: number; worldTime: unknown; source: { path: string; revision: string | null } }>(
    'story.world-state.temporal',
    { sceneId: 'root-scene' },
    context,
  );
  assert.deepEqual(temporal.snapshot, reader.snapshot);
  assert.equal(temporal.data.narrativeOrder, 1);
  assert.equal(temporal.data.worldTime, null);
  assert.deepEqual(temporal.data.source, {
    sceneId: 'root-scene',
    path: scenePath,
    revision: revision(requiredValue(files.get(scenePath))),
  });

  const author = await invoke<{ parts: Array<{ kind: string; value: { path?: string; revision?: string; text?: string } }> }>(
    'story.context.package',
    { sceneId: 'root-scene', scope: 'author', budget: 200_000 },
    context,
  );
  const manuscript = author.data.parts.find(part => part.kind === 'manuscript');
  assert.deepEqual(manuscript?.value, {
    path: manuscriptPath,
    revision: revision(requiredValue(files.get(manuscriptPath))),
    text: 'Saved root scene body.\n',
  });
});

test('direct-root positions interleave with volume scenes without widening reader or character context', async () => {
  const rootScenePath = (id: string) => `plot/volumes/root/chapters/root/scenes/${id}.yaml`;
  const scene = (id: string, order: string, state_events: unknown[] = [], manuscript?: string) =>
    yaml({
      id,
      title: id,
      type: 'scene',
      order,
      state_events,
      ...(manuscript ? { manuscript } : {}),
    });
  const readerDisclosure = (sceneId: string, eventId: string, value: string) => ({
    sceneId,
    eventId,
    kind: 'knowledge',
    subject: 'char-uma',
    object: value,
    payload: { layer: 'reader-knowledge' },
    status: 'confirmed',
  });
  const characterBelief = (sceneId: string, eventId: string, subject: string) => ({
    sceneId,
    eventId,
    kind: 'attribute',
    subject,
    object: 'secret-id',
    payload: { layer: 'character-belief', predicate: 'knows' },
    status: 'confirmed',
  });
  const manuscriptPath = 'manuscript/root/target.md';
  const files = new Map([
    ['bible/characters/char-uma/profile.yaml', yaml({ id: 'char-uma', name: 'Uma', type: 'character' })],
    ['bible/characters/char-other/profile.yaml', yaml({ id: 'char-other', name: 'Other', type: 'character' })],
    [rootScenePath('root-first'), scene('root-first', '0001', [readerDisclosure('root-first', 'reader-root', 'root-secret')])],
    ['plot/volumes/vol-main/volume.yaml', yaml({ id: 'vol-main', title: 'Main', type: 'volume', order: '0002' })],
    [
      'plot/volumes/vol-main/chapters/ch-main/chapter.yaml',
      yaml({ id: 'ch-main', title: 'Chapter', type: 'chapter', volume: 'vol-main', order: '0001' }),
    ],
    [
      'plot/volumes/vol-main/chapters/ch-main/scenes/nested.yaml',
      yaml({
        id: 'nested-scene',
        title: 'Nested scene',
        type: 'scene',
        volume: 'vol-main',
        chapter: 'ch-main',
        order: '0001',
        state_events: [readerDisclosure('nested-scene', 'reader-nested', 'nested-secret')],
      }),
    ],
    [
      rootScenePath('root-target'),
      scene(
        'root-target',
        '0003',
        [characterBelief('root-target', 'belief-uma', 'char-uma'), characterBelief('root-target', 'belief-other', 'char-other')],
        manuscriptPath,
      ),
    ],
    [rootScenePath('root-later'), scene('root-later', '0004', [readerDisclosure('root-later', 'reader-later', 'future-secret')])],
    [manuscriptPath, 'Fixed mixed-hierarchy body.\n'],
  ]);
  const reader = makeReader(files, 'repo-mixed-root-scenes');
  const context = makeActionContext(reader);

  const temporal = await invoke<{
    narrativeOrder: number;
    worldTime: unknown;
    source: { revision: string | null };
    disclosed: Array<{ eventId?: string }>;
  }>('story.world-state.temporal', { sceneId: 'root-target' }, context);
  assert.equal(temporal.data.narrativeOrder, 3, 'root sibling order must interleave with volume/chapter scenes');
  assert.equal(temporal.data.worldTime, null);
  assert.deepEqual(
    temporal.data.disclosed.map(fact => fact.eventId),
    ['reader-root', 'reader-nested'],
  );
  assert.equal(temporal.data.source.revision, revision(requiredValue(files.get(rootScenePath('root-target')))));

  const readerView = await invoke<{ parts: Array<{ kind: string; value: { eventId?: string } }> }>(
    'story.context.package',
    { sceneId: 'root-target', scope: 'reader', budget: 200_000 },
    context,
  );
  assert.deepEqual(
    readerView.data.parts.map(part => [part.kind, part.value.eventId]),
    [
      ['reader-disclosure', 'reader-root'],
      ['reader-disclosure', 'reader-nested'],
    ],
  );
  assert.doesNotMatch(JSON.stringify(readerView.data), /future-secret|Fixed mixed-hierarchy body|secret-id/);

  const characterView = await invoke<{ parts: Array<{ kind: string; value: { eventId?: string } }> }>(
    'story.context.package',
    { sceneId: 'root-target', scope: 'character', characterId: 'char-uma', budget: 200_000 },
    context,
  );
  assert.deepEqual(
    characterView.data.parts.map(part => [part.kind, part.value.eventId]),
    [['character-belief', 'belief-uma']],
  );
  assert.doesNotMatch(JSON.stringify(characterView.data), /belief-other|reader-root|reader-nested|Fixed mixed-hierarchy body/);
});

test('world time metadata changes remain proposals and invalid ranges fail', async () => {
  const reader = makeReader(fixtureFiles());
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const context = makeActionContext(reader, { proposals });
  const bad = await actionById('story.scene.metadata.update').invoke(
    { sceneId: 'sc-1', patch: { world_time: { earliest: 3, latest: 1 } } },
    context,
  );
  assert.equal(bad.ok, false);
  assert.equal(proposals.length, 0);
  await invoke('story.scene.metadata.update', { sceneId: 'sc-1', patch: { world_time: { earliest: -3, latest: 0 } } }, context);
  assert.equal(proposals.length, 1);
  assert.equal((await invoke<{ worldTime: unknown }>('story.world-state.temporal', { sceneId: 'sc-1' }, context)).data.worldTime, null);
});

function knowledgeEntry(id: string, values: Partial<KnowledgeProjectionEntry> = {}): KnowledgeProjectionEntry {
  return {
    node: { id, name: 'Uma', type: 'character', status: 'confirmed', attributes: {}, deletedAt: null },
    aliases: [],
    relations: [],
    evidence: [],
    aliasLimitReached: false,
    relationLimitReached: false,
    evidenceLimitReached: false,
    ...values,
  };
}

function knowledgeEvidence(values: Partial<KnowledgeProjectionEvidence> = {}): KnowledgeProjectionEvidence {
  return {
    anchor: { id: 'evidence-1', documentId: 'doc', revisionId: 'revision-1', status: 'confirmed' },
    mention: { status: 'confirmed' },
    current: true,
    storySceneId: null,
    quote: null,
    assertions: [],
    assertionLimitReached: false,
    ...values,
  };
}

function withKnowledge(
  reader: SnapshotReader,
  entries: KnowledgeProjectionData['entries'],
  extras: Partial<KnowledgeProjectionData> = {},
): SnapshotReader {
  return {
    ...reader,
    knowledge: {
      source: { kind: 'knowledge-projection', snapshot: reader.snapshot, revision: '1'.repeat(64) },
      entries,
      documentMappings: [],
      nodeLimitReached: false,
      ...extras,
    },
  };
}

test('native Knowledge uses explicit ID, preserves scope, and refuses another project or snapshot', async () => {
  const node = (id: string, attributes: Record<string, unknown>, status = 'confirmed') => ({
    id,
    name: 'Uma',
    type: 'character',
    status,
    attributes,
    deletedAt: null,
  });
  const files = fixtureFiles({
    'bible/characters/char-other/profile.yaml': yaml({ id: 'char-other', name: 'Uma', type: 'character' }),
  });
  const reader = withKnowledge(makeReader(files), [
    knowledgeEntry('explicit', { node: node('explicit', { storyEntityId: 'char-uma' }) }),
    knowledgeEntry('same-name'),
    knowledgeEntry('candidate', { node: node('candidate', { storyEntityId: 'char-uma' }, 'proposed') }),
    knowledgeEntry('wrong-scene', { evidence: [knowledgeEvidence({ current: false })] }),
  ]);
  const context = makeActionContext(reader);
  const author = await invoke<{ parts: Array<{ kind: string; value: unknown }> }>(
    'story.context.package',
    { sceneId: 'sc-1', scope: 'author', budget: 200000 },
    context,
  );
  const knowledge = author.data.parts.filter(part => part.kind === 'native-knowledge');
  assert.equal(knowledge.length, 2);
  assert.match(JSON.stringify(knowledge), /"knowledgeId":"explicit"/u);
  assert.match(JSON.stringify(knowledge), /"knowledgeId":"candidate","name":"Uma","type":"character","status":"candidate"/u);
  assert.doesNotMatch(JSON.stringify(knowledge), /same-name|wrong-scene/u);
  for (const scope of ['reader', 'character']) {
    const result = await invoke<{ parts: Array<{ kind: string }> }>(
      'story.context.package',
      { sceneId: 'sc-1', scope, characterId: 'char-uma' },
      context,
    );
    assert.equal(
      result.data.parts.some(part => part.kind === 'native-knowledge'),
      false,
    );
  }
  for (const snapshot of [
    { ...reader.snapshot, projectId: 'another-project' },
    { ...reader.snapshot, projectVersion: reader.snapshot.projectVersion + 1 },
  ]) {
    const result = await actionById('story.knowledge.links').invoke({}, makeActionContext({ ...reader, snapshot }));
    assert.equal(result.ok, false);
  }
  const unavailable = await actionById('story.knowledge.links').invoke({}, makeActionContext(makeReader(files)));
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, 'snapshot_unavailable');
});

test('Story context is a snapshot-bound action with no Assistant/provider dependency', async () => {
  const reader = makeReader(fixtureFiles());
  const context = makeActionContext(reader);
  let delegated = 0;
  context.invoke = async () => {
    delegated++;
    return { ok: false, snapshot: reader.snapshot, error: { code: 'missing_action', message: 'not wired', retryable: false } };
  };
  const storyActions = createStoryActions(makeModuleContext());
  assert.ok(storyActions.some(candidate => candidate.id === 'story.context.package'));
  assert.equal(
    storyActions.some(candidate => candidate.id.startsWith('assistant.')),
    false,
  );

  const result = await invoke<{ sceneId: string; scope: string; parts: Array<{ kind: string }> }>(
    'story.context.package',
    { sceneId: 'sc-1', scope: 'reader' },
    context,
  );
  assert.deepEqual(result.snapshot, reader.snapshot);
  assert.equal(result.data.sceneId, 'sc-1');
  assert.equal(result.data.scope, 'reader');
  assert.equal(delegated, 0);
});

test('author context maps thread relations to the target scene and matches the overview snapshot', async () => {
  const scenePath = 'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-2.yaml';
  const threadPath = (id: string) => `plot/threads/${id}.yaml`;
  const files = fixtureFiles({
    [scenePath]: yaml({
      id: 'sc-2',
      title: 'Table',
      type: 'scene',
      volume: 'vol-main',
      chapter: 'ch-main-1',
      order: 2,
      threads: { plants: ['thread-legacy-plant', 'thread-duplicate'], advances: ['thread-legacy-advance'] },
      manuscript: 'manuscript/vol-main/ch-main-1/sc-2.md',
    }),
    'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-1.yaml': yaml({
      id: 'sc-1',
      title: 'Door',
      type: 'scene',
      volume: 'vol-main',
      chapter: 'ch-main-1',
      order: 1,
      threads: { plants: ['thread-other-scene'] },
      manuscript: 'manuscript/vol-main/ch-main-1/sc-1.md',
    }),
    [threadPath('thread-canonical-plant')]: yaml({ id: 'thread-canonical-plant', type: 'thread', planted: ['sc-2'] }),
    [threadPath('thread-canonical-payoff')]: yaml({ id: 'thread-canonical-payoff', type: 'thread', payoff: ['sc-2'] }),
    [threadPath('thread-duplicate')]: yaml({ id: 'thread-duplicate', type: 'thread', planted: ['sc-2'] }),
    [threadPath('thread-legacy-plant')]: yaml({ id: 'thread-legacy-plant', type: 'thread' }),
    [threadPath('thread-legacy-advance')]: yaml({ id: 'thread-legacy-advance', type: 'thread' }),
    [threadPath('thread-other-scene')]: yaml({ id: 'thread-other-scene', type: 'thread' }),
  });
  const context = makeActionContext(makeReader(files));
  const overview = await invoke<
    Array<{
      thread: { id: string };
      planted: Array<{ scene: { id: string } }>;
      advanced: Array<{ scene: { id: string } }>;
      payoff: Array<{ scene: { id: string } }>;
    }>
  >('story.threads.overview', {}, context);
  const author = await invoke<{
    parts: Array<{ kind: string; value: Array<{ threadId: string; relation: string; meaning: string; revision: string | null }> }>;
  }>('story.context.package', { sceneId: 'sc-2', scope: 'author', budget: 200_000 }, context);

  assert.deepEqual(overview.snapshot, author.snapshot);
  assert.deepEqual(author.snapshot, context.reader.snapshot);
  const part = author.data.parts.find(item => item.kind === 'threads');
  assert.ok(part);
  const contextRelations = part.value
    .map(({ threadId, meaning }) => [threadId, meaning])
    .sort(([a], [b]) => requiredValue(a).localeCompare(requiredValue(b)));
  const overviewRelations = overview.data
    .flatMap(({ thread, planted, advanced, payoff }) => [
      ...planted.filter(item => item.scene.id === 'sc-2').map(() => [thread.id, 'planted']),
      ...advanced.filter(item => item.scene.id === 'sc-2').map(() => [thread.id, 'advanced']),
      ...payoff.filter(item => item.scene.id === 'sc-2').map(() => [thread.id, 'payoff']),
    ])
    .sort(([a], [b]) => requiredValue(a).localeCompare(requiredValue(b)));
  assert.deepEqual(contextRelations, overviewRelations);
  assert.deepEqual(contextRelations, [
    ['thread-canonical-payoff', 'payoff'],
    ['thread-canonical-plant', 'planted'],
    ['thread-duplicate', 'planted'],
    ['thread-legacy-advance', 'advanced'],
    ['thread-legacy-plant', 'planted'],
  ]);

  const byThread = new Map(part.value.map(entry => [entry.threadId, entry]));
  assert.equal(byThread.get('thread-canonical-plant')?.revision, revision(requiredValue(files.get(threadPath('thread-canonical-plant')))));
  assert.equal(
    byThread.get('thread-canonical-payoff')?.revision,
    revision(requiredValue(files.get(threadPath('thread-canonical-payoff')))),
  );
  assert.equal(byThread.get('thread-legacy-plant')?.revision, revision(requiredValue(files.get(scenePath))));
  assert.equal(byThread.get('thread-legacy-advance')?.revision, revision(requiredValue(files.get(scenePath))));
  assert.equal(byThread.get('thread-duplicate')?.relation, 'planted', 'the canonical direction wins when the same relation is duplicated');
  assert.equal(byThread.has('thread-other-scene'), false, 'relations from another scene must not leak into this package');

  for (const scope of ['reader', 'character']) {
    const restricted = await invoke<{ parts: Array<{ kind: string }> }>(
      'story.context.package',
      {
        sceneId: 'sc-2',
        scope,
        characterId: 'char-uma',
        budget: 200_000,
      },
      context,
    );
    assert.equal(
      restricted.data.parts.some(item => item.kind === 'threads'),
      false,
    );
    assert.doesNotMatch(JSON.stringify(restricted.data), /thread-canonical|thread-legacy|thread-duplicate/);
  }
});

test('native Knowledge uses anchor identities for scene mapping and revision evidence', async () => {
  const entry = (id: string, documentId: string) =>
    knowledgeEntry(id, {
      evidence: [
        knowledgeEvidence({
          current: false,
          storySceneId: 'sc-1',
          anchor: { id: `evidence-${id}`, documentId, revisionId: 'revision-1', status: 'confirmed' },
        }),
      ],
    });
  const reader = withKnowledge(makeReader(fixtureFiles()), [entry('knowledge-1', 'doc-uuid-1'), entry('other-document', 'doc-uuid-2')], {
    documentMappings: [{ documentId: 'doc-uuid-1', storySceneId: 'sc-1', mapping: 'explicit' }],
  });
  type ContextPart = {
    kind: string;
    value: {
      knowledgeId: string;
      source: unknown;
      evidence: Array<{
        storySceneId: string;
        sourceDocumentId: string;
        sourceRevisionId: string;
        quote: string | null;
        status: string;
      }>;
    };
  };
  const result = await invoke<{ parts: ContextPart[] }>(
    'story.context.package',
    {
      sceneId: 'sc-1',
      scope: 'author',
      budget: 200000,
    },
    makeActionContext(reader),
  );
  const knowledge = result.data.parts.filter(part => part.kind === 'native-knowledge');
  assert.deepEqual(
    knowledge.map(part => part.value.knowledgeId),
    ['knowledge-1'],
  );
  assert.deepEqual(requiredValue(knowledge[0]).value.source, {
    kind: 'knowledge-projection',
    snapshot: reader.snapshot,
    revision: '1'.repeat(64),
  });
  const evidence = requiredValue(requiredValue(knowledge[0]).value.evidence[0]);
  assert.equal(evidence.storySceneId, 'sc-1');
  assert.equal(evidence.sourceDocumentId, 'doc-uuid-1');
  assert.equal(evidence.sourceRevisionId, 'revision-1');
  assert.equal(evidence.quote, null);
  assert.equal(evidence.status, 'stale');
});

test('pinned Knowledge projections retain stale status and candidate evidence', async () => {
  const reader = withKnowledge(makeReader(fixtureFiles()), [
    knowledgeEntry('legacy', {
      node: {
        id: 'legacy',
        name: 'Legacy',
        type: 'character',
        status: 'confirmed',
        attributes: { storyEntityId: 'char-uma' },
        deletedAt: null,
      },
      evidence: [knowledgeEvidence({ current: false }), knowledgeEvidence({ mention: { status: 'proposed' } })],
    }),
  ]);
  const result = await invoke<{ parts: Array<{ kind: string; value: { evidence: Array<{ status: string; quote: string | null }> } }> }>(
    'story.context.package',
    { sceneId: 'sc-1', scope: 'author', budget: 200000 },
    makeActionContext(reader),
  );
  const part = result.data.parts.find(item => item.kind === 'native-knowledge');
  assert.deepEqual(
    part?.value.evidence.map(item => [item.status, item.quote]),
    [
      ['stale', null],
      ['candidate', null],
    ],
  );
});

test('restricted context does not expose omission details or unacquired facts', async () => {
  const reader = withKnowledge(makeReader(fixtureFiles()), [
    knowledgeEntry('secret-node', {
      node: { id: 'secret-node', name: 'Secret Alias', type: 'lore', status: 'confirmed', attributes: {}, deletedAt: null },
    }),
  ]);
  const result = await invoke('story.context.package', { sceneId: 'sc-1', scope: 'reader', budget: 128 }, makeActionContext(reader));
  assert.doesNotMatch(JSON.stringify(result.data), /secret-node|Secret Alias/u);
});

test('reader context includes explicitly disclosed Knowledge without its aliases or evidence', async () => {
  const files = fixtureFiles({
    'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-1.yaml': yaml({
      id: 'sc-1',
      title: 'Door',
      type: 'scene',
      volume: 'vol-main',
      chapter: 'ch-main-1',
      order: 1,
      appears: ['char-uma'],
      state_events: [
        {
          sceneId: 'sc-1',
          kind: 'knowledge',
          subject: 'char-uma',
          object: 'native-id',
          payload: { layer: 'reader-knowledge' },
          status: 'confirmed',
        },
      ],
      manuscript: 'manuscript/vol-main/ch-main-1/sc-1.md',
    }),
  });
  const reader = withKnowledge(makeReader(files), [
    knowledgeEntry('native-id', {
      node: {
        id: 'native-id',
        name: 'Secret Name',
        type: 'lore',
        status: 'confirmed',
        attributes: { storyEntityId: 'char-uma' },
        deletedAt: null,
      },
      aliases: [{ nodeId: 'native-id', surface: 'Secret Alias', status: 'confirmed', scope: null }],
    }),
  ]);
  const result = await invoke('story.context.package', { sceneId: 'sc-1', scope: 'reader' }, makeActionContext(reader));
  assert.match(JSON.stringify(result.data), /native-id/u);
  assert.doesNotMatch(JSON.stringify(result.data), /Secret Name|Secret Alias|"type":"lore"/u);
});

test('author manuscript quotes truncate on Unicode boundaries within the UTF-8 byte budget', async () => {
  const original = '😀漢字'.repeat(500);
  const files = fixtureFiles({ 'manuscript/vol-main/ch-main-1/sc-1.md': original });
  const result = await invoke<{
    parts: Array<{ kind: string; value: { text: string; truncated?: boolean } }>;
    used: number;
    budget: number;
    truncations: Array<{ kind: string }>;
  }>('story.context.package', { sceneId: 'sc-1', scope: 'author', budget: 1024 }, makeActionContext(makeReader(files)));
  const manuscript = result.data.parts.find(part => part.kind === 'manuscript');
  assert.ok(manuscript, JSON.stringify(result.data));
  assert.equal(manuscript.value.truncated, true);
  assert.doesNotMatch(manuscript.value.text, /\p{Surrogate}/u);
  assert.ok(original.startsWith(manuscript.value.text), 'the result contains an original manuscript prefix');
  const byteLength = Buffer.byteLength(JSON.stringify(result.data.parts), 'utf8');
  const arrayPunctuation = result.data.parts.length + 1;
  assert.ok(byteLength - arrayPunctuation <= 1024, 'the returned parts actually fit into the requested UTF-8 budget');
  assert.deepEqual(
    result.data.truncations.map(item => item.kind),
    ['manuscript'],
  );
});

test('large manuscript truncation preserves structured world state under the same budget', async () => {
  const files = fixtureFiles({
    'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-1.yaml': yaml({
      id: 'sc-1',
      title: 'Door',
      type: 'scene',
      volume: 'vol-main',
      chapter: 'ch-main-1',
      order: 1,
      world_time: { earliest: 1, latest: 1 },
      state_events: [
        {
          sceneId: 'sc-1',
          kind: 'attribute',
          subject: 'char-uma',
          object: null,
          payload: { predicate: 'rank', value: 'Captain' },
          status: 'confirmed',
        },
      ],
      manuscript: 'manuscript/vol-main/ch-main-1/sc-1.md',
    }),
    'manuscript/vol-main/ch-main-1/sc-1.md': 'long manuscript '.repeat(1000),
  });
  const result = await invoke<{ parts: Array<{ kind: string; value: unknown }>; used: number; budget: number }>(
    'story.context.package',
    { sceneId: 'sc-1', scope: 'author', budget: 512 },
    makeActionContext(makeReader(files)),
  );
  assert.equal(
    result.data.parts.some(part => part.kind === 'objective' && JSON.stringify(part).includes('Captain')),
    true,
  );
  assert.equal(result.data.used <= result.data.budget, true);
});

test('author context reports native projection bounds without revealing them in restricted scopes', async () => {
  const reader = withKnowledge(
    makeReader(fixtureFiles()),
    [
      knowledgeEntry('bounded-node', {
        node: {
          id: 'bounded-node',
          name: 'Secret inventory',
          type: 'character',
          status: 'confirmed',
          attributes: { storyEntityId: 'char-uma' },
          deletedAt: null,
        },
        evidence: [knowledgeEvidence({ assertionLimitReached: true })],
        aliasLimitReached: true,
        relationLimitReached: true,
        evidenceLimitReached: true,
      }),
    ],
    { nodeLimitReached: true },
  );
  const context = makeActionContext(reader);
  const author = await invoke<{ knowledgeTruncated: boolean; omissions: Array<{ reason: string }> }>(
    'story.context.package',
    { sceneId: 'sc-1', scope: 'author', budget: 200000 },
    context,
  );
  assert.equal(author.data.knowledgeTruncated, true);
  for (const reason of [
    'alias-inventory-limit',
    'relation-inventory-limit',
    'assertion-inventory-limit',
    'mention-inventory-limit',
    'node-inventory-limit',
  ]) {
    assert.ok(
      author.data.omissions.some(item => item.reason === reason),
      reason,
    );
  }
  for (const scope of ['reader', 'character']) {
    const result = await invoke('story.context.package', { sceneId: 'sc-1', scope, characterId: 'char-uma' }, context);
    assert.doesNotMatch(JSON.stringify(result.data), /knowledgeTruncated|inventory-limit|Secret inventory|bounded-node/u);
  }
});

test('NarrativeChangeSet enforces canonical character path, relation target shape, and state event validation', async () => {
  const files = fixtureFiles({
    'plot/threads/thread-main.yaml': yaml({ id: 'thread-main', name: 'A promise', type: 'thread', relations: [] }),
  });
  const makeContext = () => {
    const reader = makeReader(files);
    const context = makeActionContext(reader);
    context.invoke = async actionId =>
      actionId === 'core.proposals.get'
        ? { ok: false, snapshot: reader.snapshot, error: { code: 'PROPOSAL_NOT_FOUND', message: 'missing', retryable: false } }
        : { ok: false, snapshot: reader.snapshot, error: { code: 'missing_action', message: 'not wired', retryable: false } };
    return context;
  };
  const context = makeContext();
  const entities = (await invoke<{ entities: Array<{ id: string; revision: string }> }>('story.entities.list', { detail: true }, context))
    .data.entities;
  const rev = (id: string) => requiredValue(entities.find(entity => entity.id === id)).revision;
  const opBase = { evidenceIds: [] as string[], assessment: { confidence: 0.9, risk: 'low' as const } };
  const propose = (id: string, operations: unknown[], ctx = context) =>
    actionById('story.changes.propose').invoke(
      {
        schemaVersion: 1,
        id,
        projectId: ctx.projectId,
        goal: 'Verify single-SoT Story domain rules',
        status: 'proposed',
        assessment: { confidence: 0.9, risk: 'low' },
        operations,
        evidence: [],
        diagnostics: { before: null, after: null },
      },
      ctx,
    );

  const valid = await propose('ncs-sot-canonical', [
    {
      ...opBase,
      id: 'create-char',
      kind: 'entity.create',
      precondition: { kind: 'absent' },
      target: { entityId: 'char-new', entityType: 'character' },
      values: { id: 'char-new', type: 'character', name: 'New Lead' },
    },
    {
      ...opBase,
      id: 'link-thread',
      kind: 'thread.link-scene',
      precondition: { kind: 'revision', value: rev('thread-main') },
      target: { threadId: 'thread-main', sceneId: 'sc-1' },
      relation: 'planted',
      note: 'Planted here',
    },
    {
      ...opBase,
      id: 'link-ref',
      kind: 'reference.link',
      precondition: { kind: 'revision', value: rev('char-uma') },
      target: { from: 'char-uma', to: 'loc-cafe', kind: 'related' },
      note: 'Frequent visitor',
    },
    {
      ...opBase,
      id: 'append-attr',
      kind: 'state.append-event',
      precondition: { kind: 'revision', value: rev('sc-1') },
      target: { sceneId: 'sc-1', eventId: 'evt-rank-1' },
      event: {
        sceneId: 'sc-1',
        order: 1,
        kind: 'attribute',
        subject: 'char-uma',
        object: null,
        payload: { predicate: 'rank', value: 'Captain' },
        source: 'manual',
        eventId: 'evt-rank-1',
        status: 'confirmed',
      },
    },
  ]);
  assert.equal(valid.ok, true, valid.ok ? undefined : `${valid.error.code}: ${valid.error.message}`);
  if (!valid.ok) return;
  const ops = requiredValue(requiredValue(valid.proposals)[0]).operations;
  assert.equal(requiredValue(requiredValue(ops[0]).writes[0]).path, 'bible/characters/char-new/profile.yaml');
  assert.deepEqual(YAML.parse(requiredValue(requiredValue(requiredValue(ops[1]).writes[0]).content)).relations, [
    { target: 'sc-1', kind: 'planted', note: 'Planted here' },
  ]);
  assert.deepEqual(YAML.parse(requiredValue(requiredValue(requiredValue(ops[2]).writes[0]).content)).relations, [
    { target: 'loc-cafe', kind: 'related', note: 'Frequent visitor' },
  ]);

  for (const op of ops) for (const write of op.writes) files.set(write.path, requiredValue(write.content));
  files.set('bible/characters/char-new/voice.yaml', yaml({ cadence: 'calm' }));
  const reloaded = await readStorySnapshot(makeReader(files));
  assert.deepEqual(reloaded.entities.get('char-new')?.raw.voice, { cadence: 'calm' });
  assert.ok(reloaded.links.some(link => link.from === 'thread-main' && link.to === 'sc-1' && link.kind === 'planted'));
  assert.ok(reloaded.links.some(link => link.from === 'char-uma' && link.to === 'loc-cafe' && link.kind === 'related'));

  const nextContext = makeContext();
  const threadRev = (await invoke<{ revision: string }>('story.entities.get', { id: 'thread-main' }, nextContext)).data.revision;
  const dupLink = await propose(
    'ncs-sot-dup-link',
    [
      {
        ...opBase,
        id: 'dup-thread-link',
        kind: 'thread.link-scene',
        precondition: { kind: 'revision', value: threadRev },
        target: { threadId: 'thread-main', sceneId: 'sc-1' },
        relation: 'planted',
      },
    ],
    nextContext,
  );
  assert.equal(dupLink.ok, false);
  if (!dupLink.ok) assert.equal(dupLink.error.code, 'operation_precondition_conflict');

  const sceneRev = (await invoke<{ revision: string }>('story.entities.get', { id: 'sc-1' }, nextContext)).data.revision;
  const badKnowledge = await propose(
    'ncs-sot-bad-knowledge',
    [
      {
        ...opBase,
        id: 'bad-knowledge',
        kind: 'state.append-event',
        precondition: { kind: 'revision', value: sceneRev },
        target: { sceneId: 'sc-1', eventId: 'evt-know-bad' },
        event: {
          sceneId: 'sc-1',
          order: 1,
          kind: 'knowledge',
          subject: 'loc-cafe',
          object: 'char-uma',
          payload: {},
          source: 'manual',
          eventId: 'evt-know-bad',
          status: 'confirmed',
        },
      },
    ],
    nextContext,
  );
  assert.equal(badKnowledge.ok, false);
  if (!badKnowledge.ok) assert.equal(badKnowledge.error.code, 'operation_precondition_conflict');

  const badAttr = await propose(
    'ncs-sot-bad-attr',
    [
      {
        ...opBase,
        id: 'bad-attr',
        kind: 'state.append-event',
        precondition: { kind: 'revision', value: sceneRev },
        target: { sceneId: 'sc-1', eventId: 'evt-attr-bad' },
        event: {
          sceneId: 'sc-1',
          order: 1,
          kind: 'attribute',
          subject: 'char-uma',
          object: 'loc-cafe',
          payload: { predicate: 'rank', value: 'Captain' },
          source: 'manual',
          eventId: 'evt-attr-bad',
          status: 'confirmed',
        },
      },
    ],
    nextContext,
  );
  assert.equal(badAttr.ok, false);
  if (!badAttr.ok) assert.equal(badAttr.error.code, 'invalid_input');

  const otherSceneRev = (await invoke<{ revision: string }>('story.entities.get', { id: 'sc-2' }, nextContext)).data.revision;
  const crossSceneDuplicate = await propose(
    'ncs-sot-cross-scene-event-id',
    [
      {
        ...opBase,
        id: 'cross-scene-duplicate',
        kind: 'state.append-event',
        precondition: { kind: 'revision', value: otherSceneRev },
        target: { sceneId: 'sc-2', eventId: 'evt-rank-1' },
        event: {
          sceneId: 'sc-2',
          order: 2,
          kind: 'attribute',
          subject: 'char-uma',
          object: null,
          payload: { predicate: 'rank', value: 'Major' },
          source: 'manual',
          eventId: 'evt-rank-1',
          status: 'confirmed',
        },
      },
    ],
    nextContext,
  );
  assert.equal(crossSceneDuplicate.ok, false);
  if (!crossSceneDuplicate.ok) assert.equal(crossSceneDuplicate.error.code, 'operation_precondition_conflict');

  const sameIdEvent = (sceneId: string, order: number) => ({
    sceneId,
    order,
    kind: 'attribute',
    subject: 'char-uma',
    object: null,
    payload: { predicate: 'rank', value: `rank-${sceneId}` },
    source: 'manual',
    eventId: 'evt-same-changeset',
    status: 'confirmed',
  });
  const sameChangeSetDuplicate = await propose(
    'ncs-sot-same-changeset-event-id',
    [
      {
        ...opBase,
        id: 'same-id-sc-1',
        kind: 'state.append-event',
        precondition: { kind: 'revision', value: sceneRev },
        target: { sceneId: 'sc-1', eventId: 'evt-same-changeset' },
        event: sameIdEvent('sc-1', 1),
      },
      {
        ...opBase,
        id: 'same-id-sc-2',
        kind: 'state.append-event',
        precondition: { kind: 'revision', value: otherSceneRev },
        target: { sceneId: 'sc-2', eventId: 'evt-same-changeset' },
        event: sameIdEvent('sc-2', 2),
      },
    ],
    nextContext,
  );
  assert.equal(sameChangeSetDuplicate.ok, false);
  if (!sameChangeSetDuplicate.ok) assert.equal(sameChangeSetDuplicate.error.code, 'operation_precondition_conflict');
});

test('entity updates through an action and a NarrativeChangeSet share the same domain rules', async () => {
  const reader = makeReader(fixtureFiles());
  const proposals: ChangeProposal[] = [];
  const context = makeActionContext(reader, { proposals });
  context.invoke = async () => ({
    ok: false,
    snapshot: reader.snapshot,
    error: { code: 'proposal_not_found', message: 'missing', retryable: false },
  });
  const uma = (await invoke<{ revision: string }>('story.entities.get', { id: 'char-uma' }, context)).data;
  const sc2 = (await invoke<{ revision: string }>('story.entities.get', { id: 'sc-2' }, context)).data;
  const proposeChange = (
    id: string,
    kind: 'entity.update' | 'scene.update',
    targetKey: string,
    targetId: string,
    revision: string,
    changes: object,
  ) =>
    actionById('story.changes.propose').invoke(
      {
        schemaVersion: 1,
        id,
        projectId: context.projectId,
        goal: 'Update',
        status: 'proposed',
        assessment: { confidence: 0.8, risk: 'low' },
        operations: [
          {
            id: `${id}-op`,
            kind,
            precondition: { kind: 'revision', value: revision },
            target: { [targetKey]: targetId },
            changes,
            evidenceIds: [],
            assessment: { confidence: 0.8, risk: 'low' },
          },
        ],
        evidence: [],
        diagnostics: { before: null, after: null },
      },
      context,
    );

  // A relation outside the canonical { target, kind } form is refused on every write boundary, never stored.
  const missing = [{ to: 'missing-id', kind: 'related' }];
  const viaAction = await actionById('story.entities.update').invoke(
    { id: 'char-uma', patch: { relations: missing }, baseRevision: uma.revision, operationId: 'rel-action' },
    context,
  );
  assert.equal(viaAction.ok, false);
  assert.equal((await proposeChange('rel-cs', 'entity.update', 'entityId', 'char-uma', uma.revision, { relations: missing })).ok, false);

  // Scene world_time is validated and labels are normalized by the same rule for both paths.
  const badTime = await proposeChange('time-cs', 'scene.update', 'sceneId', 'sc-2', sc2.revision, {
    world_time: { earliest: 3, latest: 1 },
  });
  assert.equal(badTime.ok, false);
  const labeled = await proposeChange('label-cs', 'entity.update', 'entityId', 'char-uma', uma.revision, { name: ' Uma\n=== \nKato ' });
  assert.equal(labeled.ok, true, labeled.ok ? undefined : labeled.error.message);
  const written = requiredValue(requiredValue(proposals[0]).operations[0]).writes[0]?.content ?? '';
  assert.equal(YAML.parse(written).name, 'Uma Kato');
});

test('scene insertion keeps the canonical sibling order when text keys pass nine entries', () => {
  const scene = (id: string, order: unknown) => ({ id, type: 'scene' as const, raw: { chapter: 'ch', order }, filePath: `${id}.yaml` });
  const existing = Array.from({ length: 9 }, (_, index) => scene(`sc-${index + 1}`, String(index + 1).padStart(10, '0')));
  const place = (position: number) => orderChapterScenesWithInsertion(existing, 'ch', 'new', position);
  const ids = existing.map(entity => entity.id);
  assert.deepEqual(place(1), ['new', ...ids]);
  assert.deepEqual(place(2), ['sc-1', 'new', ...ids.slice(1)]);
  assert.deepEqual(place(10), [...ids, 'new']);
  // Stored keys of mixed width order as text; the database order wins over them when it is known.
  const mixed = [scene('long', '0000000002'), scene('short', '00000001')];
  assert.deepEqual(orderChapterScenesWithInsertion(mixed, 'ch', 'new', 3), ['long', 'short', 'new']);
  const canonical = new Map([
    ['short', 0],
    ['long', 1],
  ]);
  assert.deepEqual(orderChapterScenesWithInsertion(mixed, 'ch', 'new', 3, canonical), ['short', 'long', 'new']);
});

test('state proposals carry the scene narrative position when order keys are text', async () => {
  const files = fixtureFiles();
  for (const [index, id] of ['sc-1', 'sc-2'].entries()) {
    const path = `plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`;
    files.set(path, yaml({ ...YAML.parse(requiredValue(files.get(path))), order: String(index + 1).padStart(10, '0') }));
  }
  const event = { kind: 'location', subject: 'char-uma', object: 'loc-cafe', payload: {} };
  const proposals: Array<{ id: string; operations: ChangeOperation[] }> = [];
  const created = await invoke<{ id: string; event: { order: number } }>(
    'story.state-proposals.create',
    { sceneId: 'sc-2', event },
    makeActionContext(makeReader(files), { proposals }),
  );
  assert.equal(created.data.event.order, 2);
  files.set(STATE_PROPOSALS_PATH, requiredValue(requiredValue(requiredValue(proposals[0]).operations[0]).writes[0]?.content));
  const updated = await invoke<{ event: { order: number } }>(
    'story.state-proposals.update',
    { id: created.data.id, event },
    makeActionContext(makeReader(files), { proposals: [] }),
  );
  assert.equal(updated.data.event.order, 2);
});

test('narrative review reports an unknown scene with the shared not-found code', async () => {
  const result = await actionById('story.narrative.review').invoke(
    { sceneId: 'sc-missing' },
    makeActionContext(makeReader(fixtureFiles())),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'not_found');
});

test('writing context gathers both neighbors, linked entities and rated vocabulary with reasons for what is absent', async () => {
  const scene = (id: string, order: number, extra: Record<string, unknown> = {}) => ({
    [`plot/volumes/vol-main/chapters/ch-main-1/scenes/${id}.yaml`]: yaml({
      id,
      title: id,
      type: 'scene',
      volume: 'vol-main',
      chapter: 'ch-main-1',
      order,
      manuscript: `manuscript/vol-main/ch-main-1/${id}.md`,
      ...extra,
    }),
  });
  const files = fixtureFiles({
    ...scene('sc-1', 1, { appears: ['char-uma'] }),
    ...scene('sc-2', 2, { appears: ['char-missing'] }),
    ...scene('sc-3', 3),
    'manuscript/vol-main/ch-main-1/sc-1.md': `${'前'.repeat(2000)}扉が閉じた。`,
    'manuscript/vol-main/ch-main-1/sc-2.md': '',
    'manuscript/vol-main/ch-main-1/sc-3.md': '翌朝。',
  });
  const reader = makeReader(files);
  const context = makeActionContext(reader);
  const entry = (id: string, expression: string, rating?: string) => ({ id, version: 1, createdAt: 'now', expression, rating });
  const canonicalId = 'e2f5fda3-f976-4cf7-ac09-8338421899c1';
  const read = async (actionId: string, input: unknown): Promise<ActionResult> => {
    if (actionId === 'core.document.resolve') {
      const { path } = input as { path: string };
      return { ok: true, snapshot: reader.snapshot, data: { documentId: path.endsWith('/sc-2.yaml') ? canonicalId : null } };
    }
    assert.equal(actionId, 'core.vocabulary.list');
    assert.deepEqual(input, { offset: 0, limit: 100, ratedOnly: true, preferredDocumentIds: [canonicalId] });
    return {
      ok: true,
      snapshot: reader.snapshot,
      data: { entries: [entry('v-1', '言葉を失う', 'avoid'), entry('v-2', '扉が閉じた', 'like'), entry('v-3', '無評価')], total: 3 },
    };
  };
  context.invoke = read;
  type Package = {
    purpose: string;
    parts: Array<{ kind: string; value: Record<string, unknown> }>;
    gaps: Array<{ code: string; entityId?: string }>;
    omissions: Array<{ kind: string; ref?: Record<string, string> }>;
    truncations: Array<{ kind: string; reason: string; ref?: Record<string, string> }>;
    used: number;
    budget: number;
  };
  const build = async (input: Record<string, unknown>) =>
    (await invoke<Package>('story.context.package', { sceneId: 'sc-2', scope: 'author', budget: 200_000, ...input }, context)).data;

  const continuation = await build({ purpose: 'continuation' });
  const byKind = (result: Package, kind: string) => result.parts.filter(part => part.kind === kind).map(part => part.value);
  const [previous] = byKind(continuation, 'previous-scene-tail');
  assert.equal(previous?.sceneId, 'sc-1');
  assert.equal(previous?.truncated, true);
  assert.match(String(previous?.text), /扉が閉じた。$/u);
  assert.equal(previous?.revision, revision(requiredValue(files.get('manuscript/vol-main/ch-main-1/sc-1.md'))));
  assert.equal(byKind(continuation, 'next-scene-head')[0]?.text, '翌朝。');
  assert.deepEqual(
    byKind(continuation, 'entity').map(value => value.entityId),
    ['char-uma'],
    'the entity on stage in the previous scene carries into a continuation',
  );
  assert.deepEqual(
    byKind(continuation, 'vocabulary').map(value => value.entryId),
    ['v-2', 'v-1'],
    'expressions used around the scene come first and unrated entries are left out',
  );
  assert.ok(continuation.gaps.some(gap => gap.code === 'target-manuscript-empty'));
  assert.ok(continuation.gaps.some(gap => gap.code === 'linked-entity-missing' && gap.entityId === 'char-missing'));

  const revisionPackage = await build({ purpose: 'revision' });
  assert.equal(byKind(revisionPackage, 'entity').length, 0, 'a revision stays with the links of its own scene');

  const restricted = await build({ purpose: 'continuation', scope: 'reader' });
  assert.deepEqual(restricted.gaps, []);
  assert.doesNotMatch(JSON.stringify(restricted), /扉|翌朝|言葉を失う|char-/u);

  const plain = await build({});
  assert.equal('gaps' in plain, false);
  assert.equal(byKind(plain, 'previous-scene-tail').length, 0);

  files.set('manuscript/vol-main/ch-main-1/sc-2.md', `冒頭。${'中'.repeat(3000)}末尾。`);
  files.set('manuscript/vol-main/ch-main-1/sc-3.md', '後'.repeat(4000));
  files.set(
    'plot/volumes/vol-main/chapters/ch-main-1/scenes/sc-2.yaml',
    yaml({
      id: 'sc-2',
      title: 'sc-2',
      type: 'scene',
      volume: 'vol-main',
      chapter: 'ch-main-1',
      order: 2,
      location: 'loc-inn',
      manuscript: 'manuscript/vol-main/ch-main-1/sc-2.md',
    }),
  );
  const locationPath = 'bible/locations/loc-inn.yaml';
  files.set(locationPath, yaml({ id: 'loc-inn', type: 'location', name: '宿', description: '扉のない宿', region: '北部' }));
  const profilePath = 'bible/characters/char-uma/profile.yaml';
  files.set(profilePath, yaml({ id: 'char-uma', type: 'character', name: 'Uma', voice: { first_person: [{ name: '僕' }] } }));
  const voicePath = 'bible/characters/char-uma/voice.yaml';
  files.set(voicePath, 'first_person: [{name: 私}]\n');
  const usual = await build({ purpose: 'continuation', budget: undefined });
  assert.equal(usual.budget, 12_000);
  assert.deepEqual(
    byKind(usual, 'entity').map(value => value.entityId),
    ['loc-inn', 'char-uma'],
    'long scenes still leave room for who and where at the default budget',
  );
  assert.deepEqual(byKind(usual, 'entity-notes'), [
    {
      entityId: 'loc-inn',
      path: locationPath,
      revision: revision(requiredValue(files.get(locationPath))),
      settings: { description: '扉のない宿', region: '北部' },
    },
  ]);
  assert.deepEqual(byKind(usual, 'declared-voice'), [
    {
      entityId: 'char-uma',
      path: profilePath,
      revision: revision(requiredValue(files.get(profilePath))),
      patterns: { firstPerson: ['僕'] },
    },
    {
      entityId: 'char-uma',
      path: voicePath,
      revision: revision(requiredValue(files.get(voicePath))),
      patterns: { firstPerson: ['私'] },
    },
  ]);
  assert.deepEqual((await invoke('story.entities.voice-patterns', { id: 'char-uma' }, context)).data, { firstPerson: ['私'] });
  assert.doesNotMatch(JSON.stringify(byKind(usual, 'entity')), /first_person/u);
  assert.equal(byKind(usual, 'vocabulary').length, 2);
  const usualKinds = usual.parts.map(part => part.kind);
  assert.ok(usualKinds.indexOf('threads') < usualKinds.indexOf('declared-voice'));
  assert.ok(usualKinds.indexOf('declared-voice') < usualKinds.indexOf('vocabulary'));

  const largeVoice = yaml({ first_person: [{ name: '話'.repeat(170) }] });
  files.set(voicePath, largeVoice);
  const constrained = await build({ purpose: 'continuation', budget: 2048 });
  assert.ok(constrained.parts.some(part => part.kind === 'threads'));
  assert.ok(constrained.omissions.some(item => item.kind === 'declared-voice' && item.ref?.path === voicePath));
  files.set(voicePath, 'first_person: [{name: 私}]\n');
  const tiny = await build({ purpose: 'revision', budget: 128 });
  assert.equal(
    tiny.used,
    tiny.parts.reduce((bytes, part) => bytes + Buffer.byteLength(JSON.stringify(part)), 0),
  );
  assert.ok(tiny.used <= 128);
  for (const [purpose, kept] of [
    ['continuation', /末尾。$/u],
    ['revision', /^冒頭。/u],
  ] as const) {
    const small = await build({ purpose, budget: 2048 });
    assert.match(String(byKind(small, 'manuscript')[0]?.text), kept);
    assert.ok(small.truncations.some(item => item.kind === 'manuscript'));
    assert.ok(small.omissions.length > 0 && small.omissions.every(item => item.ref));
    assert.ok(small.used <= small.budget);
  }

  assert.deepEqual(
    usual.truncations.filter(item => item.kind !== 'manuscript').map(item => [item.kind, item.reason, item.ref?.sceneId]),
    [
      ['previous-scene-tail', 'excerpt-limit', 'sc-1'],
      ['next-scene-head', 'excerpt-limit', 'sc-3'],
    ],
  );

  const targetPath = 'manuscript/vol-main/ch-main-1/sc-2.md';
  for (const [body, empty] of [
    ['本文だけ。', false],
    ['', true],
  ] as const) {
    files.set(targetPath, `---\ntitle: 前付け\n---\n${body}`);
    const projected = await build({ purpose: 'revision' });
    assert.equal(byKind(projected, 'manuscript')[0]?.text, body);
    assert.equal(byKind(projected, 'manuscript')[0]?.revision, revision(requiredValue(files.get(targetPath))));
    assert.equal(
      projected.gaps.some(gap => gap.code === 'target-manuscript-empty'),
      empty,
    );
    assert.equal(byKind(await build({}), 'manuscript')[0]?.text, files.get(targetPath), 'without a purpose the file stays as stored');
  }

  files.set(voicePath, 'first_person: [');
  const unreadableVoice = await build({ purpose: 'continuation' });
  assert.ok(unreadableVoice.gaps.some(gap => gap.code === 'declared-voice-unreadable'));
  assert.equal(
    byKind(unreadableVoice, 'entity').some(part => part.entityId === 'char-uma'),
    true,
  );

  context.invoke = async (id, input) =>
    id === 'core.document.resolve'
      ? read(id, input)
      : {
          ok: false,
          snapshot: reader.snapshot,
          error: { code: 'action_not_found', message: 'disabled', retryable: false },
        };
  const unavailable = await build({ purpose: 'revision' });
  assert.ok(unavailable.gaps.some(gap => gap.code === 'vocabulary-unavailable'));
  assert.equal(byKind(unavailable, 'vocabulary').length, 0);

  for (const code of ['snapshot_changed', 'action_effect_denied', 'action_cancelled']) {
    context.invoke = async (id, input) =>
      id === 'core.document.resolve'
        ? read(id, input)
        : {
            ok: false,
            snapshot: reader.snapshot,
            error: { code, message: 'read refused', retryable: false },
          };
    const failure = await actionById('story.context.package').invoke({ sceneId: 'sc-2', scope: 'author', purpose: 'revision' }, context);
    assert.equal(failure.ok, false);
    if (!failure.ok) assert.equal(failure.error.code, code);
  }
});
