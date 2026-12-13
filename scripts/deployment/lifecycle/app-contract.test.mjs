import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import { test } from 'node:test';
import {
  publicError,
  readBackendInventoryWithTimeoutRetry,
  readExactBackendProducerArtifacts,
  selectLifecycleTransition,
  selectPriorPublication,
} from './app.mjs';

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const { parse } = require('yaml');
const workflow = parse(readFileSync(new URL('../../../.github/workflows/push-app-lifecycle.yml', import.meta.url), 'utf8'));
const backendWorkflow = parse(readFileSync(new URL('../../../.github/workflows/backend-release.yml', import.meta.url), 'utf8'));
const site = parse(readFileSync(new URL('../../../deploy/ansible/site.yml', import.meta.url), 'utf8'))[0];
const deploy = parse(readFileSync(new URL('../../../deploy/ansible/deploy.yml', import.meta.url), 'utf8'));

// GitHub paths filters are ordered: later negative and positive patterns can
// exclude or re-include an earlier match. Compare effective source selection,
// not only the textual spelling of a pattern.
function selectsPath(patterns, file) {
  let included = false;
  for (const pattern of patterns) {
    const exclude = pattern.startsWith('!');
    if (matchesGlob(file, exclude ? pattern.slice(1) : pattern)) included = !exclude;
  }
  return included;
}

test('rootless Podman changes into the private service home after dropping privileges', () => {
  const source = readFileSync(new URL('./app.mjs', import.meta.url), 'utf8');
  const rootless = source.split('function rootlessPodman(args, options = {}) {')[1]?.split('export function publicError(error) {')[0];
  assert.ok(rootless, 'the rootless Podman invocation must be present');
  assert.match(
    rootless,
    /'\/bin\/bash',\s*'-c',\s*'cd "\$HOME" && exec "\$@"'/u,
    'the private home chdir must happen after sudo switches to the rootless service UID',
  );
  assert.ok(rootless.includes("cwd: '/'"), 'runner must start sudo from a traversable working directory');
  assert.doesNotMatch(rootless, /cwd:\s*home/u, 'runner cannot enter a 0700 service home before invoking sudo');
});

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
    [
      ['core', 20],
      ['full', 21],
    ],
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

test('shell fixture publishes recent diagnostic lines with credentials redacted', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'codexia-lifecycle-log-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const original = join(scratch, 'full.log');
  const visible = join(scratch, 'visible.log');
  const script = readFileSync(new URL('../../../deploy/ansible/test-push-app-lifecycle.sh', import.meta.url), 'utf8');
  const redactLog = /^redact_log\(\) \{[\s\S]*?^\}/mu.exec(script)?.[0];
  assert.ok(redactLog, 'expected a standalone log filter in the lifecycle fixture');
  const entries = [
    ...Array.from({ length: 550 }, (_, index) => `startup log ${index}`),
    'database postgres://fixture:opaque-db-value@example.invalid/fixture',
    'authorization Bearer opaque-bearer-value',
    'token=opaque-token-value',
    'candidate exited before becoming ready',
  ];
  await writeFile(original, entries.join('\n') + '\n');
  const result = spawnSync('bash', ['-c', redactLog + '\nredact_log "$1" "$2"', '--', original, visible], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const output = await readFile(visible, 'utf8');
  assert.match(output, /candidate exited before becoming ready/u);
  assert.match(output, /postgres:\/\/fixture:\[REDACTED\]@example\.invalid/u);
  assert.doesNotMatch(output, /opaque-(?:db|bearer|token)-value/u);
  assert.ok(output.trimEnd().split('\n').length < entries.length);
});

test('app lifecycle CI is isolated, path limited, manually runnable, and has no production credentials', () => {
  assert.ok(Object.hasOwn(workflow.on, 'workflow_dispatch'));
  assert.ok(Array.isArray(workflow.on.pull_request.paths));
  assert.ok(selectsPath(workflow.on.pull_request.paths, 'packages/api/src/server.ts'));
  assert.ok(selectsPath(workflow.on.pull_request.paths, 'packages/api/src/server/lifecycle.ts'));
  assert.ok(selectsPath(workflow.on.pull_request.paths, 'deploy/ansible/site.yml'));
  assert.equal(selectsPath(workflow.on.pull_request.paths, 'packages/core/src/formatter.ts'), false);
  assert.equal(selectsPath(workflow.on.pull_request.paths, 'docs/deployment/PUSH-DEPLOYMENT.sdoc'), false);
  assert.ok(
    !workflow.on.pull_request.paths.includes('scripts/ci/impact/contract.mjs'),
    'generic CI planner edits must not launch the real-host lifecycle',
  );
  assert.ok(backendWorkflow.on.pull_request.paths.includes('deploy/ansible/**'));
  assert.ok(backendWorkflow.on.pull_request.paths.includes('deploy/postgres/**'));
  assert.equal(workflow.jobs.lifecycle['runs-on'], 'ubuntu-26.04');
  assert.equal(workflow.jobs.lifecycle.environment, undefined);
  assert.deepEqual(workflow.jobs.lifecycle.permissions, { contents: 'read', actions: 'read', 'pull-requests': 'read' });
  assert.equal(workflow.jobs.lifecycle.needs, 'fixture');
  const scenarios = workflow.jobs.lifecycle.strategy.matrix.scenario;
  assert.ok(Array.isArray(scenarios) && scenarios.length > 0, 'Lifecycle CI must select at least one executable proof owner');
  assert.equal(new Set(scenarios).size, scenarios.length, 'Each disposable host scenario must have a unique proof owner');
  const fixtureSource = readFileSync(new URL('../../../deploy/ansible/test-push-app-lifecycle.sh', import.meta.url), 'utf8');
  for (const scenario of scenarios) {
    assert.match(scenario, /^[a-z][a-z0-9-]*$/u);
    assert.ok(
      fixtureSource.split('\n').some(line => line.trim() === scenario + ')'),
      'Every selected scenario must have a real executable lifecycle branch: ' + scenario,
    );
  }
  assert.match(fixtureSource, /Unknown lifecycle scenario/u, 'Unknown scenarios must fail closed');
  // DLV obligations live in the verification canon. The matrix is only their
  // physical scheduling, not an invariant with exactly two named jobs.
  assert.equal(workflow.jobs.lifecycle.strategy['fail-fast'], false);
  assert.deepEqual(workflow.jobs.fixture.permissions, { contents: 'read' });
  const producer = workflow.jobs.fixture.steps;
  assert.ok(producer.some(step => step.run === 'bash deploy/fixtures/sshfs-server/build.sh'));
  assert.ok(producer.some(step => step.uses?.startsWith('actions/upload-artifact@') && step.id === 'archive'));
  const consumer = workflow.jobs.lifecycle.steps;
  assert.ok(consumer.some(step => step.run === 'bash deploy/ansible/test-push-app-lifecycle.sh'));
  assert.ok(
    consumer.some(
      step =>
        step.uses?.startsWith('actions/download-artifact@') && step.with['artifact-ids'] === '${{ needs.fixture.outputs.artifact_id }}',
    ),
  );
  assert.ok(consumer.some(step => step.run?.includes('scripts/verification/artifacts/sshfs-fixture.mjs')));
  assert.ok(consumer.some(step => step.uses?.startsWith('actions/upload-artifact@') && step.with.name.includes('${{ matrix.scenario }}')));
  assert.doesNotMatch(
    consumer.find(step => step.name === 'Install disposable host and filesystem capabilities').run,
    /docker info|docker build/u,
    'lifecycle consumers must not rebuild the key-free fixture',
  );
});

test('both lifecycle shells and the prebuild shell parse as executable Bash', () => {
  for (const filename of [
    '../../../deploy/ansible/test-push-app-lifecycle.sh',
    '../../../deploy/ansible/test-push-auth-lifecycle.sh',
    '../../../deploy/fixtures/sshfs-server/build.sh',
  ]) {
    const source = new URL(filename, import.meta.url);
    const result = spawnSync('bash', ['-n', source.pathname], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
});

test('lifecycle CI activates pinned Mitogen and profiles stage-specific Ansible work', () => {
  const lifecycle = workflow.jobs.lifecycle;
  const install = lifecycle.steps.find(step => step.name === 'Install disposable host and filesystem capabilities');
  assert.ok(install, 'the fixture must configure its Ansible controller');
  const requirements = readFileSync(new URL('../../../deploy/ansible/requirements.txt', import.meta.url), 'utf8');
  const strategySetup = readFileSync(new URL('../../../scripts/ci/ansible/strategy_env.py', import.meta.url), 'utf8');
  assert.match(requirements, /^mitogen==0\.3\.55$/mu);
  assert.match(install.run, /scripts\/ci\/ansible\/strategy_env\.py --profile/u);
  assert.match(strategySetup, /ANSIBLE_STRATEGY.*STRATEGY/u);
  assert.match(strategySetup, /mitogen_linear/u);
  assert.match(strategySetup, /ANSIBLE_CALLBACKS_ENABLED/u);
  assert.match(strategySetup, /ANSIBLE_SSH_PIPELINING/u);
  assert.ok(selectsPath(workflow.on.pull_request.paths, 'deploy/ansible/callback_plugins/codexia_profile.py'));

  const gather = site.tasks.find(task => task.name === 'Gather target host facts');
  assert.ok(gather, 'host fact collection remains explicit');
  assert.match(gather['ansible.builtin.setup'].gather_subset, /'distribution', 'architecture', 'service_mgr'/u);
  assert.match(gather['ansible.builtin.setup'].gather_subset, /'!all', '!min', 'user'/u);
  assert.doesNotMatch(
    gather['ansible.builtin.setup'].gather_subset,
    /\['all'\]/u,
    'repeated lifecycle deployment must not discover the entire host',
  );

  const fixture = readFileSync(new URL('../../../deploy/ansible/test-push-app-lifecycle.sh', import.meta.url), 'utf8');
  assert.match(fixture, /grant_mitogen_traversal/u);
  assert.match(fixture, /setfacl -m "u:\$fixture_uid:--x"/u);
  assert.match(fixture, /setfacl -x "u:\$fixture_uid"/u);
  assert.match(fixture, /\[\[ -n "\$dir" \]\] \|\| dir=\//u, 'Mitogen fixture directory traversal must terminate at the filesystem root');
  assert.match(fixture, /LIFECYCLE_ANSIBLE_TIMING stage=/u);
  const profile = readFileSync(new URL('../../../deploy/ansible/callback_plugins/codexia_profile.py', import.meta.url), 'utf8');
  assert.match(profile, /CODEXIA_ANSIBLE_TASK_TIME/u);
  assert.doesNotMatch(profile, /result\._result|module_args|env\[/u, 'task timing must not expose secret-bearing arguments or results');
});

test('real app and Better Auth transitions execute independently and missing states cannot pass', () => {
  const fixture = readFileSync(new URL('../../../deploy/ansible/test-push-app-lifecycle.sh', import.meta.url), 'utf8');
  const image = readFileSync(new URL('../../../deploy/fixtures/sshfs-server/Dockerfile', import.meta.url), 'utf8');
  const entry = readFileSync(new URL('../../../deploy/fixtures/sshfs-server/entrypoint.sh', import.meta.url), 'utf8');
  const producer = readFileSync(new URL('../../../deploy/fixtures/sshfs-server/build.sh', import.meta.url), 'utf8');
  assert.ok(fixture.includes('case "${CODEXIA_LIFECYCLE_SCENARIO:?}" in'));
  assert.ok(fixture.includes('run_application_lifecycle'));
  assert.ok(fixture.includes('run_better_auth_lifecycle'));
  const authShell = readFileSync(new URL('../../../deploy/ansible/test-push-auth-lifecycle.sh', import.meta.url), 'utf8');
  assert.match(
    authShell,
    /if \[\[ "\$\{1:-auth\}" == app \]\]; then\n    run_application_lifecycle/u,
    'only the app scenario should run generic application transitions',
  );
  assert.match(
    authShell,
    /run_deploy auth-primary true '' auth-verified-activation/u,
    'the auth lane must activate its own initially empty database',
  );
  assert.match(authShell, /seed_database_sentinel/u, 'auth must independently prove PostgreSQL continuity');
  assert.ok(fixture.includes("r.status=required.length>0&&[...required,'fixture_cleanup'].every"));
  assert.ok(fixture.includes('Lifecycle report has unverified required transitions'));
  assert.ok(fixture.includes('run_deploy "$initial_key" false "$fault_dir"'));
  assert.ok(fixture.includes('scripts/verification/artifacts/sshfs-fixture.mjs'));
  assert.ok(fixture.includes('authorized_keys:ro'));
  assert.doesNotMatch(fixture, /\b(?:docker|podman) (?:build|save|pull)\b/u);
  assert.match(producer, /codexia_podman_build_amd64/u);
  assert.ok(producer.includes('codexia-backup@127.0.0.1 true'));
  assert.doesNotMatch(image, /COPY.*authorized_keys/u, 'per-run keys must never be packaged into the image');
  assert.ok(entry.includes('test -s /home/codexia-backup/.ssh/authorized_keys'));
});

test('lifecycle readiness uses real conditions without time-based sleep loops', () => {
  for (const name of [
    '../../../deploy/ansible/test-push-app-lifecycle.sh',
    '../../../deploy/ansible/test-push-auth-lifecycle.sh',
    '../../../deploy/ansible/deploy-transaction.yml',
    '../../../deploy/ansible/lifecycle.mjs',
    '../../../deploy/fixtures/sshfs-server/build.sh',
  ]) {
    const source = readFileSync(new URL(name, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\bsleep\s+[0-9]+/u, name);
  }
  const api = readFileSync(new URL('../../../deploy/quadlet/codexia-api.container', import.meta.url), 'utf8');
  const db = readFileSync(new URL('../../../deploy/quadlet/codexia-db.container', import.meta.url), 'utf8');
  assert.match(api, /^Notify=healthy$/mu);
  assert.match(api, /^HealthStartupInterval=500ms$/mu);
  const healthCommand = api.match(/^HealthCmd=(.+)$/mu)?.[1];
  const startupCommand = api.match(/^HealthStartupCmd=(.+)$/mu)?.[1];
  assert.ok(healthCommand && startupCommand, 'startup requires an explicit healthcheck command');
  assert.equal(startupCommand, healthCommand, 'the faster startup readiness probe must be identical to the regular API readiness probe');
  assert.match(api, /^StartLimitBurst=3$/mu);
  assert.match(db, /^Tmpfs=\/run\/postgresql:rw,nosuid,nodev,noexec,size=16m$/mu);
  assert.doesNotMatch(db, /^Tmpfs=\/var\/run\/postgresql:/mu);
});

test('off-VM receipt wait outlasts the transfer limit and orphan rollback copies are never cleared unproven', () => {
  const lifecycle = readFileSync(new URL('../../../deploy/ansible/lifecycle.mjs', import.meta.url), 'utf8');
  const control = readFileSync(new URL('../../../packages/api/src/backup-console-control.ts', import.meta.url), 'utf8');
  const inner = Number(control.match(/timeout: (\d+) \* 60_000/u)?.[1]);
  const outer = Number(
    lifecycle
      .match(/OFF_VM_RECEIPT_TIMEOUT_MS = \((\d+) \+ (\d+)\) \* 60_000/u)
      ?.slice(1)
      .reduce((a, b) => a * 1 + b * 1),
  );
  assert.ok(inner >= 60 && outer > inner, 'the outer receipt wait must exceed the inner transfer kill limit');
  assert.match(
    lifecycle,
    /command\(\s*backupControl,\s*\['deploy-finish'[^\]]*(?:\[\d+\][^\]]*)*\],\s*\{\s*inheritLock:\s*true,\s*timeout:\s*OFF_VM_RECEIPT_TIMEOUT_MS\b/u,
  );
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
  assert.match(seen.result.stderr, /Unrecognized rollback snapshot without a deployment journal/u);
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
  const image = 'ghcr.io/yohn-jp/codexia-backend@sha256:' + 'a'.repeat(64);
  const lifecycle = new URL('../../../deploy/ansible/lifecycle.mjs', import.meta.url).pathname;
  await Promise.all([state, bin, quadlet, auth, backup].map(path => mkdir(path, { recursive: true })));
  const settings = 'fixture auth settings';
  const hash = createHash('sha256').update(settings).digest('hex');
  const authFile = join(auth, 'runtime-' + hash + '.env');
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
    [join(backup, 'api-quadlet.conf'), '[Container]\n'],
  ];
  await Promise.all(files.map(([path, value]) => writeFile(path, value, { mode: 0o600 })));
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
  case 'podman':
    if (args[0] === 'exec') {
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
  await Promise.all(['sudo', 'systemctl', 'podman', 'curl', 'codexia-backup-control'].map(name => symlink(fake, join(bin, name))));
  const run = (args, extra = {}) =>
    spawnSync(process.execPath, [lifecycle, ...args], {
      encoding: 'utf8',
      env: {
        PATH: bin + ':' + process.env.PATH,
        HOME: home,
        CODEXIA_TARGET_REPOSITORY: target.repository,
        CODEXIA_TARGET_REPOSITORY_ID: '1',
        CODEXIA_TARGET_OWNER_ID: '2',
        ...extra,
      },
    });

  const interrupted = run(['attach-backup', image], { INJECT_KILL: '1' });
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
  const reapplied = run(['attach-backup', image]);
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
  assert.equal(run(['attach-backup', image], { INJECT_KILL: '1' }).signal, 'SIGKILL');
  const closed = run(['recover-backup']);
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(await readFile(gate, 'utf8'), 'closed');
  assert.equal(await readFile(dropin, 'utf8'), previousDropin);
  await assert.rejects(readFile(join(state, 'fixture-attached')), { code: 'ENOENT' });
  await assert.rejects(readFile(intent), { code: 'ENOENT' });
});

test('the unrecognized rollback snapshot diagnostic is a classified deployment failure stage', () => {
  const transaction = readFileSync(new URL('../../../deploy/ansible/deploy-transaction.yml', import.meta.url), 'utf8');
  const lifecycle = readFileSync(new URL('../../../deploy/ansible/lifecycle.mjs', import.meta.url), 'utf8');
  const message = lifecycle.match(/Error\('(Unrecognized rollback snapshot without a deployment journal)'\)/u)?.[1];
  assert.ok(message);
  assert.ok(transaction.includes(`'${message}' in (codexia_deploy_transaction.stderr`), 'classified before the unclassified fallback');
});

test('every selected lifecycle source also selects an exact-source backend artifact', () => {
  const consumerPaths = workflow.on.pull_request.paths;
  const producerPaths = backendWorkflow.on.pull_request.paths;
  const tracked = spawnSync('git', ['ls-files', '-z'], {
    cwd: new URL('../../../', import.meta.url),
    encoding: 'utf8',
  });
  assert.equal(tracked.status, 0, tracked.stderr);
  const candidates = new Set([
    ...tracked.stdout.split('\0').filter(Boolean),
    // Admit future files under broad deployment/auth globs, and reject
    // future unmapped producer paths before the fixture can run.
    'packages/api/src/new-auth-activation.ts',
    'packages/api/src/auth/authorize.ts',
    'packages/persistence-postgres/schema/new-ledger.sql',
    'deploy/ansible/new-transaction.yml',
    'deploy/ansible/callback_plugins/new-profile.py',
    'deploy/backup/new-transfer.sh',
    'scripts/deployment/lifecycle/app-new.mjs',
    'modules/story/package.json',
    'docs/deployment/BACKUP-CONSOLE-OPERATIONS.sdoc',
    'packages/api/src/better-auth.test.ts',
  ]);
  let admitted = 0;
  for (const file of candidates) {
    if (!selectsPath(consumerPaths, file)) continue;
    admitted++;
    assert.ok(selectsPath(producerPaths, file), `Lifecycle would run without an exact-source backend artifact: ${file}`);
  }
  assert.ok(admitted > 0, 'the lifecycle source selection must not be empty');
});

test('runtime verification uses a separate proof stage and shares the production transaction implementation', () => {
  const accepted = site.tasks.find(task => task.name === 'Allow the disposable app lifecycle fixture stage');
  assert.ok(accepted);
  assert.match(accepted['ansible.builtin.assert'].that.join(' '), /deploy-lifecycle-fixture/u);
  assert.match(accepted['ansible.builtin.assert'].that.join(' '), /inventory_hostname == 'localhost'/u);
  assert.match(accepted['ansible.builtin.assert'].that.join(' '), /ansible_connection == 'local'/u);
  assert.ok(
    site.tasks.some(
      task =>
        task.name === 'Run the shared deployment transaction for verified disposable OCI images' &&
        task['ansible.builtin.include_tasks']?.file === 'deploy-lifecycle-fixture.yml',
    ),
  );
  assert.ok(deploy.some(task => task['ansible.builtin.include_tasks'] === 'deploy-transaction.yml'));
  assert.ok(deploy[0]['ansible.builtin.assert'].that.includes('not (codexia_lifecycle_fixture | default(false) | bool)'));
  const transaction = parse(readFileSync(new URL('../../../deploy/ansible/deploy-transaction.yml', import.meta.url), 'utf8'));
  const prepare = parse(readFileSync(new URL('../../../deploy/ansible/deploy-prepare.yml', import.meta.url), 'utf8'));
  assert.equal(transaction[0]['ansible.builtin.include_tasks'], 'deploy-prepare.yml');
  const productionDigestGate = transaction.find(task => task.name === 'Require one canonical immutable digest for the installed API image');
  assert.ok(
    productionDigestGate.when.includes('not (codexia_lifecycle_fixture | default(false) | bool)'),
    'production must retain its unique canonical GHCR digest admission',
  );
  const fixtureDigestGate = transaction.find(
    task => task.name === 'Require the exact immutable running image reference in the disposable registry',
  );
  assert.ok(fixtureDigestGate, 'the disposable registry must admit only its exact immutable running image reference');
  assert.ok(
    fixtureDigestGate['ansible.builtin.assert'].that.some(condition => condition.includes('codexia_current_api_image_name.stdout in')),
  );
  assert.match(
    fixtureDigestGate['ansible.builtin.assert'].that.join(' '),
    /match\(codexia_image_pattern\).+match\(.+codexia_fixture_image_repository/u,
    'the exact digest may retain its GHCR source name after the fixture registry rewrite',
  );
  assert.ok(prepare.some(task => task.name === 'Install the interrupted deployment recovery helper'));
  const transactionCommand = transaction.find(task => task.name === 'Apply or recover the API Quadlet under the host lock');
  assert.equal(typeof transactionCommand['ansible.builtin.command'], 'object');
  assert.equal(transactionCommand['ansible.builtin.command'].argv[0], 'node');
  assert.match(transactionCommand['ansible.builtin.command'].stdin, /to_json/u);
  assert.equal(transactionCommand['ansible.builtin.shell'], undefined);
  assert.equal(transactionCommand.failed_when, false);
  const safeFailure = transaction.find(task => task.name === 'Report only an allowlisted deployment transaction failure stage');
  assert.ok(safeFailure, 'transaction failure diagnostics must not expose command output');
  assert.match(safeFailure['ansible.builtin.fail'].msg, /fresh database schema verification/u);
  assert.match(safeFailure['ansible.builtin.fail'].msg, /Could not close publication or stop API/u);
  const fixture = parse(readFileSync(new URL('../../../deploy/ansible/deploy-lifecycle-fixture.yml', import.meta.url), 'utf8'));
  const fixtureMode = fixture.findIndex(task => task['ansible.builtin.set_fact']?.codexia_lifecycle_fixture === true);
  const fixtureTransaction = fixture.findIndex(task => task['ansible.builtin.include_tasks'] === 'deploy-transaction.yml');
  assert.ok(
    fixtureMode >= 0 && fixtureMode < fixtureTransaction,
    'the disposable lane must establish its verified scope before the shared transaction',
  );
  const digestGate = transaction.find(task => task.name === 'Require the pulled image to retain the certified immutable digest');
  assert.equal(digestGate.when, undefined, 'both production and fixture must verify the observed image digest');
  assert.match(digestGate['ansible.builtin.assert'].that.join(' '), /codexia_fixture_image_repository/u);
  const identityGate = transaction.find(
    task => task.name === 'Require candidate image source, profile and database compatibility identity',
  );
  assert.ok(identityGate['ansible.builtin.assert'].that.includes('codexia_candidate_identity == codexia_deployment_certificate.identity'));
  assert.equal(identityGate.when, undefined, 'the observed embedded identity must be bound in both lanes');
  assert.ok(
    parse(readFileSync(new URL('../../../deploy/ansible/deploy-transaction.yml', import.meta.url), 'utf8')).some(
      task => task.name === 'Admit the published candidate against installed API and deployed UI identities',
    ),
  );
});

test('rollback proof requires a candidate startup or readiness failure and a restored writer', () => {
  const script = readFileSync(new URL('../../../deploy/ansible/test-push-app-lifecycle.sh', import.meta.url), 'utf8');
  const rollback = script.slice(script.indexOf('before_failure='), script.indexOf('set_state failed_candidate_rollback PASS'));
  assert.match(rollback, /grep -Eq .*Deployment transaction failed during candidate API \(?startup\|readiness/u);
  assert.match(rollback, /rootless test ! -e .*deploy-transaction\.json/u);
  // Writer and durable release continuity are asserted behaviorally by runtime-continuity.test.mjs.
});

test('Better Auth checkpoints identify their exact installed image, including the restored writer', () => {
  const script = readFileSync(new URL('../../../deploy/ansible/test-push-auth-lifecycle.sh', import.meta.url), 'utf8');
  assert.deepEqual(
    [...script.matchAll(/^ {2}observe_runtime (\S+) (\S+)$/gmu)].map(match => match.slice(1)),
    [
      ['better-auth-activation', 'auth-primary'],
      ['better-auth-same-digest', 'auth-primary'],
      ['private-backup-socket-restart', 'auth-primary'],
      ['better-auth-compatible-update', 'auth-update'],
      ['better-auth-rollback', 'auth-update'],
    ],
  );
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
      tag_name: 'backend-v' + version,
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
    { ...release('1.0.100'), body: 'missing release metadata' },
  ];
  assert.equal(selectPriorPublication(rejected, head), undefined);
  assert.equal(selectPriorPublication([release('1.0.10'), ...rejected, release('1.0.9')], head).metadata.version, '1.0.10');
});

test('published transitions require an upwards version and matching certified database and API identities', () => {
  const head = { version: '1.0.101', profile: 'full', apiEpoch: 2, persistenceFormat: 3, migrationFingerprint: 'sha256:' + 'a'.repeat(64) };
  const prior = { ...head, version: '1.0.100' };
  assert.deepEqual(selectLifecycleTransition(head, prior), { from: 'prior', to: 'head', kind: 'published-upgrade' });
  assert.deepEqual(selectLifecycleTransition(head), { from: 'head', to: 'app-update', kind: 'test-only-digest' });
  for (const mismatch of [
    { version: head.version },
    { version: '1.0.102' },
    { profile: 'core' },
    { apiEpoch: 3 },
    { persistenceFormat: 4 },
    { migrationFingerprint: 'sha256:' + 'b'.repeat(64) },
  ]) {
    assert.throws(() => selectLifecycleTransition(head, { ...prior, ...mismatch }), /compatible database and API/u);
  }
});

test('image selection binds the exact-source Full artifact and verified publication proof', () => {
  const source = readFileSync(new URL('./app.mjs', import.meta.url), 'utf8');
  const fixture = readFileSync(new URL('../../../deploy/ansible/test-push-app-lifecycle.sh', import.meta.url), 'utf8');
  assert.match(source, /selectBackendArtifacts/u);
  assert.match(
    source,
    /paginateGitHubArray\(octokit\(\), octokit\(\)\.rest\.repos\.listReleases/u,
    'the GitHub releases endpoint must use Octokit array pagination',
  );
  assert.match(source, /metadata\.publication\?\.workflowHeadSha \?\? metadata\.sourceSha/u);
  assert.match(source, /run\.head_sha === workflowHead/u, 'a publication must bind its recorded workflow head');
  assert.match(fixture, /run_deploy "\$initial_key" true/u);
  assert.match(fixture, /observe_runtime compatible-update "\$update_key"/u);
  assert.match(source, /downloadArtifact/u);
  assert.match(source, /validatePushDeploymentCertificatePair/u);
  assert.match(source, /migrationFingerprint/u);
  assert.match(source, /apiEpoch/u);
  assert.match(source, /persistenceFormat/u);
  assert.match(source, /backendImageName\(target\(\).repository\)/u);
  assert.match(source, /\$\{fixtureRegistry\(\)\}:lifecycle-/u);
  assert.match(fixture, /prefix = "\$image_repository"\nlocation = "\$fixture_image_repository"/u);
  assert.match(fixture, /CAPABILITY_UNAVAILABLE/u);
  assert.match(fixture, /rootless_podman --version/u);
  assert.doesNotMatch(fixture, /\.Host\.Version/u);
  assert.match(
    fixture,
    /prefix = "localhost:5000"\nlocation = "localhost:5000"\ninsecure = true/u,
    'the isolated plain-HTTP registry must be explicitly insecure for rootless Podman pushes',
  );
  assert.match(fixture, /trap 'record_failure .* ERR/u);
  assert.match(fixture, /capture_failure_runtime/u, 'failed deploys must collect runtime context before fixture cleanup');
  assert.match(fixture, /runtime-failure-bounded\.log/u, 'runtime diagnostics must be redacted before artifact upload');
  assert.match(fixture, /Cleanup check failed at script line/u, 'fixture cleanup failures must identify their failed check');
  assert.match(fixture, /cleanup-errors-bounded\.log/u, 'cleanup diagnostics must be included in the run artifact');
  assert.match(fixture, /Last sanitized fixture log/u);
  assert.match(
    fixture,
    /managementConnector:\{status:'LOOPBACK_FIXTURE'/u,
    'the fixture must distinguish host readiness from live Cloudflare acceptance',
  );
  assert.match(fixture, /codexia-api-gate status\)" == open/u);
  assert.match(
    fixture,
    /http:\/\/127\.0\.0\.1:18080\/health\/ready[^\n]+\n  assert_fixture_management_continues/u,
    'observed product readiness must use the publication socket alongside management continuity',
  );
  // Runtime writer replacement is proven by runtime-continuity.test.mjs, not shell text.
});
