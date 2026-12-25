import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AnsibleFailure, ansibleRunner, summarizeAnsibleOutput } from '../engine/ports.mjs';
import { createDiagnostics, DIAGNOSTICS_SCHEMA, EXIT_STATE, redactText, renderRecord, writeReport } from './diagnostics.mjs';
import { EXIT, runLocalBootstrap } from './session.mjs';

const at = new Date('2026-12-04T00:00:00.000Z');

test('a record has a stable reason code, a bounded redacted text and only identifier/digest evidence', () => {
  const d = createDiagnostics({ clock: () => at, command: 'plan', target: { repository: 'o/r', repositoryId: 1, ownerId: 2 } });
  const entry = d.record({
    id: 'environment.x',
    status: 'FAILED',
    reason: 'ENV_X',
    detail: `token=abcdefghijklmnopqrstuvwxyz0123456789ABCD age1${'q'.repeat(58)} https://x/cb?code=SECRETCODE&state=s`,
    expected: 'a',
    observed: 'b',
    next: 'do it',
    evidence: { planSha256: 'a'.repeat(64), note: 'free text with a space and a very long tail '.repeat(10) },
  });
  assert.equal(entry.observedAt, at.toISOString());
  assert.doesNotMatch(JSON.stringify(entry), /abcdefghijklmnopqrstuvwxyz0123456789ABCD|SECRETCODE|age1q/u);
  assert.equal(entry.evidence.planSha256, 'a'.repeat(64));
  assert.ok(entry.evidence.note.length <= 121);
  assert.throws(() => d.record({ id: 'x', status: 'OK', reason: 'ENV_X' }), /status/u);
  assert.throws(() => d.record({ id: 'x', status: 'FAILED', reason: 'bad code' }), /reason/u);
  assert.match(renderRecord(entry), /^\[FAILED\] environment\.x — reason=ENV_X/u);
  assert.match(renderRecord(entry), /次の操作: do it/u);
});

test('the report is versioned, distinguishes ACTIVE from ACCEPTED, and maps every exit status to a state; a file is never overwritten', () => {
  assert.deepEqual(EXIT_STATE, { 0: 'VERIFIED', 1: 'FAILED', 2: 'NOT_RUN', 3: 'UNKNOWN', 130: 'NOT_RUN' });
  const d = createDiagnostics({ clock: () => at, command: 'run' });
  d.setActivation('ACTIVE');
  const report = d.report({ exit: 3, cleanup: 'UNKNOWN' });
  assert.equal(report.format, DIAGNOSTICS_SCHEMA);
  assert.equal(report.state, 'UNKNOWN');
  assert.equal(report.activation, 'ACTIVE');
  assert.equal(report.accepted, 'NOT_CHECKED', 'a local run never claims ACCEPTED');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-'));
  try {
    const file = path.join(dir, 'report.json');
    writeReport(file, report);
    const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      assert.equal(fs.fstatSync(descriptor).mode & 0o777, 0o600);
      assert.equal(JSON.parse(fs.readFileSync(descriptor, 'utf8')).format, DIAGNOSTICS_SCHEMA);
    } finally {
      fs.closeSync(descriptor);
    }
    assert.throws(() => writeReport(file, report), /EEXIST/u);
    fs.symlinkSync(file, path.join(dir, 'link.json'));
    assert.throws(() => writeReport(path.join(dir, 'link.json'), report), /EEXIST|ELOOP/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an Ansible failure keeps the failing task and a redacted message instead of a generic stage failure', async () => {
  const output = `PLAY [x]\nTASK [Gathering]\nok\nTASK [Install podman]\nfatal: [codexia]: FAILED! => {"changed": false, "msg": "No package matching podman; token=SUPERSECRETVALUEWITHLENGTH0123456789abcdef"}\n`;
  const summary = summarizeAnsibleOutput(output);
  assert.equal(summary.task, 'Install podman');
  assert.match(summary.message, /No package matching podman/u);
  assert.doesNotMatch(summary.message, /SUPERSECRET/u);
  assert.equal(summarizeAnsibleOutput('TASK [Ping]\nfatal: [h]: UNREACHABLE! => {"msg": "ssh: connect timed out"}').unreachable, true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ans-'));
  try {
    const binary = path.join(dir, 'ansible-playbook');
    fs.writeFileSync(
      binary,
      `#!/bin/sh\nprintf 'TASK [Create user]\\n'\nprintf 'fatal: [h]: FAILED! => {"msg": "uid 1001 is taken"}\\n' >&2\nexit 2\n`,
      { mode: 0o700 },
    );
    const runner = ansibleRunner({
      binary,
      repositoryRoot: dir,
      inventory: path.join(dir, 'inv.yml'),
      baseEnvironment: { PATH: process.env.PATH },
    });
    await assert.rejects(
      runner.run('bootstrap', { target: { repository: 'o/r', repositoryId: 1, ownerId: 2 }, extraVarsFile: path.join(dir, 'v.json') }),
      error => {
        assert.ok(error instanceof AnsibleFailure);
        assert.equal(error.code, 'ANSIBLE_STAGE_FAILED');
        assert.equal(error.task, 'Create user');
        assert.match(error.message, /uid 1001 is taken/u);
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the session records every stage result and its reason from the same typed observation, without hiding the failing task', async () => {
  const diagnostics = createDiagnostics({ clock: () => at, command: 'run' });
  const notices = [];
  const failure = Object.assign(new Error('Ansible stage bootstrap failed at task "Create user": uid 1001 is taken'), {
    code: 'ANSIBLE_STAGE_FAILED',
    task: 'Create user',
  });
  const deps = {
    ui: { notice: line => notices.push(line), approve: async () => true },
    diagnostics,
    clock: () => at,
    checkEnvironment: async () => [
      { id: 'node.version', status: 'OK', detail: 'v24', remedy: '' },
      { id: 'credential.tmpfs', status: 'MISSING', detail: 'XDG_RUNTIME_DIR 未設定', remedy: 'ログインし直す' },
    ],
  };
  assert.equal(await runLocalBootstrap({ command: 'run', deps }), EXIT.NEEDS_ACTION);
  const records = diagnostics.records();
  assert.deepEqual(
    records.map(entry => [entry.id, entry.status, entry.reason]),
    [
      ['environment.node.version', 'VERIFIED', 'ENV_NODE_VERSION'],
      ['environment.credential.tmpfs', 'FAILED', 'ENV_CREDENTIAL_TMPFS'],
      ['cleanup', 'VERIFIED', 'CLEANUP_VERIFIED'],
    ],
  );
  assert.equal(records[1].next, 'ログインし直す');

  const failing = createDiagnostics({ clock: () => at, command: 'run' });
  const failDeps = {
    ui: { notice: () => {}, approve: async () => true },
    diagnostics: failing,
    clock: () => at,
    checkEnvironment: async () => [],
    acquireRelease: async () => {
      throw failure;
    },
    cloudflare: { close: async () => ({ revoked: [], unknown: [] }) },
  };
  assert.equal(await runLocalBootstrap({ command: 'run', deps: failDeps }), EXIT.FAILED);
  const session = failing.records().find(entry => entry.id === 'session');
  assert.equal(session.status, 'FAILED');
  assert.equal(session.reason, 'ANSIBLE_STAGE_FAILED');
  assert.equal(session.evidence.failedTask, 'Create user');
  assert.ok(failing.records().some(entry => entry.id === 'cleanup' && entry.status === 'VERIFIED'));
});

test('redaction removes credentials from free text and keeps it bounded', () => {
  assert.equal(redactText('a\u0007b\n\nc'), 'a b c');
  assert.match(redactText('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345678901'), /\[redacted\]/u);
  assert.ok(redactText('x '.repeat(1000)).length <= 401);
});

test('the name of an issued temporary Token stays readable for its manual cleanup', () => {
  const name = 'codexia-1450072993-0123abcd-observation';
  assert.equal(redactText(`残存トークン ${name}`), `残存トークン ${name}`);
  assert.match(redactText(`secret ${'k'.repeat(40)}`), /\[redacted\]/u);
});

test('redaction covers Authorization schemes, URL credentials and the target identity, yet keeps resource UUIDs readable', () => {
  assert.doesNotMatch(redactText('Authorization: Bearer shorttoken123'), /shorttoken123/u);
  assert.doesNotMatch(redactText('Authorization: Basic dXNlcjpwYXNz'), /dXNlcjpwYXNz/u);
  assert.doesNotMatch(redactText('clone https://user:hunter2@example.com/o/r failed'), /hunter2/u);
  assert.doesNotMatch(redactText('api_key=abc123 Cookie: session=abcd1234'), /abc123|abcd1234/u);
  assert.doesNotMatch(redactText('age-secret-key-1qqqqqqqq'), /qqqqqqqq/u);
  const uuid = '6f9619ff-8b86-d011-b42d-00c04fc964ff';
  assert.equal(redactText(`候補 ${uuid}`), `候補 ${uuid}`);
  const report = createDiagnostics({
    clock: () => at,
    command: 'plan',
    target: { repository: 'https://u:ghp_ABC123short@github.com/o/r', repositoryId: 1 },
  }).report({ exit: 2 });
  assert.doesNotMatch(JSON.stringify(report), /ghp_ABC123short/u);
  assert.equal(report.target.repositoryId, 1);
});
