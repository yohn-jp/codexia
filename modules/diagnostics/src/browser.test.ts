import assert from 'node:assert/strict';
import test from 'node:test';
import { find, TestDocument, TestElement, walk } from '../../../tests/helpers/browser-test-dom.js';
import { browserModule } from './browser.js';

const snapshot = { projectId: 'fixture-work', projectVersion: 7 };

function writingSection(root: TestElement): TestElement {
  return find(root, node => node.tagName === 'section' && node.children.some(child => child.textContent === '作品構成の文字数'));
}

function ok(data: Record<string, unknown>, actionSnapshot = snapshot): unknown {
  return { ok: true, snapshot: actionSnapshot, data };
}

function stats(
  totalCharCount: number,
  totalPages400: number,
  volumes: unknown[],
  sceneById: Record<string, unknown> = {},
): Record<string, unknown> {
  return { totalCharCount, totalPages400, volumes, sceneById };
}

const tree = {
  snapshot,
  tree: {
    title: '試作作品',
    volumes: [
      {
        id: 'v1',
        title: '第一巻',
        chapters: [
          {
            id: 'c1',
            title: '第一章',
            scenes: [
              { id: 's1', title: '朝の場面' },
              { id: 's2', title: '夜の場面' },
            ],
          },
          { id: 'c2', title: '第二章', scenes: [{ id: 's3', title: '駅の場面' }] },
        ],
      },
      { id: 'v2', title: '第二巻', chapters: [{ id: 'c3', title: '第三章', scenes: [{ id: 's4', title: '帰還' }] }] },
    ],
  },
};

const volumeStats = [
  {
    volumeId: 'v1',
    charCount: 801,
    pages400: 3,
    chapters: [
      {
        chapterId: 'c1',
        charCount: 800,
        pages400: 2,
        scenes: [
          { sceneId: 's1', charCount: 400, pages400: 1 },
          { sceneId: 's2', charCount: 400, pages400: 1 },
        ],
      },
      { chapterId: 'c2', charCount: 1, pages400: 1, scenes: [{ sceneId: 's3', charCount: 1, pages400: 1 }] },
    ],
  },
  {
    volumeId: 'v2',
    charCount: 399,
    pages400: 1,
    chapters: [{ chapterId: 'c3', charCount: 399, pages400: 1, scenes: [{ sceneId: 's4', charCount: 399, pages400: 1 }] }],
  },
];

async function mount(options: {
  invoke(actionId: string, input: unknown): Promise<unknown>;
  signal?: AbortSignal;
  snapshot?: () => typeof snapshot;
}): Promise<{ root: TestElement; dispose: () => void }> {
  const root = new TestElement('div');
  const context = {
    projectId: snapshot.projectId,
    get snapshot() {
      return options.snapshot?.() ?? snapshot;
    },
    signal: options.signal ?? new AbortController().signal,
    readManuscript: () => ({ sceneId: 's1', documentPath: 'documents/s1.md', text: '本文', selection: null }),
    invoke: options.invoke as never,
    propose: async () => ({}) as never,
    refresh: async () => undefined,
  };
  const dispose = await browserModule.mount('diagnostics.analysis', root as never, context as never);
  return { root, dispose };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');

test('shows existing multi-volume, chapter, and scene counts with Snapshot tree titles', async () => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    const calls: string[] = [];
    const panel = await mount({
      invoke: async actionId => {
        calls.push(actionId);
        return actionId === 'core.writing-stats'
          ? ok(stats(1250, 4, volumeStats, { rootScene: { sceneId: 'rootScene', charCount: 50, pages400: 1 } }))
          : ok(tree);
      },
    });
    const section = writingSection(panel.root);
    const read = find(section, node => node.tagName === 'button');
    const status = find(section, node => node.tagName === 'output');
    assert.match(status.textContent, /未取得/u);
    read.click();
    await settle();
    const rendered = walk(section)
      .map(node => node.textContent)
      .join('\n');
    assert.deepEqual(calls, ['core.writing-stats', 'core.tree']);
    assert.match(rendered, /試作作品/u);
    assert.match(rendered, /第一巻 · 801文字 · 400字換算3頁/u);
    assert.match(rendered, /第一章 · 800文字 · 400字換算2頁/u);
    assert.match(rendered, /朝の場面 · 400文字 · 400字換算1頁/u);
    assert.match(rendered, /第二巻 · 399文字 · 400字換算1頁/u);
    assert.match(rendered, /1,250文字 · 400字換算4頁/u);
    assert.match(rendered, /作品直下のシーンは総計に含まれますが、巻・章内訳には含まれません/u);
    assert.equal(status.textContent, '集計を表示しています。');
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('clears prior values on reread and ignores an older response', async () => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    const pending: Array<(value: unknown) => void> = [];
    const panel = await mount({
      invoke: _actionId => new Promise(resolve => pending.push(value => resolve(value))),
    });
    const section = writingSection(panel.root);
    const read = find(section, node => node.tagName === 'button');
    read.click();
    read.click();
    assert.equal(
      walk(section).some(node => node.textContent.includes('第一巻')),
      false,
    );
    pending[2](ok(stats(1, 1, [{ volumeId: 'v1', charCount: 1, pages400: 1, chapters: [] }])));
    pending[3](ok(tree));
    await settle();
    pending[0](ok(stats(800, 2, volumeStats)));
    pending[1](ok(tree));
    await settle();
    const rendered = walk(section)
      .map(node => node.textContent)
      .join('\n');
    assert.match(rendered, /第一巻 · 1文字/u);
    assert.doesNotMatch(rendered, /801文字/u);
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('distinguishes failed, zero-character structured, and empty reads while keeping article diagnostics usable', async () => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    let statsReads = 0;
    const zeroVolumeStats = [
      {
        volumeId: 'v1',
        charCount: 0,
        pages400: 0,
        chapters: [{ chapterId: 'c1', charCount: 0, pages400: 0, scenes: [{ sceneId: 's1', charCount: 0, pages400: 0 }] }],
      },
    ];
    const panel = await mount({
      invoke: async actionId => {
        if (actionId === 'core.writing-stats') {
          statsReads += 1;
          if (statsReads === 1) return { ok: false, snapshot, error: { code: 'READ_FAILED', message: '読取に失敗しました。' } };
          return ok(stats(0, 0, statsReads === 2 ? zeroVolumeStats : []));
        }
        if (actionId === 'core.tree') return ok(statsReads === 2 ? tree : { ...tree, tree: { title: '空の作品', volumes: [] } });
        if (actionId === 'core.documents') {
          const selected = statsReads === 4 ? { ...snapshot, projectVersion: 8 } : snapshot;
          return ok(
            { snapshot: selected, documents: statsReads <= 4 ? [{ kind: 'chapter', parentId: null }] : [{ kind: 'note' }] },
            selected,
          );
        }
        return ok({
          analysis: { charCount: 2, sentenceCount: 1, frequentNouns: [], sentimentArc: { mean: 0 } },
          proseBalance: { dialogueRatio: 0 },
          issues: [],
        });
      },
    });
    const section = writingSection(panel.root);
    const read = find(section, node => node.tagName === 'button');
    const status = find(section, node => node.tagName === 'output');
    read.click();
    await settle();
    assert.match(status.textContent, /読取に失敗しました/u);
    assert.doesNotMatch(status.textContent, /空作品/u);
    read.click();
    await settle();
    assert.equal(status.textContent, '集計を表示しています。');
    assert.match(
      walk(section)
        .map(node => node.textContent)
        .join('\n'),
      /作品「試作作品」 · 0文字 · 400字換算0頁/u,
    );
    assert.doesNotMatch(status.textContent, /空作品/u);
    read.click();
    await settle();
    await settle();
    assert.equal(status.textContent, '集計を表示しています。');
    read.click();
    await settle();
    await settle();
    assert.match(status.textContent, /作品またはSnapshotが切り替わりました/u);
    read.click();
    await settle();
    await settle();
    assert.match(status.textContent, /空作品/u);
    assert.match(
      walk(section)
        .map(node => node.textContent)
        .join('\n'),
      /0文字 · 400字換算0頁/u,
    );
    find(panel.root, node => node.tagName === 'button' && node.textContent === '文章を診断').click();
    await settle();
    assert.match(
      walk(panel.root)
        .map(node => node.textContent)
        .join('\n'),
      /指摘はありませんでした/u,
    );
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('binds each reread label and both responses to the Snapshot current at its start', async () => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    let currentSnapshot = snapshot;
    const panel = await mount({
      snapshot: () => currentSnapshot,
      invoke: async actionId => {
        const responseSnapshot = { ...currentSnapshot };
        return actionId === 'core.writing-stats'
          ? ok(stats(1250, 4, volumeStats), responseSnapshot)
          : ok({ ...tree, snapshot: responseSnapshot }, responseSnapshot);
      },
    });
    const section = writingSection(panel.root);
    const read = find(section, node => node.tagName === 'button');

    read.click();
    await settle();
    currentSnapshot = { ...snapshot, projectVersion: 8 };
    read.click();
    await settle();

    assert.match(
      walk(section)
        .map(node => node.textContent)
        .join('\n'),
      /1,250文字 · 400字換算4頁/u,
    );
    assert.equal(find(section, node => node.tagName === 'output').textContent, '集計を表示しています。');
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('rejects both responses when the Snapshot changes after a read has started', async () => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    let currentSnapshot = snapshot;
    let calls = 0;
    const panel = await mount({
      snapshot: () => currentSnapshot,
      invoke: async actionId => {
        calls += 1;
        currentSnapshot = { ...snapshot, projectVersion: 8 };
        const responseSnapshot = { ...currentSnapshot };
        return actionId === 'core.writing-stats'
          ? ok(stats(1250, 4, volumeStats), responseSnapshot)
          : ok({ ...tree, snapshot: responseSnapshot }, responseSnapshot);
      },
    });
    const section = writingSection(panel.root);
    const read = find(section, node => node.tagName === 'button');
    const status = find(section, node => node.tagName === 'output');

    read.click();
    await settle();

    assert.equal(calls, 2);
    assert.match(status.textContent, /作品またはSnapshotが切り替わりました/u);
    assert.equal(
      walk(section).some(node => node.textContent.includes('1,250文字')),
      false,
    );
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('rejects a tree payload whose Snapshot differs from its action response', async () => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    const panel = await mount({
      invoke: async actionId =>
        actionId === 'core.writing-stats' ? ok(stats(1250, 4, volumeStats)) : ok({ ...tree, snapshot: { ...snapshot, projectVersion: 8 } }),
    });
    const section = writingSection(panel.root);
    const read = find(section, node => node.tagName === 'button');
    const status = find(section, node => node.tagName === 'output');

    read.click();
    await settle();

    assert.match(status.textContent, /作品またはSnapshotが切り替わりました/u);
    assert.equal(
      walk(section).some(node => node.textContent.includes('1,250文字')),
      false,
    );
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('a project-context abort discards an in-flight result', async () => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    const controller = new AbortController();
    let resolveStats: ((value: unknown) => void) | undefined;
    const panel = await mount({
      signal: controller.signal,
      invoke: actionId =>
        actionId === 'core.writing-stats'
          ? new Promise(resolve => {
              resolveStats = resolve;
            })
          : Promise.resolve(ok(tree)),
    });
    find(writingSection(panel.root), node => node.tagName === 'button').click();
    controller.abort();
    resolveStats?.(ok(stats(1200, 3, volumeStats)));
    await settle();
    assert.equal(panel.root.children.length, 0);
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('diagnoses the selected manuscript range and shows a finding at its position in the whole manuscript', async () => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    const inputs: unknown[] = [];
    const revealed: unknown[] = [];
    const root = new TestElement('div');
    await browserModule.mount(
      'diagnostics.analysis',
      root as never,
      {
        projectId: snapshot.projectId,
        snapshot,
        signal: new AbortController().signal,
        readManuscript: () => ({ sceneId: 's1', documentPath: 'documents/s1.md', text: '朝だ。夜だ。', selection: { start: 3, end: 6 } }),
        revealManuscript: (range: unknown) => revealed.push(range) > 0,
        invoke: async (_actionId: string, input: unknown) => {
          inputs.push(input);
          return ok({
            analysis: { charCount: 3, sentenceCount: 1, frequentNouns: [], sentimentArc: { mean: 0 } },
            proseBalance: { dialogueRatio: 0 },
            issues: [{ kind: 'rhythm', severity: 'info', message: '指摘', range: { start: 0, end: 1 } }],
          });
        },
      } as never,
    );
    find(root, node => node.tagName === 'input' && node.value === 'selection').dispatch('change');
    find(root, node => node.tagName === 'button' && node.textContent === '文章を診断').click();
    await settle();
    find(root, node => node.tagName === 'button' && node.textContent === '本文で表示：夜').click();
    assert.deepEqual(inputs, [{ text: '夜だ。', sceneId: 's1' }]);
    assert.deepEqual(revealed, [{ documentPath: 'documents/s1.md', text: '朝だ。夜だ。', start: 3, end: 4 }]);
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
