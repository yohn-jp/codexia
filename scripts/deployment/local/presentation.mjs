import * as p from '../../ci/evidence/terminal-prompts.mjs';
import readline from 'node:readline';

const safe = value => String(value).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, ' ');
const oneLine = value => safe(value).replace(/\s+/gu, ' ').trim();
const cleanLines = lines => lines.map(line => oneLine(line));
const localExpiry = value => {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? oneLine(value) : new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric', timeZoneName: 'short',
  }).format(date);
};
const CHECK_MARK = { OK: '✓ 済', PENDING: '… 未実施', MISSING: '✗ 要対応', UNKNOWN: '? 不明' };
/** One precondition as a single readable line; the status word is kept next to the mark so colour is never the only signal. */
export const formatCheck = check => `${CHECK_MARK[check.status] ?? `? ${oneLine(check.status)}`}  ${oneLine(check.id)}: ${oneLine(check.detail)}${check.status === 'OK' || check.status === 'PENDING' ? '' : ` → ${oneLine(check.remedy ?? '')}`}`;
/** The same line family for every command, so doctor, plan and run read identically. */
export function reportChecks(ui, checks) {
  if (typeof ui.lines === 'function') {
    ui.lines(checks.map(formatCheck));
    const blocked = checks.filter(check => check.status !== 'OK' && check.status !== 'PENDING');
    (blocked.length ? ui.error ?? ui.notice : ui.success ?? ui.notice)(blocked.length ? `前提条件 ${blocked.length} 件に対応が必要` : '前提条件を満たしています');
    return;
  }
  for (const check of checks) ui.notice(`[${check.status}] ${check.id}: ${check.detail}${check.status === 'OK' || check.status === 'PENDING' ? '' : ` → ${check.remedy}`}`);
}
const lineMode = () => process.env.TERM === 'dumb';
const askLine = (input, output, prompt, signal) => new Promise(resolve => {
  if (signal?.aborted) { resolve(null); return; }
  const rl = readline.createInterface({ input, output, terminal: false });
  let settled = false;
  const finish = value => { if (settled) return; settled = true; signal?.removeEventListener('abort', onAbort); rl.close(); resolve(value); };
  const onAbort = () => finish(null);
  rl.once('close', () => { if (!settled) { settled = true; signal?.removeEventListener('abort', onAbort); resolve(null); } });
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
export function createTerminalPresentation({ input = process.stdin, output = process.stderr, signal, onInterrupt, isTTY = Boolean(input.isTTY && output.isTTY) } = {}) {
  const opts = { input, output, ...(signal ? { signal } : {}), accessible: !isTTY || lineMode() };
  async function prompt(start) {
    const interrupted = (_character, key) => {
      if (key?.ctrl && key.name === 'c') onInterrupt?.();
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
    try {
      return await start();
    } finally {
      input.removeListener('keypress', interrupted);
      if (typeof rawMode === 'function') {
        if (ownRawMode) input.setRawMode = rawMode;
        else delete input.setRawMode;
      }
    }
  }
  return {
    notice(message) { p.log.info(safe(message).trimEnd(), opts); },
    async select({ title, details = [], candidates, label, describeCandidate }) {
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
      if (lineMode()) {
        output.write(`\n${oneLine(title)}\n${cleanLines(details).map(line => `  ${line}`).join('\n')}${details.length ? '\n' : ''}`);
        options.forEach((option, index) => output.write(`  ${index + 1}. ${option.label}${option.hint ? ` — ${option.hint}` : ''}\n`));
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
      const cancelValue = -1;
      const choice = await prompt(() => p.select({ ...opts, message: safe(title), options: [...options, { value: cancelValue, label: '取消' }], initialValue: cancelValue }));
      return p.isCancel(choice) || choice === cancelValue ? null : candidates[choice];
    },
    async approve({ title, details = [] }) {
      if (!isTTY) throw Object.assign(new Error('対話承認には端末が必要。非対話では --approve を指定する'), { code: 'NEEDS_TERMINAL' });
      if (lineMode()) {
        const detailText = cleanLines(details);
        output.write(`\n${oneLine(title)}\n${detailText.map(line => `  ${line}`).join('\n')}${detailText.length ? '\n' : ''}`);
        while (true) {
          const answer = await askLine(input, output, '変更を許可しますか？ [y/N] ', signal);
          if (answer === null || /^(n|no)?$/iu.test(answer.trim())) return false;
          if (/^(y|yes)$/iu.test(answer.trim())) return true;
          output.write('許可する場合は y、拒否する場合は n または Enter を入力してください\n');
        }
      }
      p.log.step(oneLine(title), opts);
      for (const line of cleanLines(details)) output.write(`  ${line}\n`);
      const answer = await prompt(() => p.confirm({ ...opts, message: 'この変更を許可しますか？', initialValue: false, active: 'はい', inactive: 'いいえ' }));
      return !p.isCancel(answer) && answer === true;
    },
    async text({ message, validate, placeholder }) {
      if (!isTTY) throw Object.assign(new Error('入力には端末が必要'), { code: 'NEEDS_TERMINAL' });
      if (lineMode()) {
        while (true) {
          const answer = await askLine(input, output, `${oneLine(message)}${placeholder ? ` (${oneLine(placeholder)})` : ''}: `, signal);
          if (answer === null) return null;
          const error = validatePrompt(answer, validate);
          if (!error) return answer;
          output.write(`${oneLine(error)}\n`);
        }
      }
      const answer = await prompt(() => p.text({ ...opts, message: oneLine(message), placeholder: placeholder ? oneLine(placeholder) : undefined,
        validate: value => validatePrompt(value, validate) ?? undefined }));
      return p.isCancel(answer) ? null : answer;
    },
    device({ url, code, expires }) {
      if (!isTTY || !output.isTTY) return;
      output.write(`\nCloudflare Device Flow\nURL\n${oneLine(url)}\n認証コード\n${oneLine(code)}\n有効時間  ${localExpiry(expires)}\nブラウザーでの認証を待っています（Ctrl+C で中断）\n`);
    },
    /** Related facts as one block (one blank gutter line instead of one per fact). */
    lines(lines) { p.log.message(cleanLines(lines).join('\n'), opts); },
    /** The single next operation, set apart from status output. */
    next(message) { p.log.step(`次の操作: ${oneLine(message)}`, opts); },
    step(message) { p.log.step(safe(message), opts); },
    success(message) { p.log.success(safe(message), opts); },
    error(message) { p.log.error(safe(message), opts); },
  };
}
