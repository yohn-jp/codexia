import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AnsibleFailure, runAnsibleProcess, summarizeAnsibleOutput, targetEnvironment } from './ansible-process.mjs';
import { observeLifecycleHost } from './host-observation.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const hasAnsible = spawnSync('ansible-playbook', ['--version'], { stdio: 'ignore' }).status === 0;
const real = { skip: hasAnsible ? false : 'ansible-playbook is not installed: the real-process boundary is NOT verified' };
const target = { repository: 'acme/codexia', repositoryId: 123, ownerId: 456 };
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ansible-process-'));
const closed = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8' };

const inventoryOf = dir => {
  const file = path.join(dir, 'inventory.yml');
  fs.writeFileSync(
    file,
    [
      'all:',
      '  children:',
      '    codexia:',
      '      hosts:',
      '        node:',
      '          ansible_connection: local',
      '      vars:',
      '        codexia_target_repository: "acme/codexia"',
      '        codexia_target_repository_id: 123',
      '        codexia_target_owner_id: 456',
      '',
    ].join('\n'),
  );
  return file;
};

test('the parser reads the multi-line fatal block, the failing task, the assertion and the reported changes', () => {
  const stdout = [
    'PLAY [x] ***',
    '',
    'TASK [Require a single pinned target] ***',
    '[ERROR]: Task failed: Action failed: Assertion failed',
    'Origin: /srv/codexia/deploy/ansible/preflight-observe.yml:26:7',
    '',
    'fatal: [node]: FAILED! => {',
    '    "assertion": "codexia_image_repository | length > 0",',
    '    "changed": false,',
    '    "evaluated_to": false,',
    '    "msg": "Assertion failed"',
    '}',
    '',
    'PLAY RECAP ***',
    'node : ok=0    changed=0    unreachable=0    failed=1    skipped=0    rescued=0    ignored=0',
  ].join('\n');
  const summary = summarizeAnsibleOutput(stdout, '[WARNING]: Host node is using the discovered Python interpreter');
  assert.equal(summary.task, 'Require a single pinned target');
  assert.equal(summary.message, 'Assertion failed');
  assert.equal(summary.assertion, 'codexia_image_repository | length > 0');
  assert.equal(summary.origin, 'deploy/ansible/preflight-observe.yml:26');
  assert.equal(summary.changed, 'NONE_REPORTED');
  assert.equal(summary.warnings, 1);
});

test('the parser keeps censored tasks censored, ignores ignored failures, lists several failures and survives a warning flood on stderr', () => {
  const stdout = [
    'TASK [First]',
    'fatal: [a]: FAILED! => {"msg": "tolerated"}',
    '...ignoring',
    'TASK [Secret step]',
    'fatal: [a]: FAILED! => {"censored": "the output has been hidden due to the fact that \'no_log: true\' was specified for this result", "changed": false}',
    'TASK [Later]',
    'fatal: [b]: FAILED! => {"msg": "second failure", "rc": 3}',
    'PLAY RECAP',
    'a : ok=1 changed=2 unreachable=0 failed=1',
  ].join('\n');
  const flood = Array.from({ length: 50_000 }, () => 'DeprecationWarning: DSA is deprecated').join('\n');
  const summary = summarizeAnsibleOutput(stdout, flood);
  assert.equal(summary.censored, true);
  assert.equal(summary.message, null, 'a no_log result is never unwrapped');
  assert.equal(summary.task, 'Secret step');
  assert.deepEqual(
    summary.failures.map(item => item.task),
    ['Secret step', 'Later'],
  );
  assert.equal(summary.failures[1].message, 'second failure');
  assert.equal(summary.failures[1].rc, 3);
  assert.equal(summary.changed, 'REPORTED');
  assert.ok(summary.warnings > 1000);
  assert.equal(
    summarizeAnsibleOutput('', 'Traceback (most recent call last):\n  File "x"\nModuleNotFoundError: No module named \'jinja2\'').message,
    "ModuleNotFoundError: No module named 'jinja2'",
  );
  assert.equal(
    summarizeAnsibleOutput('', 'ERROR! the playbook: x.yml could not be found').message,
    'the playbook: x.yml could not be found',
  );
});

test('the parser redacts credential-shaped text in the reason', () => {
  const credential = 'to' + 'ken=' + 'Zq7Hn3vLx9Pw';
  const ageKey = 'AGE-SEC' + 'RET-KEY-' + '1' + 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789';
  const summary = summarizeAnsibleOutput(`TASK [Write]\nfatal: [a]: FAILED! => {"msg": "${credential} and ${ageKey}"}`);
  assert.doesNotMatch(summary.message, /Zq7Hn3vLx9Pw|AGE-SECRET-KEY-1ABC/u);
});

test('a missing binary, a timeout and a signal are distinct, typed failures', async () => {
  const dir = scratch();
  try {
    await assert.rejects(
      runAnsibleProcess({ label: 'observation', program: path.join(dir, 'absent'), args: [], cwd: dir, env: closed, readOnly: true }),
      error => error.code === 'ANSIBLE_START_FAILED' && error.diagnostic.kind === 'start' && error.diagnostic.readOnly === true,
    );
    const slow = path.join(dir, 'slow');
    fs.writeFileSync(slow, '#!/bin/sh\nprintf "TASK [Wait]\\n"\nsleep 30\n', { mode: 0o700 });
    await assert.rejects(
      runAnsibleProcess({ label: 'stage host', program: slow, args: [], cwd: dir, env: closed, timeoutMs: 300 }),
      error =>
        error instanceof AnsibleFailure &&
        error.code === 'ANSIBLE_TIMEOUT' &&
        error.diagnostic.kind === 'timeout' &&
        error.task === 'Wait' &&
        error.diagnostic.timeoutMs === 300,
    );
    const killed = path.join(dir, 'killed');
    fs.writeFileSync(killed, '#!/bin/sh\nkill -TERM $$\n', { mode: 0o700 });
    await assert.rejects(
      runAnsibleProcess({ label: 'stage base', program: killed, args: [], cwd: dir, env: closed }),
      error => error.code === 'ANSIBLE_SIGNALED' && error.signal === 'SIGTERM',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a signalled parent whose descendant keeps the pipes open is not finished until the descendant exits (host lock stays held)', {
  timeout: 10_000,
}, async context => {
  const dir = scratch();
  let descendantPid;
  const { promise: childReady, resolve: ready } = Promise.withResolvers();
  try {
    const orphan = path.join(dir, 'orphan.mjs');
    fs.writeFileSync(
      orphan,
      `
      import { spawn } from 'node:child_process';
      spawn(process.execPath, ['-e', ${JSON.stringify(`
        const watchdog = setTimeout(() => process.exit(41), 10_000);
        process.on('SIGUSR2', () => {
          console.log('TASK [Descendant released]');
          clearTimeout(watchdog);
        });
        const parent = process.ppid;
        process.stdout.write('TASK [Descendant ready ' + process.pid + ' ' + parent + ']\\n',
          () => process.kill(parent, 'SIGTERM'));
      `)}], { stdio: ['ignore', 'inherit', 'inherit'] });
    `,
    );
    const run = runAnsibleProcess({
      label: 'stage base',
      program: process.execPath,
      args: [orphan],
      cwd: dir,
      env: closed,
      onProgress: ({ task }) => {
        const match = /^Descendant ready (\d+) (\d+)$/u.exec(task);
        if (match) {
          descendantPid = Number(match[1]);
          ready(Number(match[2]));
        }
      },
    });
    const rejected = assert.rejects(run, error => error.code === 'ANSIBLE_SIGNALED' && error.task === 'Descendant released');
    const ended = aborted(context.signal);
    const released = rejected.then(() => {
      throw new Error('Run settled before the release');
    });
    const parentPid = await Promise.race([childReady, released, ended]);
    await Promise.race([waitForParentExit(parentPid, context.signal), released, ended]);
    process.kill(descendantPid, 'SIGUSR2');
    await Promise.race([rejected, ended]);
  } finally {
    if (descendantPid) stopTestProcess(descendantPid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a timed-out run stops its whole process group, descendants included', { timeout: 10_000 }, async context => {
  const dir = scratch();
  let descendantPid;
  const { promise: childReady, resolve: ready } = Promise.withResolvers();
  const timeoutMs = 200;
  context.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const tree = path.join(dir, 'tree.mjs');
    fs.writeFileSync(
      tree,
      `
      import { spawn } from 'node:child_process';
      spawn(process.execPath, ['-e', ${JSON.stringify(`
        const watchdog = setTimeout(() => process.exit(41), 10_000);
        process.on('SIGTERM', () => {
          console.log('TASK [Descendant stopped]');
          clearTimeout(watchdog);
        });
        console.log('TASK [Descendant ready ' + process.pid + ']');
      `)}], { stdio: ['ignore', 'inherit', 'inherit'] });
    `,
    );
    const run = runAnsibleProcess({
      label: 'observation',
      program: process.execPath,
      args: [tree],
      cwd: dir,
      env: closed,
      timeoutMs,
      readOnly: true,
      onProgress: ({ task }) => {
        const match = /^Descendant ready (\d+)$/u.exec(task);
        if (match) {
          descendantPid = Number(match[1]);
          ready();
        }
      },
    });
    const rejected = assert.rejects(run, error => error.code === 'ANSIBLE_TIMEOUT' && error.task === 'Descendant stopped');
    const ended = aborted(context.signal);
    const prematureExit = rejected.then(() => {
      throw new Error('Run settled before the timeout');
    });
    await Promise.race([childReady, prematureExit, ended]);
    context.mock.timers.tick(timeoutMs);
    // Both inherited pipes must close. The child's task also proves it received the group signal.
    await Promise.race([rejected, ended]);
  } finally {
    if (descendantPid) stopTestProcess(descendantPid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function aborted(signal) {
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

async function waitForParentExit(pid, signal) {
  for (;;) {
    signal.throwIfAborted();
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function stopTestProcess(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

test(
  'real ansible-playbook: without the target environment the first assertion fails and is reported with its task and condition',
  real,
  async () => {
    const dir = scratch();
    try {
      const inventory = inventoryOf(dir);
      const vars = path.join(dir, 'vars.json');
      fs.writeFileSync(
        vars,
        JSON.stringify({
          codexia_preflight_observation_file: path.join(dir, 'o.json'),
          codexia_preflight_auth_schema_query: 'select 1',
          codexia_preflight_system_units: {},
          codexia_preflight_quadlets: {},
        }),
      );
      await assert.rejects(
        runAnsibleProcess({
          label: 'observation',
          program: 'ansible-playbook',
          cwd: root,
          env: closed,
          readOnly: true,
          args: ['-i', inventory, 'deploy/ansible/preflight-observe.yml', '--extra-vars', '@' + vars],
        }),
        error => {
          assert.equal(error.diagnostic.task, 'Require a single pinned target and controller output');
          assert.equal(error.diagnostic.assertion, 'codexia_image_repository | length > 0');
          assert.equal(error.diagnostic.exitCode, 2);
          return true;
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'real ansible-playbook: the lifecycle observation passes the target assertion with only the explicit target (a closed environment)',
  real,
  async () => {
    const dir = scratch();
    fs.chmodSync(dir, 0o700);
    try {
      const inventory = inventoryOf(dir);
      let failure = null;
      try {
        await observeLifecycleHost({
          context: target,
          inventory,
          targetHost: 'localhost',
          pin: 'p',
          scratchRoot: dir,
          authSchemaQuery: 'select 1',
          environment: closed,
        });
      } catch (error) {
        failure = error;
      }
      // On a supported VM the observation succeeds; elsewhere it stops later, at the host check, never at the target identity.
      if (failure) {
        assert.equal(failure.diagnostic?.label, 'observation');
        assert.notEqual(failure.diagnostic?.task, 'Require a single pinned target and controller output', failure.message);
        assert.equal(failure.diagnostic.readOnly, true);
      }
      assert.deepEqual(
        fs.readdirSync(dir).filter(name => name.startsWith('codexia-lifecycle-')),
        [],
        'the scratch is removed on success and failure',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('real ansible-playbook: a censored task, a stdout reason and stderr warnings are told apart in one run', real, async () => {
  const dir = scratch();
  try {
    const inventory = inventoryOf(dir);
    const playbook = path.join(dir, 'p.yml');
    fs.writeFileSync(
      playbook,
      [
        '- hosts: codexia',
        '  gather_facts: false',
        '  tasks:',
        '    - name: Visible failure',
        '      ansible.builtin.fail: { msg: "the account is missing" }',
        '      ignore_errors: true',
        '    - name: Hidden failure',
        '      ansible.builtin.fail: { msg: "TOPSECRETPAYLOAD" }',
        '      no_log: true',
        '',
      ].join('\n'),
    );
    await assert.rejects(
      runAnsibleProcess({ label: 'stage host', program: 'ansible-playbook', cwd: root, env: closed, args: ['-i', inventory, playbook] }),
      error => {
        assert.equal(error.diagnostic.task, 'Hidden failure');
        assert.equal(error.diagnostic.censored, true);
        assert.equal(error.diagnostic.message, null);
        assert.doesNotMatch(JSON.stringify(error.diagnostic) + error.message, /TOPSECRETPAYLOAD/u);
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the target environment carries exactly the three identity variables', () => {
  assert.deepEqual(targetEnvironment(target), {
    CODEXIA_TARGET_REPOSITORY: 'acme/codexia',
    CODEXIA_TARGET_REPOSITORY_ID: '123',
    CODEXIA_TARGET_OWNER_ID: '456',
  });
});
