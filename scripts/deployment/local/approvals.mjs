import { createHash } from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';

/** Approval ports of the local Bootstrap. An approval is always bound to a digest of exactly what it authorises. */

export class ApprovalError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** The digest an operator approves: the gate id plus its deterministic binding (never timestamps or randomness). */
export const approvalDigest = (id, binding) => hash([id, binding ?? null]);

export const grantText = (id, digest) => `${id}@${digest}`;

/**
 * Non-interactive approver. Only grants named on the command line as `<gate>@<digest>` are honoured, and each is
 * bound to the digest of the exact plan, import list or credential request the run produced. There is no blanket
 * "yes": a changed plan, target or artifact produces a different digest and is refused with no side effect.
 */
export function createGrantApprover(grants, { notice = () => {} } = {}) {
  const granted = new Set(grants);
  return async ({ id, title, binding }) => {
    const digest = approvalDigest(id, binding);
    if (granted.has(grantText(id, digest))) { notice(`承認済み(非対話): ${id}`); return true; }
    notice(`未承認: ${title}`);
    notice(`  この操作を許可するには --approve ${grantText(id, digest)} を指定して再実行`);
    return false;
  };
}

/**
 * Interactive approver on the controlling terminal. The operator types the first 8 hex digits of the digest shown with
 * the plan, so a reflexive "y" never approves and the typed value is tied to what was displayed.
 */
export function createTerminalApprover({ input = process.stdin, output = process.stderr, isTTY = Boolean(process.stdin.isTTY) } = {}) {
  return async ({ id, title, details = [], binding }) => {
    if (!isTTY) throw new ApprovalError('NEEDS_TERMINAL', '対話承認には端末が必要。非対話では --approve を指定する');
    const digest = approvalDigest(id, binding);
    output.write(`\n== 承認: ${title} ==\n${details.map(line => `  ${line}`).join('\n')}${details.length ? '\n' : ''}`);
    const rl = readline.createInterface({ input, output });
    try {
      const answer = await new Promise(resolve => rl.question(`承認する場合は ${digest.slice(0, 8)} を入力（それ以外は拒否）: `, resolve));
      return answer.trim() === digest.slice(0, 8);
    } finally { rl.close(); }
  };
}

/**
 * Interactive selector for an observed candidate. Every choice is bound to the complete candidate set and context;
 * the operator enters the short digest shown beside the chosen option, and cancel/EOF/invalid input returns null.
 */
export function createTerminalSelector({ input = process.stdin, output = process.stderr, isTTY = Boolean(input.isTTY && output.isTTY) } = {}) {
  return async ({ id, title, details = [], candidates, binding, label, describeCandidate }) => {
    if (!isTTY) throw new ApprovalError('NEEDS_TERMINAL', '候補選択には端末が必要。非対話では観測済みの値を明示する');
    if (!Array.isArray(candidates) || candidates.length === 0 || typeof label !== 'function') {
      throw new ApprovalError('NO_CANDIDATES', '選択できる観測済み候補がありません');
    }
    const rows = candidates.map(candidate => {
      const digest = approvalDigest(id, { binding, candidate });
      return { candidate, digest, short: digest.slice(0, 8) };
    });
    if (new Set(rows.map(row => row.short)).size !== rows.length) {
      throw new ApprovalError('DIGEST_COLLISION', '候補選択digestが重複しています');
    }
    output.write(`\n== 候補選択: ${title} ==\n${details.map(line => `  ${line}`).join('\n')}${details.length ? '\n' : ''}`);
    let candidateOutputBytes = 0;
    for (const [index, row] of rows.entries()) {
      const lines = typeof describeCandidate === 'function' ? describeCandidate(row.candidate) : [];
      if (!Array.isArray(lines) || lines.some(line => typeof line !== 'string' || line.includes('\n') || line.includes('\r'))) {
        throw new ApprovalError('BAD_CANDIDATE_DETAILS', '候補条件の表示形式が不正です');
      }
      const rendered = [`  ${index + 1}. ${label(row.candidate)} [${row.short}]\n`,
        ...lines.map(line => `       ${line}\n`)];
      candidateOutputBytes += rendered.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8'), 0);
      if (candidateOutputBytes > 262_144) throw new ApprovalError('CANDIDATE_DETAILS_TOO_LARGE', '候補条件の表示量が上限を超えています');
      for (const line of rendered) output.write(line);
    }
    const rl = readline.createInterface({ input, output });
    try {
      const answer = await new Promise(resolve => {
        let settled = false;
        const finish = value => { if (!settled) { settled = true; resolve(value); } };
        rl.once('close', () => finish(null));
        rl.question('選択する候補のdigestを入力（取消は空欄）: ', finish);
      });
      const selected = rows.filter(row => typeof answer === 'string' && answer.trim() === row.short);
      return selected.length === 1 ? selected[0].candidate : null;
    } finally { rl.close(); }
  };
}

/** `--approve gate@digest` values: strict format only. */
export function parseGrants(values = []) {
  for (const value of values) {
    if (!/^[a-z0-9:_-]{1,64}@[a-f0-9]{64}$/u.test(value)) throw new ApprovalError('BAD_GRANT', `承認指定の形式が不正: ${value.slice(0, 40)}`);
  }
  return values;
}

export const hasTerminal = () => {
  try { fs.closeSync(fs.openSync('/dev/tty', 'r')); return true; } catch { return false; }
};
