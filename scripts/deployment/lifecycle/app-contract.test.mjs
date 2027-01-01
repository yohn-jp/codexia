import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  assertReleasedImageIdentity,
  assertReleasedUpdateSource,
  baselineCoveredByApp,
  publicError,
  readBackendInventoryWithTimeoutRetry,
  readExactBackendProducerArtifacts,
  selectLifecycleTransition,
  selectPriorPublication,
} from './app.mjs';

function completedBackendProducer() {
  const sourceSha = 'a'.repeat(40);
  const run = {
    id: 123,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    event: 'pull_request',
    head_branch: 'audit/example',
    head_sha: sourceSha,
  };
  const expected = { sourceSha, runId: run.id, currentAttempt: 1, event: run.event, workflowSha: sourceSha, headBranch: run.head_branch };
  const jobs = ['core', 'full'].map(profile => ({
    name: `Build and test backend OCI image (${profile})`,
    run_id: run.id,
    run_attempt: 1,
    head_sha: sourceSha,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-11-22T14:28:35Z',
    completed_at: '2026-11-22T14:31:22Z',
  }));
  const artifacts = ['core', 'full'].map((profile, index) => ({
    id: 20 + index,
    name: `codexia-backend-image-${sourceSha}-${profile}-attempt-1`,
    expired: false,
    created_at: '2026-11-22T14:31:03Z',
    digest: `sha256:${'b'.repeat(64)}`,
    size_in_bytes: 100,
    workflow_run: { id: run.id, head_sha: sourceSha },
  }));
  return { run, expected, jobs, artifacts };
}

test('a transient GitHub inventory timeout retries the same read without weakening exact-source evidence', async () => {
  let calls = 0;
  const pauses = [];
  const result = await readBackendInventoryWithTimeoutRetry(
    async () => {
      calls++;
      if (calls < 3) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      return [{ head_sha: 'a'.repeat(40) }];
    },
    {
      pause: async ms => {
        pauses.push(ms);
      },
    },
  );
  assert.equal(calls, 3);
  assert.deepEqual(pauses, [2000, 2000]);
  assert.equal(result[0].head_sha, 'a'.repeat(40));
});

test('GitHub inventory failures other than a timeout fail closed without retry', async () => {
  let calls = 0;
  await assert.rejects(
    readBackendInventoryWithTimeoutRetry(
      async () => {
        calls++;
        throw Object.assign(new Error('Access denied'), { status: 403 });
      },
      {
        pause: async () => {
          throw new Error('unexpected retry');
        },
      },
    ),
    /Access denied/,
  );
  assert.equal(calls, 1);
});

test('persistent GitHub inventory timeouts fail closed after a bounded number of reads', async () => {
  let calls = 0;
  await assert.rejects(
    readBackendInventoryWithTimeoutRetry(
      async () => {
        calls++;
        throw Object.assign(new Error('Timed out'), { name: 'TimeoutError' });
      },
      { pause: async () => {} },
    ),
    /Timed out/,
  );
  assert.equal(calls, 3);
});

test('a completed backend run waits for its own producer job window to become available', async () => {
  const { run, expected, jobs, artifacts } = completedBackendProducer();
  let jobReads = 0;
  const requests = [];
  const selected = await readExactBackendProducerArtifacts(run, expected, {
    async readCollection(resource, key) {
      requests.push(resource);
      if (key === 'artifacts') return artifacts;
      jobReads++;
      return jobReads === 1 ? [jobs[0], { ...jobs[1], completed_at: null }] : jobs;
    },
    async pause() {},
  });
  assert.equal(jobReads, 2);
  assert.ok(requests.every(resource => resource.startsWith('actions/runs/123/')));
  assert.deepEqual(
    selected.map(item => [item.profile, item.artifact.id]),
    [['full', 21]],
  );
});

test('an unavailable producer window stays unresolved and invalid artifact evidence fails immediately', async () => {
  const { run, expected, jobs, artifacts } = completedBackendProducer();
  let polls = 0;
  await assert.rejects(
    readExactBackendProducerArtifacts(run, expected, {
      async readCollection(_resource, key) {
        if (key === 'artifacts') return artifacts;
        polls++;
        return [jobs[0], { ...jobs[1], completed_at: null }];
      },
      async pause() {},
    }),
    /Invalid backend producer time window/u,
  );
  assert.equal(polls, 4);

  let pauses = 0;
  await assert.rejects(
    readExactBackendProducerArtifacts(run, expected, {
      async readCollection(_resource, key) {
        return key === 'jobs' ? jobs : [artifacts[0], { ...artifacts[1], digest: 'invalid' }];
      },
      async pause() {
        pauses++;
      },
    }),
    /Backend artifact digest is invalid/u,
  );
  assert.equal(pauses, 0);
});

test('includes bounded command stderr in sanitized lifecycle failure evidence', () => {
  const error = Object.assign(new Error(`Command failed: ${'podman-argument '.repeat(100)}`), {
    stderr: Buffer.from(`registry refused request\ntoken=ghp_${'a'.repeat(24)}\n`),
  });
  const detail = publicError(error);
  assert.match(detail, /registry refused request/u);
  assert.match(detail, /token=\[REDACTED\]/u);
  assert.doesNotMatch(detail, /ghp_[a-z]+/u);
  assert.ok(detail.length <= 1200);
});

test('lifecycle fixture publishes recent diagnostic lines with credentials redacted', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'codexia-lifecycle-log-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const original = join(scratch, 'full.log');
  const visible = join(scratch, 'visible.log');
  const { createFixtureReport } = await import('./fixture-report.mjs');
  const report = await createFixtureReport({});
  const entries = [
    ...Array.from({ length: 550 }, (_, index) => `startup log ${index}`),
    'database postgres://fixture:opaque-db-value@example.invalid/fixture',
    'authorization Bearer opaque-bearer-value',
    'token=opaque-token-value',
    'candidate exited before becoming ready',
  ];
  await writeFile(original, `${entries.join('\n')}\n`);
  await report.redactLog(original, visible);
  const output = await readFile(visible, 'utf8');
  assert.match(output, /candidate exited before becoming ready/u);
  assert.match(output, /postgres:\/\/fixture:\[REDACTED\]@example\.invalid/u);
  assert.doesNotMatch(output, /opaque-(?:db|bearer|token)-value/u);
  assert.ok(output.trimEnd().split('\n').length < entries.length);
});

test('orphan rollback copies are cleared only when proven and otherwise retained, which the next deploy can then reuse', async () => {
  const { createHash } = await import('node:crypto');
  const { mkdirSync, writeFileSync, existsSync } = await import('node:fs');
  const lifecycleUrl = new URL('../../../deploy/ansible/lifecycle.mjs', import.meta.url).href;
  const imageOf = n => `ghcr.io/yohn-jp/codexia-backend@sha256:${String(n).repeat(64)}`;
  const quadletOf = (image, digest) =>
    `[Container]\nImage=${image}\nEnvironment=CODEXIA_AUTH_MODE=better-auth\n` +
    `Environment=CODEXIA_AUTH_SETTINGS_SHA256=${digest}\nEnvironmentFile=__HOME__/.config/codexia-auth/runtime-${digest}.env\n`;
  const target = { repository: 'yohn-jp/codexia', repositoryId: 1, ownerId: 2 };
  const run = async (arrange, verifiedPrevious = '') => {
    const home = await mkdtemp(join(tmpdir(), 'codexia-orphan-'));
    try {
      const state = join(home, 'state');
      const quadlet = join(home, 'quadlet');
      const auth = join(home, '.config/codexia-auth');
      for (const dir of [state, quadlet, auth]) mkdirSync(dir, { recursive: true, mode: 0o700 });
      const settings = text => {
        const digest = createHash('sha256').update(text).digest('hex');
        writeFileSync(join(auth, `runtime-${digest}.env`), text, { mode: 0o600 });
        return digest;
      };
      arrange({ state, quadlet, settings, write: (file, text) => writeFileSync(file, text.replaceAll('__HOME__', home), { mode: 0o600 }) });
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { clearOrphanRollbackCopies } = await import(${JSON.stringify(lifecycleUrl)}); console.log(JSON.stringify(clearOrphanRollbackCopies(process.env.VERIFIED_PREVIOUS || undefined)));`,
        ],
        {
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            HOME: home,
            VERIFIED_PREVIOUS: verifiedPrevious,
            CODEXIA_PUSH_STATE_DIR: state,
            CODEXIA_PUSH_QUADLET_DIR: quadlet,
            CODEXIA_TARGET_REPOSITORY: target.repository,
            CODEXIA_TARGET_REPOSITORY_ID: '1',
            CODEXIA_TARGET_OWNER_ID: '2',
          },
        },
      );
      return { result, left: ['rollback-api.container', 'rollback-release.json'].filter(name => existsSync(join(state, name))) };
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  };
  const committed = ({ state, quadlet, settings, write }, { copyDigest, previous = imageOf(1) }) => {
    const liveDigest = settings('live auth settings');
    write(join(quadlet, 'codexia-api.container'), quadletOf(imageOf(2), liveDigest));
    write(
      join(state, 'deployed-release.json'),
      JSON.stringify({ image: imageOf(2), previousImage: previous, ...target, authMode: 'better-auth', authSettingsSha256: liveDigest }),
    );
    write(join(state, 'rollback-api.container'), quadletOf(imageOf(1), copyDigest(settings)));
    write(
      join(state, 'rollback-release.json'),
      JSON.stringify({ image: imageOf(1), ...target, authMode: 'better-auth', authSettingsSha256: copyDigest(settings) }),
    );
  };
  // Proven: a truncated prefix of the live Quadlet.
  let seen = await run(({ state, quadlet, settings, write }) => {
    const digest = settings('live auth settings');
    const live = quadletOf(imageOf(2), digest);
    write(join(quadlet, 'codexia-api.container'), live);
    write(join(state, 'rollback-api.container'), live.slice(0, 40));
  });
  assert.equal(seen.result.status, 0, seen.result.stderr);
  assert.deepEqual(seen.left, []);
  // Proven: the committed release's prior Quadlet and record, still agreeing with their retained Auth settings.
  // The previous image is supplied only after locked admission verified the current release, identity and settings.
  seen = await run(arranged => committed(arranged, { copyDigest: settings => settings('prior auth settings') }), imageOf(1));
  assert.equal(seen.result.status, 0, seen.result.stderr);
  assert.deepEqual(seen.left, []);
  // Counterexample: the same consistent copies without a verified current release are never cleared on the record's word.
  seen = await run(arranged => committed(arranged, { copyDigest: settings => settings('prior auth settings') }));
  assert.notEqual(seen.result.status, 0);
  assert.deepEqual(seen.left, ['rollback-api.container', 'rollback-release.json']);
  // Counterexample: same previous image but the copy's Auth settings are not retained, so it cannot be proven.
  seen = await run(arranged => committed(arranged, { copyDigest: () => 'f'.repeat(64) }), imageOf(1));
  assert.notEqual(seen.result.status, 0);
  assert.deepEqual(seen.left, ['rollback-api.container', 'rollback-release.json'], 'unproven evidence is preserved');
  // Counterexample: a different image than the committed record's previous image.
  seen = await run(
    arranged => committed(arranged, { copyDigest: settings => settings('prior auth settings'), previous: imageOf(3) }),
    imageOf(3),
  );
  assert.notEqual(seen.result.status, 0);
  assert.deepEqual(seen.left, ['rollback-api.container', 'rollback-release.json']);
  // No orphan: nothing to clear.
  seen = await run(() => {});
  assert.equal(seen.result.status, 0, seen.result.stderr);
  assert.equal(seen.result.stdout.trim(), '[]');
});

test('a failed deployment reports its stage as a fixed value independent of the failure text', async t => {
  const { chmod, mkdir } = await import('node:fs/promises');
  const home = await mkdtemp(join(tmpdir(), 'codexia-failure-stage-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const state = join(home, 'state');
  const bin = join(home, 'bin');
  await mkdir(bin, { recursive: true });
  const stubs = {
    sudo: 'echo closed',
    systemctl: 'case "$*" in *is-active*) exit 3 ;; esac',
    podman: 'exit 1',
  };
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(bin, name), 0o755);
  }
  const lifecycle = new URL('../../../deploy/ansible/lifecycle.mjs', import.meta.url).pathname;
  const deploy = input =>
    spawnSync(process.execPath, [lifecycle, 'deploy'], {
      encoding: 'utf8',
      input: JSON.stringify(input),
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        CODEXIA_PUSH_STATE_DIR: state,
        CODEXIA_PUSH_QUADLET_DIR: join(home, 'quadlet'),
        CODEXIA_TARGET_REPOSITORY: 'yohn-jp/codexia',
        CODEXIA_TARGET_REPOSITORY_ID: '1',
        CODEXIA_TARGET_OWNER_ID: '2',
      },
    });
  const admitted = deploy({
    image: `ghcr.io/yohn-jp/codexia-backend@sha256:${'1'.repeat(64)}`,
    sourceSha: 'a'.repeat(40),
    authSettingsDigest: 'b'.repeat(64),
    candidateUnit: join(state, 'candidate.container'),
    authSettingsFile: join(home, '.config/codexia-auth/runtime.env'),
  });
  assert.equal(admitted.status, 1, admitted.stderr);
  assert.equal(
    admitted.stdout,
    'FAILURE_STAGE=base runtime admission (PostgreSQL)\n' +
      'FAILURE_REMEDY=run the approved base stage with verified production data under the codexia service account\n',
  );
  // A failure without an assigned stage stays unclassified and publishes nothing from the error.
  const unclassified = deploy({});
  assert.equal(unclassified.status, 1);
  assert.equal(unclassified.stdout, '');
});

test('interrupted Backup API attachment restores its prior publication before same-image reapply', async t => {
  const { createHash } = await import('node:crypto');
  const { mkdir, symlink } = await import('node:fs/promises');
  const home = await mkdtemp(join(tmpdir(), 'codexia-backup-attach-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const state = join(home, '.local/state/codexia-deploy');
  const bin = join(home, '.local/bin');
  const quadlet = join(home, '.config/containers/systemd');
  const dropin = join(quadlet, 'codexia-api.container.d/10-backup-console.conf');
  const auth = join(home, '.config/codexia-auth');
  const backup = join(home, '.config/codexia-backup');
  const intent = join(state, 'deploy-transaction.json');
  const release = join(state, 'deployed-release.json');
  const gate = join(state, 'fixture-gate');
  const image = `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`;
  const lifecycle = new URL('../../../deploy/ansible/lifecycle.mjs', import.meta.url).pathname;
  await Promise.all([state, bin, quadlet, auth, backup].map(path => mkdir(path, { recursive: true })));
  const settings = 'fixture auth settings';
  const hash = createHash('sha256').update(settings).digest('hex');
  const authFile = join(auth, `runtime-${hash}.env`);
  const target = { repository: 'yohn-jp/codexia', repositoryId: 1, ownerId: 2 };
  const identity = { format: 'codexia-backend-identity/v1', profile: 'full', sourceSha: 'c'.repeat(40) };
  const releaseRecord = JSON.stringify({
    ...target,
    format: 'codexia-push-deployment/v1',
    authMode: 'better-auth',
    authSettingsSha256: hash,
    image,
    identity,
  });
  const policy = JSON.stringify({ version: 'fixture approved backup policy' });
  const policySha = createHash('sha256').update(policy).digest('hex');
  const recordSha = createHash('sha256').update(releaseRecord).digest('hex');
  let attachment = ['attach-backup', image, policySha, recordSha];
  const unit =
    '[Container]\nImage=' +
    image +
    '\nEnvironment=CODEXIA_AUTH_MODE=better-auth\n' +
    'Environment=CODEXIA_AUTH_SETTINGS_SHA256=' +
    hash +
    '\nEnvironmentFile=' +
    authFile +
    '\n';
  const files = [
    [join(state, 'host.lock'), ''],
    [gate, 'open'],
    [release, releaseRecord],
    [authFile, settings],
    [join(quadlet, 'codexia-api.container'), unit],
    [join(backup, 'api-quadlet.conf'), `# Operator policy SHA-256 ${policySha}\n[Container]\n`],
  ];
  await Promise.all(files.map(([path, value]) => writeFile(path, value, { mode: 0o600 })));
  await writeFile(join(backup, 'policy.json'), policy, { mode: 0o644 });
  // Keep real processes and flock, substituting only host operations.
  const fake = join(bin, 'fixture-command');
  await writeFile(
    fake,
    '#!' +
      process.execPath +
      '\n' +
      `
const { existsSync, fstatSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { basename, join } = require('node:path');
const args = process.argv.slice(2);
const state = ${JSON.stringify(state)};
const gate = ${JSON.stringify(gate)};
const attached = join(state, 'fixture-attached');
const ready = join(state, 'fixture-ready');
switch (basename(process.argv[1])) {
  case 'sudo':
    switch (args.at(-1)) {
      case 'status': console.log(readFileSync(gate, 'utf8')); break;
      case 'close':
        if (!fstatSync(9).isFile()) process.exit(1);
        writeFileSync(gate, 'closed');
        break;
      case 'open':
        if (!fstatSync(9).isFile() || !existsSync(ready)) process.exit(1);
        writeFileSync(gate, 'open');
        break;
      default: process.exit(1);
    }
    break;
  case 'systemctl':
    if (args.includes('show')) {
      if (args.includes('--property=SourcePath')) console.log(${JSON.stringify(join(quadlet, 'codexia-api.container'))});
      else console.log(args.includes('--property=LoadState') ? 'loaded' : 'inactive');
    }
    if (args.includes('stop')) rmSync(ready, { force: true });
    if (args.includes('start') || args.includes('restart')) {
      if (!fstatSync(9).isFile()) process.exit(1);
      rmSync(ready, { force: true });
      if (existsSync(${JSON.stringify(dropin)})) writeFileSync(attached, '');
      else rmSync(attached, { force: true });
      if (args.includes('restart') && process.env.INJECT_KILL) process.kill(process.ppid, 'SIGKILL');
    }
    break;
  case 'psql':
    console.log('f');
    break;
  case 'podman':
    if (args[0] === 'secret' && args[1] === 'inspect') console.log('c'.repeat(64));
    else if (args[0] === 'exec') {
      if (args.includes('/app/update-identity.json')) console.log(${JSON.stringify(JSON.stringify(identity))});
      else process.exit(existsSync(attached) ? 0 : 1);
    } else if (args[0] === 'image') console.log('b'.repeat(64));
    else if (args[2].includes('ImageName')) console.log('healthy ' + ${JSON.stringify(image)});
    else console.log('b'.repeat(64) + ' healthy');
    break;
  case 'curl':
    if (process.env.FAIL_READINESS) process.exit(1);
    writeFileSync(ready, '');
    break;
  case 'codexia-backup-control': break;
  default: process.exit(1);
}
`,
    { mode: 0o700 },
  );
  await Promise.all(['sudo', 'systemctl', 'podman', 'psql', 'curl', 'codexia-backup-control'].map(name => symlink(fake, join(bin, name))));
  const run = (args, extra = {}) =>
    spawnSync(process.execPath, [lifecycle, ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        CODEXIA_TARGET_REPOSITORY: target.repository,
        CODEXIA_TARGET_REPOSITORY_ID: '1',
        CODEXIA_TARGET_OWNER_ID: '2',
        ...extra,
      },
    });

  const interrupted = run(attachment, { INJECT_KILL: '1' });
  assert.equal(interrupted.signal, 'SIGKILL', interrupted.stderr);
  assert.equal(await readFile(gate, 'utf8'), 'closed');
  await readFile(intent);
  await readFile(join(state, 'fixture-attached'));
  const unhealthy = run(['recover'], { FAIL_READINESS: '1' });
  assert.notEqual(unhealthy.status, 0);
  assert.equal(await readFile(gate, 'utf8'), 'closed');
  await readFile(intent);

  const recovered = run(['recover']);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(await readFile(gate, 'utf8'), 'open');
  await assert.rejects(readFile(intent), { code: 'ENOENT' });
  await assert.rejects(readFile(dropin), { code: 'ENOENT' });
  assert.equal(await readFile(release, 'utf8'), releaseRecord);
  // A new approval after recovery replaces only the inert staged settings. The old approval remains unusable.
  const revisedPolicy = JSON.stringify({ version: 'fixture revised approved backup policy' });
  const revisedSha = createHash('sha256').update(revisedPolicy).digest('hex');
  await writeFile(join(backup, 'policy.json'), revisedPolicy, { mode: 0o644 });
  assert.notEqual(run(attachment).status, 0);
  assert.equal(await readFile(gate, 'utf8'), 'open');
  await assert.rejects(readFile(intent), { code: 'ENOENT' });
  const { installProtectedFile } = await import('../host/common.mjs');
  const staged = join(backup, 'api-quadlet.conf');
  const revisedStage = `# Operator policy SHA-256 ${revisedSha}\n[Container]\n`;
  assert.equal(await installProtectedFile(staged, revisedStage, 0o600), true);
  assert.equal(await installProtectedFile(staged, revisedStage, 0o600), false);
  attachment = ['attach-backup', image, revisedSha, recordSha];
  const reapplied = run(attachment);
  assert.equal(reapplied.status, 0, reapplied.stderr);
  assert.equal(await readFile(gate, 'utf8'), 'open');
  await readFile(join(state, 'fixture-attached'));

  // An earlier attempt may have staged the reviewed file without restarting.
  // A closed prior gate must stay closed and the original file must survive.
  await rm(join(state, 'fixture-attached'));
  const previousDropin = await readFile(dropin, 'utf8');
  await writeFile(gate, 'closed');
  await writeFile(join(state, 'backup-attach-intent.tmp'), '{"partial":', { mode: 0o600 });
  await writeFile(join(state, 'rollback-api.container'), unit.slice(0, 30), { mode: 0o600 });
  assert.equal(run(attachment, { INJECT_KILL: '1' }).signal, 'SIGKILL');
  const closed = run(['recover-backup']);
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(await readFile(gate, 'utf8'), 'closed');
  assert.equal(await readFile(dropin, 'utf8'), previousDropin);
  await assert.rejects(readFile(join(state, 'fixture-attached')), { code: 'ENOENT' });
  await assert.rejects(readFile(intent), { code: 'ENOENT' });
});

test('only the newest strictly earlier release matching API and storage metadata is selected for certificate lookup', () => {
  const head = { sourceSha: 'a'.repeat(40), version: '1.0.101', apiEpoch: 2, persistenceFormat: 3 };
  function release(version, overrides = {}) {
    const metadata = {
      component: 'backend',
      version,
      sourceSha: 'b'.repeat(40),
      providedApiEpoch: 2,
      persistenceFormat: 3,
      producer: { sourceSha: 'c'.repeat(40) },
      ...overrides,
    };
    return {
      tag_name: `backend-v${version}`,
      draft: false,
      prerelease: false,
      body: ['```json', JSON.stringify(metadata), '```'].join('\n'),
    };
  }
  const rejected = [
    release('1.0.101'),
    release('1.0.102'),
    release('1.0.96', { providedApiEpoch: 1 }),
    release('1.0.97', { persistenceFormat: 1 }),
    release('1.0.98', { producer: { sourceSha: head.sourceSha } }),
    { ...release('1.0.99'), draft: true },
  ];
  assert.equal(selectPriorPublication(rejected, head), undefined);
  assert.equal(selectPriorPublication([release('1.0.10'), ...rejected, release('1.0.9')], head).metadata.version, '1.0.10');
  // An eligible release whose evidence cannot be read is not the same as having none.
  const unreadable = { ...release('1.0.100'), body: 'missing release metadata' };
  assert.throws(() => selectPriorPublication([release('1.0.9'), unreadable], head), /unreadable release metadata/u);
  assert.equal(
    selectPriorPublication([unreadable], head, version => version !== '1.0.100'),
    undefined,
  );
  const unstated = release('1.0.100', { providedApiEpoch: undefined });
  assert.throws(() => selectPriorPublication([unstated], head), /incomplete release metadata/u);
  const otherEpoch = release('1.0.96', { providedApiEpoch: 1 });
  assert.equal(selectPriorPublication([otherEpoch], head, undefined, { incompatible: true }).metadata.version, '1.0.96');
  assert.equal(baselineCoveredByApp([release('0.1.3983')], { ...head, version: '1.0.0' }), true);
  assert.equal(baselineCoveredByApp([release('0.1.3983'), release('0.1.3993')], { ...head, version: '1.0.0' }), false);
  const older = version => version === '1.0.9';
  assert.equal(selectPriorPublication([release('1.0.10'), release('1.0.9')], head, older).metadata.version, '1.0.9');
  assert.equal(selectPriorPublication([release('1.0.10')], head, older), undefined);
});

test('the earlier update source comes from the immutable release record without a certificate', () => {
  const context = { repository: 'yohn-jp/codexia', repositoryId: 7, ownerId: 9 };
  const sourceSha = 'b'.repeat(40);
  const metadata = {
    component: 'backend',
    version: '0.1.3983',
    sourceSha,
    providedApiEpoch: 8,
    persistenceFormat: 2,
    images: { full: `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}` },
    producer: { sourceSha: 'c'.repeat(40) },
    ...context,
  };
  const release = {
    tag_name: 'backend-v0.1.3983',
    draft: false,
    prerelease: false,
    immutable: true,
    assets: [],
    body: ['```json', JSON.stringify(metadata), '```'].join('\n'),
  };
  const tagRef = { object: { type: 'commit', sha: sourceSha } };
  assert.equal(assertReleasedUpdateSource(release, tagRef, metadata, context), metadata.images.full);
  assert.throws(() => assertReleasedUpdateSource({ ...release, immutable: false }, tagRef, metadata, context), /not immutable/u);
  const moved = { object: { type: 'commit', sha: 'd'.repeat(40) } };
  assert.throws(() => assertReleasedUpdateSource(release, moved, metadata, context), /source mismatch/u);
  const identity = {
    sourceSha: metadata.producer.sourceSha,
    version: metadata.version,
    profile: 'full',
    platform: 'linux/amd64',
    migrationFingerprint: `sha256:${'e'.repeat(64)}`,
    apiEpoch: 8,
    persistenceFormat: 2,
  };
  assertReleasedImageIdentity(identity, metadata);
  for (const patch of [{ sourceSha }, { version: '0.1.3984' }, { apiEpoch: 9 }, { persistenceFormat: 1 }])
    assert.throws(() => assertReleasedImageIdentity({ ...identity, ...patch }, metadata));
});

test('published transitions require an upwards version and matching API and persistence identities', () => {
  const head = { version: '1.0.101', profile: 'full', apiEpoch: 2, persistenceFormat: 3, migrationFingerprint: `sha256:${'a'.repeat(64)}` };
  // A different database fingerprint is upgraded by the migration steps.
  const prior = { ...head, version: '1.0.100', migrationFingerprint: `sha256:${'b'.repeat(64)}` };
  assert.deepEqual(selectLifecycleTransition(head, prior), { from: 'prior', to: 'head', kind: 'published-upgrade' });
  assert.deepEqual(selectLifecycleTransition(head), { from: 'head', to: 'app-update', kind: 'test-only-digest' });
  for (const mismatch of [
    { version: head.version },
    { version: '1.0.102' },
    { profile: 'core' },
    { apiEpoch: 3 },
    { persistenceFormat: 4 },
  ]) {
    assert.throws(() => selectLifecycleTransition(head, { ...prior, ...mismatch }), /lower Full release|compatible API and persistence/u);
  }
  assert.equal(selectLifecycleTransition(head, { ...prior, apiEpoch: 3 }, { incompatible: true }).kind, 'published-incompatible');
});
