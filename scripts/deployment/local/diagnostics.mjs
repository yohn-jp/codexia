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

const SECRET_PATTERNS = [
  /age1[0-9a-z]{20,}/gu, /AGE-SECRET-KEY-[0-9A-Z]+/gu, /[A-Za-z0-9_-]{32,}/gu,
  /(?<=(?:token|secret|password|passphrase|grant|code|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+/giu,
  /(?<=[?&](?:code|state|token|key)=)[^&\s]+/giu,
];

/** Redacts anything that can carry a credential and bounds the length; the result is safe to print and to store. */
export function redactText(value, limit = MAX_TEXT) {
  let text = String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ');
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[redacted]');
  text = text.replace(/\s+/gu, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

const evidenceValue = value => {
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  const text = String(value);
  // Digests and fixed identifiers only; anything else is redacted text.
  return /^(sha256:)?[a-f0-9]{64}$/u.test(text) || /^[A-Za-z0-9._:@/-]{1,64}$/u.test(text) && !/[A-Za-z0-9_-]{32,}/u.test(text) ? text : redactText(text, 120);
};

export function createDiagnostics({ clock = () => new Date(), command, target = null } = {}) {
  const records = [];
  let activation = 'UNKNOWN';
  return {
    /** ACTIVE (the ordinary Backend serves the certified release) or NOT_ACTIVE, from the observation; never ACCEPTED. */
    setActivation: value => { activation = value; },
    /**
     * One observation. `status` is VERIFIED, FAILED, UNKNOWN or NOT_RUN; `reason` is a stable code; `expected`/`observed`
     * state what was required and seen; `next` is the concrete operator action; `evidence` is identifiers/digests only.
     */
    record({ id, status, reason, detail = '', expected = null, observed = null, impact = null, next = null, evidence = {}, stage = null }) {
      if (!STATUSES.includes(status)) throw new Error(`Invalid diagnostic status: ${status}`);
      if (!REASON.test(reason ?? '')) throw new Error(`Invalid diagnostic reason code: ${reason}`);
      const entry = { id: redactText(id, 80), stage: stage ? redactText(stage, 60) : null, status, reason, detail: redactText(detail),
        expected: expected === null ? null : redactText(expected, 160), observed: observed === null ? null : redactText(observed, 160),
        impact: impact === null ? null : redactText(impact, 200), next: next === null ? null : redactText(next, 240),
        evidence: Object.fromEntries(Object.entries(evidence).map(([key, value]) => [key, evidenceValue(value)])),
        observedAt: clock().toISOString() };
      records.push(entry);
      return entry;
    },
    records: () => records.map(entry => ({ ...entry })),
    /** The versioned report. `activation` is the state of the installation; ACCEPTED is never claimed by a local run. */
    report({ exit, cleanup = null }) {
      return { format: DIAGNOSTICS_SCHEMA, command, target, observedAt: clock().toISOString(), exit, state: EXIT_STATE[exit] ?? 'UNKNOWN',
        activation, accepted: 'NOT_CHECKED', cleanup, records: records.map(entry => ({ ...entry })) };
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
  try { fs.writeFileSync(descriptor, JSON.stringify(report, null, 2) + '\n'); } finally { fs.closeSync(descriptor); }
}
