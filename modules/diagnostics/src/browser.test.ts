import assert from 'node:assert/strict';
import test from 'node:test';
import { browserModule } from './browser.js';

type Listener = (event: Event) => void;

class TestElement {
  readonly tagName: string;
  readonly children: TestElement[] = [];
  readonly listeners = new Map<string, Listener[]>();
  readonly attributes = new Map<string, string>();
  textContent = '';
  value = '';
  type = '';
  disabled = false;
  rows = 0;
  placeholder = '';

  constructor(tagName: string) {
    this.tagName = tagName;
  }
  append(...nodes: TestElement[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: TestElement[]): void {
    this.children.splice(0, this.children.length, ...nodes);
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  addEventListener(name: string, listener: EventListenerOrEventListenerObject | null): void {
    if (!listener) return;
    const callbacks = this.listeners.get(name) ?? [];
    callbacks.push(typeof listener === 'function' ? (listener as Listener) : event => listener.handleEvent(event));
    this.listeners.set(name, callbacks);
  }
  removeEventListener(name: string, listener: EventListenerOrEventListenerObject | null): void {
    this.listeners.set(
      name,
      (this.listeners.get(name) ?? []).filter(callback => callback !== listener),
    );
  }
  dispatch(name: string): void {
    const event = { type: name } as Event;
    for (const callback of this.listeners.get(name) ?? []) callback(event);
  }
  click(): void {
    if (!this.disabled) this.dispatch('click');
  }
}

class TestDocument {
  createElement(tagName: string): TestElement {
    return new TestElement(tagName);
  }
}

const snapshot = { projectId: 'fixture-work', projectVersion: 7 };

function walk(root: TestElement): TestElement[] {
  return [root, ...root.children.flatMap(walk)];
}

function find(root: TestElement, predicate: (node: TestElement) => boolean): TestElement {
  const match = walk(root).find(predicate);
  assert.ok(match, 'expected element');
  return match;
}

function writingSection(root: TestElement): TestElement {
  return find(root, node => node.tagName === 'section' && node.children.some(child => child.textContent === '作品構成の文字数'));
}

function ok(data: Record<string, unknown>, actionSnapshot = snapshot): unknown {
  return { ok: true, snapshot: actionSnapshot, data };
}

function stats(totalCharCount: number, totalPages400: number, volumes: unknown[]): Record<string, unknown> {
  return { totalCharCount, totalPages400, volumes, sceneById: {} };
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
}): Promise<{ root: TestElement; dispose: () => void }> {
  const root = new TestElement('div');
  const context = {
    projectId: snapshot.projectId,
    snapshot,
    signal: options.signal ?? new AbortController().signal,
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
        return actionId === 'core.writing-stats' ? ok(stats(1200, 3, volumeStats)) : ok(tree);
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
    assert.match(rendered, /1,200文字 · 400字換算3頁/u);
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

test('distinguishes a failed read from an empty work and keeps article diagnostics usable', async () => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    let statsReads = 0;
    const panel = await mount({
      invoke: async actionId => {
        if (actionId === 'core.writing-stats') {
          statsReads += 1;
          return statsReads === 1
            ? { ok: false, snapshot, error: { code: 'READ_FAILED', message: '読取に失敗しました。' } }
            : ok(stats(0, 0, []));
        }
        if (actionId === 'core.tree') return ok({ ...tree, tree: { title: '空の作品', volumes: [] } });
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
