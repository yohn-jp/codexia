import assert from 'node:assert/strict';
import test from 'node:test';
import { MODULE_SEARCH_QUERY_MAX_LENGTH } from '@codexia/contracts';
import { browserModule } from './browser.js';

type Listener = (event: Event) => void;

class TestElement {
  readonly tagName: string;
  readonly children: TestElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  textContent = '';
  value = '';
  type = '';
  checked = false;
  disabled = false;
  maxLength = 0;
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
    const callbacks = this.listeners.get(name) ?? [];
    this.listeners.set(
      name,
      callbacks.filter(callback => callback !== listener),
    );
  }
  dispatch(name: string, fields: Record<string, unknown> = {}): void {
    const event = { type: name, ...fields } as Event;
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

function find(root: TestElement, predicate: (node: TestElement) => boolean): TestElement {
  const node = walk(root).find(predicate);
  assert.ok(node, 'expected element');
  return node;
}

function walk(root: TestElement): TestElement[] {
  return [root, ...root.children.flatMap(walk)];
}

function findField(root: TestElement, label: string): TestElement {
  const field = find(
    root,
    node => node.tagName === 'label' && node.children.some(child => child.tagName === 'span' && child.textContent === label),
  );
  return find(field, node => node.tagName === 'input' || node.tagName === 'select');
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function actionResult(
  data: Record<string, unknown>,
  snapshot: Record<string, unknown> = { projectId: 'project-one', projectVersion: 12 },
): unknown {
  return { ok: true, snapshot, data };
}

async function mountSearchPanel(options: {
  invoke(actionId: string, input: unknown): Promise<unknown>;
  signal?: AbortSignal;
  readDocumentTitle?(path: string): string | null | undefined;
  navigateDocument?(path: string): Promise<void>;
  listDocuments?(): Array<{ id: string; label: string }>;
  resolveDocumentPath?(documentId: string): Promise<string | null>;
  propose?(): Promise<unknown>;
}): Promise<{
  root: TestElement;
  run: TestElement;
  query: TestElement;
  scope: TestElement;
  mode: TestElement;
  status: TestElement;
  results: TestElement;
  dispose(): void;
}> {
  const root = new TestElement('div');
  const context = {
    projectId: 'fixture-project',
    snapshot: {} as never,
    signal: options.signal ?? new AbortController().signal,
    invoke: options.invoke as never,
    propose: (options.propose ?? (async () => ({}))) as never,
    refresh: async () => undefined,
    readDocumentTitle: options.readDocumentTitle,
    navigateDocument: options.navigateDocument,
    listDocuments: options.listDocuments,
    resolveDocumentPath: options.resolveDocumentPath,
  };
  const dispose = await browserModule.mount('search.panel', root as never, context as never);
  const mode = findField(root, '検索方法');
  mode.value = 'fulltext';
  return {
    root,
    run: find(root, node => node.tagName === 'button' && node.textContent === '検索'),
    query: findField(root, '検索語'),
    scope: findField(root, '範囲'),
    mode,
    status: find(root, node => node.tagName === 'output'),
    results: find(root, node => node.tagName === 'ol'),
    dispose,
  };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

test('changing the query while a response is pending cannot display results for the old query', async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    const response = deferred<unknown>();
    const panel = await mountSearchPanel({ invoke: () => response.promise });

    panel.query.value = 'query A';
    panel.run.click();
    panel.query.value = 'query B';
    panel.query.dispatch('input');
    response.resolve(
      actionResult({ results: [{ title: 'Result from A', path: 'manuscript/a.md', kind: 'document' }], indexedDocuments: 1 }),
    );
    await settle();

    assert.equal(panel.results.children.length, 0, 'editing the search form should invalidate the pending result');
    assert.match(panel.status.textContent, /検索条件が変更/u);
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('repeated submissions keep the latest semantic-only response and report freshness without snapshot identifiers', async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const inputs: Array<{ actionId: string; input: Record<string, unknown> }> = [];
    let proposals = 0;
    const opened: string[] = [];
    const panel = await mountSearchPanel({
      readDocumentTitle: path => (path === 'documents/volume-one.md' ? '関連する場面' : undefined),
      navigateDocument: async path => {
        opened.push(path);
      },
      listDocuments: () => [{ id: 'volume-one', label: '第一巻（巻の本文のみ）' }],
      resolveDocumentPath: async id => `documents/${id}.md`,
      invoke: (actionId, input) => {
        inputs.push({ actionId, input: input as Record<string, unknown> });
        return inputs.length === 1 ? first.promise : second.promise;
      },
      propose: async () => {
        proposals += 1;
        return {};
      },
    });

    panel.query.value = 'query A';
    panel.query.dispatch('keydown', { key: 'Enter', isComposing: true });
    assert.equal(inputs.length, 0, 'conversion confirmation must not start a search');
    panel.run.click();
    panel.query.dispatch('keydown', { key: 'Enter' });
    assert.equal(inputs.length, 1, 'the pending conditions must not be submitted twice');
    panel.query.value = 'query B';
    panel.query.dispatch('input');
    panel.scope.value = 'volume-one';
    panel.scope.dispatch('change');
    panel.mode.value = 'exact';
    panel.mode.dispatch('change');
    const semantic = findField(panel.root, '意味の近さも使う');
    semantic.checked = true;
    semantic.dispatch('change');
    panel.run.click();
    await settle();
    assert.equal(inputs.length, 2, 'a new submission should run while the older response is pending');
    assert.deepEqual(
      inputs.map(({ actionId }) => actionId),
      ['search.query', 'search.query'],
    );
    assert.equal(inputs[1]?.input.query, 'query B');
    assert.equal(inputs[1]?.input.scope, 'documents/volume-one.md');
    assert.equal(inputs[1]?.input.mode, 'exact');
    assert.equal(inputs[1]?.input.useNlp, false);
    assert.equal(inputs[1]?.input.includeSemantic, true);

    second.resolve(
      actionResult({
        results: [],
        indexedDocuments: 15,
        semanticResults: [
          { sceneId: 'internal-scene-id', name: '古い題名', filePath: 'documents/volume-one.md', snippet: '意味の近い本文' },
        ],
        warnings: [],
        indexSnapshot: { projectId: 'project-one', projectVersion: 10 },
      }),
    );
    await settle();
    assert.equal(panel.results.children.length, 1, 'semantic-only results are visible');
    const semanticRow = panel.results.children[0];
    assert.ok(semanticRow);
    assert.equal(find(semanticRow, node => node.tagName === 'strong').textContent, '関連する場面');
    assert.equal(find(semanticRow, node => node.tagName === 'p').textContent, '意味の近い本文');
    assert.match(
      walk(semanticRow)
        .map(node => node.textContent)
        .join(' '),
      /意味検索/u,
    );
    assert.doesNotMatch(
      walk(semanticRow)
        .map(node => node.textContent)
        .join(' '),
      /internal-scene-id|documents\//u,
    );
    find(semanticRow, node => node.tagName === 'button').click();
    await settle();
    assert.deepEqual(opened, ['documents/volume-one.md']);
    assert.match(panel.status.textContent, /0 件/u);
    assert.match(panel.status.textContent, /query B/u);
    assert.match(panel.status.textContent, /完全一致/u);
    assert.match(panel.status.textContent, /第一巻（巻の本文のみ）/u);
    assert.doesNotMatch(panel.status.textContent, /documents\//u);
    assert.match(panel.status.textContent, /語句 0 件/u);
    assert.match(panel.status.textContent, /意味検索 1 件/u);
    assert.match(panel.status.textContent, /意味検索では候補が見つかりました/u);
    assert.match(panel.status.textContent, /最新の変更/u);
    assert.doesNotMatch(panel.status.textContent, /project-one|snapshot/iu);

    first.resolve(
      actionResult({ results: [{ title: 'Stale result from A', path: 'manuscript/a.md', kind: 'document' }], indexedDocuments: 1 }),
    );
    await settle();
    assert.deepEqual(panel.results.children, [semanticRow], 'an older response must not replace the latest semantic-only response');
    assert.match(panel.status.textContent, /query B/u);
    assert.match(panel.status.textContent, /0 件/u);
    assert.equal(proposals, 0, 'search must not create manuscript proposals');
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('aborting a contribution disables search and prevents further action calls', async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    const controller = new AbortController();
    let calls = 0;
    const panel = await mountSearchPanel({
      signal: controller.signal,
      invoke: async () => {
        calls += 1;
        return actionResult({ results: [] });
      },
    });

    controller.abort();
    assert.equal(panel.run.disabled, true);
    panel.run.click();
    assert.equal(calls, 0);
    panel.dispose();
    assert.equal(panel.root.children.length, 0);
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('a failed search can retry the same conditions and open a recovered result', async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    const opened: string[] = [];
    const submitted: unknown[] = [];
    const ids = [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
    ] as const;
    const reference = (id: string) => `documents/${id}.md`;
    const panel = await mountSearchPanel({
      invoke: async (_actionId, input) => {
        submitted.push(input);
        if (submitted.length === 1) throw new Error('Request failed (503)');
        if (submitted.length === 3)
          return actionResult({
            results: [{ title: '残る語句候補', path: reference(ids[0]), kind: 'document' }],
            semanticResults: [{ sceneId: 'unavailable', name: '表示してはいけない候補', filePath: 'documents/unknown.md' }],
            warnings: ['semantic_unavailable:semantic_index_missing_or_model_unavailable'],
          });
        return actionResult({
          results: [
            ...ids.map(id => ({ title: id, path: reference(id), kind: 'document' })),
            { title: '港の用語', path: reference(ids[0]), kind: 'term' },
            { title: ids[2], path: `manuscript/${ids[2]}.md`, kind: 'document' },
          ],
          semanticResults: [
            { sceneId: 'duplicate', name: '同じ候補', filePath: reference(ids[0]), snippet: '意味検索でも一致' },
            { sceneId: 'other', name: '意味だけの候補', filePath: 'documents/semantic-only.md', snippet: '異なる本文' },
          ],
        });
      },
      readDocumentTitle: path => {
        if (path === reference(ids[2])) return null;
        return ids.slice(0, 2).some(id => reference(id) === path) ? '同じ題名' : undefined;
      },
      navigateDocument: async path => {
        opened.push(path);
      },
    });
    assert.match(panel.status.textContent, /検索語を入力/u);
    panel.query.value = 'scene';
    findField(panel.root, '意味の近さも使う').checked = true;
    panel.run.click();
    assert.match(panel.status.textContent, /検索しています/u);
    await settle();
    assert.match(panel.status.textContent, /検索できませんでした/u);
    assert.equal(panel.run.textContent, '再試行');
    panel.run.click();
    await settle();
    assert.deepEqual(submitted, [submitted[0], submitted[0]]);
    assert.equal(panel.run.textContent, '検索');
    const rows = panel.results.children.map(row => walk(row));
    assert.deepEqual(
      rows.map(row => row.find(node => node.tagName === 'strong')?.textContent),
      ['同じ題名', '同じ題名', '題名を確認できない文書', '港の用語', ids[2], '意味だけの候補'],
    );
    for (const row of rows.slice(0, 4)) assert.doesNotMatch(row.map(node => node.textContent).join(' '), /documents\/|00000000-/u);
    assert.match(rows[0]?.map(node => node.textContent).join(' ') ?? '', /意味検索/u);
    assert.match(rows[5]?.map(node => node.textContent).join(' ') ?? '', /意味検索/u);
    const sameTitle = rows[1]?.find(node => node.tagName === 'button');
    const term = rows[3]?.find(node => node.tagName === 'button');
    assert.ok(sameTitle && term);
    sameTitle.click();
    term.click();
    await settle();
    assert.deepEqual(opened, [reference(ids[1]), reference(ids[0])]);

    panel.run.click();
    await settle();
    assert.equal(panel.results.children.length, 1, 'unavailable semantic results must not appear alongside the lexical fallback');
    assert.match(panel.status.textContent, /意味検索の結果は取得できませんでした/u);
    assert.doesNotMatch(panel.status.textContent, /意味検索 \d+ 件/u);
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('the scope offers the whole work and single documents, and follows the current choice', async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    let documents: Array<{ id: string; label: string }> = [];
    const scopes: unknown[] = [];
    let failResolution = false;
    const panel = await mountSearchPanel({
      listDocuments: () => documents,
      resolveDocumentPath: async id => {
        if (failResolution) throw new Error('Request failed (503)');
        return id === 'empty' ? null : `documents/${id}.md`;
      },
      invoke: async (_actionId, input) => {
        scopes.push((input as Record<string, unknown>).scope);
        return actionResult({ results: [], indexedDocuments: 2 });
      },
    });
    const search = async () => {
      panel.run.click();
      await settle();
      await settle();
    };
    const choose = (id: string) => {
      panel.scope.value = id;
      panel.scope.dispatch('change');
    };
    const labels = () => panel.scope.children.map(option => option.textContent);
    assert.deepEqual(labels(), ['作品全体']);
    documents = [
      { id: 'first', label: '港 同名の1件目' },
      { id: 'second', label: '港 同名の2件目' },
      { id: 'empty', label: '白紙' },
    ];
    panel.scope.dispatch('focus');
    assert.deepEqual(labels(), ['作品全体', '港 同名の1件目', '港 同名の2件目', '白紙']);

    panel.query.value = 'lantern';
    await search();
    choose('second');
    assert.match(panel.status.textContent, /検索条件が変更/u);
    await search();
    assert.match(panel.status.textContent, /港 同名の2件目/u);
    choose('first');
    await search();
    assert.deepEqual(scopes, ['', 'documents/second.md', 'documents/first.md']);

    choose('empty');
    await search();
    assert.equal(scopes.length, 3, 'a document without a body must not widen the search');
    assert.match(panel.status.textContent, /本文がありません/u);
    choose('first');

    failResolution = true;
    await search();
    assert.equal(scopes.length, 3, 'an unresolved document must not fall back to another scope');
    assert.match(panel.status.textContent, /検索できませんでした/u);

    documents = documents.slice(1);
    panel.scope.dispatch('focus');
    assert.equal(panel.scope.value, '');
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('the query limit counts code points, so supplementary characters are not cut at half the limit', async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new TestDocument() });
  try {
    const queries: string[] = [];
    const panel = await mountSearchPanel({
      invoke: async (_actionId, input) => {
        queries.push((input as { query: string }).query);
        return actionResult({ results: [] });
      },
    });

    const longestQuery = '𠮷'.repeat(MODULE_SEARCH_QUERY_MAX_LENGTH);
    panel.query.value = `${longestQuery}𠮷`;
    panel.run.click();
    await settle();
    assert.ok(panel.status.textContent.includes(`${MODULE_SEARCH_QUERY_MAX_LENGTH}文字以内`));
    assert.equal(queries.length, 0);
    panel.query.value = longestQuery;
    panel.run.click();
    await settle();
    assert.deepEqual(queries, [longestQuery]);
    panel.dispose();
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
