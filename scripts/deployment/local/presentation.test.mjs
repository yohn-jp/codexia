import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createTerminalPresentation, formatCheck, reportChecks } from './presentation.mjs';

const turn = () => new Promise(resolve => setImmediate(resolve));
const linePresentation = () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let rendered = '';
  output.on('data', chunk => { rendered += chunk; });
  return { input, output, get rendered() { return rendered; }, ui: createTerminalPresentation({ input, output, isTTY: true }) };
};

test('TERM=dumb selection retries invalid numbers and accepts only an explicit numbered candidate', async () => {
  const previous = process.env.TERM;
  process.env.TERM = 'dumb';
  const terminal = linePresentation();
  try {
    const selected = terminal.ui.select({ title: '候補', candidates: ['one', 'two'], label: value => value });
    await turn(); terminal.input.write('invalid\n'); await turn(); terminal.input.write('2\n');
    assert.equal(await selected, 'two');
    assert.match(terminal.rendered, /候補番号を入力してください/u);
    assert.doesNotMatch(terminal.rendered, /\u001b\[/u);
  } finally {
    terminal.input.destroy(); terminal.output.destroy();
    if (previous === undefined) delete process.env.TERM; else process.env.TERM = previous;
  }
});

test('TERM=dumb blank selection cancels and blank approval denies', async () => {
  const previous = process.env.TERM;
  process.env.TERM = 'dumb';
  const terminal = linePresentation();
  try {
    const selected = terminal.ui.select({ title: '候補', candidates: ['one'], label: value => value });
    await turn(); terminal.input.write('\n');
    assert.equal(await selected, null);
    const approved = terminal.ui.approve({ title: '変更', details: ['対象の確認'] });
    await turn(); terminal.input.write('\n');
    assert.equal(await approved, false);
    assert.match(terminal.rendered, /\[y\/N\]/u);
  } finally {
    terminal.input.destroy(); terminal.output.destroy();
    if (previous === undefined) delete process.env.TERM; else process.env.TERM = previous;
  }
});

test('TERM=dumb text retries validation errors and returns the accepted value', async () => {
  const previous = process.env.TERM;
  process.env.TERM = 'dumb';
  const terminal = linePresentation();
  try {
    const answer = terminal.ui.text({ message: 'Origin', validate: value => value.includes('.') || 'hostnameを入力してください' });
    await turn(); terminal.input.write('invalid\n'); await turn(); terminal.input.write('example.test\n');
    assert.equal(await answer, 'example.test');
    assert.match(terminal.rendered, /hostnameを入力してください/u);
  } finally {
    terminal.input.destroy(); terminal.output.destroy();
    if (previous === undefined) delete process.env.TERM; else process.env.TERM = previous;
  }
});

test('TERM=dumb EOF and AbortSignal cancel pending interaction', async () => {
  const previous = process.env.TERM;
  process.env.TERM = 'dumb';
  const terminal = linePresentation();
  const controller = new AbortController();
  const ui = createTerminalPresentation({ input: terminal.input, output: terminal.output, isTTY: true, signal: controller.signal });
  try {
    const eof = ui.text({ message: 'Origin' });
    await turn(); terminal.input.end();
    assert.equal(await eof, null);
    const pendingInput = new PassThrough();
    const pendingOutput = new PassThrough();
    const pendingUi = createTerminalPresentation({ input: pendingInput, output: pendingOutput, isTTY: true, signal: controller.signal });
    const pending = pendingUi.text({ message: 'Origin' });
    await turn(); controller.abort();
    assert.equal(await pending, null);
    pendingInput.destroy(); pendingOutput.destroy();
  } finally {
    terminal.input.destroy(); terminal.output.destroy();
    if (previous === undefined) delete process.env.TERM; else process.env.TERM = previous;
  }
});

test('Device Flow display is silent when output is redirected', () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let rendered = '';
  output.on('data', chunk => { rendered += chunk; });
  createTerminalPresentation({ input, output, isTTY: false }).device({ url: 'https://example.test/device', code: 'ABCD-EFGH', expires: '2030-01-01T00:00:00Z' });
  assert.equal(rendered, '');
  input.destroy(); output.destroy();
});

const checks = [
  { id: 'node', status: 'OK', detail: 'v24' },
  { id: 'state.directory', status: 'PENDING', detail: '新規VM' },
  { id: 'podman', status: 'MISSING', detail: '未導入', remedy: 'prepare-host.sh を実行' },
];

test('a check line carries a status word with its mark and the remedy only when action is needed', () => {
  assert.equal(formatCheck(checks[0]), '✓ 済  node: v24');
  assert.equal(formatCheck(checks[1]), '… 未実施  state.directory: 新規VM');
  assert.equal(formatCheck(checks[2]), '✗ 要対応  podman: 未導入 → prepare-host.sh を実行');
  assert.equal(formatCheck({ id: 'x\u001b[31m', status: 'OK', detail: 'a\nb' }), '✓ 済  x [31m: a b');
});

test('doctor, plan and run share one check report: grouped with a result on a terminal, the legacy line per check otherwise', () => {
  const grouped = [];
  const ui = { lines: lines => grouped.push(['lines', lines]), success: message => grouped.push(['success', message]), error: message => grouped.push(['error', message]), notice: message => grouped.push(['notice', message]) };
  reportChecks(ui, checks);
  assert.deepEqual(grouped.map(entry => entry[0]), ['lines', 'error']);
  assert.equal(grouped[0][1].length, 3);
  assert.match(grouped[1][1], /1 件に対応が必要/u);
  grouped.length = 0;
  reportChecks(ui, checks.slice(0, 2));
  assert.deepEqual(grouped.map(entry => entry[0]), ['lines', 'success']);

  const plain = [];
  reportChecks({ notice: line => plain.push(line) }, checks);
  assert.deepEqual(plain, ['[OK] node: v24', '[PENDING] state.directory: 新規VM', '[MISSING] podman: 未導入 → prepare-host.sh を実行']);
});

test('a terminal presentation renders grouped lines and the next operation without control-character injection', () => {
  const terminal = linePresentation();
  try {
    terminal.ui.lines(['a', 'b\u001b]0;title\u0007']);
    terminal.ui.next('run を実行');
    assert.match(terminal.rendered, /a\n.*b/su);
    assert.match(terminal.rendered, /次の操作: run を実行/u);
    assert.doesNotMatch(terminal.rendered, /\u001b\]0;/u);
  } finally { terminal.input.destroy(); terminal.output.destroy(); }
});
