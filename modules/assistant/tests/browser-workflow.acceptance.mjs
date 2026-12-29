import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const workspaceRoot = resolve(packageRoot, '../..');
const { createServer } = await import(pathToFileURL(resolve(workspaceRoot, 'app/node_modules/vite/dist/node/index.js')).href);
const projectId = 'assistant-browser-fixture';
const snapshot = { projectId, projectVersion: 1 };
const calls = [];
const unexpected = [];
let characterLoads = 0;
const malicious = '<img data-injected onerror=alert(1)>';
const actionData = {
  'assistant.rewrite': {
    text: '夜の駅で彼を見つけた。',
    sentenceIndex: 1,
    suggestions: [
      { text: '暗い駅で彼を見つけた。', strategy: 'concise', rationale: '短くする', source: 'source-heuristic' },
      { text: malicious, strategy: 'contextual', rationale: '安全な表示', source: 'source-heuristic' },
    ],
    provider: 'local',
  },
  'assistant.rewrite.propose': { proposal: { id: 'local-rewrite-proposal' } },
  'assistant.aspect.review': { findings: [{ aspect: 'tempo', finding: '間を少し短くできます。' }] },
  'assistant.aspect.review.preview': { prompt: '章レビューのローカルプロンプト' },
  'assistant.context.preview': { parts: [{ kind: 'manuscript', value: '実際の原稿' }] },
  'assistant.context.prompt.preview': { system: '根拠に基づきます。', prompt: 'ローカルの文脈' },
};

const server = await createServer({
  configFile: false,
  root: packageRoot,
  logLevel: 'error',
  server: { host: '127.0.0.1', port: 0, hmr: false },
});
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CODEXIA_E2E_CHROMIUM ? { executablePath: process.env.CODEXIA_E2E_CHROMIUM } : {}),
  });
  await server.listen();
  const address = server.httpServer.address();
  assert.ok(address && typeof address !== 'string');
  const viteOrigin = `http://127.0.0.1:${address.port}`;
  const origin = `https://127.0.0.1:${address.port}`;
  const page = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'] });
  // Route only this fixture origin to Vite; exercise a secure browser context without provisioning TLS.
  await page.route(`${origin}/**`, async route => {
    const { pathname, search } = new URL(route.request().url());
    await route.fulfill({ response: await route.fetch({ url: `${viteOrigin}${pathname}${search}` }) });
  });
  let discoveries = 0;
  await page.route(`${origin}/mcp`, route => {
    discoveries++;
    return route.fulfill({
      status: 401,
      headers: { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="mcp:read"` },
    });
  });
  const pageErrors = [];
  const outbound = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => {
    if (request.url().includes('/api/') || request.url().includes('provider')) outbound.push(request.url());
  });
  const chats = [];
  const slowChat = Promise.withResolvers();
  const slowChatStarted = new EventEmitter();
  await page.route('http://127.0.0.1:1234/v1/**', async route => {
    const req = route.request();
    const headers = {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, POST',
      'access-control-allow-headers': 'content-type',
    };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (req.url().endsWith('/models')) return route.fulfill({ headers, json: { data: [{ id: 'first' }, { id: 'second' }] } });
    const body = req.postDataJSON();
    if (body.messages[1].content === '前の場面の入力') {
      slowChatStarted.emit('request');
      await slowChat.promise;
      await route.fulfill({
        headers,
        contentType: 'text/event-stream',
        body: 'data: {"choices":[{"delta":{"content":"前の場面の遅い回答"}}]}\n\ndata: [DONE]\n\n',
      });
      return;
    }
    chats.push(body);
    await route.fulfill({
      headers,
      contentType: 'text/event-stream',
      body: 'data: {"choices":[{"delta":{"content":"ローカル回答"}}]}\n\ndata: [DONE]\n\n',
    });
  });
  const events = new EventEmitter();
  let connections = 0;
  await page.routeWebSocket(`wss://127.0.0.1:${address.port}/api/projects/${projectId}/local-inference`, socket => {
    connections++;
    socket.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (frame.type === 'ready') events.emit('ready', socket);
      if (frame.type === 'result' || frame.type === 'error') events.emit('result', frame);
    });
  });
  await page.goto(`${origin}/tests/browser-workflow.html`);
  await page.exposeFunction('assistantInvoke', async (actionId, input) => {
    calls.push({ actionId, input });
    if (actionId === 'story.entities.list' && input.type === 'chapter') {
      return { ok: true, snapshot, data: { total: 1, entities: [{ id: 'ch-1', name: '第一章' }] } };
    }
    if (actionId === 'story.entities.list' && input.type === 'character') {
      characterLoads++;
      if (characterLoads === 1) throw new Error('作品の保存済みの版を読み込み中です。');
      const entities = characterLoads === 2 ? [] : [{ id: 'char-1', name: '星野' }];
      return { ok: true, snapshot, data: { total: entities.length, entities } };
    }
    if (!(actionId in actionData)) {
      unexpected.push(actionId);
      throw new Error(`unexpected assistant action: ${actionId}`);
    }
    const data =
      actionId === 'assistant.context.prompt.preview' && input.question === '切り替える前の質問'
        ? { system: '根拠に基づきます。', prompt: '前の場面の入力' }
        : actionData[actionId];
    return { ok: true, snapshot, data, ...(data.proposal ? { proposals: [data.proposal] } : {}) };
  });
  await page.evaluate(async base => {
    const { browserModule } = await import(`${base}/src/browser.ts`);
    let sceneId = 'sc-1';
    let revision = 'revision-1';
    const snapshot = { projectId: 'assistant-browser-fixture', projectVersion: 1 };
    const editorChanges = new Set();
    window.switchScene = (id, nextRevision = 'revision-1') => {
      sceneId = id;
      revision = nextRevision;
      for (const listener of editorChanges) listener();
    };
    const context = {
      projectId: 'assistant-browser-fixture',
      snapshot,
      signal: new AbortController().signal,
      readCurrentEditor: () => ({ sceneId, documentRevision: revision, sceneRevision: revision, snapshot }),
      subscribeCurrentEditor: listener => {
        editorChanges.add(listener);
        return () => editorChanges.delete(listener);
      },
      invoke: (id, input) => window.assistantInvoke(id, input),
      propose: async () => {
        throw new Error('UI may not approve mutations');
      },
      refresh: async () => {},
    };
    window.editorSubscriptionCount = () => editorChanges.size;
    window.mountAssistant = async id => {
      window.unmountAssistant?.();
      window.unmountAssistant = await browserModule.mount(id, document.querySelector('#assistant-root'), context);
    };
  }, origin);

  await page.evaluate(() => window.mountAssistant('assistant.rewrite'));
  await page.getByLabel('対象の文（任意）').fill('夜の駅で彼を見つけた。');
  await page.getByRole('button', { name: 'ローカル候補を表示' }).click();
  await page.getByText('暗い駅で彼を見つけた。').first().waitFor();
  assert.equal(await page.locator('[data-injected]').count(), 0, 'untrusted suggestion must be displayed only as text');
  assert.equal(
    calls.some(({ actionId }) => actionId === 'assistant.rewrite.propose'),
    false,
  );
  await page.getByRole('button', { name: 'この候補をレビューへ送る' }).first().click();
  await page.getByText('local-rewrite-proposal').waitFor();
  assert.deepEqual(calls.find(call => call.actionId === 'assistant.rewrite.propose').input, {
    sceneId: 'sc-1',
    selectedText: '夜の駅で彼を見つけた。',
    replacementText: '暗い駅で彼を見つけた。',
    sentenceIndex: 1,
  });

  await page.evaluate(() => {
    window.switchScene('sc-2'); // Navigation does not change the saved project version.
  });
  await page.getByRole('button', { name: 'この候補をレビューへ送る' }).first().click();
  assert.equal(calls.filter(call => call.actionId === 'assistant.rewrite.propose').length, 1, 'must not send scene 1 from scene 2');
  assert.equal(
    await page.getByRole('button', { name: 'この候補をレビューへ送る' }).count(),
    0,
    'switching the active scene must invalidate stale rewrite proposals',
  );

  await page.evaluate(() => window.mountAssistant('assistant.aspect-review'));
  await page.getByRole('combobox', { name: '章', exact: true }).selectOption({ label: '第一章' });
  await page.getByRole('button', { name: '章をレビュー' }).click();
  await page.getByText('間を少し短くできます。').waitFor();
  await page.getByRole('button', { name: 'プロンプトを表示' }).click();
  await page.getByText('章レビューのローカルプロンプト').waitFor();
  assert.deepEqual(calls.find(({ actionId }) => actionId === 'assistant.aspect.review').input, {
    chapterId: 'ch-1',
    aspects: ['tempo', 'pov-shift', 'over-explain'],
  });

  await page.evaluate(() => window.mountAssistant('assistant.context'));
  assert.equal(discoveries, 0);
  await page.getByRole('button', { name: 'MCPの接続先を確認' }).click();
  const expectedEndpoint = `${origin}/mcp?projectId=${projectId}`;
  await page.getByText(expectedEndpoint, { exact: true }).waitFor();
  await page.getByRole('button', { name: 'URLをコピー' }).click();
  await page.getByText('接続先をコピーしました。', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expectedEndpoint);
  assert.equal(discoveries, 1);
  assert.equal(connections, 0);
  const generate = page.getByRole('button', { name: 'ローカル生成', exact: true });
  await page.getByRole('button', { name: /接続を診断/ }).click();
  await page.getByRole('combobox', { name: 'モデル', exact: true }).selectOption('second');
  assert.equal(await generate.isDisabled(), true, 'a model alone does not make a prompt ready');
  const tooLongQuestion = '𠮟'.repeat(4_001);
  const promptPreviewCount = () => calls.filter(call => call.actionId === 'assistant.context.prompt.preview').length;
  const promptPreviewsBefore = promptPreviewCount();
  await page.getByRole('textbox', { name: '質問', exact: true }).fill(tooLongQuestion);
  await page.getByRole('button', { name: 'プロンプトを表示' }).click();
  await page.getByText('質問は4000文字以内で入力してください。', { exact: true }).waitFor();
  assert.equal(
    await page.getByRole('textbox', { name: '質問', exact: true }).inputValue(),
    tooLongQuestion,
    'the excess must stay editable',
  );
  assert.equal(promptPreviewCount(), promptPreviewsBefore, 'an over-limit question must not be sent');
  await page.getByRole('textbox', { name: '質問', exact: true }).fill('駅はどこですか？');
  await page.getByRole('button', { name: 'コンテキストを表示' }).click();
  await page.getByText('実際の原稿').waitFor();
  assert.deepEqual(calls.find(call => call.actionId === 'assistant.context.preview').input, {
    sceneId: 'sc-2',
    scope: 'author',
    budget: 12000,
  });
  const scope = page.getByRole('combobox', { name: '範囲', exact: true });
  await scope.selectOption('character');
  await page.getByText('人物の一覧を読み込めませんでした。').waitFor();
  const retryCharacters = page.getByRole('button', { name: '人物の一覧を再読み込み' });
  await retryCharacters.click();
  await page.getByText('登場人物がまだ登録されていません。').waitFor();
  await retryCharacters.click();
  await page.getByLabel('登場人物（登場人物の視点のみ）').selectOption({ label: '星野' });
  await page.getByRole('button', { name: 'プロンプトを表示' }).click();
  await page.getByText('ローカルの文脈').waitFor();
  assert.equal(calls.find(call => call.actionId === 'assistant.context.prompt.preview').input.characterId, 'char-1');
  assert.equal(
    calls.some(({ actionId }) => actionId === 'assistant.context.generate'),
    false,
  );

  assert.deepEqual(outbound, [], 'preview remains independent of inference');
  await generate.click();
  await page.getByText('ローカル回答', { exact: true }).waitFor();
  assert.equal(connections, 0);
  const ready = once(events, 'ready', { signal: AbortSignal.timeout(10_000) });
  await page.getByLabel('接続中だけ推論を許可する').check();
  const [socket] = await ready;
  await page.getByText(/Station に接続しました。外部MCPの認可と推論結果/).waitFor();
  const result = once(events, 'result', { signal: AbortSignal.timeout(10_000) });
  socket.send(JSON.stringify({ type: 'infer', id: 'request-one', ...actionData['assistant.context.prompt.preview'] }));
  assert.deepEqual((await result)[0], { type: 'result', id: 'request-one', text: 'ローカル回答' });
  await page.getByText(/ローカルモデルの回答を Station に送信しました/).waitFor();
  assert.equal(chats.length, 2);
  assert.equal(chats[0].model, 'second');
  assert.deepEqual(chats[1], chats[0]);

  const question = page.getByRole('textbox', { name: '質問', exact: true });
  await question.fill('切り替える前の質問');
  const previousPrompt = page.locator('pre').filter({ hasText: '前の場面の入力' });
  await page.getByRole('button', { name: 'プロンプトを表示' }).click();
  await previousPrompt.waitFor();
  const started = once(slowChatStarted, 'request', { signal: AbortSignal.timeout(10_000) });
  await generate.click();
  await started;
  await page.evaluate(() => window.switchScene('sc-3'));
  slowChat.resolve();
  await page.waitForFunction(
    () => ![...document.querySelectorAll('button')].find(button => button.textContent === 'ローカル生成').disabled,
  );
  assert.equal(await page.getByText('前の場面の遅い回答', { exact: true }).count(), 0, 'late answer must not be shown in the next scene');
  assert.equal(await previousPrompt.count(), 0, 'a finished preview from the previous scene must also be cleared');
  assert.equal(connections, 1, 'changing scenes must not reconnect the project bridge');
  assert.equal(await page.getByLabel('接続中だけ推論を許可する').isChecked(), true);
  assert.equal(await question.inputValue(), '切り替える前の質問', 'changing scenes must retain the question');
  assert.equal(await page.getByRole('combobox', { name: 'モデル', exact: true }).inputValue(), 'second');
  await question.fill('新しい場面について');
  await generate.click();
  await page.getByText('ローカル回答', { exact: true }).waitFor();
  assert.equal(calls.findLast(call => call.actionId === 'assistant.context.prompt.preview').input.sceneId, 'sc-3');
  await page.evaluate(() => window.switchScene('sc-3', 'revision-2'));
  assert.equal(await page.getByText('ローカル回答', { exact: true }).count(), 0, 'saving a new revision must clear old results');
  assert.equal(connections, 1);
  assert.equal(await page.getByLabel('接続中だけ推論を許可する').isChecked(), true);
  await page.getByLabel('接続中だけ推論を許可する').uncheck();
  const port = page.getByLabel('ポート番号（127.0.0.1に固定）');
  const apiKey = page.getByLabel('任意のAPIキー（この画面を閉じると破棄）');
  assert.equal(await port.getAttribute('autocomplete'), 'off');
  assert.equal(await apiKey.getAttribute('autocomplete'), 'off');
  assert.equal(await apiKey.getAttribute('type'), 'password');
  assert.equal(await apiKey.evaluate(control => control.form), null, 'the local service credential is not a login form field');
  assert.deepEqual(unexpected, []);
  assert.deepEqual(pageErrors, []);
  await page.evaluate(() => window.unmountAssistant());
  assert.equal(await page.evaluate(() => window.editorSubscriptionCount()), 0);
  await page.close();
  console.log('PASS: independent Assistant previews and shared opt-in local inference');
} finally {
  await browser?.close();
  await server.close();
}
