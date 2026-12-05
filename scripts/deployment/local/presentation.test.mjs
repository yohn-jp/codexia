import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createTerminalPresentation } from './presentation.mjs';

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
