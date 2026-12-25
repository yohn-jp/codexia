import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { createTerminalPresentation, describeExpiry, formatCheck, reportChecks } from './presentation.mjs';

const turn = () => new Promise(resolve => setImmediate(resolve));
const linePresentation = () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let rendered = '';
  output.on('data', chunk => {
    rendered += chunk;
  });
  return {
    input,
    output,
    get rendered() {
      return rendered;
    },
    ui: createTerminalPresentation({ input, output, isTTY: true }),
  };
};

test('TERM=dumb selection retries invalid numbers and accepts only an explicit numbered candidate', async () => {
  const previous = process.env.TERM;
  process.env.TERM = 'dumb';
  const terminal = linePresentation();
  try {
    const selected = terminal.ui.select({ title: '候補', candidates: ['one', 'two'], label: value => value });
    await turn();
    terminal.input.write('invalid\n');
    await turn();
    terminal.input.write('2\n');
    assert.equal(await selected, 'two');
    assert.match(terminal.rendered, /候補番号を入力してください/u);
    assert.ok(!terminal.rendered.includes('\u001b['));
  } finally {
    terminal.input.destroy();
    terminal.output.destroy();
    if (previous === undefined) delete process.env.TERM;
    else process.env.TERM = previous;
  }
});

test('TERM=dumb blank selection cancels and blank approval denies', async () => {
  const previous = process.env.TERM;
  process.env.TERM = 'dumb';
  const terminal = linePresentation();
  try {
    const selected = terminal.ui.select({ title: '候補', candidates: ['one'], label: value => value });
    await turn();
    terminal.input.write('\n');
    assert.equal(await selected, null);
    const approved = terminal.ui.approve({ title: '変更', details: ['対象の確認'] });
    await turn();
    terminal.input.write('\n');
    assert.equal(await approved, false);
    assert.match(terminal.rendered, /1 \[中止\] \/ 2 \[この内容で実行\]/u);
  } finally {
    terminal.input.destroy();
    terminal.output.destroy();
    if (previous === undefined) delete process.env.TERM;
    else process.env.TERM = previous;
  }
});

test('TERM=dumb text retries validation errors and returns the accepted value', async () => {
  const previous = process.env.TERM;
  process.env.TERM = 'dumb';
  const terminal = linePresentation();
  try {
    const answer = terminal.ui.text({ message: 'Origin', validate: value => value.includes('.') || 'hostnameを入力してください' });
    await turn();
    terminal.input.write('invalid\n');
    await turn();
    terminal.input.write('example.test\n');
    assert.equal(await answer, 'example.test');
    assert.match(terminal.rendered, /hostnameを入力してください/u);
  } finally {
    terminal.input.destroy();
    terminal.output.destroy();
    if (previous === undefined) delete process.env.TERM;
    else process.env.TERM = previous;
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
    await turn();
    terminal.input.end();
    assert.equal(await eof, null);
    const pendingInput = new PassThrough();
    const pendingOutput = new PassThrough();
    const pendingUi = createTerminalPresentation({ input: pendingInput, output: pendingOutput, isTTY: true, signal: controller.signal });
    const pending = pendingUi.text({ message: 'Origin' });
    await turn();
    controller.abort();
    assert.equal(await pending, null);
    pendingInput.destroy();
    pendingOutput.destroy();
  } finally {
    terminal.input.destroy();
    terminal.output.destroy();
    if (previous === undefined) delete process.env.TERM;
    else process.env.TERM = previous;
  }
});

test('Device Flow display is silent when output is redirected', () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let rendered = '';
  output.on('data', chunk => {
    rendered += chunk;
  });
  createTerminalPresentation({ input, output, isTTY: false }).device({
    url: 'https://example.test/device',
    code: 'ABCD-EFGH',
    expires: '2030-01-01T00:00:00Z',
  });
  assert.equal(rendered, '');
  input.destroy();
  output.destroy();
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
  const ui = {
    lines: lines => grouped.push(['lines', lines]),
    success: message => grouped.push(['success', message]),
    error: message => grouped.push(['error', message]),
    notice: message => grouped.push(['notice', message]),
  };
  reportChecks(ui, checks);
  assert.deepEqual(
    grouped.map(entry => entry[0]),
    ['lines', 'error'],
  );
  assert.equal(grouped[0][1].length, 3);
  assert.match(grouped[1][1], /1 件に対応が必要/u);
  grouped.length = 0;
  reportChecks(ui, checks.slice(0, 2));
  assert.deepEqual(
    grouped.map(entry => entry[0]),
    ['lines', 'success'],
  );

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
    assert.ok(!terminal.rendered.includes('\u001b]0;'));
  } finally {
    terminal.input.destroy();
    terminal.output.destroy();
  }
});

const withEnv = async (env, fn) => {
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

test('select detail prints a numbered block per candidate in line mode and keeps the hint', async () => {
  await withEnv({ TERM: 'dumb' }, async () => {
    const terminal = linePresentation();
    try {
      const selected = terminal.ui.select({
        title: '候補',
        candidates: ['a', 'b'],
        label: v => v,
        describeCandidate: v => [`hint-${v}`],
        detail: v => [`条件 ${v}\u001b[2J`, 'x'],
      });
      await turn();
      terminal.input.write('2\n');
      assert.equal(await selected, 'b');
      assert.match(terminal.rendered, /1\. a\n\s+条件 a/u);
      assert.match(terminal.rendered, /2\. b — hint-b/u);
      assert.ok(!terminal.rendered.includes('\u001b'));
    } finally {
      terminal.input.destroy();
      terminal.output.destroy();
    }
  });
});

test('line approval displays the choices and rejects old shortcuts, Esc, and partial EOF', async () => {
  await withEnv({ TERM: 'dumb' }, async () => {
    const terminal = linePresentation();
    try {
      const answer = terminal.ui.approve({ title: 't', details: ['d'], question: 'DNSを変更しますか？', impact: ['公開先が変わる'] });
      await turn();
      terminal.input.write('y\n');
      await turn();
      terminal.input.write('\n');
      assert.equal(await answer, false);
      assert.match(terminal.rendered, /影響: 公開先が変わる/u);
      assert.match(terminal.rendered, /DNSを変更しますか？ 1 \[中止\] \/ 2 \[この内容で実行\]/u);
      assert.match(terminal.rendered, /実行する場合は 2/u);
    } finally {
      terminal.input.destroy();
      terminal.output.destroy();
    }
  });
});

test('text contract items are shown before input in line mode and omitted when unspecified', async () => {
  await withEnv({ TERM: 'dumb' }, async () => {
    const terminal = linePresentation();
    try {
      const answer = terminal.ui.text({
        message: 'Origin',
        purpose: '公開URL',
        format: 'https://host',
        example: 'https://a.test',
        effect: '全体の基準',
        cancel: '空欄で取消',
        placeholder: 'https://x.test',
      });
      await turn();
      terminal.input.write('https://x.test\n');
      assert.equal(await answer, 'https://x.test');
      for (const item of ['目的: 公開URL', '形式: https://host', '例: https://a.test', '影響: 全体の基準', '取消: 空欄で取消'])
        assert.ok(terminal.rendered.includes(item), item);
      const bare = linePresentation();
      const none = bare.ui.text({ message: 'Origin' });
      await turn();
      bare.input.write('v\n');
      await none;
      assert.doesNotMatch(bare.rendered, /目的:|形式:|影響:/u);
      bare.input.destroy();
      bare.output.destroy();
    } finally {
      terminal.input.destroy();
      terminal.output.destroy();
    }
  });
});

test('describeExpiry computes local time and remaining minutes from the observed value and never guesses', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  assert.match(describeExpiry('4 minutes and 30 seconds', now), /あと 5 分/u);
  assert.match(describeExpiry('30 seconds', now), /あと 30 秒/u);
  assert.match(describeExpiry('2026-01-01T00:10:00Z', now), /あと 10 分/u);
  assert.match(describeExpiry('2025-12-31T23:00:00Z', now), /期限切れ/u);
  assert.match(describeExpiry('soon', now), /期限不明/u);
});

test('device shows URL, code, expiry, scopes and the re-run guidance on one line each without injection', () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true;
  let rendered = '';
  output.on('data', chunk => {
    rendered += chunk;
  });
  createTerminalPresentation({ input, output, isTTY: true, now: () => new Date('2026-01-01T00:00:00Z') }).device({
    url: 'https://dash.cloudflare.com/x?y=1\u001b[2J',
    code: 'ABCD-EFGH',
    expires: '5 minutes',
    scopeDescriptions: ['account:read: 観測'],
  });
  const lines = rendered.split('\n');
  assert.ok(lines.includes('ABCD-EFGH'));
  assert.ok(lines.some(line => /^https:\/\/dash\.cloudflare\.com\/x\?y=1\S*$/u.test(line)));
  assert.match(rendered, /あと 5 分/u);
  assert.match(rendered, /account:read: 観測/u);
  assert.match(rendered, /codexia-bootstrap run を再実行/u);
  assert.ok(!rendered.includes('\u001b'));
  input.destroy();
  output.destroy();
});

test('task prints plain progress lines without cursor control under NO_COLOR, TERM=dumb and non-TTY, and rethrows failures', async () => {
  for (const env of [{ NO_COLOR: '1', TERM: 'xterm' }, { TERM: 'dumb' }]) {
    await withEnv(env, async () => {
      const terminal = linePresentation();
      try {
        assert.equal(
          await terminal.ui.task('観測', async update => {
            update('a');
            update('a');
            update('b');
            return 7;
          }),
          7,
        );
        await assert.rejects(
          terminal.ui.task('変更', async () => {
            throw new Error('boom');
          }),
          /boom/u,
        );
        assert.equal(terminal.rendered, '… 観測\n  ▸ a\n  ▸ b\n✓ 観測\n… 変更\n✗ 変更\n');
      } finally {
        terminal.input.destroy();
        terminal.output.destroy();
      }
    });
  }
  const input = new PassThrough();
  const output = new PassThrough();
  let rendered = '';
  output.on('data', c => {
    rendered += c;
  });
  await createTerminalPresentation({ input, output, isTTY: false }).task('x', async () => {});
  assert.equal(rendered, '… x\n✓ x\n');
  input.destroy();
  output.destroy();
});

test('a running task leaves the terminal in cooked mode, so Ctrl+C stays SIGINT for the graceful stop', async () => {
  await withEnv({ NO_COLOR: '', TERM: 'xterm' }, async () => {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
    const raw = [];
    Object.assign(input, { isTTY: true, setRawMode: value => raw.push(value) });
    await createTerminalPresentation({ input, output, isTTY: true }).task('観測', async () => {
      assert.deepEqual(raw, []);
      assert.equal(input.listenerCount('keypress'), 0);
    });
    input.destroy();
    output.destroy();
  });
});

test('note prints a plain title and lines without a terminal and boxes them on one', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let rendered = '';
  output.on('data', c => {
    rendered += c;
  });
  createTerminalPresentation({ input, output, isTTY: false }).note('題\u001b[0m', ['行1', '行2']);
  assert.equal(rendered, '\n題 [0m\n  行1\n  行2\n');
  input.destroy();
  output.destroy();
});

test('line approval requires selecting 2 and submitting a complete line', async () => {
  await withEnv({ TERM: 'dumb' }, async () => {
    for (const [input, end, expected] of [
      ['2\n', false, true],
      ['2', true, false],
      ['\u001b\n', false, false],
      ['1\n', false, false],
    ]) {
      const terminal = linePresentation();
      try {
        const answer = terminal.ui.approve({ title: '変更' });
        await turn();
        if (end) terminal.input.end(input);
        else terminal.input.write(input);
        assert.equal(await answer, expected);
      } finally {
        terminal.input.destroy();
        terminal.output.destroy();
      }
    }
  });
});

test('a command to copy is printed bare on one line, without a frame or gutter', async () => {
  const terminal = linePresentation();
  const command = 'sudo -u codexia -H /usr/bin/codexia-bootstrap run --repository yohn-jp/codexia --public-origin https://example.test';
  terminal.ui.command(command);
  await turn();
  assert.equal(terminal.rendered, `\n${command}\n\n`);
});

test('an approval is one framed block: the title, then the facts inside the gutter, never loose lines outside it', async () => {
  await withEnv({ TERM: 'xterm' }, async () => {
    const terminal = linePresentation();
    const answer = terminal.ui.approve({
      title: 'R4 基盤準備',
      details: ['変更する内容', '・VM のホスト設定', '変更しないもの', '・既存のデータ'],
      question: '実行してよいですか？',
    });
    await turn();
    const lines = stripVTControlCharacters(terminal.rendered).split('\n');
    const fact = lines.find(line => line.includes('・VM のホスト設定'));
    assert.ok(/^[│|]/u.test(fact ?? ''), `the fact line stays inside the frame: ${fact}`);
    assert.ok(
      lines.some(line => line.includes('R4 基盤準備') && /^[◇o]/u.test(line)),
      'the title heads the framed block',
    );
    const unchanged = lines.findIndex(line => line.includes('変更しないもの'));
    assert.ok(/^[│|]\s*[│|]?$/u.test(lines[unchanged - 1]), 'a blank line precedes each section heading');
    assert.ok(terminal.rendered.includes('中止する') && !terminal.rendered.includes('[中止]'), 'choices are plain verbs without brackets');
    terminal.input.write('\u0003');
    await answer.catch(() => {});
  });
});
