import fs from 'node:fs';

/**
 * Typed diagnostics of one local Bootstrap session (LOCAL-BOOTSTRAP-OPENTOFU: 診断の意味契約). Every record is produced
 * once, from a typed observation; the human line and the machine-readable report are both derived from the same record.
 * Records carry no secret: free text is redacted and bounded, and structured evidence is limited to identifiers and digests.
 */
export const DIAGNOSTICS_SCHEMA = 'codexia-bootstrap-diagnostics/v1';
export const STATUSES = Object.freeze(['VERIFIED', 'FAILED', 'UNKNOWN', 'NOT_RUN']);
/** Exit statuses of the contract: 0 stage established, 1 failed, 2 safe stop (missing / awaiting approval), 3 unknown, 130 interrupted. */
export const EXIT_STATE = Object.freeze({ 0: 'VERIFIED', 1: 'FAILED', 2: 'NOT_RUN', 3: 'UNKNOWN', 130: 'NOT_RUN' });

const REASON = /^[A-Z][A-Z0-9_]{2,63}$/u;
const MAX_TEXT = 400;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
// A Cloudflare resource UUID is an identifier the operator needs to read (candidate lists); it is not a credential.
// The same holds for the name of a temporary Token this command issues: the operator needs it to find and revoke it.
const TOKEN_NAME = /^codexia-[0-9]+-[0-9a-f]{8}-[a-z]+$/u;
const keepIdentifier = match => (UUID.test(match) || TOKEN_NAME.test(match) ? match : '[redacted]');
const SECRET_PATTERNS = [
  /age1[0-9a-z]{20,}/gu,
  /AGE-SECRET-KEY-[0-9A-Z]+/giu,
  [/[A-Za-z0-9_-]{32,}/gu, keepIdentifier],
  /(?<=authorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+)[^\s"',}]+/giu,
  /(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+(?=@)/giu,
  /(?<=(?:token|secret|password|passphrase|grant|code|authorization|api[_-]?key|cookie)["']?\s*[:=]\s*["']?)[^\s"',}]+/giu,
  /(?<=[?&](?:code|state|token|key)=)[^&\s]+/giu,
];

/** Redacts anything that can carry a credential and bounds the length; the result is safe to print and to store. */
export function redactText(value, limit = MAX_TEXT) {
  let text = String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ');
  for (const entry of SECRET_PATTERNS) text = Array.isArray(entry) ? text.replace(entry[0], entry[1]) : text.replace(entry, '[redacted]');
  text = text.replace(/\s+/gu, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

const evidenceValue = value => {
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  const text = String(value);
  // Digests and fixed identifiers only; anything else is redacted text.
  return /^(sha256:)?[a-f0-9]{64}$/u.test(text) || (/^[A-Za-z0-9._:@/-]{1,64}$/u.test(text) && !/[A-Za-z0-9_-]{32,}/u.test(text))
    ? text
    : redactText(text, 120);
};

/** The target identity comes from operator flags: strings pass the same redaction as every other free text. */
const redactTarget = target =>
  target && typeof target === 'object'
    ? Object.fromEntries(Object.entries(target).map(([key, value]) => [key, typeof value === 'string' ? redactText(value, 120) : value]))
    : target;

export function createDiagnostics({ clock = () => new Date(), command, target = null } = {}) {
  const records = [];
  let activation = 'UNKNOWN';
  return {
    /** ACTIVE (the ordinary Backend serves the certified release) or NOT_ACTIVE, from the observation; never ACCEPTED. */
    setActivation: value => {
      activation = value;
    },
    /**
     * One observation. `status` is VERIFIED, FAILED, UNKNOWN or NOT_RUN; `reason` is a stable code; `expected`/`observed`
     * state what was required and seen; `next` is the concrete operator action; `evidence` is identifiers/digests only.
     */
    record({ id, status, reason, detail = '', expected = null, observed = null, impact = null, next = null, evidence = {}, stage = null }) {
      if (!STATUSES.includes(status)) throw new Error(`Invalid diagnostic status: ${status}`);
      if (!REASON.test(reason ?? '')) throw new Error(`Invalid diagnostic reason code: ${reason}`);
      const entry = {
        id: redactText(id, 80),
        stage: stage ? redactText(stage, 60) : null,
        status,
        reason,
        detail: redactText(detail),
        expected: expected === null ? null : redactText(expected, 160),
        observed: observed === null ? null : redactText(observed, 160),
        impact: impact === null ? null : redactText(impact, 200),
        next: next === null ? null : redactText(next, 240),
        evidence: Object.fromEntries(Object.entries(evidence).map(([key, value]) => [key, evidenceValue(value)])),
        observedAt: clock().toISOString(),
      };
      records.push(entry);
      return entry;
    },
    records: () => records.map(entry => ({ ...entry })),
    /** The versioned report. `activation` is the state of the installation; ACCEPTED is never claimed by a local run. */
    report({ exit, cleanup = null }) {
      return {
        format: DIAGNOSTICS_SCHEMA,
        command,
        target: redactTarget(target),
        observedAt: clock().toISOString(),
        exit,
        state: EXIT_STATE[exit] ?? 'UNKNOWN',
        activation,
        accepted: 'NOT_CHECKED',
        cleanup,
        records: records.map(entry => ({ ...entry })),
      };
    },
  };
}

const STAGE_NAMES = {
  observation: 'VM状態の観測（読み取り専用）',
  'stage host': 'host設定',
  'stage secrets': '秘密の配置',
  'stage base': '基盤設定',
  'stage connector': 'connector配置',
  'stage bootstrap': '登録用基盤の準備',
  'stage deploy': 'Backend配備',
  'prepare-owner-activation.yml': 'Owner有効化の準備',
  'follow-backup-release.yml': 'backup実行主体の追従',
};
const CHANGE_TEXT = {
  REPORTED: '変更の報告あり（途中まで適用済み。再観測で現状を確認する）',
  NONE_REPORTED: '変更の報告なし（失敗したtask内の途中変更は未検証）',
  UNKNOWN: '変更有無 UNKNOWN（実行結果の集計なし）',
};

/**
 * One failure in the operator's words, from the typed failure of the engine (`AnsibleFailure.diagnostic`) or, for any
 * other error, its reason code and message. The same record feeds the screen and the report; nothing here is raw output.
 * Returns the stable reason code, display lines, the concrete recovery, the impact and bounded structured evidence.
 */
export function describeFailure(error) {
  const failure = error?.diagnostic;
  const code = /^[A-Z][A-Z0-9_]{2,63}$/u.test(error?.code ?? '') ? error.code : null;
  if (code === 'RELEASE_SIGNATURE_INVALID') {
    return {
      reason: code,
      lines: [`認定 Release の署名検証に失敗（${code}）: ${redactText(error.message, 600)}`],
      impact: 'Release を受け入れず、配備を停止しました',
      next: '発行元に署名と認定 source の照合を依頼してください。修正版が必要な場合は公開後に導入手順から再開してください',
      evidence: {},
    };
  }
  if (!failure || typeof failure !== 'object') {
    return {
      reason: code ?? 'STAGE_FAILED',
      lines: [redactText(error?.message ?? String(error), 600)],
      impact: '失敗した段階の変更有無は未確認（途中までの変更は否定できない）。実観測で収束を確認できた段だけが保持済みと扱える',
      next: error?.next ?? '詳細を確認し、実観測から再実行する',
      evidence: error?.task ? { failedTask: error.task } : {},
    };
  }
  const stage = STAGE_NAMES[failure.label] ?? failure.label;
  const lines = [`工程: ${stage}`];
  let next;
  if (failure.kind === 'start') {
    lines.push(`起動失敗: ansible-playbook を起動できない (${failure.message ?? 'unknown'})`);
    next = 'ansible-core の導入と PATH を確認する（doctor）。VM は変更していない';
  } else if (failure.kind === 'timeout') {
    lines.push(`時間切れ: ${Math.round((failure.timeoutMs ?? 0) / 1000)} 秒で打ち切った（SIGTERM）`);
    if (failure.task) lines.push(`最後に開始した task: ${redactText(failure.task, 160)}`);
    next = '対象VMの負荷と systemd の状態を確認し、実観測から再実行する。無条件の再試行はしない';
  } else {
    if (failure.task) lines.push(`失敗 task: ${redactText(failure.task, 160)}`);
    if (failure.kind === 'signal') lines.push(`シグナル ${failure.signal} で停止`);
    else lines.push(`終了コード: ${failure.exitCode ?? '不明'}${failure.kind === 'unreachable' ? '（接続不能）' : ''}`);
    if (failure.censored)
      lines.push(`理由: task 出力は no_log により秘匿${failure.origin ? `。task の定義: ${redactText(failure.origin, 120)}` : ''}`);
    else if (failure.message)
      lines.push(`理由: ${redactText(failure.message, 240)}${failure.assertion ? `（条件 ${redactText(failure.assertion, 120)}）` : ''}`);
    else lines.push('理由: Ansible が理由を出力しなかった');
    if (failure.failures?.length > 1)
      lines.push(
        `他の失敗 task: ${failure.failures
          .slice(1)
          .map(item => redactText(item.task ?? '不明', 80))
          .join(' / ')}`,
      );
    if (failure.kind === 'unreachable') next = 'ローカル接続（ansible_connection=local）と実行ユーザーを確認する。VM は変更していない';
    else if (failure.readOnly)
      next = failure.censored
        ? `失敗 task の定義${failure.origin ? ` (${redactText(failure.origin, 80)})` : ''}を確認し、対象VMの前提（OS・systemd・ユーザー）を直して再実行する`
        : '理由に示された前提を直して再実行する';
    else next = '失敗 task の理由を直し、実観測から再実行する。無条件の再試行はしない';
  }
  lines.push(failure.readOnly ? '変更: なし（読み取り専用の観測）' : `変更: ${CHANGE_TEXT[failure.changed] ?? CHANGE_TEXT.UNKNOWN}`);
  if (failure.warnings > 0) lines.push(`警告 ${failure.warnings} 件（stderr の警告。失敗の原因ではない）`);
  return {
    reason: code ?? 'ANSIBLE_STAGE_FAILED',
    lines,
    next,
    impact: failure.readOnly ? 'VM は変更していない。以降の段階は開始しない' : '以降の段階は開始しない。収束済みの段は保持される',
    evidence: {
      ...(failure.task ? { failedTask: failure.task } : {}),
      failureKind: failure.kind,
      ...(failure.exitCode !== null ? { exitCode: failure.exitCode } : {}),
      ...(failure.signal ? { signal: failure.signal } : {}),
      censored: Boolean(failure.censored),
      changed: failure.readOnly ? 'NONE' : failure.changed,
      ...(failure.origin ? { origin: failure.origin } : {}),
    },
  };
}

/** The human rendering of one record: state, reason, what was expected and seen, and the next action. */
export function renderRecord(entry) {
  const parts = [`[${entry.status}] ${entry.id}`, `reason=${entry.reason}`];
  if (entry.detail) parts.push(entry.detail);
  if (entry.expected !== null || entry.observed !== null) parts.push(`期待: ${entry.expected ?? '-'} / 観測: ${entry.observed ?? '-'}`);
  if (entry.impact) parts.push(`影響: ${entry.impact}`);
  if (entry.next) parts.push(`次の操作: ${entry.next}`);
  return parts.join(' — ');
}

/** Writes the report to a new owner-only file. An existing file or a symbolic link is never overwritten or followed. */
export function writeReport(file, report) {
  const descriptor = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(report, null, 2)}\n`);
  } finally {
    fs.closeSync(descriptor);
  }
}
