import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { admitCertifiedDeployment, assertBootstrapRelease } from './admission.mjs';
import { acquireHostLock, HostLockBusy, hostLockFile, hostLockFree, withHostLock } from './lock.mjs';
import { ansibleCommand, PHASES, reconcileLifecycle, runPhases, StateUnknown, selectPhases } from './phases.mjs';
import { targetFromEnvironment } from './target.mjs';
import {
  assertCreatesObservedAbsent,
  assertErroredStateRecoverable,
  assertNoErroredState,
  assertObservationTarget,
  assertStateAvailableForApply,
  assertStateBoundToObservation,
  assertStateCredentials,
  changeInfrastructure,
  planDigest,
  prepareStateWorkspace,
  redact,
  stateResourceIds,
  tofuEnvironment,
} from './tofu.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
const sha = char => char.repeat(40);
const digest = char => `sha256:${char.repeat(64)}`;
const identity = (sourceSha, extra = {}) => ({
  format: 'codexia-backend-identity/v1',
  version: '0.1.2',
  sourceSha,
  profile: 'full',
  platform: 'linux/amd64',
  migrationFingerprint: digest('a'),
  persistenceFormat: 1,
  apiEpoch: 1,
  ...extra,
});
const installed = () => ({ image: `ghcr.io/yohn-jp/codexia-backend@${digest('a')}`, identity: identity(sha('a'), { version: '0.1.1' }) });
const certificate = (extra = {}) => ({
  format: 'codexia-backend-deployment-certificate/v1',
  verifiedMainSha: sha('b'),
  verifiedMainTree: sha('c'),
  verifyRun: {
    event: 'push',
    branch: 'main',
    conclusion: 'success',
    ...target,
    repository: target.repository,
    headSha: sha('b'),
    id: 100,
    attempt: 1,
  },
  producer: {
    event: 'workflow_run',
    sourceSha: sha('d'),
    sourceTree: sha('c'),
    runId: 101,
    attempt: 1,
    artifactId: 102,
    artifactDigest: digest('e'),
    receipt: {
      format: 'codexia-backend-build/v1',
      ...target,
      event: 'workflow_run',
      sourceSha: sha('d'),
      sourceTree: sha('c'),
      workflowRunId: 101,
      workflowRunNumber: 4,
      version: '0.1.2',
      artifacts: { full: { id: 102, digest: digest('e'), producerAttempt: 1, archiveSha256: 'e'.repeat(64) } },
    },
  },
  image: `ghcr.io/yohn-jp/codexia-backend@${digest('f')}`,
  identity: identity(sha('d')),
  ...extra,
});
const archive = Buffer.from('certified frontend archive');
const frontend = (extra = {}) => ({
  archive,
  certifiedArchiveSha256: createHash('sha256').update(archive).digest('hex'),
  identity: { format: 'codexia-frontend-identity/v1', version: '0.1.2', sourceSha: sha('d'), profile: 'full', apiEpoch: 1 },
  certifiedSourceSha: sha('d'),
  ...extra,
});
const git = operation => (operation === 'rev-list' ? [sha('b'), sha('d')].join('\n') : '');
const inputs = (extra = {}) => ({
  target,
  main: sha('b'),
  git,
  certificate: certificate(),
  installed: installed(),
  expectedMainSha: sha('b'),
  deployedUiEpoch: 1,
  frontend: frontend(),
  ...extra,
});

test('admission is a pure function of explicit inputs and works with no GitHub variables at all', () => {
  const script = `import { admitCertifiedDeployment } from ${JSON.stringify(path.join(here, 'admission.mjs'))};
    const input = JSON.parse(process.argv[1]); input.frontend.archive = Buffer.from(input.frontend.archive, 'base64'); input.git = operation => (operation === 'rev-list' ? [input.main, 'dddddddddddddddddddddddddddddddddddddddd'].join('\\n') : '');
    const admitted = await admitCertifiedDeployment(input); console.log(admitted.backend.image);`;
  const wire = inputs();
  wire.frontend = { ...wire.frontend, archive: archive.toString('base64') };
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(wire)], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /codexia-backend@sha256:f{64}/u);
});

test('admission is identical for any adapter and stops on missing, mutable, tampered or uncertified material', async () => {
  const admitted = await admitCertifiedDeployment(inputs());
  assert.equal(admitted.backend.image, certificate().image);
  assert.deepEqual(await admitCertifiedDeployment(inputs()), admitted);
  const reject = async (patch, pattern) => assert.rejects(admitCertifiedDeployment(inputs(patch)), pattern);
  await reject({ certificate: certificate({ image: 'ghcr.io/yohn-jp/codexia-backend:latest' }) }, /digest/u);
  await reject({ certificate: certificate({ verifiedMainSha: sha('9') }) }, /main revision/u);
  await reject({ certificate: undefined }, /certificate/u);
  await reject({ target: { ...target, ownerId: 406 } }, /not bound|Certificate|Producer|owner/iu);
  await reject({ frontend: frontend({ archive: Buffer.from('tampered') }) }, /certified digest/u);
  await reject({ frontend: frontend({ archive: Buffer.alloc(0) }) }, /archive is missing/u);
  await reject({ frontend: frontend({ certifiedSourceSha: sha('9') }) }, /certified source/u);
  await reject({ frontend: frontend({ identity: { ...frontend().identity, profile: 'core' } }) }, /Full/u);
  await reject({ frontend: frontend({ identity: { ...frontend().identity, apiEpoch: 2 } }) }, /epoch/u);
  await reject({ frontend: undefined }, /./u);
});

test('Bootstrap Release needs a verifier whose claims match the certified source and repository', async () => {
  const release = { archiveSha256: 'a'.repeat(64) };
  const claims = { archiveSha256: 'a'.repeat(64), sourceSha: sha('d'), ...target };
  const ok = await admitCertifiedDeployment(inputs({ bootstrapRelease: release, verifyRelease: async () => claims }));
  assert.equal(ok.bootstrapRelease.sourceSha, sha('d'));
  for (const bad of [
    { ...claims, sourceSha: sha('9') },
    { ...claims, archiveSha256: 'b'.repeat(64) },
    { ...claims, repositoryId: 2 },
    null,
  ]) {
    await assert.rejects(
      assertBootstrapRelease({ release, target, certifiedSourceSha: sha('d'), verifyRelease: async () => bad }),
      /not signed|Bootstrap/u,
    );
  }
  await assert.rejects(assertBootstrapRelease({ release, target, certifiedSourceSha: sha('d') }), /unavailable/u);
  await assert.rejects(
    assertBootstrapRelease({ release: {}, target, certifiedSourceSha: sha('d'), verifyRelease: async () => claims }),
    /digest/u,
  );
});

test('the neutral target variables, not GitHub ones, identify the deployment target', () => {
  assert.deepEqual(
    {
      ...targetFromEnvironment({
        CODEXIA_TARGET_REPOSITORY: target.repository,
        CODEXIA_TARGET_REPOSITORY_ID: '1450072993',
        CODEXIA_TARGET_OWNER_ID: '405',
      }),
    },
    target,
  );
  assert.throws(() =>
    targetFromEnvironment({ GITHUB_REPOSITORY: target.repository, GITHUB_REPOSITORY_ID: '1', GITHUB_REPOSITORY_OWNER_ID: '2' }),
  );
});

test('phases keep the fixed order and at least one change is required', () => {
  assert.deepEqual(selectPhases({ changes: { backend: true, frontend: true } }), ['frontend', 'backend']);
  // An API epoch step proves the candidate Backend closed before the Frontend switches, then opens publication.
  assert.deepEqual(selectPhases({ changes: { backend: true, frontend: true, backendHold: true } }), [
    'backend-hold',
    'frontend',
    'backend',
  ]);
  assert.throws(() => selectPhases({ changes: {} }), /No deployment change/u);
  assert.deepEqual([...PHASES], ['host-config', 'backend-hold', 'frontend', 'owner-setup', 'prepare-activation', 'backend']);
});

test('Ansible receives the target without GitHub variables', () => {
  const command = ansibleCommand({ inventory: '/i.yml', stage: 'base', target });
  assert.deepEqual(command.args.slice(-2), ['-e', 'codexia_stage=base']);
  assert.deepEqual(Object.keys(command.env).sort(), [
    'CODEXIA_TARGET_OWNER_ID',
    'CODEXIA_TARGET_REPOSITORY',
    'CODEXIA_TARGET_REPOSITORY_ID',
  ]);
});

test('phases observe first, skip converged work, stop on unknown and never retry a failure', async () => {
  const calls = [];
  const handler = (name, observations, apply = async () => {}) => ({
    observe: async () => {
      calls.push(`observe:${name}`);
      return observations.shift();
    },
    apply: async () => {
      calls.push(`apply:${name}`);
      await apply();
    },
  });
  const done = await runPhases(['host-config', 'backend'], {
    'host-config': handler('host-config', ['converged']),
    backend: handler('backend', ['pending', 'converged']),
  });
  assert.deepEqual(done, {
    'host-config': 'VERIFIED',
    'backend-hold': 'NOT_RUN',
    frontend: 'NOT_RUN',
    'owner-setup': 'NOT_RUN',
    'prepare-activation': 'NOT_RUN',
    backend: 'VERIFIED',
  });
  assert.deepEqual(calls, ['observe:host-config', 'observe:backend', 'apply:backend', 'observe:backend']);
  calls.length = 0;
  const failed = await runPhases(['frontend', 'backend'], {
    frontend: handler('frontend', ['pending'], async () => {
      throw new Error('boom');
    }),
    backend: handler('backend', ['pending']),
  });
  assert.equal(failed.frontend, 'FAILED');
  assert.equal(failed.backend, 'NOT_RUN');
  const unknown = await runPhases(['frontend', 'backend'], {
    frontend: handler('frontend', ['unknown']),
    backend: handler('backend', []),
  });
  assert.equal(unknown.frontend, 'UNKNOWN');
  assert.equal(unknown.backend, 'NOT_RUN');
  const partial = await runPhases(['frontend'], { frontend: handler('frontend', ['pending', 'pending']) });
  assert.equal(partial.frontend, 'UNKNOWN');
});

test('every phase turns an unobservable state into UNKNOWN and keeps the results before it', async () => {
  for (const [index, phase] of PHASES.entries()) {
    const earlier = PHASES.slice(0, index);
    const later = PHASES.slice(index + 1);
    for (const [before, apply, after, expected] of [
      [new StateUnknown(), null, null, 'UNKNOWN'],
      ['unknown', null, null, 'UNKNOWN'],
      ['pending', new StateUnknown(), null, 'UNKNOWN'],
      ['pending', new Error('failed'), null, 'FAILED'],
      ['pending', null, new StateUnknown(), 'UNKNOWN'],
      ['pending', null, 'pending', 'UNKNOWN'],
      ['pending', null, 'converged', 'VERIFIED'],
      ['converged', null, null, 'VERIFIED'],
    ]) {
      const give = value => {
        if (value instanceof Error) throw value;
        return value;
      };
      const handlers = Object.fromEntries(
        PHASES.map(name => [
          name,
          {
            observe: async kind => (name === phase ? give(kind === 'after' ? after : before) : 'converged'),
            apply: async () => give(apply),
          },
        ]),
      );
      const results = await runPhases(PHASES, handlers);
      assert.equal(results[phase], expected, phase);
      for (const name of earlier) assert.equal(results[name], 'VERIFIED', `${phase}: ${name}`);
      for (const name of later) assert.equal(results[name], expected === 'VERIFIED' ? 'VERIFIED' : 'NOT_RUN', `${phase}: ${name}`);
    }
  }
});

test('an interrupted lifecycle journal is recovered first and the live release must be the previous or target one', async () => {
  const run = (journalPresent, live, recover = async () => {}) =>
    reconcileLifecycle({ journalPresent, recover, observeRelease: async () => live, previousRelease: 'old', targetRelease: 'new' });
  assert.equal(await run(false, 'new'), 'converged');
  assert.equal(await run(true, 'old'), 'pending');
  let recovered = false;
  await run(true, 'new', async () => {
    recovered = true;
  });
  assert.ok(recovered);
  await assert.rejects(run(true, 'other'), /neither/u);
  await assert.rejects(
    run(true, 'old', async () => {
      throw new Error('recovery failed');
    }),
    /recovery failed/u,
  );
});

function serviceHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-home-'));
  const directory = path.join(home, '.config/codexia-opentofu');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const name of ['state.pgpass', 'state.passphrase']) fs.writeFileSync(path.join(directory, name), 'secret\n', { mode: 0o600 });
  return { home, directory };
}

test('State credentials are verified before OpenTofu and the child environment is closed', () => {
  const { home, directory } = serviceHome();
  try {
    const token = `cf-${'x'.repeat(30)}`;
    process.env.CLOUDFLARE_API_TOKEN = 'ambient';
    process.env.GITHUB_TOKEN = 'ambient';
    process.env.PGPASSWORD = 'ambient';
    const env = tofuEnvironment({
      serviceHome: home,
      socketDirectory: '/run/pg',
      cliConfigFile: '/c/cli.tfrc',
      dataDirectory: '/tmp/d',
      token,
    });
    assert.deepEqual(Object.keys(env).sort(), [
      'CLOUDFLARE_API_TOKEN',
      'HOME',
      'PATH',
      'PGPASSFILE',
      'PG_CONN_STR',
      'TF_CLI_CONFIG_FILE',
      'TF_DATA_DIR',
      'TF_IN_AUTOMATION',
      'TF_VAR_state_passphrase_file',
    ]);
    assert.equal(env.CLOUDFLARE_API_TOKEN, token);
    assert.equal(env.PG_CONN_STR, 'postgres://codexia_state@/tofu_state?host=/run/pg&sslmode=disable');
    assert.throws(
      () => tofuEnvironment({ serviceHome: home, socketDirectory: '/run/pg', cliConfigFile: '/c', dataDirectory: '/d', token: 'short' }),
      /token/u,
    );
    assert.throws(
      () => tofuEnvironment({ serviceHome: home, socketDirectory: '/run/p g?x', cliConfigFile: '/c', dataDirectory: '/d', token }),
      /URI-safe/u,
    );
    fs.chmodSync(path.join(directory, 'state.pgpass'), 0o640);
    assert.throws(() => assertStateCredentials(home), /owner-only/u);
    fs.chmodSync(path.join(directory, 'state.pgpass'), 0o600);
    fs.rmSync(path.join(directory, 'state.passphrase'));
    assert.throws(() => assertStateCredentials(home), /missing/u);
    fs.chmodSync(directory, 0o755);
    assert.throws(() => assertStateCredentials(home), /owner-only/u);
  } finally {
    for (const name of ['CLOUDFLARE_API_TOKEN', 'GITHUB_TOKEN', 'PGPASSWORD']) delete process.env[name];
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the host lock is held for a whole transaction, refused to a second holder and inherited by children', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-state-'));
  try {
    assert.equal(fs.statSync(hostLockFile(state)).mode & 0o777, 0o600);
    assert.ok(hostLockFree(state));
    await withHostLock(state, async lock => {
      assert.equal(hostLockFree(state), false);
      assert.throws(() => acquireHostLock(state), HostLockBusy);
      assert.ok(lock.held());
    });
    assert.ok(hostLockFree(state), 'released when the transaction ends');
    await assert.rejects(
      withHostLock(state, async () => {
        throw new Error('boom');
      }),
      /boom/u,
    );
    assert.ok(hostLockFree(state), 'released when the transaction fails');
    // A child that outlives the engine keeps the lock through the inherited open file description.
    const lock = acquireHostLock(state);
    const { spawn } = await import('node:child_process');
    const child = spawn('sh', ['-c', 'echo up; exec sleep 30'], { stdio: lock.stdio });
    await new Promise(resolve => child.stdout.once('data', resolve));
    lock.release();
    assert.equal(hostLockFree(state), false, 'an orphaned child keeps the host lock');
    child.kill('SIGKILL');
    await new Promise(resolve => child.on('close', resolve));
    assert.ok(hostLockFree(state));
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

const approvedTarget = { accountId: 'acc', zoneId: 'zone' };
const observation = { target: approvedTarget, existing: { 'terraform_data.a': 'id-a' }, absent: ['terraform_data.g["x"]'] };

test('APT excludes both lock owners before mutation and neither path leaks the host lock', t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-apt-lock-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const file = hostLockFile(state);
  const journal = path.join(state, 'deploy-transaction.json');
  const entered = path.join(state, 'entered');
  fs.writeFileSync(journal, 'not-a-valid-journal');
  const lifecycle = path.resolve(here, '../../../deploy/ansible/lifecycle.mjs');
  const fixture = lockTable => `
    import fs from 'node:fs';
    const read = fs.readFileSync;
    const stat = fs.statSync;
    fs.readFileSync = (file, ...args) => {
      if (file === '/proc/locks') return ${JSON.stringify(lockTable)};
      if (file === 0 || file === ${JSON.stringify(journal)}) fs.writeFileSync(${JSON.stringify(entered)}, '');
      return read(file, ...args);
    };
    fs.statSync = (file, ...args) => file === '/var/lib/dpkg/lock-frontend'
      ? { dev: 0x820n, ino: 1234n, isFile: () => true }
      : stat(file, ...args);
  `;
  // A real flock is acquired by each entry point; only the host's unrelated dpkg observation is substituted.
  const lockRecord = '1: POSIX  ADVISORY  WRITE  449 08:20:1234 0 EOF\n';
  const run = (lockTable, ...args) =>
    spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(fixture(lockTable))}`, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CODEXIA_PUSH_STATE_DIR: state,
        CODEXIA_TARGET_REPOSITORY: target.repository,
        CODEXIA_TARGET_REPOSITORY_ID: String(target.repositoryId),
        CODEXIA_TARGET_OWNER_ID: String(target.ownerId),
      },
    });
  for (const operation of ['deploy', 'recover']) {
    const result = run(lockRecord, lifecycle, operation);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(fs.existsSync(entered), false);
    assert.equal(hostLockFree(state), true);
    assert.equal(fs.readFileSync(journal, 'utf8'), 'not-a-valid-journal');
    // With the package-manager lock absent, the same invalid downstream input is reached.
    assert.equal(run('', lifecycle, operation).status, 1);
    assert.equal(fs.existsSync(entered), true);
    fs.rmSync(entered);
  }
  const engineArgs = [
    '--input-type=module',
    '-e',
    `
    import { acquireHostLock } from ${JSON.stringify(path.join(here, 'lock.mjs'))};
    acquireHostLock(${JSON.stringify(path.dirname(file))}).release();
  `,
  ];
  assert.equal(run(lockRecord, ...engineArgs).status, 1);
  assert.equal(hostLockFree(state), true);
  assert.equal(run('', ...engineArgs).status, 0);
});

test('a retained errored.tfstate blocks further changes and is made owner-only', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-work-'));
  try {
    assertNoErroredState(work);
    fs.writeFileSync(path.join(work, 'errored.tfstate'), '{}', { mode: 0o644 });
    assert.throws(() => assertNoErroredState(work), /errored\.tfstate/u);
    assert.equal(fs.statSync(path.join(work, 'errored.tfstate')).mode & 0o777, 0o600);
    await assert.rejects(
      withHostLock(work, lock =>
        changeInfrastructure(
          lock,
          {
            serviceHome: work,
            socketDirectory: '/s',
            cliConfigFile: '/c',
            tofuBinary: '/bin/true',
            workingDirectory: work,
            token: 'x'.repeat(30),
          },
          { contract: { resources: {} }, approvedTarget, confirm: async () => false, observe: async () => observation },
        ),
      ),
      /State credential|errored\.tfstate/u,
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('retained State recovery needs the same lineage, a newer serial and the same identity; absent State needs import', () => {
  const identityOf = { account: 'a', database: 'tofu_state' };
  const ok = {
    errored: { lineage: 'L', serial: 5 },
    remote: { lineage: 'L', serial: 4 },
    expectedIdentity: identityOf,
    observedIdentity: { ...identityOf },
  };
  assert.equal(assertErroredStateRecoverable(ok), 'push');
  // A previous, uncertain push may already have committed this precise content; never push it twice.
  for (const serial of [5, 6]) {
    assert.equal(assertErroredStateRecoverable({ ...ok, remote: { ...ok.errored, serial } }), 'already-stored');
    assert.throws(
      () => assertErroredStateRecoverable({ ...ok, remote: { ...ok.errored, serial, outputs: { different: {} } } }),
      /differs/u,
    );
  }
  assert.throws(() => assertErroredStateRecoverable({ ...ok, remote: { lineage: 'M', serial: 4 } }), /lineage/u);
  assert.throws(() => assertErroredStateRecoverable({ ...ok, remote: { lineage: 'L', serial: 7 } }), /newer/u);
  assert.throws(() => assertErroredStateRecoverable({ ...ok, errored: { lineage: 'L', serial: 2 } }), /newer/u);
  assert.throws(() => assertErroredStateRecoverable({ ...ok, observedIdentity: { account: 'b', database: 'tofu_state' } }), /identity/u);
  assert.throws(() => assertErroredStateRecoverable({ ...ok, errored: null }), /unreadable/u);
  assert.throws(() => assertStateAvailableForApply({ stateExists: true, keyReadable: false, observation }), /key/u);
  assert.throws(() => assertStateAvailableForApply({ stateExists: false, keyReadable: true, observation }), /import/u);
  assertStateAvailableForApply({ stateExists: false, keyReadable: true, observation: { ...observation, existing: {} } });
  assertStateAvailableForApply({ stateExists: true, keyReadable: true, observation });
});

test('real-resource evidence is bound to the approved target, the State content and every create', () => {
  assertObservationTarget({ approvedTarget, observation });
  assert.throws(
    () => assertObservationTarget({ approvedTarget, observation: { ...observation, target: { ...approvedTarget, zoneId: 'other' } } }),
    /approved target/u,
  );
  assert.throws(() => assertObservationTarget({ approvedTarget: { accountId: 'acc' }, observation }), /Account and Zone/u);
  assert.throws(() => assertObservationTarget({ approvedTarget, observation: undefined }), /independent observation/u);
  assert.throws(
    () => assertObservationTarget({ approvedTarget, observation: { ...observation, absent: ['terraform_data.a'] } }),
    /both existing and absent/u,
  );
  const state = {
    resources: [
      { mode: 'managed', type: 'terraform_data', name: 'a', instances: [{ attributes: { id: 'id-a' } }] },
      { mode: 'managed', type: 'terraform_data', name: 'g', instances: [{ index_key: 'x', attributes: { id: 'id-x' } }] },
    ],
  };
  assert.deepEqual(
    [...stateResourceIds(state)],
    [
      ['terraform_data.a', 'id-a'],
      ['terraform_data.g["x"]', 'id-x'],
    ],
  );
  assertStateBoundToObservation({ state, observation });
  const mismatch = { ...observation, existing: { 'terraform_data.a': 'other-id' } };
  assert.throws(() => assertStateBoundToObservation({ state, observation: mismatch }), /not the observed resource/u);
  assert.throws(() => assertStateBoundToObservation({ state, observation: { ...observation, absent: [] } }), /was not observed/u);
  assert.throws(() => assertStateBoundToObservation({ state: { resources: [] }, observation }), /import it/u);
  assertCreatesObservedAbsent({ allowCreate: ['terraform_data.g["x"]'], observation });
  assert.throws(() => assertCreatesObservedAbsent({ allowCreate: ['terraform_data.g["y"]'], observation }), /absence/u);
});

test('the IaC identity is derived from the approved target and the observation is taken under the lock', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-work-'));
  try {
    const config = {
      serviceHome: work,
      socketDirectory: '/s',
      cliConfigFile: '/c',
      tofuBinary: '/bin/true',
      workingDirectory: work,
      token: 'x'.repeat(30),
    };
    const base = { contract: { resources: {} }, approvedTarget, confirm: async () => false, observe: async () => observation };
    for (const variables of [{ account_id: 'other-account' }, { zone_id: 'other-zone' }]) {
      await assert.rejects(
        withHostLock(work, lock => changeInfrastructure(lock, config, { ...base, variables })),
        /differs from the approved target/u,
      );
    }
    let observedUnderLock = null;
    await assert.rejects(
      withHostLock(work, lock =>
        changeInfrastructure(lock, config, {
          ...base,
          observe: async () => {
            observedUnderLock = lock.held();
            return observation;
          },
        }),
      ),
      /State credential/u,
    );
    assert.equal(observedUnderLock, true, 'the observer runs while the host lock is held');
    await assert.rejects(changeInfrastructure({ held: () => false }, config, base), /host lock/u);
    await assert.rejects(
      withHostLock(work, lock => changeInfrastructure(lock, config, { ...base, observe: undefined })),
      /observer/u,
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('the admitted Frontend carries a snapshot of the verified bytes', async () => {
  const admitted = await admitCertifiedDeployment(inputs());
  assert.ok(admitted.frontend.archive instanceof Uint8Array);
  assert.equal(createHash('sha256').update(admitted.frontend.archive).digest('hex'), admitted.frontend.archiveSha256);
  archive[0] ^= 0xff;
  assert.equal(
    createHash('sha256').update(admitted.frontend.archive).digest('hex'),
    admitted.frontend.archiveSha256,
    'a later change of the caller buffer does not reach the snapshot',
  );
  archive[0] ^= 0xff;
});

test('the token is redacted from any returned output', () => {
  assert.equal(redact('a TOKEN b TOKEN', ['TOKEN']), 'a [REDACTED] b [REDACTED]');
});

test('planDigest binds target, observation and concrete changes, and redacts sensitive values', () => {
  const plan = secret => ({
    resource_changes: [
      {
        address: 'a.b',
        change: {
          actions: ['update'],
          before: { v: 1, token: 'old' },
          after: { v: 2, token: secret },
          before_sensitive: { token: true },
          after_sensitive: { token: true },
        },
      },
      { address: 'a.c', change: { actions: ['no-op'], before: {}, after: {} } },
    ],
  });
  const digest = (p, extra = {}) =>
    planDigest({ plan: p, observation: { existing: { 'a.b': '1' }, absent: [], ...extra }, approvedTarget });
  assert.equal(digest(plan('s1')), digest(plan('s2')), 'sensitive values never enter the digest');
  const changed = plan('s1');
  changed.resource_changes[0].change.after.v = 3;
  assert.notEqual(digest(plan('s1')), digest(changed), 'a different concrete diff changes the digest');
  assert.notEqual(digest(plan('s1')), digest(plan('s1'), { existing: { 'a.b': '2' } }), 'a different observation changes the digest');
  assert.notEqual(
    digest(plan('s1')),
    planDigest({
      plan: plan('s1'),
      observation: { existing: { 'a.b': '1' }, absent: [] },
      approvedTarget: { ...approvedTarget, zoneId: 'z2' },
    }),
  );
  assert.match(digest(plan('s1')), /^[a-f0-9]{64}$/u);
});

test('the packaged module remains the only configuration; the fallback survives instead in an owned, locked workspace', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tofu-module-'));
  try {
    const module = path.join(root, 'package');
    const work = path.join(root, 'state', 'opentofu');
    fs.mkdirSync(module);
    for (const name of ['versions.tf', '.terraform.lock.hcl']) fs.writeFileSync(path.join(module, name), 'signed');
    await withHostLock(path.dirname(work), lock => {
      prepareStateWorkspace(lock, work, module);
      assert.equal(fs.statSync(work).mode & 0o777, 0o700);
      assert.equal(fs.realpathSync(path.join(work, 'versions.tf')), path.join(module, 'versions.tf'));
      fs.writeFileSync(path.join(work, 'errored.tfstate'), 'retained');
      prepareStateWorkspace(lock, work, module);
      assert.equal(fs.readFileSync(path.join(work, 'errored.tfstate'), 'utf8'), 'retained');
      assert.ok(!fs.existsSync(path.join(module, 'errored.tfstate')));
      fs.writeFileSync(path.join(work, 'extra.auto.tfvars'), 'extra');
      assert.throws(() => prepareStateWorkspace(lock, work, module), /Unexpected State workspace entry/u);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
