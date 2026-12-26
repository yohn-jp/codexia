import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createTerminalPresentation } from './presentation.mjs';

/** Approval ports of the local Bootstrap. An approval is always bound to a digest of exactly what it authorises. */

export class ApprovalError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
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
  return async ({ id, title, binding, details = [] }) => {
    const digest = approvalDigest(id, binding);
    if (granted.has(grantText(id, digest))) {
      notice(`承認済み(非対話): ${id}`);
      return true;
    }
    const line = text =>
      String(text)
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
        .trim();
    notice(`未承認: ${line(title)}`);
    for (const detail of details) notice(`  対象: ${line(detail)}`);
    notice(`  理由: 非対話では --approve で明示された承認だけが有効で、この承認（${id}）が指定されていないため、変更せず停止しました`);
    notice(`  拘束 digest: ${digest}（上記の対象と計画に拘束される。内容が変わると digest も変わり承認は無効）`);
    notice(`  許可する場合は次を、そのままコピーして再実行: --approve ${grantText(id, digest)}`);
    notice(
      '  段階ごとに承認が必要なため、次の段階で別の --approve が求められる場合があります（今回の --approve は付けたまま追加してください）',
    );
    return false;
  };
}

/**
 * Interactive approver on the controlling terminal. A default-No confirmation is bound to the digest of the displayed
 * operation; the operator never has to transcribe internal approval material.
 */
export function createTerminalApprover({
  input = process.stdin,
  output = process.stderr,
  signal,
  onInterrupt,
  isTTY = Boolean(input.isTTY && output.isTTY),
} = {}) {
  const presentation = createTerminalPresentation({ input, output, signal, onInterrupt, isTTY });
  return async ({ id, title, details = [], binding, question, impact }) => {
    if (!isTTY) throw new ApprovalError('NEEDS_TERMINAL', '対話承認には端末が必要。非対話では --approve を指定する');
    const digest = approvalDigest(id, binding);
    return presentation.approve({ id, title, details, digest, question, impact });
  };
}

/** Gates that always need an explicit approval, even with --auto-approve. */
export const MANUAL_GATES = Object.freeze([
  'public-protocol',
  'owner-registered',
  'r8-auth-settings',
  'auth-settings-stage',
  'state-adoption',
  'probe-repair',
  'state-recovery',
]);

/** Initial-install steps that carry no decision of their own: an interactive `run` answers them itself and logs them. */
export const ROUTINE_GATES = Object.freeze([
  'cf-token:observation',
  'cf-token:infrastructure',
  'cf-token:publication',
  'connector-install',
  'r5',
  'r5-owner-setup',
  'r5-owner-publish',
  'r5-prepare-activation',
  'r6',
]);

const isManual = id => MANUAL_GATES.some(gate => id === gate || id.startsWith(`${gate}-`) || id.startsWith(`${gate}:`));

/**
 * `--auto-approve` (and, for the routine gates only, the default `run`): answers the confirmation itself, and records what it approved (gate, digest, create/change/delete lines).
 * It does not widen anything else: the ownership guard and the --allow-update/--allow-rotate/--allow-delete lists still decide
 * what may change, and MANUAL_GATES go to the person.
 */
export function createAutoApprover(fallback, { notice = () => {}, isAuto = id => !isManual(id) } = {}) {
  return async request => {
    const id = String(request.id);
    if (!isAuto(id)) return fallback(request);
    const digest = approvalDigest(request.id, request.binding);
    notice(`自動承認: ${request.title ?? request.id}（${request.id} / digest ${digest.slice(0, 16)}）`);
    for (const line of request.details ?? []) {
      if (/^\s*(新規作成|変更|更新|削除|置換|再作成|変更の内訳)/u.test(line)) notice(`  ${line.trim()}`);
    }
    return true;
  };
}

/**
 * Interactive selector for an observed candidate. Every choice remains bound to the complete candidate set and context;
 * The presentation layer handles accessible line-mode/cursor selection while this port maps to the observed candidate.
 */
export function createTerminalSelector({
  input = process.stdin,
  output = process.stderr,
  signal,
  onInterrupt,
  isTTY = Boolean(input.isTTY && output.isTTY),
  presentation: suppliedPresentation,
} = {}) {
  const presentation = suppliedPresentation ?? createTerminalPresentation({ input, output, signal, onInterrupt, isTTY });
  return async ({ id, title, details = [], candidates, binding, label, describeCandidate, detail }) => {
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
    for (const row of rows) {
      const lines = typeof describeCandidate === 'function' ? describeCandidate(row.candidate) : [];
      if (!Array.isArray(lines) || lines.some(line => typeof line !== 'string' || line.includes('\n') || line.includes('\r'))) {
        throw new ApprovalError('BAD_CANDIDATE_DETAILS', '候補条件の表示形式が不正です');
      }
    }
    const selected = await presentation.select({
      title,
      details,
      candidates: rows.map(row => row.candidate),
      label,
      describeCandidate,
      detail,
    });
    return selected ?? null;
  };
}

/** `--approve gate@digest` values: strict format only. */
export function parseGrants(values = []) {
  for (const value of values) {
    if (!/^[a-z0-9:_-]{1,64}@[a-f0-9]{64}$/u.test(value))
      throw new ApprovalError('BAD_GRANT', `承認指定の形式が不正: ${value.slice(0, 40)}`);
  }
  return values;
}

export const hasTerminal = () => {
  try {
    fs.closeSync(fs.openSync('/dev/tty', 'r'));
    return true;
  } catch {
    return false;
  }
};
