import { spawn } from 'node:child_process';

// One `ansible-playbook` process boundary shared by the engine's stages and the read-only host observation. It has no
// other dependency so the observation entrypoint keeps loading from a minimal checkout.

/** The neutral target-identity environment of every Ansible run (the playbooks' `repository-vars.yml` reads exactly these). */
export const targetEnvironment = target => ({
  CODEXIA_TARGET_REPOSITORY: target.repository,
  CODEXIA_TARGET_REPOSITORY_ID: String(target.repositoryId),
  CODEXIA_TARGET_OWNER_ID: String(target.ownerId),
});

/**
 * A failed Ansible run keeps what the operator needs and nothing secret: stage, failing task(s), exit code or signal,
 * redacted reason, whether the run reported changes, and a stable `kind`. `diagnostic` is the plain redacted object that
 * crosses the engine boundary; raw output is never stored.
 */
export class AnsibleFailure extends Error {
  constructor({
    label,
    code,
    signal,
    task,
    message,
    unreachable,
    kind,
    censored = false,
    changed = 'UNKNOWN',
    origin = null,
    assertion = null,
    failures = [],
    warnings = 0,
    timeoutMs = null,
    readOnly = false,
  }) {
    const resolved = kind ?? (unreachable ? 'unreachable' : signal ? 'signal' : 'failed');
    super(
      `Ansible ${label} ${resolved === 'timeout' ? 'timed out' : resolved === 'signal' ? `was stopped by ${signal}` : 'failed'}${task ? ` at task "${task}"` : ''}${message ? `: ${message}` : ''}`,
    );
    this.code =
      { unreachable: 'ANSIBLE_UNREACHABLE', timeout: 'ANSIBLE_TIMEOUT', signal: 'ANSIBLE_SIGNALED' }[resolved] ?? 'ANSIBLE_STAGE_FAILED';
    this.label = label;
    this.exitCode = code ?? null;
    this.signal = signal ?? null;
    this.task = task ?? null;
    this.detail = message ?? null;
    this.kind = resolved;
    this.diagnostic = Object.freeze({
      label,
      kind: resolved,
      exitCode: code ?? null,
      signal: signal ?? null,
      task: task ?? null,
      message: message ?? null,
      censored,
      changed,
      origin,
      assertion,
      failures: failures.slice(0, 5),
      warnings,
      timeoutMs,
      readOnly,
    });
  }
}

const OUTPUT_TAIL = 256 * 1024;
const redactOutput = text =>
  text.replace(
    /age1[0-9a-z]{20,}|AGE-SECRET-KEY-[0-9A-Z]+|[A-Za-z0-9_-]{32,}|((?:token|secret|password|passphrase|grant|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+/giu,
    (_match, key) => (key ? `${key}[redacted]` : '[redacted]'),
  );
const FATAL = /fatal: \[([^\]\n]{1,80})\]: (FAILED|UNREACHABLE)! => /gu;

/** The balanced `{...}` JSON object starting at `from`, or null (bounded; string-aware). */
function objectAt(text, from) {
  if (text[from] !== '{') return null;
  let depth = 0;
  let inString = false;
  for (let index = from; index < Math.min(text.length, from + 16_384); index += 1) {
    const character = text[index];
    if (inString) {
      if (character === '\\') index += 1;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '{') depth += 1;
    else if (character === '}' && --depth === 0) return text.slice(from, index + 1);
  }
  return null;
}

const oneLine = (value, limit = 300) =>
  String(value ?? '')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, limit);

/**
 * Reads the failing task(s), reason and reported changes out of Ansible's output. Accepts the single-line and the
 * multi-line (indented JSON) `fatal:` forms. no_log tasks print only a "censored" notice, which is kept as the fact
 * "censored" and never unwrapped. Warnings (DEPRECATION/WARNING lines) are counted, never mistaken for the failure.
 */
export function summarizeAnsibleOutput(stdout, stderr = '') {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip literal ANSI terminal escapes from Ansible output.
  const text = redactOutput(`${stdout ?? ''}\n${stderr ?? ''}`).replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, '');
  const tasks = [...text.matchAll(/^(?:TASK|RUNNING HANDLER) \[([^\]\n]{1,160})\]/gmu)].map(match => ({
    name: match[1],
    index: match.index,
  }));
  const failures = [];
  for (const match of text.matchAll(FATAL)) {
    const start = match.index + match[0].length;
    const body = objectAt(text, start);
    const after = text.slice(start + (body?.length ?? 0), start + (body?.length ?? 0) + 40);
    if (/^\s*\.\.\.ignoring/u.test(after)) continue;
    let parsed = null;
    try {
      parsed = body ? JSON.parse(body) : null;
    } catch {
      /* fall back to the line below */
    }
    const censored = parsed?.censored !== undefined || /"censored"|no_log: true/u.test(body ?? '');
    const raw = parsed?.msg ?? (/"msg": "([^"]{0,300})"/u.exec(body ?? text.slice(start, start + 600)) ?? [])[1] ?? null;
    failures.push({
      task: tasks.filter(task => task.index < match.index).at(-1)?.name ?? null,
      message: censored || raw === null ? null : oneLine(raw),
      censored,
      unreachable: match[2] === 'UNREACHABLE',
      rc: Number.isSafeInteger(parsed?.rc) ? parsed.rc : null,
      assertion: typeof parsed?.assertion === 'string' ? oneLine(parsed.assertion, 160) : null,
    });
  }
  // Failures before any task (syntax, missing playbook, bad inventory) are reported as `ERROR!` / `[ERROR]:` lines.
  const preface = !failures.length ? [...text.matchAll(/^(?:ERROR[!:] ?|\[ERROR\]: )(.{1,300})$/gmu)].map(match => oneLine(match[1])) : [];
  // An interpreter crash (missing module, bad install) has no Ansible framing: its last exception line is the reason.
  if (!failures.length && !preface.length) {
    const exception = [...text.matchAll(/^([A-Za-z_.]*(?:Error|Exception)[^\n]{0,300})$/gmu)].at(-1)?.[1];
    if (exception) preface.push(oneLine(exception));
  }
  const origin = (/^Origin: (\S+?:\d+)/mu.exec(text)?.[1] ?? null)?.replace(/^.*?(?=deploy\/)/u, '') ?? null;
  const recap = [...text.matchAll(/^\S+\s*: ok=\d+\s+changed=(\d+)\s+unreachable=\d+\s+failed=\d+/gmu)];
  const changed = recap.length ? (recap.some(match => Number(match[1]) > 0) ? 'REPORTED' : 'NONE_REPORTED') : 'UNKNOWN';
  const warnings = (text.match(/^\[(?:DEPRECATION )?WARNING\]|DeprecationWarning|CryptographyDeprecationWarning/gmu) ?? []).length;
  const first = failures[0] ?? null;
  return {
    task: first?.task ?? tasks.at(-1)?.name ?? null,
    message: first ? first.message : (preface[0] ?? null),
    unreachable: first?.unreachable === true,
    censored: first?.censored === true,
    assertion: first?.assertion ?? null,
    rc: first?.rc ?? null,
    origin,
    changed,
    warnings,
    failures,
  };
}

/**
 * Spawns one `ansible-playbook` run and resolves on success. On failure it rejects with an `AnsibleFailure` (or an
 * `ANSIBLE_START_FAILED` failure). stdout and stderr tails are kept separately so a flood of warnings on one stream
 * cannot push the real failure out of the other. Output is never forwarded or stored.
 */
export function runAnsibleProcess({ label, program, args, env, cwd, stdio, timeoutMs = null, readOnly = false, onProgress = null }) {
  return new Promise((resolve, reject) => {
    // A run with a time limit (the read-only observation) gets its own process group so that a timeout can stop every
    // descendant; a mutating stage has no limit, stays in the caller's group and is only ever settled by its pipes' `close`.
    const child = spawn(program, args, { cwd, env, stdio: stdio ?? ['ignore', 'pipe', 'pipe'], detached: timeoutMs !== null });
    const stop = signal => {
      try {
        if (timeoutMs !== null) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        /* already gone */
      }
    };
    let out = '';
    let err = '';
    let timer = null;
    let timedOut = false;
    const keep = (current, part) => (current + part).slice(-OUTPUT_TAIL);
    // Progress is the playbook's own task names only (public source text); results, no_log output and other lines never leave here.
    let pending = '';
    let started = 0;
    const announce = part => {
      if (!onProgress) return;
      pending = (pending + part).slice(-4096);
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const task = /^(?:TASK|RUNNING HANDLER) \[([^\]\n]{1,160})\]/u.exec(line)?.[1];
        if (task) {
          started += 1;
          try {
            onProgress({ label, task: oneLine(redactOutput(task), 160), index: started });
          } catch {
            /* a display failure never changes the run */
          }
        }
      }
    };
    child.stdout?.setEncoding('utf8').on('data', part => {
      out = keep(out, part);
      announce(part);
    });
    child.stderr?.setEncoding('utf8').on('data', part => {
      err = keep(err, part);
    });
    if (timeoutMs)
      timer = setTimeout(() => {
        timedOut = true;
        stop('SIGTERM');
        // Descendants that survive SIGTERM are killed with the group; only a read-only run may be settled without `close`.
        setTimeout(() => {
          stop('SIGKILL');
          setTimeout(() => finish(null, 'SIGKILL'), 2000).unref();
        }, 5000).unref();
      }, timeoutMs);
    child.on('error', error => {
      clearTimeout(timer);
      reject(
        Object.assign(new Error(`Ansible ${label} could not start: ${error.code ?? error.message}`), {
          code: 'ANSIBLE_START_FAILED',
          label,
          diagnostic: Object.freeze({
            label,
            kind: 'start',
            exitCode: null,
            signal: null,
            task: null,
            message: oneLine(error.code ?? error.message),
            censored: false,
            changed: 'NONE_REPORTED',
            origin: null,
            assertion: null,
            failures: [],
            warnings: 0,
            timeoutMs: null,
            readOnly,
          }),
        }),
      );
    });
    let settled = false;
    // The run is finished only when every holder of its stdout/stderr has exited (`close`): a signalled parent whose
    // descendants keep changing the VM must not look finished, or the engine would release the host lock too early.
    child.on('close', (code, signal) => finish(code, signal));
    function finish(code, signal) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (code === 0 && !timedOut) {
        resolve();
        return;
      }
      const summary = summarizeAnsibleOutput(out, err);
      reject(
        new AnsibleFailure({
          label,
          code,
          signal,
          ...summary,
          kind: timedOut ? 'timeout' : summary.unreachable ? 'unreachable' : signal ? 'signal' : 'failed',
          timeoutMs: timedOut ? timeoutMs : null,
          readOnly,
        }),
      );
    }
  });
}
