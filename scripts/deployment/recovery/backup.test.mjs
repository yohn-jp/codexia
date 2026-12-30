import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const backupProgram = path.join(root, 'deploy/backup/backup.sh');
const backupRunner = path.join(root, 'deploy/backup/backup-runner.sh');
const backupControl = path.join(root, 'deploy/backup/backup-control.sh');
const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

async function createFixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-push-backup-'));
  const home = path.join(directory, 'home');
  const stateDir = path.join(home, '.local/state/codexia-deploy');
  const backupDestination = path.join(directory, 'backup');
  const bin = path.join(directory, 'bin');
  await Promise.all([mkdir(stateDir, { recursive: true, mode: 0o700 }), mkdir(backupDestination), mkdir(bin)]);
  const lockFile = path.join(stateDir, 'host.lock');
  await writeFile(lockFile, '');
  const commands = {
    age: '#!/bin/sh\nexit 0\n',
    findmnt:
      '#!/bin/sh\nfor format do :; done\ncase "$format" in ID) printf 123;; FSTYPE) printf nfs;; SOURCE) printf 192.0.2.55:/backup;; *) exit 2;; esac\n',
    getent: '#!/bin/sh\nprintf "192.0.2.55 STREAM backup.example 192.0.2.55\\n"\n',
    ip: '#!/bin/sh\nprintf "2: lo inet 127.0.0.1/8 scope host lo\\n"\n',
    podman: '#!/bin/sh\nexit 1\n',
    systemctl: `#!/usr/bin/env bash
case "$*" in
  '--user is-active --quiet codexia-api.service')
    [[ "\${CODEXIA_TEST_API_STATE:-inactive}" == active ]] && exit 0
    exit 3;;
  'is-active --quiet codexia-cloudflared.service')
    [[ "\${CODEXIA_TEST_CONNECTOR_STATE:-active}" == active ]] && exit 0
    exit 3;;
  *) exit 4;;
esac
`,
    sudo: `#!/usr/bin/env bash
[[ "$*" == '-n /usr/local/sbin/codexia-api-gate status' ]] || exit 4
printf '%s\n' "\${CODEXIA_TEST_GATE_STATE:-closed}"
`,
  };
  for (const [name, contents] of Object.entries(commands)) {
    const commandPath = path.join(bin, name);
    await writeFile(commandPath, contents);
    await chmod(commandPath, 0o700);
  }
  return { directory, home, stateDir, backupDestination, bin, lockFile };
}

function invokeBackup(fixture, { apiState, connectorState, gateState, approved = true, lockFile = fixture.lockFile } = {}) {
  const args = [
    backupProgram,
    'backup-locked',
    fixture.backupDestination,
    'age1pushfixture',
    ...(approved ? ['--approved', '--lock-file', lockFile, '--lock-fd', '9'] : []),
  ]
    .map(shellQuote)
    .join(' ');
  const command = `exec 9>${shellQuote(lockFile)}; flock --exclusive --nonblock 9; exec ${args} 9>&9`;
  return spawnSync('bash', ['-c', command], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: fixture.home,
      XDG_STATE_HOME: path.join(fixture.home, '.local/state'),
      PATH: `${fixture.bin}:${process.env.PATH}`,
      CODEXIA_TEST_API_STATE: apiState ?? 'inactive',
      CODEXIA_TEST_CONNECTOR_STATE: connectorState ?? 'active',
      CODEXIA_TEST_GATE_STATE: gateState ?? 'closed',
    },
  });
}

test('mounted backup extraction preserves the canonical tree and only falls back on unsupported mounts', async t => {
  // The deploy user is unprivileged; GNU tar run as root keeps archive modes, so the 0600 contract is unobservable.
  assert.notEqual(process.getuid(), 0, 'Environment prerequisite: run as a non-root user');
  const fixture = await createFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const imageRoot = path.join(fixture.directory, 'image');
  const app = path.join(imageRoot, 'app');
  const localBin = path.join(imageRoot, 'usr/local/bin');
  await Promise.all([app, localBin].map(directory => mkdir(directory, { recursive: true })));
  await writeFile(path.join(localBin, 'node'), 'fixture executable', { mode: 0o755 });
  await writeFile(path.join(app, 'package'), 'fixture content', { mode: 0o644 });
  await link(path.join(app, 'package'), path.join(app, 'hardlink'));
  await symlink('package', path.join(app, 'symlink'));
  await writeFile(
    path.join(fixture.bin, 'podman'),
    [
      '#!/bin/sh',
      `echo "$1 \${2:-}" >> "$TRACE"`,
      'case "$1 $2" in',
      '  "unshare bash") shift; exec "$@" ;;',
      '  "image mount")',
      '    case "$FAULT" in unsupported) echo "mount: operation not supported" >&2; exit 125;; denied) echo "mount: permission denied" >&2; exit 125;; esac',
      '    printf "%s\\n" "$IMAGE_ROOT" ;;',
      '  "image unmount") test "$FAULT" != unmount ;;',
      '  "run --rm") tar -cf - -C "$IMAGE_ROOT" app -C "$IMAGE_ROOT/usr/local" bin/node ;;',
      '  *) exit 2 ;;',
      'esac',
      '',
    ].join('\n'),
  );
  await writeFile(
    path.join(fixture.bin, 'tar'),
    ['#!/bin/sh', '/usr/bin/tar "$@" || exit $?', 'if [ "$FAULT" = archive ] && [ "$1" = -cf ]; then exit 2; fi', ''].join('\n'),
    { mode: 0o700 },
  );
  const script = path.join(root, 'deploy/ansible/backup-extract-runtime.sh');
  const digest = `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`;
  for (const fault of ['none', 'unsupported', 'denied', 'archive', 'unmount', 'symlink-directory']) {
    const target = path.join(fixture.directory, fault);
    await mkdir(target);
    if (fault === 'symlink-directory') {
      const redirected = path.join(fixture.directory, 'outside-image');
      await rename(localBin, redirected);
      await symlink(redirected, localBin);
    }
    const trace = path.join(fixture.directory, `${fault}.log`);
    const result = spawnSync('bash', [script, digest, target], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fixture.bin}:${process.env.PATH}`,
        IMAGE_ROOT: imageRoot,
        TRACE: trace,
        FAULT: fault,
      },
    });
    const calls = (await readFile(trace, 'utf8')).trim().split('\n');
    const succeeded = fault === 'none' || fault === 'unsupported';
    assert.equal(result.status === 0, succeeded, `${fault}: ${result.stderr}`);
    assert.equal(calls.includes('run --rm'), fault === 'unsupported');
    assert.equal(calls.includes('image unmount'), !['unsupported', 'denied'].includes(fault));
    if (succeeded) {
      assert.equal(result.stdout.trim(), fault === 'none' ? 'mounted_tar' : 'container_tar');
      assert.equal(await readFile(path.join(target, 'app/package'), 'utf8'), 'fixture content');
      const file = await stat(path.join(target, 'app/package'));
      assert.equal(file.mode & 0o777, 0o600);
      assert.equal(file.uid, process.getuid());
      assert.equal(file.ino, (await stat(path.join(target, 'app/hardlink'))).ino);
      assert.equal(await readlink(path.join(target, 'app/symlink')), 'package');
      assert.equal((await stat(path.join(target, 'bin/node'))).mode & 0o777, 0o700);
    } else if (fault === 'symlink-directory') {
      assert.deepEqual(await readdir(target), []);
    }
  }
});

test('Restic probe initializes once, binds a recoverable repository identity, and runs check', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const config = path.join(fixture.home, '.config/codexia-backup');
  const revision = path.join(config, 'restic', '7');
  const localBin = path.join(fixture.home, '.local/bin');
  await Promise.all([revision, localBin].map(directory => mkdir(directory, { recursive: true, mode: 0o700 })));
  await writeFile(path.join(revision, 'repository'), 's3:https://s3.example.test/codexia/backups\n', { mode: 0o600 });
  await writeFile(path.join(revision, 'password'), `${'p'.repeat(32)}\n`, { mode: 0o600 });
  await writeFile(path.join(revision, 'retention.json'), '{"days":30,"generations":7}\n', { mode: 0o600 });
  await writeFile(path.join(revision, 'aws-credentials'), '[default]\naws_access_key_id = fixture\naws_secret_access_key = fixture\n', { mode: 0o600 });
  await writeFile(path.join(revision, 'aws-config'), '[default]\nregion = us-east-1\n', { mode: 0o600 });
  const marker = path.join(fixture.directory, 'remote-initialized');
  const calls = path.join(fixture.directory, 'restic-calls');
  await writeFile(path.join(localBin, 'restic'), `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> ${shellQuote(calls)}
[[ "\${2:-}" != check ]] || exit 0
[[ "\${2:-}" != forget ]] || exit 0
shift
case "$1 $2" in
  'cat config')
    [[ -f ${shellQuote(marker)} ]] || exit 1
    printf '{"id":"%064d"}\\n' 0;;
  'init --repository-version') touch ${shellQuote(marker)};;
  *) exit 2;;
esac
`, { mode: 0o700 });
  const invoke = () => {
    const command = `exec 9>${shellQuote(fixture.lockFile)}; flock --exclusive --nonblock 9; exec ${shellQuote(backupProgram)} restic-probe-locked 7 --approved --lock-file ${shellQuote(fixture.lockFile)} --lock-fd 9 9>&9`;
    return spawnSync('bash', ['-c', command], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fixture.home,
        CODEXIA_PUSH_STATE_DIR: fixture.stateDir,
        PATH: `${localBin}:${fixture.bin}:${process.env.PATH}`,
      },
    });
  };
  const first = invoke();
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { repositoryId: '0'.repeat(64), checked: true });
  assert.equal(await readFile(path.join(revision, 'repository-id'), 'utf8'), `${'0'.repeat(64)}\n`);
  const second = invoke();
  assert.equal(second.status, 0, second.stderr);
  const trace = await readFile(calls, 'utf8');
  assert.equal(trace.split('\n').filter(line => line.includes('init --repository-version')).length, 1);
  assert.equal(trace.split('\n').filter(line => line.endsWith('check')).length, 2);
  assert.equal(
    trace.split('\n').filter(line => line.includes('forget --tag codexia --keep-within 30d --keep-last 7 --dry-run')).length,
    2,
  );
});

test('Restic run recovery verifies a real snapshot payload and applies the approved retention', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const config = path.join(fixture.home, '.config/codexia-backup');
  const revision = path.join(config, 'restic', '7');
  const localBin = path.join(fixture.home, '.local/bin');
  const repositoryId = 'b'.repeat(64);
  const snapshotId = 'a'.repeat(64);
  const fingerprint = 'c'.repeat(64);
  const runId = '00000000-0000-4000-8000-000000000003';
  const calls = path.join(fixture.directory, 'restic-recovery-calls');
  await Promise.all([revision, localBin].map(directory => mkdir(directory, { recursive: true, mode: 0o700 })));
  await Promise.all([
    writeFile(path.join(revision, 'repository'), 'rclone:codexia:fixture\n', { mode: 0o600 }),
    writeFile(path.join(revision, 'password'), `${'p'.repeat(43)}\n`, { mode: 0o600 }),
    writeFile(path.join(revision, 'retention.json'), '{"days":30,"generations":7}\n', { mode: 0o600 }),
    writeFile(path.join(revision, 'repository-id'), `${repositoryId}\n`, { mode: 0o600 }),
    writeFile(path.join(revision, 'rclone.conf'), '[codexia]\ntype = sftp\n', { mode: 0o600 }),
    writeFile(path.join(revision, 'sftp-private-key'), 'fixture private key\n', { mode: 0o600 }),
    writeFile(path.join(revision, 'known_hosts'), 'fixture known host\n', { mode: 0o600 }),
    writeFile(path.join(localBin, 'rclone'), '#!/bin/sh\nexit 0\n', { mode: 0o700 }),
  ]);
  await writeFile(
    path.join(localBin, 'restic'),
    `#!/usr/bin/env bash
set -eu
[[ "$1" == --no-cache ]]
shift
printf '%s\\n' "$*" >> ${shellQuote(calls)}
case "$1:\${2:-}" in
  cat:config) printf '{"id":"${repositoryId}"}\\n' ;;
  snapshots:--json) printf '[{"id":"${snapshotId}"}]\\n' ;;
  cat:snapshot) printf '{"paths":["/database.dump"],"tags":["codexia","codexia-run-${runId}","database-fingerprint-${fingerprint}"]}\\n' ;;
  dump:*) printf 'fixture database dump\\n' ;;
  forget:*) ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  const result = spawnSync('bash', [backupProgram, 'restic-verify-run', '7', runId], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: fixture.home,
      CODEXIA_PUSH_STATE_DIR: fixture.stateDir,
      PATH: `${localBin}:${fixture.bin}:${process.env.PATH}`,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    repositoryId,
    snapshotId,
    databaseFingerprint: fingerprint,
    dumpSha256: createHash('sha256').update('fixture database dump\n').digest('hex'),
    found: true,
  });
  assert.match(await readFile(calls, 'utf8'), /forget --tag codexia --keep-within 30d --keep-last 7 --prune/u);
});

test('a stopped enabled backup executor resumes before and after the release symlink switch', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const playbook = await readFile(path.join(root, 'deploy/ansible/backup-release.yml'), 'utf8');
  // This workflow also runs from a checkout without installed workspace packages.
  const shell = /^ {2}ansible\.builtin\.shell: \|\n((?: {4}[^\n]*\n|\n)+)/mu.exec(playbook)?.[1];
  assert.ok(shell, 'The backup release task must provide its Bash program');
  const extractor = await readFile(path.join(root, 'deploy/ansible/backup-extract-runtime.sh'), 'utf8');
  const installer = shell
    .replace(/^ {4}/gmu, '')
    .replaceAll('{% raw %}', '')
    .replaceAll('{% endraw %}', '')
    .replace("{{ lookup('ansible.builtin.file', playbook_dir + '/backup-extract-runtime.sh') }}", () => extractor);
  const digest = 'a'.repeat(64);
  const identity = { format: 'codexia-backend-identity/v1', profile: 'full', sourceSha: 'b'.repeat(40) };
  const record = JSON.stringify({ image: `ghcr.io/yohn-jp/codexia-backend@sha256:${digest}`, identity });
  await writeFile(path.join(fixture.stateDir, 'deployed-release.json'), record, { mode: 0o600 });
  const runtime = path.join(fixture.home, '.local/share/codexia-backup');
  const release = path.join(runtime, 'releases', digest);
  const previous = path.join(runtime, 'releases', 'c'.repeat(64));
  const current = path.join(runtime, 'current');
  const app = path.join(release, 'app');
  const localBin = path.join(fixture.home, '.local/bin');
  const dist = path.join(app, 'node_modules/@codexia/api/dist');
  await Promise.all([previous, dist, localBin, path.join(release, 'bin')].map(directory => mkdir(directory, { recursive: true })));
  // The installer archives this tree; a regular file survives link-restricting tar, as the image's node does.
  await writeFile(path.join(release, 'bin/node'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  await writeFile(path.join(app, 'update-identity.json'), JSON.stringify(identity));
  for (const file of ['backup-console-control.js', 'backup-console-executor.js']) await writeFile(path.join(dist, file), 'export {};\n');
  await writeFile(path.join(localBin, 'codexia-backup-control'), '#!/bin/sh\n[ "$1" = recover ]\n', { mode: 0o700 });
  await writeFile(
    path.join(fixture.bin, 'podman'),
    [
      '#!/bin/sh',
      'case "$*" in',
      '  "image inspect"*) printf "sha256:%s\\n" "$FIXTURE_DIGEST";;',
      '  unshare*) shift; exec "$@";;',
      '  "image mount"*) echo "mount: operation not supported" >&2; exit 125;;',
      '  "inspect --type container"*) printf "true healthy sha256:%s\\n" "$FIXTURE_DIGEST";;',
      '  "secret inspect"*) printf "%064d\\n" 1;;',
      '  run*) tar -cf - -C "$FIXTURE_PACKAGE" app bin; exit "$FIXTURE_EXTRACT_RC";;',
      '  *) exit 2;;',
      'esac',
      '',
    ].join('\n'),
  );
  await writeFile(path.join(fixture.bin, 'psql'), '#!/bin/sh\nprintf "%s\\n" "$FIXTURE_JOURNAL_READY"\n', { mode: 0o700 });
  await writeFile(
    path.join(fixture.bin, 'systemctl'),
    [
      '#!/bin/sh',
      'shift',
      'case "$1:$*" in',
      '  show:*UnitFileState*) printf "%s\\n" "$FIXTURE_WORKER_ENABLED";;',
      '  show:*ActiveState*) cat "$FIXTURE_WORKER_STATE";;',
      '  is-enabled:*) printf "%s\\n" "$FIXTURE_WORKER_ENABLED";;',
      '  stop:*) echo inactive > "$FIXTURE_WORKER_STATE";;',
      '  start:*)',
      '    test "$(readlink "$FIXTURE_CURRENT")" != "$FIXTURE_FAIL_RELEASE" || exit 1',
      '    echo active > "$FIXTURE_WORKER_STATE";;',
      '  is-active:*) grep -qx active "$FIXTURE_WORKER_STATE";;',
      '  *) exit 2;;',
      'esac',
      '',
    ].join('\n'),
  );
  const workerState = path.join(fixture.directory, 'worker-state');
  const cases = [
    { selected: previous, active: 'active', enabled: 'enabled', journalReady: 't', expected: 'active', success: true },
    { selected: previous, active: 'inactive', enabled: 'enabled', journalReady: 't', expected: 'active', success: true },
    { selected: release, active: 'inactive', enabled: 'enabled', journalReady: 't', expected: 'active', success: true },
    { selected: release, active: 'failed', enabled: 'enabled', journalReady: 't', expected: 'active', success: true },
    { selected: release, active: 'inactive', enabled: 'disabled', journalReady: 't', expected: 'inactive', success: true },
    { selected: release, active: 'inactive', enabled: 'masked', journalReady: 't', expected: 'inactive', success: true },
    { selected: release, active: 'inactive', enabled: 'enabled', journalReady: 'f', expected: 'inactive', success: false },
    {
      selected: previous,
      active: 'inactive',
      enabled: 'enabled',
      journalReady: 't',
      expected: 'active',
      success: false,
      failRelease: release,
    },
  ];
  const timings = path.join(fixture.stateDir, 'backup-release.timings');
  for (const { selected, active, enabled, journalReady, expected, success, failRelease = '' } of cases) {
    await rm(timings, { force: true });
    await rm(current, { force: true });
    await symlink(selected, current);
    await writeFile(workerState, `${active}\n`);
    const result = spawnSync('bash', ['-c', installer], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fixture.home,
        PATH: `${fixture.bin}:${process.env.PATH}`,
        BACKUP_IMAGE: JSON.parse(record).image,
        BACKUP_RECORD_SHA: createHash('sha256').update(record).digest('hex'),
        BACKUP_PROFILE: 'true',
        BACKUP_RESUME_ENABLED: 'true',
        FIXTURE_DIGEST: digest,
        FIXTURE_WORKER_ENABLED: enabled,
        FIXTURE_WORKER_STATE: workerState,
        FIXTURE_JOURNAL_READY: journalReady,
        FIXTURE_CURRENT: current,
        FIXTURE_FAIL_RELEASE: failRelease,
      },
    });
    assert.equal(result.status === 0, success, `${enabled}/${active}/${journalReady}: ${result.stderr}`);
    assert.equal((await readFile(workerState, 'utf8')).trim(), expected, `${enabled}/${active}/${journalReady}`);
    assert.equal(await readlink(current), failRelease ? previous : release);
    if (active === 'active' || failRelease) {
      const lines = (await readFile(timings, 'utf8')).trim().split('\n');
      assert.ok(lines.every(line => /^[a-z_]+ [0-9]+\.[0-9]{3}$/u.test(line)));
      const phases = lines.map(line => line.split(' ')[0]);
      assert.ok(phases.includes('validate_release'));
      assert.ok(phases.includes('recover_worker'));
      assert.ok(phases.includes('start_worker'));
      assert.ok(phases.includes('stop_worker'));
      if (failRelease) assert.equal(phases.filter(phase => phase === 'start_worker').length, 2);
    }
  }
  const packaged = path.join(fixture.directory, 'packaged-release');
  await rename(release, packaged);
  await rm(current);
  await symlink(previous, current);
  for (const extractionCode of [125, 0]) {
    await rm(timings, { force: true });
    const result = spawnSync('bash', ['-c', installer], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fixture.home,
        PATH: `${fixture.bin}:${process.env.PATH}`,
        BACKUP_IMAGE: JSON.parse(record).image,
        BACKUP_RECORD_SHA: createHash('sha256').update(record).digest('hex'),
        BACKUP_PROFILE: 'true',
        BACKUP_RESUME_ENABLED: 'false',
        FIXTURE_DIGEST: digest,
        FIXTURE_WORKER_STATE: workerState,
        FIXTURE_JOURNAL_READY: 't',
        FIXTURE_CURRENT: current,
        FIXTURE_PACKAGE: packaged,
        FIXTURE_EXTRACT_RC: String(extractionCode),
      },
    });
    assert.equal(result.status, extractionCode, result.stderr);
    assert.match(await readFile(timings, 'utf8'), /^extract_release [0-9]+\.[0-9]{3}$/mu);
    assert.equal(await readlink(current), extractionCode ? previous : release);
    if (extractionCode) assert.ok(!(await readdir(path.dirname(release))).includes(digest));
  }
});

test('restored target fingerprints are read-only and require quiescence under the inherited lock', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  await writeFile(
    path.join(fixture.bin, 'podman'),
    `${[
      '#!/bin/sh',
      'case "$*" in',
      '  "container exists codexia-api") exit 1;;',
      '  "secret inspect"*) printf "%064d\\n" 1;;',
      '  *) exit 2;;',
      'esac',
    ].join('\n')}\n`,
  );
  await writeFile(path.join(fixture.bin, 'psql'), '#!/bin/sh\ncat >/dev/null; printf "restored database\\n"\n', { mode: 0o700 });
  const command = [backupProgram, 'fingerprint-restored-target', '--lock-file', fixture.lockFile, '--lock-fd', '9']
    .map(shellQuote)
    .join(' ');
  const lock = `exec 9>${shellQuote(fixture.lockFile)}; flock -nx 9 && `;
  const invoke = (line, { apiState = 'inactive', gateState = 'closed' } = {}) =>
    spawnSync('bash', ['-c', line], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CODEXIA_PUSH_STATE_DIR: fixture.stateDir,
        PATH: `${fixture.bin}:${process.env.PATH}`,
        CODEXIA_TEST_API_STATE: apiState,
        CODEXIA_TEST_GATE_STATE: gateState,
      },
    });
  assert.match(invoke(command).stderr, /lock descriptor was not inherited/u);
  assert.match(invoke(lock + command, { apiState: 'active' }).stderr, /API service to be inactive/u);
  assert.match(invoke(lock + command, { gateState: 'open' }).stderr, /product publication gate to be closed/u);
  const verified = invoke(lock + command);
  assert.equal(verified.status, 0, verified.stderr);
  const sha = content => createHash('sha256').update(`${content}\n`).digest('hex');
  assert.deepEqual(JSON.parse(verified.stdout), {
    databaseFingerprint: sha('restored database'),
  });
  assert.deepEqual(await readdir(fixture.backupDestination), []);
});

test('update backup uses the pinned Restic revision and inherited deployment lock', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const config = path.join(fixture.home, '.config', 'codexia-backup');
  const localBin = path.join(fixture.home, '.local/bin');
  const release = path.join(fixture.home, '.local/share/codexia-backup/current');
  const entrypoint = path.join(release, 'app/node_modules/@codexia/api/dist/backup-console-control.js');
  const settings = path.join(config, 'executor.env');
  const runId = '1485f702-eb68-4854-979d-fad9fd12d90d';
  const digest = 'a'.repeat(64);
  const repositoryId = 'd'.repeat(64);
  const snapshotId = 'e'.repeat(64);
  const fingerprint = 'f'.repeat(64);
  await mkdir(config, { recursive: true, mode: 0o700 });
  await mkdir(localBin, { recursive: true });
  await symlink(backupRunner, path.join(localBin, 'codexia-backup-runner'));
  await symlink(backupControl, path.join(localBin, 'codexia-backup-control'));
  const nodeBin = path.join(fixture.home, '.local/share/codexia-backup/current/bin');
  await mkdir(nodeBin, { recursive: true });
  await symlink(process.execPath, path.join(nodeBin, 'node'));
  await mkdir(path.dirname(entrypoint), { recursive: true });
  const receiptJson = JSON.stringify({ revision: 7, repositoryId, snapshotId, databaseFingerprint: fingerprint, dumpSha256: digest });
  await writeFile(
    entrypoint,
    "if (['deploy-active-revision', 'deploy-revision'].includes(process.argv[2])) process.stdout.write('7\\n'); " +
      "else if (process.argv[2] === 'deploy-restic-receipt') process.stdout.write(" + JSON.stringify(receiptJson + '\n') +
      "); else if (process.argv[2] !== 'deploy-restic-finish') process.exit(2);\n",
  );
  await writeFile(
    settings,
    ['CODEXIA_BACKUP_DESTINATION=/untrusted', 'CODEXIA_BACKUP_AGE_RECIPIENT=age1private'].join('\n') + '\n',
    { mode: 0o600 },
  );
  await writeFile(
    path.join(localBin, 'codexia-backup'),
    [
      '#!/bin/bash',
      'set -eu',
      'case "$1" in',
      '  restic-check-locked)',
      '    [[ "$2 $3 $4 $5 $6 $7" == ' + shellQuote('7 --approved --lock-file ' + fixture.lockFile + ' --lock-fd 9') + ' ]]',
      '    test -e /proc/self/fd/9 || exit 1',
      '    flock --exclusive --nonblock 9',
      "    echo '{\"repositoryId\":\"" + repositoryId + "\",\"checked\":true}'",
      '    ;;',
      '  restic-backup-locked)',
      '    [[ "$2 $4 $5 $6 $7 $8" == ' + shellQuote('7 --approved --lock-file ' + fixture.lockFile + ' --lock-fd 9') + ' ]]',
      '    [[ "$3" == ' + runId + ' ]]',
      '    test -e /proc/self/fd/9 || exit 1',
      '    flock --exclusive --nonblock 9',
      "    echo '{\"repositoryId\":\"" + repositoryId + "\",\"snapshotId\":\"" + snapshotId +
        "\",\"databaseFingerprint\":\"" + fingerprint + "\",\"dumpSha256\":\"" + digest + "\"}'",
      '    ;;',
      '  *) exit 2;;',
      'esac',
    ].join('\n') + '\n',
    { mode: 0o700 },
  );
  const env = {
    ...process.env,
    HOME: fixture.home,
    PATH: fixture.bin + ':' + process.env.PATH,
    CODEXIA_BACKUP_DESTINATION: '/untrusted',
    CODEXIA_BACKUP_AGE_RECIPIENT: 'age1untrusted',
  };
  const invoke = command => spawnSync('bash', ['-c', command], { encoding: 'utf8', env });
  const launcher = shellQuote(backupControl);
  assert.notEqual(invoke(launcher + ' deploy-check').status, 0);
  assert.notEqual(invoke(launcher + ' deploy-backup ' + runId).status, 0);
  const preflight = invoke('exec 9>' + shellQuote(fixture.lockFile) + '; flock -nx 9 && ' + launcher + ' deploy-check');
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.deepEqual(JSON.parse(preflight.stdout), { repositoryId, checked: true });
  const locked = invoke(shellQuote(path.join(localBin, 'codexia-backup-runner')) + ' deploy-backup ' + runId);
  assert.equal(locked.status, 0, locked.stderr);
  assert.deepEqual(JSON.parse(locked.stdout), {
    repositoryId,
    snapshotId,
    databaseFingerprint: fingerprint,
    dumpSha256: digest,
    revision: 7,
  });
  await chmod(settings, 0o644);
  assert.notEqual(invoke('exec 9>' + shellQuote(fixture.lockFile) + '; flock -nx 9 && ' + launcher + ' deploy-check').status, 0);
});
test('the protected run shares the deploy lock and recovers the API and its publication gate after SIGKILL', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const run = '1485f702-eb68-4854-979d-fad9fd12d90d';
  const publishedRun = '1485f702-eb68-4854-979d-fad9fd12d90e';
  const transferRun = '1485f702-eb68-4854-979d-fad9fd12d90f';
  const source = 'a'.repeat(40);
  const digest = `sha256:${'b'.repeat(64)}`;
  const manifest = 'c'.repeat(64);
  const trace = path.join(fixture.directory, 'trace');
  const localBin = path.join(fixture.home, '.local/bin');
  const launcher = path.join(fixture.bin, 'run-backup-fixture');
  await mkdir(localBin, { recursive: true });
  await writeFile(
    path.join(fixture.stateDir, 'deployed-release.json'),
    JSON.stringify({
      image: `ghcr.io/isolated-org/codexia-backend@${digest}`,
      identity: { format: 'codexia-backend-identity/v1', profile: 'full', sourceSha: source },
    }),
    { mode: 0o600 },
  );
  await Promise.all(['trace', 'api'].map(name => writeFile(path.join(fixture.directory, name), '')));
  const gate = path.join(fixture.directory, 'gate');
  await writeFile(gate, 'open');
  const scripts = {
    [launcher]: [
      'if [[ "$1" == lock ]]; then exec 8>>"$CODEXIA_PUSH_STATE_DIR/host.lock"; /usr/bin/flock -n 8 || exit; fi',
      'shift',
      'export RUNNER_PID=$$',
      'exec /bin/bash "$@"',
    ],
    [path.join(fixture.bin, 'systemctl')]: [
      'for unit; do :; done',
      'case "$*" in "is-active --quiet codexia-cloudflared.service") exit 0;; esac',
      '[[ "$1" == --user && "$unit" == codexia-api.service ]] || exit 4',
      'state="$FIXTURE/api"',
      'case "$2" in is-active) [[ -f "$state" ]] || exit 3;; start) touch "$state";; stop) [[ $(cat "$FIXTURE/gate") == closed ]] && rm -f "$state";; reset-failed) :;; *) exit 4;; esac',
    ],
    [path.join(fixture.bin, 'sudo')]: [
      '[[ "$1" == -n && "$2" == /usr/local/sbin/codexia-api-gate ]] || exit 4',
      'case "$3" in status) cat "$FIXTURE/gate";; close) printf closed > "$FIXTURE/gate";; open) [[ -f "$FIXTURE/api" ]] && printf open > "$FIXTURE/gate";; *) exit 4;; esac',
    ],
    [path.join(fixture.bin, 'podman')]: [
      'case "$*" in',
      `*update-identity.json) echo '{"format":"codexia-backend-identity/v1","profile":"full","sourceSha":"${source}"}';;`,
      `*{{.Id}}*|*{{.Image}}*) echo ${digest};;`,
      '*Health.Status*) [[ -f "$FIXTURE/api" ]] && echo healthy;;',
      '*) exit 4;; esac',
    ],
    [path.join(localBin, 'codexia-backup')]: [
      'case "$1" in',
      '  restic-backup-locked)',
      '    [[ "$2" == 7 && "$4 $5 $6 $7 $8" == "--approved --lock-file $CODEXIA_PUSH_STATE_DIR/host.lock --lock-fd 9" ]] || exit 2',
      '    test -e /proc/self/fd/9 || exit 1',
      '    [[ ! -e "$FIXTURE/api" && $(cat "$FIXTURE/gate") == closed ]] || exit 2',
      '    echo backup >> "$FIXTURE/trace"',
      '    if [[ "$KILL_RUNNER" == 1 ]]; then kill -KILL "$RUNNER_PID"; exit 137; fi',
      '    touch "$FIXTURE/snapshot-$3"',
      '    if [[ "$KILL_PUBLISHED" == 1 ]]; then kill -KILL "$RUNNER_PID"; exit 137; fi',
      `    printf '{"repositoryId":"%s","snapshotId":"%s","databaseFingerprint":"%s","dumpSha256":"%s"}\\n' ${'d'.repeat(64)} ${'e'.repeat(64)} ${manifest} ${'f'.repeat(64)}`,
      '    ;;',
      '  restic-verify-run)',
      `    if [[ -f "$FIXTURE/snapshot-$3" ]]; then printf '{"repositoryId":"%s","snapshotId":"%s","databaseFingerprint":"%s","dumpSha256":"%s"}\\n' ${'d'.repeat(64)} ${'e'.repeat(64)} ${manifest} ${'f'.repeat(64)}; else printf '{"repositoryId":"%s","found":false}\\n' ${'d'.repeat(64)}; fi`,
      '    ;;',
      '  *) exit 2;;',
      'esac',
    ],
    [path.join(localBin, 'codexia-backup-control')]: [
      'echo "$*" >> "$FIXTURE/trace"',
      'if [[ "$1" == manual-start ]]; then echo 7; fi',
      'if [[ "$1" == manual-restic-finish ]]; then',
      '  [[ -f "$FIXTURE/api" && $(cat "$FIXTURE/gate") == open ]] || exit 2',
      '  if [[ "$KILL_UPLOAD" == 1 ]]; then kill -KILL "$RUNNER_PID"; fi',
      'fi',
    ],
  };
  for (const [file, lines] of Object.entries(scripts)) {
    await writeFile(file, `#!/bin/bash\n${lines.join('\n')}\n`);
    await chmod(file, 0o700);
  }
  const env = {
    HOME: fixture.home,
    CODEXIA_PUSH_STATE_DIR: fixture.stateDir,
    FIXTURE: fixture.directory,
    PATH: `${fixture.bin}:/usr/bin:/bin`,
  };
  const invoke = (mode, ...args) =>
    spawnSync('/bin/bash', [launcher, mode, backupRunner, ...args], {
      encoding: 'utf8',
      env: {
        ...env,
        KILL_RUNNER: mode === 'before-publication' ? '1' : '0',
        KILL_PUBLISHED: mode === 'after-publication' ? '1' : '0',
        KILL_UPLOAD: mode === 'during-upload' ? '1' : '0',
      },
      timeout: 10_000,
    });
  const busyRecovery = invoke('lock', 'recover');
  assert.equal(busyRecovery.status, 75, 'an unpublished intent does not prove the host runner is idle');
  const idleRecovery = invoke('recover', 'recover');
  assert.equal(idleRecovery.status, 0, idleRecovery.stderr);
  const contention = invoke('lock', run);
  assert.equal(contention.status, 75, contention.stderr);
  assert.equal(await readFile(trace, 'utf8'), '');

  const killed = invoke('before-publication', run);
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  assert.deepEqual((await readFile(trace, 'utf8')).trim().split('\n'), [`manual-start ${run} ${source} ${digest}`, 'backup']);
  const intent = path.join(fixture.stateDir, 'backup-transaction');
  const expectedIntent = await readFile(intent, 'utf8');
  await writeFile(intent, expectedIntent.replace('isolated-org', 'yohn-jp'));
  const foreign = invoke('recover', 'recover');
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /committed deployment/u);
  await writeFile(intent, expectedIntent);
  const recovered = invoke('recover', 'recover');
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.match(await readFile(trace, 'utf8'), new RegExp(`manual-interrupted ${run}`));
  assert.equal(await readFile(gate, 'utf8'), 'open');
  await readFile(path.join(fixture.directory, 'api'));

  const publicationKilled = invoke('after-publication', publishedRun);
  assert.equal(publicationKilled.signal, 'SIGKILL', publicationKilled.stderr);
  const publicationRecovered = invoke('recover', 'recover');
  assert.equal(publicationRecovered.status, 0, publicationRecovered.stderr);
  assert.match(await readFile(trace, 'utf8'), new RegExp(`manual-restic-finish ${publishedRun} 7`));

  const transferKilled = invoke('during-upload', transferRun);
  assert.equal(transferKilled.signal, 'SIGKILL', transferKilled.stderr);
  const completed = invoke('recover', 'recover');
  assert.equal(completed.status, 0, completed.stderr);
  const transfers = (await readFile(trace, 'utf8')).split('\n').filter(line => line.startsWith(`manual-restic-finish ${transferRun}`));
  assert.equal(transfers.length, 2, 'recovery must retry the same run after local publication');
  assert.equal(transfers[0], transfers[1], 'the run UUID, artifact path and manifest digest remain fixed');
});

async function installFingerprintBackupCommands(fixture, { database }) {
  const dbCalls = path.join(fixture.directory, 'database-fingerprint-calls');
  await writeFile(
    path.join(fixture.bin, 'podman'),
    String.raw`#!/usr/bin/env bash
set -u
next_count() {
  local file="$1" count=0
  if [[ -f "$file" ]]; then read -r count < "$file"; fi
  count=$((count + 1))
  printf '%s\n' "$count" > "$file"
  printf '%s' "$count"
}
case "$1" in
  container) exit 1;;
  secret)
    [[ "$2" == inspect ]] || exit 2
    printf '%064d\n' 1
    ;;
  exec) printf 'database dump';;
  *) exit 1;;
esac
`,
  );
  await writeFile(
    path.join(fixture.bin, 'psql'),
    String.raw`#!/usr/bin/env bash
set -u
[[ "$(printenv PGPASSWORD)" =~ ^[0-9a-fA-F]{64}$ ]] || exit 98
[[ "$*" == *codexia-backup-postgres/socket* ]] || exit 99
cat >/dev/null
file=${shellQuote(dbCalls)}
count=0
if [[ -f "$file" ]]; then read -r count < "$file"; fi
count=$((count + 1))
printf '%s\n' "$count" > "$file"
case ${shellQuote(database)} in
  empty) :;;
  nonempty) printf 'database';;
  mismatch) if (( count == 1 )); then printf 'database'; else printf 'changed database'; fi;;
  fail-second) if (( count == 2 )); then exit 125; fi;;
  *) exit 2;;
esac
`,
  );
  await writeFile(
    path.join(fixture.bin, 'age'),
    `#!/usr/bin/env bash
set -euo pipefail
output=
while (($#)); do
  if [[ "$1" == -o ]]; then output="$2"; shift 2; else shift; fi
done
[[ -n "$output" ]]
cat > "$output"
`,
  );
  await chmod(path.join(fixture.bin, 'podman'), 0o700);
  await chmod(path.join(fixture.bin, 'psql'), 0o700);
  await chmod(path.join(fixture.bin, 'age'), 0o700);
}

function invokeValidation(fixture, operation, artifactPath) {
  return spawnSync('bash', [backupProgram, operation, artifactPath], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: fixture.home,
      XDG_STATE_HOME: path.join(fixture.home, '.local/state'),
      PATH: `${fixture.bin}:${process.env.PATH}`,
    },
  });
}

test('S3 transfer checks canonical checksums, direct HTTPS, and exact-version retention', () => {
  const result = spawnSync(
    'python3',
    ['-B', '-m', 'unittest', 'deploy.backup.test_s3_admission', 'deploy.backup.test_s3_retention', '-v'],
    {
      cwd: root,
      encoding: 'utf8',
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});

test('encrypted backup verification accepts read-only artifacts without weakening destination writes', async () => {
  const fixture = await createFixture();
  const archive = path.join(fixture.backupDestination, 'read-only-archive');
  await mkdir(archive);
  try {
    const items = [
      ['database.dump.age', 'ciphertext-database'],
      ['manifest.age', 'ciphertext-manifest'],
    ];
    for (const [name, contents] of items) await writeFile(path.join(archive, name), contents);
    await writeFile(
      path.join(archive, 'SHA256SUMS'),
      items.map(([name, contents]) => `${createHash('sha256').update(contents).digest('hex')}  ${name}\n`).join(''),
    );
    await chmod(archive, 0o500);
    const verified = invokeValidation(fixture, 'validate-artifact', archive);
    assert.equal(verified.status, 0, verified.stderr);
    assert.match(verified.stdout, /^[a-f0-9]{64}\n$/u);
    const independent = () =>
      spawnSync('bash', [backupProgram, 'validate-independent-artifact', fixture.backupDestination, archive], {
        encoding: 'utf8',
        env: { PATH: `${fixture.bin}:/usr/bin:/bin`, LANG: 'C.UTF-8' },
      });
    const onRemoteMount = independent();
    assert.equal(onRemoteMount.status, 0, onRemoteMount.stderr);
    assert.equal(onRemoteMount.stdout, verified.stdout);
    await writeFile(
      path.join(fixture.bin, 'findmnt'),
      '#!/bin/sh\nfor format do :; done\ncase "$format" in ID) printf 123;; FSTYPE) printf ext4;; *) exit 2;; esac\n',
    );
    assert.notEqual(independent().status, 0, 'a local filesystem cannot satisfy secondary preservation');
    if (process.getuid?.() !== 0) {
      const unwritable = invokeValidation(fixture, 'validate-destination', archive);
      assert.notEqual(unwritable.status, 0, 'Creating a backup still requires a writable destination');
      assert.match(unwritable.stderr, /not writable/u);
    }
  } finally {
    await chmod(archive, 0o700);
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('push backup requires a quiesced API, a closed publication gate, and the active management connector', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const quiesced = invokeBackup(fixture);
  assert.notEqual(quiesced.status, 0);
  for (const [settings, reason] of [
    [{ apiState: 'active' }, /API service to be inactive/u],
    [{ gateState: 'open' }, /product publication gate to be closed/u],
    [{ connectorState: 'inactive' }, /Management Tunnel connector must remain active/u],
  ]) {
    const blocked = invokeBackup(fixture, settings);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, reason);
  }
});

test('backup publication writes only the database ciphertext set with a v4 manifest', async () => {
  for (const databaseMode of ['empty', 'nonempty']) {
    const fixture = await createFixture();
    try {
      await installFingerprintBackupCommands(fixture, { database: databaseMode });
      const result = invokeBackup(fixture);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Encrypted backup committed:/u);
      const artifacts = await readdir(fixture.backupDestination);
      assert.equal(artifacts.length, 1);
      assert.match(artifacts[0], /^codexia-/u);
      assert.deepEqual((await readdir(path.join(fixture.backupDestination, artifacts[0]))).sort(), [
        'SHA256SUMS',
        'database.dump.age',
        'manifest.age',
      ]);
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  }
});

test('backup publication rejects a database fingerprint mismatch', async () => {
  const fixture = await createFixture();
  try {
    await installFingerprintBackupCommands(fixture, { database: 'mismatch' });
    const result = invokeBackup(fixture);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Database changed during backup/u);
    assert.doesNotMatch(result.stdout, /Encrypted backup committed:/u);
    assert.deepEqual(await readdir(fixture.backupDestination), []);
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('backup publication rejects an exit-125 fingerprint reread with no output', async () => {
  const fixture = await createFixture();
  try {
    await installFingerprintBackupCommands(fixture, { database: 'fail-second' });
    const result = invokeBackup(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /database fingerprint/u);
    assert.doesNotMatch(result.stdout, /Encrypted backup committed:|Published checksum manifest sha256:/u);
    assert.deepEqual(await readdir(fixture.backupDestination), []);
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('backup rejects calls without explicit host-lock approval', async () => {
  const fixture = await createFixture();
  try {
    const rejected = invokeBackup(fixture, { approved: false });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /explicit approval/u);
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('push backup rejects a locked file other than the canonical host lock', async () => {
  const fixture = await createFixture();
  const alternateLock = path.join(fixture.directory, 'alternate.lock');
  try {
    await writeFile(alternateLock, '');
    const rejected = invokeBackup(fixture, { lockFile: alternateLock });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /canonical host lock/u);
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('[TEST-OPS-003-001] restore drill verifies fingerprints before success evidence or candidate-ledger proof', async () => {
  const fixture = await createFixture();
  try {
    const archive = fixture.backupDestination;
    const identity = path.join(fixture.directory, 'identity');
    const commands = path.join(fixture.directory, 'commands.jsonl');
    const scratch = path.join(fixture.directory, 'resources.json');
    const runtimeSettings = path.join(fixture.directory, 'runtime.env');
    const introspectionSecret = path.join(fixture.directory, 'introspection-secret');
    const authSecret = path.join(fixture.directory, 'auth-secret');
    const digest = contents => createHash('sha256').update(contents).digest('hex');
    const originalContents = [
      ['database.dump.age', 'database dump'],
      ['manifest.age', ['codexia-backup/v3', digest('restored database')].join('\n')],
    ];
    await writeFile(identity, 'fixture recovery identity', { mode: 0o600 });
    await writeFile(path.join(fixture.bin, 'age'), '#!/bin/sh\nexec cat -- "$4"\n');
    await writeFile(
      path.join(fixture.bin, 'podman'),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const [verb, action, subject] = args;
const statePath = process.env.DRILL_FIXTURE_RESOURCES;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
state.images ||= {};
fs.appendFileSync(process.env.DRILL_FIXTURE_COMMANDS, JSON.stringify(args) + '\\n');
const envFile = args.find(value => value.startsWith('--env-file='))?.slice('--env-file='.length) ?? (args.includes('--env-file') ? args[args.indexOf('--env-file') + 1] : undefined);
if (envFile) fs.appendFileSync(process.env.DRILL_FIXTURE_COMMANDS + '.env', fs.readFileSync(envFile, 'utf8'));
const input = args.includes('-i') ? fs.readFileSync(0, 'utf8') : '';
if (args.some(value => value.startsWith('auth_password=')) && !input.startsWith('DO $$ BEGIN\\n')) process.exit(2);
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const id = value => value.split('=')[1];
if (verb === 'secret' && action === 'inspect') { process.stdout.write('0'.repeat(63) + '1'); process.exit(0); }
if (['container', 'volume'].includes(verb) && action === 'exists') process.exit(subject in state.resources ? 0 : 1);
if (verb === 'volume' && action === 'create') state.resources[args.at(-1)] = id(args[3]);
else if (verb === 'volume' && action === 'inspect' || verb === 'inspect') {
  process.stdout.write(args.includes('{{.HostConfig.NetworkMode}}') ? (state.images[args.at(-1)] ? 'container:' + 'd'.repeat(64) : 'none') : args.includes('{{.Id}}') ? 'd'.repeat(64) : args.includes('{{.State.Running}}') ? (process.env.DRILL_FIXTURE_API_EXITED ? 'false' : 'true') : args.includes('{{.Config.Image}}') ? state.images[args.at(-1)] : state.resources[args.at(-1)]);
} else if (verb === 'run' && action === '-d') {
  const name = args[args.indexOf('--name') + 1];
  state.resources[name] = id(args[args.indexOf('--label') + 1]);
  if (args.at(-1).startsWith('ghcr.io/')) state.images[name] = args.at(-1);
}
else if (verb === 'run' && args.includes('--name')) state.resources[args[args.indexOf('--name') + 1]] = id(args[args.indexOf('--label') + 1]);
else if (verb === 'run' && (args.at(-1).includes('verifyPostgresSchema') || args.at(-1).includes('assertPostgresSchemaConverged'))) process.stdout.write(process.env.DRILL_FIXTURE_LEDGER + '\\n');
else if (verb === 'run' && args.at(-1).includes('reconcilePostgresPrivileges')) {
  if (process.env.DRILL_FIXTURE_FAIL_PRIVILEGES) process.exit(125);
}
else if (verb === 'exec' && args.some(value => value.includes('/health/ready'))) {
  if (process.env.DRILL_FIXTURE_FAIL_API_READINESS) process.exit(125);
}
else if (verb === 'exec' && args.includes('psql') && input.includes("SET TIME ZONE 'UTC'")) {
  // A failed logical fingerprint must not break the independent SELECT 1 readiness check.
  if (process.env.DRILL_FIXTURE_FAIL_DATABASE_FINGERPRINT) process.exit(125);
  if (!process.env.DRILL_FIXTURE_EMPTY_DATABASE) {
    // Only the v3 range omits the backup journal.
    const restored = input.includes("'codexia_backup')") ? 'restored database' : 'restored v3 database';
    process.stdout.write(process.env.DRILL_FIXTURE_BAD_RESTORE ? 'wrong database' : restored);
  }
}
else if (verb === 'rm' || verb === 'volume' && action === 'rm') delete state.resources[args.at(-1)];
save();
`,
    );
    const candidate = `ghcr.io/isolated-org/codexia-backend@sha256:${'a'.repeat(64)}`;
    const ledger = `sha256:${'b'.repeat(64)}`;
    const run = async (
      options,
      {
        wrongDatabase = false,
        emptyDatabase = false,
        failDatabaseFingerprint = false,
        failApiReadiness = false,
        failPrivileges = false,
        ledgerResult = ledger,
        format = 'codexia-backup/v4',
        recorded = 'restored database',
      } = {},
    ) => {
      await writeFile(scratch, JSON.stringify({ resources: {} }));
      await writeFile(commands, '');
      const manifest = [format, digest(emptyDatabase ? '' : recorded)].join('\n');
      const contents = [
        ['database.dump.age', 'database dump'],
        ['manifest.age', manifest],
      ];
      for (const [name, bytes] of contents) await writeFile(path.join(archive, name), bytes);
      await writeFile(path.join(archive, 'SHA256SUMS'), contents.map(([name, bytes]) => `${digest(bytes)}  ${name}\n`).join(''));
      const result = spawnSync('bash', [backupProgram, 'drill', archive, identity, '--approved', ...options], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: fixture.home,
          CODEXIA_PUSH_STATE_DIR: fixture.stateDir,
          CODEXIA_IMAGE_REPOSITORY: 'ghcr.io/isolated-org/codexia-backend',
          PATH: `${fixture.bin}:${process.env.PATH}`,
          DRILL_FIXTURE_RESOURCES: scratch,
          DRILL_FIXTURE_COMMANDS: commands,
          DRILL_FIXTURE_LEDGER: ledgerResult,
          DRILL_FIXTURE_BAD_RESTORE: wrongDatabase ? '1' : '',
          DRILL_FIXTURE_EMPTY_DATABASE: emptyDatabase ? '1' : '',
          DRILL_FIXTURE_FAIL_DATABASE_FINGERPRINT: failDatabaseFingerprint ? '1' : '',
          DRILL_FIXTURE_FAIL_API_READINESS: failApiReadiness ? '1' : '',
          DRILL_FIXTURE_FAIL_PRIVILEGES: failPrivileges ? '1' : '',
          DRILL_FIXTURE_API_EXITED: failApiReadiness ? '1' : '',
        },
      });
      assert.deepEqual(JSON.parse(await readFile(scratch, 'utf8')).resources, {});
      const calls = (await readFile(commands, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
      return { ...result, calls };
    };

    const basic = await run([]);
    assert.equal(basic.status, 0, basic.stderr);
    assert.match(basic.stdout, /Verified checksum manifest sha256: [a-f0-9]{64}/u);
    assert.doesNotMatch(basic.stdout, /maintenance rehearsal/u);
    assert.equal(basic.calls.filter(call => call.includes('--entrypoint') && call.includes('node')).length, 0);

    const readOnlyArgs = ['--candidate-full-image', candidate, '--candidate-ledger', ledger];
    const foreign = await run(['--candidate-full-image', candidate.replace('isolated-org', 'yohn-jp'), '--candidate-ledger', ledger]);
    assert.equal(foreign.status, 1);
    assert.deepEqual(foreign.calls, []);
    const readOnly = await run(readOnlyArgs);
    assert.equal(readOnly.status, 0, readOnly.stderr);
    assert.ok(readOnly.stdout.includes(`Isolated candidate ledger verified: ${ledger}`));
    assert.doesNotMatch(readOnly.stdout, /maintenance rehearsal/u);
    const candidateChecks = readOnly.calls.filter(call => call[0] === 'run' && call.includes(candidate));
    assert.equal(candidateChecks.length, 3);
    assert.ok(candidateChecks[1].at(-1).includes('verifyPostgresSchema'));
    assert.ok(candidateChecks[1].some(argument => argument.includes('default_transaction_read_only')));
    assert.ok(candidateChecks[2].at(-1).includes('assertPostgresSchemaConverged'));
    assert.ok(candidateChecks.every(call => call.includes('--read-only') && call.includes('--pull=never')));
    assert.ok(candidateChecks.every(call => !call.includes('--apply') && !call.includes('--volume')));
    await writeFile(
      runtimeSettings,
      [
        'CODEXIA_PUBLIC_ORIGIN=https://fixture.example.test',
        'CODEXIA_OIDC_ALLOWED_ORIGINS=https://identity.example.test,https://keys.example.test',
        'CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID=fixture-introspection',
        'CODEXIA_OAUTH_OWNER_SUBJECT=fixture-owner',
        'CODEXIA_OAUTH_OWNER_CLIENT_IDS=fixture-web,fixture-ios',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    await writeFile(introspectionSecret, 'fixture-introspection-secret-with-enough-length', { mode: 0o600 });
    await writeFile(authSecret, 'fixture-protected-root-auth-secret-with-enough-length', { mode: 0o600 });
    const apiReadyArgs = [
      ...readOnlyArgs,
      '--candidate-api-ready',
      '--candidate-runtime-settings',
      runtimeSettings,
      '--candidate-introspection-secret-file',
      introspectionSecret,
      '--candidate-auth-secret-file',
      authSecret,
    ];
    const apiReady = await run(apiReadyArgs);
    assert.equal(apiReady.status, 0, apiReady.stderr);
    assert.ok(apiReady.stdout.includes('Isolated candidate API readiness verified'));
    const apiStart = apiReady.calls.find(call => call[0] === 'run' && call.includes('--name') && call.includes(candidate));
    assert.ok(apiStart);
    const restoredDatabase = apiReady.calls.find(call => call[0] === 'run' && call[1] === '-d');
    const apiDatabaseName = restoredDatabase[restoredDatabase.indexOf('--name') + 1];
    assert.equal(apiStart[apiStart.indexOf('--network') + 1], `container:${apiDatabaseName}`);
    const privilegeApply = apiReady.calls.find(call => call[0] === 'run' && call.at(-1).includes('reconcilePostgresPrivileges'));
    assert.ok(privilegeApply?.includes(candidate));
    assert.equal(privilegeApply[privilegeApply.indexOf('--network') + 1], `container:${apiDatabaseName}`);
    assert.ok(privilegeApply.includes('--read-only') && privilegeApply.includes('--pull=never'));
    assert.ok(apiReady.calls.indexOf(privilegeApply) < apiReady.calls.indexOf(apiStart));
    assert.ok(apiStart.includes('--read-only') && apiStart.includes('--pull=never'));
    assert.ok(apiStart.some(argument => argument.startsWith('--env-file')));
    // The candidate must use the protected root secret, never a drill-generated value.
    const candidateEnv = await readFile(`${commands}.env`, 'utf8');
    assert.ok(candidateEnv.includes('CODEXIA_AUTH_SECRET=fixture-protected-root-auth-secret-with-enough-length\n'));
    assert.equal(candidateEnv.match(/^CODEXIA_AUTH_SECRET=/gmu)?.length, 1);
    assert.doesNotMatch(apiReady.stdout + apiReady.stderr, /fixture-protected-root-auth-secret/u);
    const deniedPrivileges = await run(apiReadyArgs, { failPrivileges: true });
    assert.equal(deniedPrivileges.status, 1);
    assert.match(deniedPrivileges.stderr, /Could not apply the production database ownership model/u);
    assert.ok(!deniedPrivileges.calls.some(call => call[0] === 'run' && call.includes('--name') && call.includes(candidate)));
    assert.doesNotMatch(deniedPrivileges.stdout, /Isolated candidate API readiness verified/u);
    await chmod(authSecret, 0o644);
    const exposedAuthSecret = await run(apiReadyArgs);
    assert.equal(exposedAuthSecret.status, 1);
    assert.deepEqual(exposedAuthSecret.calls, []);
    await chmod(authSecret, 0o600);
    assert.ok(apiReady.calls.filter(call => call[0] === 'exec').length >= 2);
    const unhealthyApi = await run(apiReadyArgs, { failApiReadiness: true });
    assert.equal(unhealthyApi.status, 1);
    assert.match(unhealthyApi.stderr, /candidate API readiness/u);
    assert.doesNotMatch(unhealthyApi.stdout, /Isolated candidate API readiness verified/u);
    const wrongLedger = await run(readOnlyArgs, { ledgerResult: `sha256:${'c'.repeat(64)}` });
    assert.equal(wrongLedger.status, 1);
    assert.doesNotMatch(wrongLedger.stdout, /verified/u);
    const unknownMigration = await run([...readOnlyArgs, '--migration', 'arbitrary-command']);
    assert.equal(unknownMigration.status, 1);
    assert.deepEqual(unknownMigration.calls, []);

    const tagged = await run(['--candidate-full-image', 'ghcr.io/yohn-jp/codexia-backend:latest', '--candidate-ledger', ledger]);
    assert.equal(tagged.status, 1);
    assert.deepEqual(tagged.calls, []);

    const wrongDatabase = await run(readOnlyArgs, { wrongDatabase: true });
    assert.equal(wrongDatabase.status, 1);
    assert.match(wrongDatabase.stderr, /Restored database logical fingerprint mismatch/u);
    assert.equal(wrongDatabase.calls.filter(call => call.includes(candidate)).length, 0);

    const v3Restore = await run([], { format: 'codexia-backup/v3', recorded: 'restored v3 database' });
    assert.equal(v3Restore.status, 0, v3Restore.stderr);
    const v3AsCurrent = await run([], { recorded: 'restored v3 database' });
    assert.match(v3AsCurrent.stderr, /Restored database logical fingerprint mismatch/u);

    const emptyRestore = await run([], { emptyDatabase: true });
    assert.equal(emptyRestore.status, 0, emptyRestore.stderr);
    assert.match(emptyRestore.stdout, /Isolated restore verified: database fingerprint matches/u);

    const failedDatabaseRead = await run([], { emptyDatabase: true, failDatabaseFingerprint: true });
    assert.equal(failedDatabaseRead.status, 1);
    assert.match(failedDatabaseRead.stderr, /database fingerprint/u);
    assert.doesNotMatch(
      failedDatabaseRead.stdout,
      /Isolated restore verified:|Verified checksum manifest sha256:|Verified database logical sha256:|Isolated candidate ledger verified:/u,
    );

    assert.ok(readOnly.stdout.includes(`Verified database logical sha256: ${digest('restored database')}`));
    const restoredDb = readOnly.calls.find(call => call[0] === 'run' && call[1] === '-d');
    const dbName = restoredDb[restoredDb.indexOf('--name') + 1];
    assert.match(dbName, /^codexia-restore-drill-[a-f0-9-]+$/u);
    assert.equal(restoredDb[restoredDb.indexOf('--network') + 1], 'none');
    assert.ok(
      readOnly.calls.every(call => !(call[0] === 'volume' && call[1] === 'import')),
      'no history volume is imported',
    );
    assert.ok(
      readOnly.calls.every(call => !call.some(argument => String(argument).includes('/history'))),
      'the restore drill never creates or mounts a history volume',
    );

    for (const [name, bytes] of originalContents) {
      await writeFile(path.join(archive, name), bytes);
      assert.equal(await readFile(path.join(archive, name), 'utf8'), bytes);
    }
    await writeFile(path.join(archive, 'SHA256SUMS'), originalContents.map(([name, bytes]) => `${digest(bytes)}  ${name}\n`).join(''));
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('production restore leaves the database untouched for an unmatched artifact or another pending transaction', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const statements = path.join(fixture.directory, 'statements.sql');
  const identity = path.join(fixture.directory, 'identity');
  const digest = contents => createHash('sha256').update(contents).digest('hex');
  const files = [
    ['database.dump.age', 'database dump'],
    ['manifest.age', ['codexia-backup/v3', digest('restored database')].join('\n')],
  ];
  for (const [name, contents] of files) await writeFile(path.join(fixture.backupDestination, name), contents);
  const sums = files.map(([name, contents]) => `${digest(contents)}  ${name}\n`).join('');
  await writeFile(path.join(fixture.backupDestination, 'SHA256SUMS'), sums);
  await writeFile(identity, 'fixture recovery identity', { mode: 0o600 });
  await writeFile(path.join(fixture.bin, 'age'), '#!/bin/sh\nexec cat -- "$4"\n');
  await writeFile(
    path.join(fixture.bin, 'podman'),
    `#!/bin/sh
case "$1 $2" in
  'container exists') exit 1;;
  'run --rm') exit 0;;
  'exec -i') input=$(cat); printf '%s\\n' "$input" >> ${shellQuote(statements)}
    case "$input" in *system_identifier*) echo 1;; *'FROM pg_database'*) echo 16384;; esac;;
  *) exit 2;;
esac
`,
  );
  const journal = path.join(fixture.stateDir, 'deploy-transaction.json');
  const restore = artifactHash =>
    spawnSync(
      'bash',
      [
        backupProgram,
        'restore',
        fixture.backupDestination,
        identity,
        '--approved',
        ...['--operation-id', 'restore-1', '--artifact-sha256', artifactHash, '--cluster-id', '1'],
        ...['--quarantine-database-oid', '16384', '--writer-stopped-evidence-sha256', 'a'.repeat(64)],
        '--discard-later-writes',
        ...['--release-image', `ghcr.io/owner/codexia-backend@sha256:${'b'.repeat(64)}`],
        ...['--release-ledger', `sha256:${'c'.repeat(64)}`],
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: fixture.home,
          CODEXIA_PUSH_STATE_DIR: fixture.stateDir,
          CODEXIA_IMAGE_REPOSITORY: 'ghcr.io/owner/codexia-backend',
          PATH: `${fixture.bin}:${process.env.PATH}`,
        },
      },
    );
  assert.match(restore('d'.repeat(64)).stderr, /differs from the independent receipt/u);
  const pending = JSON.stringify({ format: 'codexia-deploy-transaction/v2', phase: 'pending' });
  await writeFile(journal, pending);
  assert.match(restore(digest(sums)).stderr, /transaction is pending; it is left unchanged/u);
  assert.equal(await readFile(journal, 'utf8'), pending);
  // The same operation resumes only with every input it was approved with.
  const approved = {
    format: 'codexia-restore-transaction/v1',
    operationId: 'restore-1',
    artifactSha256: digest(sums),
    clusterId: '1',
    sourceOid: '16384',
    targetOid: '',
    releaseImage: `ghcr.io/owner/codexia-backend@sha256:${'b'.repeat(64)}`,
    releaseLedger: `sha256:${'c'.repeat(64)}`,
    writerStoppedEvidenceSha256: 'a'.repeat(64),
  };
  for (const change of [
    { releaseImage: `ghcr.io/owner/codexia-backend@sha256:${'e'.repeat(64)}` },
    { releaseLedger: `sha256:${'e'.repeat(64)}` },
    { writerStoppedEvidenceSha256: 'e'.repeat(64) },
  ]) {
    const started = JSON.stringify({ ...approved, ...change });
    await writeFile(journal, started);
    assert.match(restore(digest(sums)).stderr, /transaction is pending; it is left unchanged/u);
    assert.equal(await readFile(journal, 'utf8'), started);
  }
  const legacyRevocation = JSON.stringify({
    ...approved,
    revocation: {
      retainedFingerprint: 'f'.repeat(64),
      revoked: {
        sessions: 0,
        consents: 0,
        authorizationCodes: 0,
        accessTokens: 0,
        refreshTokens: 0,
        mcpPermissions: 0,
      },
    },
  });
  await writeFile(journal, legacyRevocation);
  assert.match(restore(digest(sums)).stderr, /revocation record is older or incomplete/u);
  assert.equal(await readFile(journal, 'utf8'), legacyRevocation);
  assert.doesNotMatch(await readFile(statements, 'utf8'), /ALTER|CREATE|DROP|GRANT/u);
});
