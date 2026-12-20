import readline from 'node:readline';
import { styleText } from 'node:util';
import * as p from '../../ci/evidence/terminal-prompts.mjs';

// biome-ignore lint/suspicious/noControlCharactersInRegex: Strip terminal control characters from untrusted terminal text.
const safe = value => String(value).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, ' ');
const oneLine = value => safe(value).replace(/\s+/gu, ' ').trim();
const cleanLines = lines => lines.map(line => oneLine(line));
/** cf prints a relative allowance ("4 minutes and 30 seconds"); a fixture or caller may pass an absolute ISO time. Never guess: null when unknown. */
const parseExpiry = (value, now) => {
  const text = oneLine(value ?? '');
  const relative = /^(?:(\d{1,3}) minutes?)?(?: and )?(?:(\d{1,3}) seconds?)?$/u.exec(text);
  if (relative && text && (relative[1] || relative[2]))
    return new Date(now.getTime() + (Number(relative[1] ?? 0) * 60 + Number(relative[2] ?? 0)) * 1000);
  if (/^\d{4}-\d{2}-\d{2}T/u.test(text)) {
    const date = new Date(text);
    if (!Number.isNaN(date.valueOf())) return date;
  }
  return null;
};
/** Local wall-clock time with zone name and the remaining allowance, computed from the observed value only. */
export const describeExpiry = (value, now = new Date()) => {
  const deadline = parseExpiry(value, now);
  if (!deadline) return '期限不明（表示できる形式で取得できませんでした）';
  const clock = new Intl.DateTimeFormat('ja-JP', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  }).format(deadline);
  const seconds = Math.ceil((deadline.getTime() - now.getTime()) / 1000);
  const remaining = seconds <= 0 ? '期限切れ' : seconds < 60 ? `あと ${seconds} 秒` : `あと ${Math.ceil(seconds / 60)} 分`;
  return `${clock}（${remaining}）`;
};
const contractLines = ({ purpose, format, example, effect, cancel }) =>
  [
    purpose && `目的: ${oneLine(purpose)}`,
    format && `形式: ${oneLine(format)}`,
    example && `例: ${oneLine(example)}`,
    effect && `影響: ${oneLine(effect)}`,
    cancel && `取消: ${oneLine(cancel)}`,
  ].filter(Boolean);
const CHECK_MARK = { OK: '✓ 済', PENDING: '… 未実施', MISSING: '✗ 要対応', UNKNOWN: '? 不明' };
/** One precondition as a single readable line; the status word is kept next to the mark so colour is never the only signal. */
export const formatCheck = check =>
  `${CHECK_MARK[check.status] ?? `? ${oneLine(check.status)}`}  ${oneLine(check.id)}: ${oneLine(check.detail)}${check.status === 'OK' || check.status === 'PENDING' ? '' : ` → ${oneLine(check.remedy ?? '')}`}`;
/** The same line family for every command, so doctor, plan and run read identically. */
export function reportChecks(ui, checks) {
  if (typeof ui.lines === 'function') {
    ui.lines(checks.map(formatCheck));
    const blocked = checks.filter(check => check.status !== 'OK' && check.status !== 'PENDING');
    (blocked.length ? (ui.error ?? ui.notice) : (ui.success ?? ui.notice))(
      blocked.length ? `前提条件 ${blocked.length} 件に対応が必要` : '前提条件を満たしています',
    );
    return;
  }
  for (const check of checks)
    ui.notice(
      `[${check.status}] ${check.id}: ${check.detail}${check.status === 'OK' || check.status === 'PENDING' ? '' : ` → ${check.remedy}`}`,
    );
}
const SECTION_HEADING = /^(変更する内容|変更しないもの|現在の観測|必要な承認)$/u;
const lineMode = () => process.env.TERM === 'dumb';
const askLine = (input, output, prompt, signal, { rejectPartialEof = false } = {}) =>
  new Promise(resolve => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const rl = readline.createInterface({ input, output, terminal: false });
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      input.removeListener('end', onAbort);
      rl.close();
      resolve(value);
    };
    const onAbort = () => finish(null);
    rl.once('close', () => {
      if (!settled) {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        input.removeListener('end', onAbort);
        resolve(null);
      }
    });
    // A final unterminated line from readline is not an explicit confirmation.
    if (rejectPartialEof) input.prependOnceListener('end', onAbort);
    rl.once('SIGINT', () => finish(null));
    signal?.addEventListener('abort', onAbort, { once: true });
    rl.question(prompt, answer => finish(answer));
  });
const validatePrompt = (value, validate) => {
  if (!String(value ?? '').trim()) return '入力してください';
  const result = validate?.(value);
  return result === true || result === undefined ? null : typeof result === 'string' ? result : '入力形式を確認してください';
};

/** Terminal presentation for Bootstrap. Clack owns interaction and drawing; callers retain all policy decisions. */
export function createTerminalPresentation({
  input = process.stdin,
  output = process.stderr,
  signal,
  onInterrupt,
  isTTY = Boolean(input.isTTY && output.isTTY),
  now = () => new Date(),
} = {}) {
  const plainOutput = () => !isTTY || lineMode() || Boolean(process.env.NO_COLOR);
  const opts = { input, output, ...(signal ? { signal } : {}), accessible: !isTTY || lineMode() };
  // Colour only on a styled terminal; plain output (no TTY, TERM=dumb, NO_COLOR) is byte-for-byte what it was.
  const paint = (format, text) => (plainOutput() ? text : styleText(format, text, { stream: output }));
  /** One approval detail line: what is created, changed or destroyed stands out; supporting facts recede. */
  const tint = line => {
    const text = line.trimStart();
    const indent = line.slice(0, line.length - text.length);
    const labelled = (format, pattern) => {
      const match = pattern.exec(text);
      return match ? `${indent}${paint(format, match[0])}${text.slice(match[0].length)}` : null;
    };
    if (/^(削除|置換|再作成|破棄)/u.test(text)) return indent + paint(['red', 'bold'], text);
    if (/^変更の内訳/u.test(text)) return indent + paint(['cyan', 'bold'], text);
    if (SECTION_HEADING.test(text)) return indent + paint('bold', text);
    if (/^(この承認の有効期間|実行中は対象 VM をロック)/u.test(text)) return indent + paint('dim', text);
    return (
      labelled(['green', 'bold'], /^新規作成[:：]/u) ??
      labelled(['yellow', 'bold'], /^(変更|更新)[:：]/u) ??
      (/^(Plan digest|権限|期限|目的|名前|アカウント|ゾーン|役割|Cloudflare 上に)/u.test(text) ? indent + paint('dim', text) : line)
    );
  };
  async function prompt(start, { cancelOnEof = false } = {}) {
    const eof = cancelOnEof ? new AbortController() : null;
    const promptSignal = eof && signal ? AbortSignal.any([eof.signal, signal]) : (eof?.signal ?? signal);
    const end = () => eof?.abort();
    const interrupted = (_character, key) => {
      if (key?.ctrl && key.name === 'c') onInterrupt?.();
      if (key?.ctrl && key.name === 'd') end();
    };
    const rawMode = input.setRawMode;
    const ownRawMode = Object.hasOwn(input, 'setRawMode');
    if (typeof rawMode === 'function') {
      input.setRawMode = function setPromptRawMode(enabled) {
        try {
          return rawMode.call(this, enabled);
        } catch (error) {
          // readline restores cooked mode from an end listener. An SSH hangup can
          // already have destroyed the PTY, so restoration can throw outside the prompt promise.
          if (enabled || error?.code !== 'EIO') throw error;
          if (onInterrupt) queueMicrotask(onInterrupt);
          return this;
        }
      };
    }
    input.prependListener('keypress', interrupted);
    if (eof) input.prependOnceListener('end', end);
    try {
      return await start(promptSignal);
    } finally {
      input.removeListener('keypress', interrupted);
      input.removeListener('end', end);
      if (typeof rawMode === 'function') {
        if (ownRawMode) input.setRawMode = rawMode;
        else delete input.setRawMode;
      }
    }
  }
  return {
    notice(message) {
      p.log.info(safe(message).trimEnd(), opts);
    },
    async select({ title, details = [], candidates, label, describeCandidate, detail }) {
      if (!isTTY) throw Object.assign(new Error('候補選択には端末が必要。非対話では観測済みの値を明示する'), { code: 'NEEDS_TERMINAL' });
      if (!Array.isArray(candidates) || candidates.length === 0 || typeof label !== 'function') {
        throw Object.assign(new Error('選択できる観測済み候補がありません'), { code: 'NO_CANDIDATES' });
      }
      const detailText = cleanLines(details);
      if (!lineMode()) for (const line of detailText) output.write(`  ${line}\n`);
      const options = candidates.map((candidate, index) => {
        const extra = typeof describeCandidate === 'function' ? describeCandidate(candidate) : [];
        if (!Array.isArray(extra) || extra.some(line => typeof line !== 'string')) {
          throw Object.assign(new Error('候補条件の表示形式が不正です'), { code: 'BAD_CANDIDATE_DETAILS' });
        }
        const text = safe(label(candidate));
        const hint = cleanLines(extra).join(' · ');
        return { value: index, label: text || `候補 ${index + 1}`, ...(hint ? { hint } : {}) };
      });
      // Complex candidates are read before choosing: one titled block per candidate, numbered like the choices.
      const blocks =
        typeof detail === 'function'
          ? candidates.map((candidate, index) => {
              const lines = detail(candidate);
              if (!Array.isArray(lines) || lines.some(line => typeof line !== 'string')) {
                throw Object.assign(new Error('候補詳細の表示形式が不正です'), { code: 'BAD_CANDIDATE_DETAILS' });
              }
              return { heading: `${index + 1}. ${oneLine(label(candidate)) || `候補 ${index + 1}`}`, lines: cleanLines(lines) };
            })
          : [];
      if (lineMode()) {
        output.write(
          `\n${oneLine(title)}\n${cleanLines(details)
            .map(line => `  ${line}`)
            .join('\n')}${details.length ? '\n' : ''}`,
        );
        for (const block of blocks)
          output.write(`\n  ${block.heading}\n${block.lines.map(line => `      ${line}`).join('\n')}${block.lines.length ? '\n' : ''}`);
        options.forEach((option, index) => {
          output.write(`  ${index + 1}. ${option.label}${option.hint ? ` — ${option.hint}` : ''}\n`);
        });
        while (true) {
          const answer = await askLine(input, output, `番号を選択（空欄で取消）: `, signal);
          if (answer === null || answer.trim() === '') return null;
          if (/^[1-9]\d*$/u.test(answer.trim())) {
            const index = Number(answer.trim()) - 1;
            if (index >= 0 && index < candidates.length) return candidates[index];
          }
          output.write(`候補番号を入力してください（1〜${candidates.length}、取消は空欄）\n`);
        }
      }
      for (const block of blocks) p.note(block.lines.join('\n'), block.heading, opts);
      const cancelValue = -1;
      const choice = await prompt(() =>
        p.select({
          ...opts,
          message: safe(title),
          options: [...options, { value: cancelValue, label: '取消' }],
          initialValue: cancelValue,
        }),
      );
      return p.isCancel(choice) || choice === cancelValue ? null : candidates[choice];
    },
    async approve({ title, details = [], question, impact = [] }) {
      if (!isTTY) throw Object.assign(new Error('対話承認には端末が必要。非対話では --approve を指定する'), { code: 'NEEDS_TERMINAL' });
      const message = question ? oneLine(question) : 'この変更を許可しますか？';
      if (lineMode()) {
        const detailText = [...cleanLines(details), ...cleanLines(impact).map(line => `影響: ${line}`)];
        output.write(`\n${oneLine(title)}\n${detailText.map(line => `  ${line}`).join('\n')}${detailText.length ? '\n' : ''}`);
        while (true) {
          const answer = await askLine(input, output, `${message} 1 [中止] / 2 [この内容で実行] (既定: 中止): `, signal, {
            rejectPartialEof: true,
          });
          if (answer === '2') return true;
          if (answer === null || answer.trim() === '' || answer === '1' || answer.includes('\u001b')) return false;
          output.write('中止は 1 または Enter、この内容で実行する場合は 2 と Enter を押してください\n');
        }
      }
      // One framed block per approval: the title, then facts grouped under bold section headings (clack note, no dimming of the body).
      // A blank line sets each bold section heading apart from the facts above it.
      const body = [
        ...cleanLines(details).flatMap((line, index) => (index > 0 && SECTION_HEADING.test(line) ? ['', tint(line)] : [tint(line)])),
        ...cleanLines(impact).map(line => paint('dim', `影響: ${line}`)),
      ];
      p.note(body.join('\n'), oneLine(title), { ...opts, format: line => line });
      const answer = await prompt(
        promptSignal =>
          p.select({
            ...opts,
            signal: promptSignal,
            message,
            options: [
              { value: false, label: paint('red', '中止する') },
              { value: true, label: paint(['green', 'bold'], 'この内容で実行する') },
            ],
            initialValue: false,
          }),
        { cancelOnEof: true },
      );
      return !p.isCancel(answer) && answer === true;
    },
    async text({ message, validate, placeholder, purpose, example, format, effect, cancel }) {
      if (!isTTY) throw Object.assign(new Error('入力には端末が必要'), { code: 'NEEDS_TERMINAL' });
      const contract = contractLines({ purpose, format, example, effect, cancel });
      if (contract.length && !lineMode()) p.note(contract.join('\n'), oneLine(message), opts);
      if (lineMode()) {
        if (contract.length) output.write(`\n${oneLine(message)}\n${contract.map(line => `  ${line}`).join('\n')}\n`);
        while (true) {
          const answer = await askLine(input, output, `${oneLine(message)}${placeholder ? ` (${oneLine(placeholder)})` : ''}: `, signal);
          if (answer === null) return null;
          const error = validatePrompt(answer, validate);
          if (!error) return answer;
          output.write(`${oneLine(error)}\n`);
        }
      }
      const answer = await prompt(() =>
        p.text({
          ...opts,
          message: oneLine(message),
          placeholder: placeholder ? oneLine(placeholder) : undefined,
          validate: value => validatePrompt(value, validate) ?? undefined,
        }),
      );
      return p.isCancel(answer) ? null : answer;
    },
    /** Official URL, code and deadline as separate lines; the URL and code are never wrapped or padded by this code. */
    device({ url, code, expires, scopes, scopeDescriptions }) {
      if (!isTTY || !output.isTTY) return;
      const scopeLines = Array.isArray(scopeDescriptions) ? cleanLines(scopeDescriptions) : Array.isArray(scopes) ? cleanLines(scopes) : [];
      const compact = value => safe(value).replace(/\s+/gu, '');
      output.write(
        `\nCloudflare 本人認証（Device Flow）\n\nURL（公式ページ。ブラウザーで開いてください）\n${compact(url)}\n\n認証コード\n${compact(code)}\n\n期限\n${describeExpiry(expires, now())}\n` +
          (scopeLines.length ? `\n要求する権限\n${scopeLines.map(line => `  ${line}`).join('\n')}\n` : '') +
          '\nブラウザーでの認証が終わると自動で次へ進みます（Ctrl+C で中断）。\n期限が切れた場合は codexia-bootstrap run を再実行し、新しいコードで認証してください。\n',
      );
    },
    /** Titled block of related facts. Plain title and lines when output is not a styled terminal. */
    note(title, lines) {
      const text = cleanLines(lines);
      if (!isTTY || lineMode()) {
        output.write(`\n${oneLine(title)}\n${text.map(line => `  ${line}`).join('\n')}${text.length ? '\n' : ''}`);
        return;
      }
      p.note(text.join('\n'), oneLine(title), opts);
    },
    /** Progress for one bounded step. fn must not prompt. Only observed state is shown: no percentage or finish time. */
    async task(label, fn) {
      const text = oneLine(label);
      if (plainOutput()) {
        output.write(`… ${text}\n`);
        let last = text;
        const update = message => {
          const next = oneLine(message ?? '');
          if (next && next !== last) {
            last = next;
            output.write(`  ▸ ${next}\n`);
          }
        };
        try {
          const value = await fn(update);
          output.write(`✓ ${text}\n`);
          return value;
        } catch (error) {
          output.write(`✗ ${text}\n`);
          throw error;
        }
      }
      const spin = p.spinner({ output, indicator: 'timer', ...(signal ? { signal } : {}) });
      const interrupted = (_character, key) => {
        if (key?.ctrl && key.name === 'c') {
          spin.clear();
          onInterrupt?.();
        }
      };
      input.prependListener?.('keypress', interrupted);
      spin.start(text);
      // Throttle redraws: at most one message change per 100 ms, the latest one is flushed when the step ends.
      let last = text;
      let lastAt = 0;
      const update = message => {
        const next = oneLine(message ?? '');
        if (!next || next === last || Date.now() - lastAt < 100) return;
        last = next;
        lastAt = Date.now();
        spin.message(next);
      };
      try {
        const value = await fn(update);
        spin.stop(text);
        return value;
      } catch (error) {
        spin.error(text);
        throw error;
      } finally {
        input.removeListener?.('keypress', interrupted);
      }
    },
    /** Related facts as one block (one blank gutter line instead of one per fact). */
    lines(lines) {
      p.log.message(cleanLines(lines).join('\n'), opts);
    },
    /** A command to copy: bare, one line, no frame, no gutter and no wrapping by this program (the terminal soft-wraps only). */
    command(text) {
      output.write(`\n${oneLine(text)}\n\n`);
    },
    /** Opens and closes the guided session's frame (clack intro / outro). Plain output has no frame. */
    intro(title) {
      if (!plainOutput()) p.intro(oneLine(title), opts);
    },
    outro(message) {
      if (!plainOutput()) p.outro(oneLine(message), opts);
    },
    /** The single next operation, set apart from status output. */
    next(message) {
      p.log.step(`次の操作: ${oneLine(message)}`, opts);
    },
    step(message) {
      p.log.step(safe(message), opts);
    },
    success(message) {
      p.log.success(safe(message), opts);
    },
    error(message) {
      p.log.error(safe(message), opts);
    },
  };
}
