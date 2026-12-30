import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const repositoryBinding = { repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502 };

const recoveryScript = new URL('../../../deploy/ansible/lifecycle.mjs', import.meta.url);

test('publication closure persists the reboot fence before either live unit stops', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'codexia-gate-fence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const units = path.join(root, 'usr/local/lib/systemd/system');
  const socket = 'codexia-api.socket';
  const proxy = 'codexia-api-gate.service';
  mkdirSync(bin);
  mkdirSync(units, { recursive: true });
  for (const unit of [socket, proxy]) {
    copyFileSync(new URL(`../../../deploy/systemd/${unit}`, import.meta.url), path.join(units, unit));
    writeFileSync(path.join(root, `${unit}.active`), 'active\n');
  }
  const realSystemctl = (...args) => spawnSync('/usr/bin/systemctl', [`--root=${root}`, ...args], { encoding: 'utf8' });
  for (const args of [
    ['enable', socket],
    ['--runtime', 'enable', socket],
  ]) {
    const enabled = realSystemctl(...args);
    assert.equal(enabled.status, 0, enabled.stderr);
  }
  const command = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/sh\nset -eu\n${body}`, { mode: 0o700 });
  command('id', 'echo 0\n');
  command(
    'systemctl',
    `printf '%s\\n' "$*" >> "$FIXTURE_ROOT/trace"
case "$1" in
  show)
    case "$2" in
      --property=ActiveState) cat "$FIXTURE_ROOT/$4.active";;
      --property=UnitFileState) /usr/bin/systemctl --root="$FIXTURE_ROOT" is-enabled "$4" || true;;
      *) exit 90;;
    esac;;
  mask)
    if [ "$2" = $FIXTURE_FAILED_UNIT ]; then exit 91; fi
    /usr/bin/systemctl --root="$FIXTURE_ROOT" "$@" >&2;;
  disable) /usr/bin/systemctl --root="$FIXTURE_ROOT" "$@" >&2;;
  stop)
    test -f "$FIXTURE_ROOT/synced"
    test "$(readlink "$FIXTURE_ROOT/etc/systemd/system/$FIXTURE_SOCKET")" = /dev/null
    test "$(readlink "$FIXTURE_ROOT/etc/systemd/system/$FIXTURE_PROXY")" = /dev/null
    echo inactive > "$FIXTURE_ROOT/$2.active";;
  *) exit 92;;
esac
`,
  );
  command(
    'sync',
    `printf '%s\\n' sync >> "$FIXTURE_ROOT/trace"
test "$(readlink "$FIXTURE_ROOT/etc/systemd/system/$FIXTURE_SOCKET")" = /dev/null
test "$(readlink "$FIXTURE_ROOT/etc/systemd/system/$FIXTURE_PROXY")" = /dev/null
test ! -L "$FIXTURE_ROOT/etc/systemd/system/sockets.target.wants/$FIXTURE_SOCKET"
test ! -L "$FIXTURE_ROOT/run/systemd/system/sockets.target.wants/$FIXTURE_SOCKET"
/usr/bin/sync -f "$FIXTURE_ROOT/etc/systemd/system"
touch "$FIXTURE_ROOT/synced"
`,
  );
  const source = readFileSync(new URL('../../../deploy/ansible/codexia-api-gate', import.meta.url), 'utf8');
  const gate = source.replace('readonly systemctl=/usr/bin/systemctl', 'readonly systemctl=systemctl');
  const invoke = (failedUnit = '') =>
    spawnSync('bash', ['-c', gate, 'codexia-api-gate', 'close'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FIXTURE_ROOT: root,
        FIXTURE_FAILED_UNIT: failedUnit,
        FIXTURE_SOCKET: socket,
        FIXTURE_PROXY: proxy,
      },
    });
  const partial = invoke(proxy);
  assert.notEqual(partial.status, 0);
  assert.equal(realSystemctl('is-enabled', socket).stdout.trim(), 'masked');
  assert.equal(realSystemctl('is-enabled', proxy).stdout.trim(), 'static');
  assert.doesNotMatch(readFileSync(path.join(root, 'trace'), 'utf8'), /^stop /mu);
  const resumed = invoke();
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(realSystemctl('is-enabled', socket).stdout.trim(), 'masked');
  assert.equal(realSystemctl('is-enabled', proxy).stdout.trim(), 'masked');
  assert.match(readFileSync(path.join(root, 'trace'), 'utf8'), /sync\n[\s\S]*stop codexia-api\.socket\nstop codexia-api-gate\.service/u);
});

function fixture({ phase = 'pending', health = 'healthy' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'codexia-push-recovery-'));
  const stateDir = path.join(root, '.local', 'state', 'codexia-deploy');
  const quadletDir = path.join(root, 'quadlets');
  const mockBin = path.join(root, 'bin');
  const logFile = path.join(root, 'commands.log');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(path.join(quadletDir, 'default.target.wants'), { recursive: true });
  mkdirSync(mockBin);
  const previousImage = `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`;
  const candidateImage = `ghcr.io/yohn-jp/codexia-backend@sha256:${'b'.repeat(64)}`;
  const settingsDirectory = path.join(root, '.config', 'codexia-auth');
  mkdirSync(settingsDirectory, { recursive: true });
  const releaseFixture = (image, publicOrigin) => {
    const settings = `CODEXIA_PUBLIC_ORIGIN=${publicOrigin}\n`;
    const authSettingsSha256 = createHash('sha256').update(settings).digest('hex');
    const settingsFile = path.join(settingsDirectory, `runtime-${authSettingsSha256}.env`);
    writeFileSync(settingsFile, settings, { mode: 0o600 });
    const unit = [
      `Image=${image}`,
      'Environment=CODEXIA_AUTH_MODE=better-auth',
      `Environment=CODEXIA_AUTH_SETTINGS_SHA256=${authSettingsSha256}`,
      `EnvironmentFile=${settingsFile}`,
      '',
    ].join('\n');
    return {
      unit,
      settingsFile,
      record: { format: 'codexia-push-deployment/v1', ...repositoryBinding, image, authMode: 'better-auth', authSettingsSha256 },
    };
  };
  const previous = releaseFixture(previousImage, 'https://codexia.example.test');
  const candidate = releaseFixture(candidateImage, 'https://candidate.example.test');
  writeFileSync(path.join(quadletDir, 'codexia-api.container'), candidate.unit, { mode: 0o600 });
  writeFileSync(path.join(stateDir, 'rollback-api.container'), previous.unit);
  writeFileSync(path.join(stateDir, 'deployed-release.json'), `${JSON.stringify(candidate.record)}\n`, { mode: 0o600 });
  writeFileSync(path.join(stateDir, 'rollback-release.json'), `${JSON.stringify(previous.record)}\n`);
  writeFileSync(path.join(stateDir, 'host.lock'), '');
  writeFileSync(
    path.join(stateDir, 'deploy-transaction.json'),
    JSON.stringify({
      format: 'codexia-deploy-transaction/v2',
      ...repositoryBinding,
      phase,
      hadUnit: true,
      gateWasOpen: true,
      apiLinkCreated: false,
      gateHeldForActivation: false,
      releasePresent: true,
      ...(phase === 'committed' && {
        candidateImage,
        authSettingsSha256: candidate.record.authSettingsSha256,
      }),
    }),
  );
  writeFileSync(
    path.join(mockBin, 'systemctl'),
    `#!/bin/sh
printf "systemctl %s\\n" "$*" >> "$CODEXIA_TEST_LOG"
case "$*" in
  "--user show --property=LoadState --value codexia-api.service")
    [ "${'$'}{CODEXIA_TEST_SHOW_FAIL:-false}" = false ] || exit 1
    printf "%s\\n" "$CODEXIA_TEST_API_LOAD_STATE" ;;
  "--user show --property=ActiveState --value codexia-api.service") printf 'inactive\\n' ;;
  "--user show --property=SourcePath --value codexia-api.service")
    printf "%s\\n" "$CODEXIA_TEST_API_SOURCE_PATH" ;;
  "--user is-active --quiet codexia-api.service")
    [ "$CODEXIA_TEST_API_ACTIVE" = true ] || exit 3 ;;
  "--user is-active --quiet "*)
    exit 3 ;;
  "--user stop codexia-api.service")
    [ "${'$'}{CODEXIA_TEST_STOP_FAIL:-false}" = false ] || exit 1 ;;
esac
`,
  );
  const gateStateFile = path.join(root, 'gate-state');
  writeFileSync(gateStateFile, 'open\n');
  writeFileSync(
    path.join(mockBin, 'sudo'),
    `#!/bin/sh
printf "sudo %s\\n" "$*" >> "$CODEXIA_TEST_LOG"
[ "$1" = -n ] && [ "$2" = /usr/local/sbin/codexia-api-gate ] || exit 90
case "$3" in
  status) if grep -qx partial "$CODEXIA_TEST_GATE_STATE_FILE"; then exit 1; fi; cat "$CODEXIA_TEST_GATE_STATE_FILE";;
  close) [ "${'$'}{CODEXIA_TEST_GATE_CLOSE_FAIL:-false}" = false ] || exit 1; printf 'closed\\n' > "$CODEXIA_TEST_GATE_STATE_FILE";;
  open) printf 'open\\n' > "$CODEXIA_TEST_GATE_STATE_FILE";;
  *) exit 91;;
esac
`,
  );
  writeFileSync(
    path.join(mockBin, 'curl'),
    `#!/bin/sh
printf "curl %s\\n" "$*" >> "$CODEXIA_TEST_LOG"
printf '200'
`,
  );
  writeFileSync(
    path.join(mockBin, 'podman'),
    `#!/bin/sh
printf "podman %s\\n" "$*" >> "$CODEXIA_TEST_LOG"
case "$*" in
  "container exists codexia-api") [ "$CODEXIA_TEST_API_CONTAINER" = present ] ;;
  *State.Running*ImageName*) printf "%s %s %s\\n" "$CODEXIA_TEST_API_RUNNING" "$CODEXIA_TEST_HEALTH" "$CODEXIA_TEST_RUNNING_IMAGE" ;;
  *State.Health.Status*ImageName*) printf "%s %s\\n" "$CODEXIA_TEST_HEALTH" "$CODEXIA_TEST_RUNNING_IMAGE" ;;
  *State.Running*) printf "%s\\n" "$CODEXIA_TEST_API_RUNNING" ;;
  *ImageName*) printf "%s\\n" "$CODEXIA_TEST_RUNNING_IMAGE" ;;
  *verify-auth-clients.js*) [ "$CODEXIA_TEST_AUTH_PROOF" != false ] ;;
  *) printf "%s\\n" "$CODEXIA_TEST_HEALTH" ;;
esac
`,
  );
  writeFileSync(path.join(mockBin, 'sleep'), '#!/bin/sh\nexit 0\n');
  chmodSync(path.join(mockBin, 'systemctl'), 0o755);
  chmodSync(path.join(mockBin, 'podman'), 0o755);
  chmodSync(path.join(mockBin, 'sudo'), 0o755);
  chmodSync(path.join(mockBin, 'curl'), 0o755);
  chmodSync(path.join(mockBin, 'sleep'), 0o755);
  return {
    root,
    stateDir,
    quadletDir,
    mockBin,
    logFile,
    previous,
    candidate,
    env: {
      ...process.env,
      HOME: root,
      CODEXIA_TARGET_REPOSITORY: repositoryBinding.repository,
      CODEXIA_TARGET_REPOSITORY_ID: String(repositoryBinding.repositoryId),
      CODEXIA_TARGET_OWNER_ID: String(repositoryBinding.ownerId),
      CODEXIA_PUSH_STATE_DIR: stateDir,
      CODEXIA_PUSH_QUADLET_DIR: quadletDir,
      CODEXIA_TEST_LOG: logFile,
      CODEXIA_TEST_GATE_STATE_FILE: gateStateFile,
      CODEXIA_TEST_HEALTH: health,
      CODEXIA_TEST_RUNNING_IMAGE: phase === 'committed' ? candidateImage : previousImage,
      CODEXIA_TEST_API_SOURCE_PATH: path.join(quadletDir, 'codexia-api.container'),
      CODEXIA_TEST_API_ACTIVE: String(phase === 'committed'),
      CODEXIA_TEST_API_LOAD_STATE: 'loaded',
      CODEXIA_TEST_API_CONTAINER: 'present',
      CODEXIA_TEST_API_RUNNING: String(phase === 'committed'),
      CODEXIA_TEST_PREVIOUS_IMAGE: previousImage,
      CODEXIA_TEST_CANDIDATE_IMAGE: candidateImage,
      PATH: `${mockBin}:${process.env.PATH}`,
    },
  };
}

function runRecovery(target) {
  return spawnSync('node', [recoveryScript.pathname, 'recover', ...(target.candidateImage ? [target.candidateImage] : [])], {
    encoding: 'utf8',
    env: target.env,
  });
}

test('interrupted deployment restores the exact previous unit and release before retry', () => {
  const target = fixture();
  try {
    const result = runRecovery(target);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /RECOVERED_PREVIOUS_RELEASE/u);
    assert.equal(readFileSync(path.join(target.quadletDir, 'codexia-api.container'), 'utf8'), target.previous.unit);
    assert.deepEqual(JSON.parse(readFileSync(path.join(target.stateDir, 'deployed-release.json'), 'utf8')), target.previous.record);
    assert.equal(
      existsSync(path.join(target.stateDir, 'deploy-transaction.json')),
      false,
      'pending intent must be removed only after recovery',
    );
    const calls = readFileSync(target.logFile, 'utf8');
    assert.match(calls, /sudo -n \/usr\/local\/sbin\/codexia-api-gate close/u);
    assert.match(calls, /systemctl --user start codexia-api\.service/u);
    assert.match(calls, /sudo -n \/usr\/local\/sbin\/codexia-api-gate open/u);
    assert.match(calls, /podman inspect/u);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

const runtimeHelpers = ['codexia-backup', 'codexia-backup-runner', 'codexia-backup-control', 'codexia-auth-runtime-bootstrap'];
// Each helper records which release's copy ran, and whether the lifecycle lock was held for it.
const helperScript = release => `#!/bin/sh
[ -e /proc/$$/fd/9 ] && locked=locked || locked=unlocked
printf "helper ${release} %s %s %s\\n" "$(basename "$0")" "$1" "$locked" >> "$CODEXIA_TEST_LOG"
# The prior helpers become impossible to restore: the snapshot is no longer a regular file.
sabotage() {
  [ "$CODEXIA_TEST_SABOTAGE" != true ] || { rm "$CODEXIA_PUSH_STATE_DIR/rollback-codexia-backup"; mkdir "$CODEXIA_PUSH_STATE_DIR/rollback-codexia-backup"; }
}
case "$1" in
  deploy-check)
    [ "$CODEXIA_TEST_KILL_ON_CHECK" != true ] || kill -9 "$PPID"
    [ "$CODEXIA_TEST_DEPLOY_CHECK_FAIL" != true ] || { sabotage; exit 1; } ;;
  deploy-start) [ "$CODEXIA_TEST_DEPLOY_START_FAIL" != true ] || { sabotage; exit 1; }; printf "%s" "$2" ;;
  deploy-backup) [ "$CODEXIA_TEST_DEPLOY_BACKUP_FAIL" != true ] || { sabotage; exit 1; }; printf "artifact\\ndigest\\n" ;;
  apply-maintenance) [ "$CODEXIA_TEST_APPLY_FAIL" != true ] || { sabotage; exit 1; } ;;
  schema-receipt) printf "receipt %s\\n" "$3" >> "$CODEXIA_TEST_LOG"; printf "%s\\n" "$CODEXIA_TEST_SCHEMA_RECEIPT" ;;
  verify-clients) printf "auth %s %s\\n" "$3" "$5" >> "$CODEXIA_TEST_LOG"; [ "$CODEXIA_TEST_AUTH_PROOF" != false ] ;;
  plan-maintenance) printf "%s\\n" "$CODEXIA_TEST_NATIVE_PLAN" ;;
esac
`;
// A defective release: every operation fails except the admission of its own backup staging.
const brokenHelper = '#!/bin/sh\n[ "$1" = deploy-check ] || exit 1\n';
const schema = {
  from: `sha256:${'1'.repeat(64)}`,
  target: `sha256:${'2'.repeat(64)}`,
  planDigest: `sha256:${'3'.repeat(64)}`,
  stepsDigest: `sha256:${'4'.repeat(64)}`,
};
const priorReceipt = JSON.stringify({ state: 'converged', fingerprint: schema.from, physical: true });
const backupRunId = '11111111-2222-4333-8444-555555555555';
const identity = {
  format: 'codexia-backend-identity/v1',
  profile: 'full',
  sourceSha: 'c'.repeat(40),
  migrationFingerprint: schema.from,
  apiEpoch: 15,
};
const installedPath = (target, name) => path.join(target.root, '.local', 'bin', name);

function installHelpers(target, script = helperScript('prior')) {
  mkdirSync(path.join(target.root, '.local', 'bin'), { recursive: true });
  for (const name of runtimeHelpers) writeFileSync(installedPath(target, name), script, { mode: 0o700 });
  return name => readFileSync(installedPath(target, name), 'utf8');
}

function snapshotHelpers(target) {
  for (const name of runtimeHelpers) writeFileSync(path.join(target.stateDir, `rollback-${name}`), helperScript('prior'), { mode: 0o700 });
}

// A locked compatible update from the recorded release, with the certified helpers of `source` staged.
function runUpdate(target, { image, source = helperScript('candidate'), env = {}, config = {}, dbHealth = 'healthy' } = {}) {
  const { stateDir, quadletDir, previous, candidate } = target;
  const activeUnit = path.join(quadletDir, 'codexia-api.container');
  const candidateUnit = path.join(stateDir, 'candidate.container');
  const next = image ?? target.env.CODEXIA_TEST_CANDIDATE_IMAGE;
  writeFileSync(activeUnit, previous.unit, { mode: 0o600 });
  writeFileSync(candidateUnit, next === target.env.CODEXIA_TEST_PREVIOUS_IMAGE ? previous.unit : candidate.unit, { mode: 0o600 });
  writeFileSync(path.join(stateDir, 'deployed-release.json'), JSON.stringify({ ...previous.record, identity }), { mode: 0o600 });
  for (const name of runtimeHelpers) writeFileSync(path.join(stateDir, `candidate-${name}`), source);
  writeFileSync(
    path.join(target.mockBin, 'systemctl'),
    `#!/bin/sh
printf "systemctl %s\\n" "$*" >> "$CODEXIA_TEST_LOG"
case "$*" in
  *SourcePath*codexia-db.service) printf "%s\\n" "$CODEXIA_PUSH_QUADLET_DIR/codexia-db.container" ;;
  *property=LoadState*) echo loaded ;;
  *property=ActiveState*) echo inactive ;;
  "is-active codexia-cloudflared.service") echo active ;;
  "--user is-active --quiet codexia-api.service") [ "$CODEXIA_TEST_API_ACTIVE" != false ] || exit 3 ;;
esac
`,
  );
  writeFileSync(
    path.join(target.mockBin, 'podman'),
    `#!/bin/sh
printf "podman %s\\n" "$*" >> "$CODEXIA_TEST_LOG"
image=$(sed -n 's/^Image=//p' "$CODEXIA_PUSH_QUADLET_DIR/codexia-api.container")
case "$*" in
  *ImageName*State.Running*) echo "id imageid $image $CODEXIA_TEST_API_ACTIVE healthy" ;;
  *State.Health.Status*ImageName*) echo "healthy $image" ;;
  *State.Health.Status*codexia-db*) echo ${dbHealth} ;;
  *State.Health.Status*) echo healthy ;;
  *update-identity.json*) printf '%s\\n' '${JSON.stringify(identity)}' ;;
  *secret*inspect*) printf '%064d\\n' 0 ;;
esac
`,
  );
  const digest = createHash('sha256').update(source).digest('hex');
  return spawnSync('node', [recoveryScript.pathname, 'deploy'], {
    encoding: 'utf8',
    env: {
      ...target.env,
      CODEXIA_TEST_API_ACTIVE: 'true',
      CODEXIA_TEST_NATIVE_PLAN: JSON.stringify(
        config.schemaChange
          ? { digest: config.schemaChange.planDigest, from: config.schemaChange.from, target: config.schemaChange.target }
          : null,
      ),
      ...env,
    },
    input: JSON.stringify({
      image: next,
      identity,
      certificate: { image: next, identity },
      sourceSha: 'd'.repeat(40),
      priorSourceSha: identity.sourceSha,
      authSettingsDigest: candidate.record.authSettingsSha256,
      authSettingsFile: candidate.settingsFile,
      candidateUnit,
      helperDigests: Object.fromEntries(runtimeHelpers.map(name => [name, digest])),
      admittedContainer: `id imageid ${target.env.CODEXIA_TEST_PREVIOUS_IMAGE} true healthy`,
      admittedUnitSha256: createHash('sha256').update(previous.unit).digest('hex'),
      admittedUnitImage: target.env.CODEXIA_TEST_PREVIOUS_IMAGE,
      ...config,
    }),
  });
}

function withUpdateFixture(run) {
  const target = fixture();
  try {
    for (const name of ['deploy-transaction.json', 'rollback-api.container', 'rollback-release.json'])
      rmSync(path.join(target.stateDir, name));
    run(target, installHelpers(target));
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
}

test('recovery restores the prior helpers without depending on the defective candidate helpers', () => {
  for (const change of [{ backupRunId }, { backupRunId, schemaChange: { ...schema } }]) {
    const target = fixture();
    try {
      const installed = installHelpers(target, brokenHelper);
      snapshotHelpers(target);
      const journal = path.join(target.stateDir, 'deploy-transaction.json');
      const pending = JSON.parse(readFileSync(journal, 'utf8'));
      if (change.schemaChange) change.schemaChange.image = target.env.CODEXIA_TEST_CANDIDATE_IMAGE;
      writeFileSync(journal, JSON.stringify({ ...pending, ...change }), { mode: 0o600 });
      const result = runRecovery({ ...target, env: { ...target.env, CODEXIA_TEST_SCHEMA_RECEIPT: priorReceipt } });
      assert.equal(result.status, 0, result.stderr);
      if (change.schemaChange) {
        assert.match(result.stdout, /HELD_SCHEMA_CHANGE/u);
        assert.ok(existsSync(journal));
      } else {
        assert.match(result.stdout, /RECOVERED_PREVIOUS_RELEASE/u);
        for (const name of runtimeHelpers) {
          assert.equal(installed(name), helperScript('prior'));
          assert.equal(existsSync(path.join(target.stateDir, `rollback-${name}`)), false);
        }
      }
    } finally {
      rmSync(target.root, { recursive: true, force: true });
    }
  }
  const target = fixture();
  try {
    installHelpers(target, brokenHelper);
    snapshotHelpers(target);
    const journal = path.join(target.stateDir, 'deploy-transaction.json');
    writeFileSync(
      journal,
      JSON.stringify({
        ...JSON.parse(readFileSync(journal, 'utf8')),
        backupRunId,
        schemaChange: { ...schema, image: target.env.CODEXIA_TEST_CANDIDATE_IMAGE },
      }),
      { mode: 0o600 },
    );
    const result = runRecovery({
      ...target,
      env: { ...target.env, CODEXIA_TEST_SCHEMA_RECEIPT: priorReceipt, CODEXIA_TEST_AUTH_PROOF: 'false' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /HELD_SCHEMA_CHANGE/u);
    assert.doesNotMatch(readFileSync(target.logFile, 'utf8'), /verify-auth-clients.js/u);
    assert.equal(existsSync(journal), true);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
  // A pre-commit rollback is still possible without an installed old verifier: the authenticated current
  // candidate re-observes the original receipt and exact approved plan, plus the protected source Auth catalog.
  const proven = fixture();
  try {
    installHelpers(proven, brokenHelper);
    snapshotHelpers(proven);
    const journal = path.join(proven.stateDir, 'deploy-transaction.json');
    const catalog = `sha256:${'8'.repeat(64)}`;
    const image = proven.env.CODEXIA_TEST_CANDIDATE_IMAGE;
    writeFileSync(path.join(proven.stateDir, 'rollback-release.json'), JSON.stringify({ ...proven.previous.record, identity }), {
      mode: 0o600,
    });
    writeFileSync(
      journal,
      JSON.stringify({ ...JSON.parse(readFileSync(journal)), backupRunId, schemaChange: { ...schema, image, authCatalogSha256: catalog } }),
      { mode: 0o600 },
    );
    const mock = path.join(proven.mockBin, 'podman');
    writeFileSync(
      mock,
      readFileSync(mock, 'utf8').replace(
        '  *verify-auth-clients.js*)',
        '  *" receipt "*) printf "%s\\n" "$CODEXIA_TEST_SCHEMA_RECEIPT" ;;\n  *" plan sha256:"*) printf "%s\\n" "$CODEXIA_TEST_NATIVE_PLAN" ;;\n  *verify-auth-clients.js*)',
      ),
    );
    const result = runRecovery({
      ...proven,
      candidateImage: image,
      env: {
        ...proven.env,
        CODEXIA_TEST_SCHEMA_RECEIPT: JSON.stringify({ state: 'bound', fingerprint: schema.from }),
        CODEXIA_TEST_NATIVE_PLAN: JSON.stringify({ digest: schema.planDigest, from: schema.from, target: schema.target }),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /RECOVERED_PREVIOUS_RELEASE/u);
    assert.equal(existsSync(journal), false);
    assert.equal(readFileSync(path.join(proven.quadletDir, 'codexia-api.container'), 'utf8'), proven.previous.unit);
  } finally {
    rmSync(proven.root, { recursive: true, force: true });
  }
});

test('an update swaps the certified helpers under the host lock and a failed one restores them', () => {
  for (const [failing, source] of [
    [''],
    ['CODEXIA_TEST_DEPLOY_CHECK_FAIL'],
    ['CODEXIA_TEST_DEPLOY_BACKUP_FAIL'],
    ['defective backup control', '#!/bin/sh\n[ "$1" = verify-clients ] || [ "$1" = deploy-check ] || exit 1\n'],
  ]) {
    withUpdateFixture((target, installed) => {
      const deploy = runUpdate(target, { source, env: failing ? { [failing]: 'true' } : {} });
      assert.equal(deploy.status, failing ? 1 : 0, deploy.stderr);
      const calls = readFileSync(target.logFile, 'utf8');
      if (!source) assert.match(calls, /helper candidate codexia-backup-control deploy-check locked/u);
      // Rollback restores before it closes the backup run, so only the prior release's helper is asked to do that.
      if (source || failing === 'CODEXIA_TEST_DEPLOY_BACKUP_FAIL')
        assert.match(calls, /helper prior codexia-backup-control deploy-interrupted locked/u);
      else assert.doesNotMatch(calls, /helper prior/u);
      for (const name of runtimeHelpers) {
        assert.equal(installed(name), helperScript(failing ? 'prior' : 'candidate'));
        assert.equal(existsSync(path.join(target.stateDir, `rollback-${name}`)), false);
      }
      const activeUnit = readFileSync(path.join(target.quadletDir, 'codexia-api.container'), 'utf8');
      assert.equal(activeUnit, failing ? target.previous.unit : target.candidate.unit);
      assert.equal(existsSync(path.join(target.stateDir, 'deploy-transaction.json')), false);
      // A committed record keeps the actual image and identity, not a prior publication certificate.
      const record = JSON.parse(readFileSync(path.join(target.stateDir, 'deployed-release.json'), 'utf8'));
      assert.equal(record.image, failing ? target.previous.record.image : target.candidate.record.image);
      assert.deepEqual(record.identity, identity);
      assert.equal(record.certificate, undefined);
    });
  }
});

test('an explicitly omitted backup skips backup admission but keeps the certified helper transaction', () => {
  for (const destination of ['absent', 'active', 'unknown']) {
    withUpdateFixture((target, installed) => {
      writeFileSync(
        path.join(target.mockBin, 'psql'),
        `#!/bin/sh
case "$(cat)" in
  *to_regnamespace*) echo '${destination === 'absent' ? 'f' : 't'}';;
  *active_revision*) echo '${destination === 'unknown' ? '' : 't'}';;
  *) exit 1;;
esac
`,
        { mode: 0o700 },
      );
      const deploy = runUpdate(target, {
        config: { backupOmissionApproved: true },
        env: { CODEXIA_TEST_DEPLOY_CHECK_FAIL: 'true' },
      });
      assert.equal(deploy.status, destination === 'absent' ? 0 : 1, deploy.stderr);
      const calls = readFileSync(target.logFile, 'utf8');
      assert.doesNotMatch(calls, /helper .* codexia-backup-control deploy-/u);
      for (const name of runtimeHelpers) {
        assert.equal(installed(name), helperScript(destination === 'absent' ? 'candidate' : 'prior'));
      }
      const record = JSON.parse(readFileSync(path.join(target.stateDir, 'deployed-release.json'), 'utf8'));
      assert.equal(record.backupOmitted, destination === 'absent' ? true : undefined);
      assert.equal(record.backupRunId, undefined);
    });
  }
});

test('an unchanged image and Quadlet still converge the certified helpers', () => {
  for (const failing of [false, true]) {
    withUpdateFixture((target, installed) => {
      const deploy = runUpdate(target, {
        image: target.env.CODEXIA_TEST_PREVIOUS_IMAGE,
        env: failing ? { CODEXIA_TEST_DEPLOY_CHECK_FAIL: 'true' } : {},
      });
      assert.equal(deploy.status, failing ? 1 : 0, deploy.stderr);
      if (!failing) assert.match(deploy.stdout, /^REPAIRED /mu);
      for (const name of runtimeHelpers) {
        assert.equal(installed(name), helperScript(failing ? 'prior' : 'candidate'));
        assert.equal(existsSync(path.join(target.stateDir, `rollback-${name}`)), false);
      }
    });
  }
});

test('an approved schema repair, including a same-image repair, uses candidate Auth verification and the maintenance transaction', () => {
  for (const sameImage of [true, false])
    withUpdateFixture(target => {
      const image = sameImage ? target.env.CODEXIA_TEST_PREVIOUS_IMAGE : target.env.CODEXIA_TEST_CANDIDATE_IMAGE;
      const catalog = `sha256:${'8'.repeat(64)}`;
      const deploy = runUpdate(target, {
        image,
        config: { schemaChange: { ...schema, ...(sameImage && { target: schema.from }) }, authCatalogSha256: catalog },
        env: { CODEXIA_TEST_SCHEMA_RECEIPT: priorReceipt },
      });
      assert.equal(deploy.status, 0, deploy.stderr);
      const calls = readFileSync(target.logFile, 'utf8');
      assert.deepEqual(
        calls.split('\n').filter(line => line.startsWith('auth ')),
        [`auth ${image} ${catalog}`, `auth ${image} current`],
      );
      assert.match(calls, /helper candidate codexia-auth-runtime-bootstrap apply-maintenance locked/u);
      assert.match(calls, /sudo -n \/usr\/local\/sbin\/codexia-api-gate open/u);
      assert.equal(existsSync(path.join(target.stateDir, 'deploy-transaction.json')), false);
    });
});

// The installed runner is the only path from the long-running executor to a backup; there is no timer.
function runBackupRunner(target) {
  return spawnSync('bash', [new URL('../../../deploy/backup/backup-runner.sh', import.meta.url).pathname, backupRunId], {
    encoding: 'utf8',
    env: target.env,
  });
}

test('an interrupted helper-only refresh is held by the journal until recovery restores the prior helpers', () => {
  withUpdateFixture((target, installed) => {
    const deploy = runUpdate(target, {
      image: target.env.CODEXIA_TEST_PREVIOUS_IMAGE,
      env: { CODEXIA_TEST_KILL_ON_CHECK: 'true' },
    });
    assert.equal(deploy.signal, 'SIGKILL', deploy.stderr);
    assert.equal(installed('codexia-backup'), helperScript('candidate'));
    const blocked = runBackupRunner(target);
    assert.equal(blocked.status, 75, `no backup may start while the journal is retained: ${blocked.stderr}`);
    const recovered = runRecovery(target);
    assert.equal(recovered.status, 0, recovered.stderr);
    for (const name of runtimeHelpers) assert.equal(installed(name), helperScript('prior'));
    assert.equal(existsSync(path.join(target.stateDir, 'deploy-transaction.json')), false);
    assert.equal(readFileSync(target.env.CODEXIA_TEST_GATE_STATE_FILE, 'utf8'), 'open\n');
  });
});

// Kills the lifecycle as it is about to delete the second helper snapshot.
const killInSnapshotCleanup = `--import=data:text/javascript,${encodeURIComponent(`
import fs from 'node:fs';
const rm = fs.rmSync;
fs.rmSync = (file, options) => {
  if (String(file).endsWith('rollback-codexia-backup-runner') && fs.existsSync(file)) process.kill(process.pid, 'SIGKILL');
  rm(file, options);
};
`)}`;

test('an interrupted snapshot cleanup never leaves recovery with a mixed helper set', () => {
  withUpdateFixture((target, installed) => {
    const deploy = runUpdate(target, {
      image: target.env.CODEXIA_TEST_PREVIOUS_IMAGE,
      env: { NODE_OPTIONS: killInSnapshotCleanup },
    });
    assert.equal(deploy.signal, 'SIGKILL', deploy.stderr);
    const recovered = runRecovery(target);
    assert.equal(recovered.status, 0, recovered.stderr);
    for (const name of runtimeHelpers) assert.equal(installed(name), helperScript('candidate'));
  });
});

test('an existing release without all of its installed helpers is refused before any swap', () => {
  withUpdateFixture((target, installed) => {
    rmSync(installedPath(target, 'codexia-backup-runner'));
    const deploy = runUpdate(target);
    assert.equal(deploy.status, 1, deploy.stderr);
    assert.equal(installed('codexia-backup'), helperScript('prior'));
    assert.equal(existsSync(path.join(target.stateDir, 'deploy-transaction.json')), false);
  });
});

function assertHeldClosed(target, result, status = 1) {
  assert.equal(result.status, status, result.stderr);
  assert.equal(readFileSync(target.env.CODEXIA_TEST_GATE_STATE_FILE, 'utf8'), 'closed\n');
  assert.equal(existsSync(path.join(target.stateDir, 'deploy-transaction.json')), true);
  const calls = readFileSync(target.logFile, 'utf8');
  assert.doesNotMatch(calls, /codexia-api-gate open/u);
  assert.doesNotMatch(calls.slice(calls.lastIndexOf('codexia-api-gate close')), /systemctl --user start/u);
  assert.equal(runBackupRunner(target).status, 75);
}

test('a failed helper restore keeps publication closed and the journal retained', () => {
  const sabotaged = { CODEXIA_TEST_SABOTAGE: 'true' };
  for (const [failure, image] of [
    ['CODEXIA_TEST_DEPLOY_CHECK_FAIL'],
    ['CODEXIA_TEST_DEPLOY_CHECK_FAIL', 'unchanged'],
    ['CODEXIA_TEST_DEPLOY_START_FAIL'],
    ['CODEXIA_TEST_DEPLOY_BACKUP_FAIL'],
  ]) {
    withUpdateFixture(target => {
      const deploy = runUpdate(target, {
        image: image && target.env.CODEXIA_TEST_PREVIOUS_IMAGE,
        env: { ...sabotaged, [failure]: 'true' },
      });
      assertHeldClosed(target, deploy);
      const retried = runRecovery(target);
      assertHeldClosed(target, retried);
    });
  }
});

test('staged helpers that differ from the certified source are never installed', () => {
  withUpdateFixture((target, installed) => {
    const digest = createHash('sha256').update('another source').digest('hex');
    const deploy = runUpdate(target, {
      config: { helperDigests: Object.fromEntries(runtimeHelpers.map(name => [name, digest])) },
    });
    assert.equal(deploy.status, 1);
    for (const name of runtimeHelpers) assert.equal(installed(name), helperScript('prior'));
    assert.equal(existsSync(path.join(target.stateDir, 'deploy-transaction.json')), false);
  });
});

test('a held resumption replaces no helper before its admission completes', () => {
  for (const outcome of ['refused', 'resumed', 'unrestorable']) {
    const dbHealth = outcome === 'refused' ? 'unhealthy' : 'healthy';
    const target = fixture();
    try {
      const installed = installHelpers(target, brokenHelper);
      snapshotHelpers(target);
      const { stateDir, previous, env } = target;
      const journalFile = path.join(stateDir, 'deploy-transaction.json');
      const journal = JSON.stringify({
        ...JSON.parse(readFileSync(journalFile, 'utf8')),
        backupRunId,
        schemaChange: { ...schema, image: env.CODEXIA_TEST_CANDIDATE_IMAGE },
      });
      writeFileSync(journalFile, journal, { mode: 0o600 });
      writeFileSync(env.CODEXIA_TEST_GATE_STATE_FILE, 'closed\n');
      // The retained release snapshot is byte-identical to the record the interrupted update started from.
      writeFileSync(path.join(stateDir, 'rollback-release.json'), JSON.stringify({ ...previous.record, identity }), { mode: 0o600 });
      const deploy = runUpdate(target, {
        dbHealth,
        env: {
          CODEXIA_TEST_API_ACTIVE: 'false',
          CODEXIA_TEST_SCHEMA_RECEIPT: JSON.stringify({ state: 'bound', fingerprint: schema.from }),
          ...(outcome === 'unrestorable' && { CODEXIA_TEST_APPLY_FAIL: 'true', CODEXIA_TEST_SABOTAGE: 'true' }),
        },
        config: {
          admittedContainer: '',
          schemaChange: schema,
          heldSchemaChange: { backupRunId, from: schema.from, target: schema.target, prior: env.CODEXIA_TEST_PREVIOUS_IMAGE },
        },
      });
      // Admission reads the database and the backup run with the staged helpers, not the defective installed ones.
      const calls = readFileSync(target.logFile, 'utf8');
      assert.deepEqual(
        calls.split('\n').filter(line => line.startsWith('receipt ')),
        [`receipt ${env.CODEXIA_TEST_CANDIDATE_IMAGE}`],
      );
      assert.match(calls, /helper candidate codexia-backup-control deploy-finished locked/u);
      if (outcome === 'unrestorable') {
        assertHeldClosed(target, deploy);
        const retried = runRecovery({
          ...target,
          env: { ...env, CODEXIA_TEST_SCHEMA_RECEIPT: JSON.stringify({ state: 'bound', fingerprint: schema.from }) },
        });
        assertHeldClosed(target, retried, 0);
        assert.match(retried.stdout, /HELD_SCHEMA_CHANGE/u);
      } else if (outcome === 'resumed') {
        assert.equal(deploy.status, 0, deploy.stderr);
        for (const name of runtimeHelpers) assert.equal(installed(name), helperScript('candidate'));
      } else {
        assert.equal(deploy.status, 1);
        assert.equal(readFileSync(journalFile, 'utf8'), journal);
        assert.equal(readFileSync(path.join(stateDir, 'rollback-api.container'), 'utf8'), previous.unit);
        for (const name of runtimeHelpers) {
          assert.equal(installed(name), brokenHelper);
          assert.equal(readFileSync(path.join(stateDir, `rollback-${name}`), 'utf8'), helperScript('prior'));
        }
      }
    } finally {
      rmSync(target.root, { recursive: true, force: true });
    }
  }
});

test('a held schema change interrupted after publication restores the prior release record for resumption', () => {
  const target = fixture();
  try {
    const intentPath = path.join(target.stateDir, 'deploy-transaction.json');
    const fingerprint = digit => `sha256:${digit.repeat(64)}`;
    writeFileSync(
      intentPath,
      JSON.stringify({
        ...JSON.parse(readFileSync(intentPath, 'utf8')),
        backupRunId: '11111111-1111-4111-8111-111111111111',
        schemaChange: {
          planDigest: fingerprint('1'),
          from: fingerprint('2'),
          target: fingerprint('3'),
          stepsDigest: fingerprint('4'),
          image: target.candidate.record.image,
        },
      }),
    );
    const binDir = path.join(target.root, '.local/bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      path.join(binDir, 'codexia-auth-runtime-bootstrap'),
      `#!/bin/sh\nprintf '{"state":"converged","fingerprint":"${fingerprint('3')}","physical":true}\\n'\n`,
      { mode: 0o755 },
    );
    target.env.HOME = target.root;
    const result = runRecovery(target);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /HELD_SCHEMA_CHANGE/u);
    assert.equal(readFileSync(path.join(target.quadletDir, 'codexia-api.container'), 'utf8'), target.previous.unit);
    assert.deepEqual(JSON.parse(readFileSync(path.join(target.stateDir, 'deployed-release.json'), 'utf8')), target.previous.record);
    assert.ok(existsSync(intentPath), 'held journal is retained');
    assert.doesNotMatch(readFileSync(target.logFile, 'utf8'), /systemctl --user start codexia-api\.service/u);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('a held journal without a steps digest is refused by recovery and resumption, and everything is retained', () => {
  const target = fixture();
  try {
    const fingerprint = digit => `sha256:${digit.repeat(64)}`;
    const intentPath = path.join(target.stateDir, 'deploy-transaction.json');
    const record = {
      ...JSON.parse(readFileSync(intentPath, 'utf8')),
      backupRunId: '11111111-1111-4111-8111-111111111111',
      schemaChange: {
        planDigest: fingerprint('1'),
        from: fingerprint('2'),
        target: fingerprint('3'),
        image: target.candidate.record.image,
      },
    };
    writeFileSync(intentPath, JSON.stringify(record));
    const files = [
      intentPath,
      path.join(target.stateDir, 'rollback-api.container'),
      path.join(target.stateDir, 'rollback-release.json'),
      path.join(target.stateDir, 'deployed-release.json'),
      path.join(target.quadletDir, 'codexia-api.container'),
    ];
    const snapshot = () => files.map(file => readFileSync(file, 'utf8'));
    const before = snapshot();
    const recovery = runRecovery(target);
    assert.notEqual(recovery.status, 0);
    const resumption = spawnSync('node', [recoveryScript.pathname, 'deploy'], {
      encoding: 'utf8',
      env: target.env,
      input: JSON.stringify({
        image: target.candidate.record.image,
        sourceSha: 'd'.repeat(40),
        authSettingsDigest: target.candidate.record.authSettingsSha256,
        authSettingsFile: target.candidate.settingsFile,
        candidateUnit: path.join(target.stateDir, 'candidate.container'),
        schemaChange: { planDigest: fingerprint('1'), from: fingerprint('2'), target: fingerprint('3'), stepsDigest: fingerprint('4') },
        heldSchemaChange: {
          from: fingerprint('2'),
          target: fingerprint('3'),
          prior: target.previous.record.image,
          backupRunId: record.backupRunId,
        },
      }),
    });
    assert.notEqual(resumption.status, 0);
    assert.deepEqual(snapshot(), before);
    // Refused before the gate, the service or any helper was touched.
    assert.equal(existsSync(target.logFile) ? readFileSync(target.logFile, 'utf8') : '', '');
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('legacy v1 Tunnel transaction fails closed without altering recovery evidence', () => {
  const target = fixture();
  try {
    const intentPath = path.join(target.stateDir, 'deploy-transaction.json');
    const intent = JSON.parse(readFileSync(intentPath, 'utf8'));
    writeFileSync(
      intentPath,
      JSON.stringify({
        ...intent,
        format: 'codexia-deploy-transaction/v1',
        tunnelWasActive: true,
        tunnelLinkCreated: false,
      }),
    );
    const before = readFileSync(intentPath, 'utf8');
    const result = runRecovery(target);
    assert.equal(result.status, 1);
    assert.equal(readFileSync(intentPath, 'utf8'), before);
    assert.equal(existsSync(target.logFile), false, 'legacy journal rejection happens before service changes');
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('unhealthy prior release keeps the durable recovery record for another attempt', () => {
  const target = fixture({ health: 'unhealthy' });
  try {
    const result = runRecovery(target);
    assert.equal(result.status, 1);
    assert.ok(readFileSync(path.join(target.stateDir, 'deploy-transaction.json'), 'utf8'));
    assert.equal(readFileSync(path.join(target.stateDir, 'rollback-api.container'), 'utf8'), target.previous.unit);
    assert.deepEqual(JSON.parse(readFileSync(path.join(target.stateDir, 'deployed-release.json'), 'utf8')), target.candidate.record);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('failed API stop keeps the interrupted transaction and does not claim recovery', () => {
  const target = fixture();
  target.env.CODEXIA_TEST_STOP_FAIL = 'true';
  try {
    const result = runRecovery(target);
    assert.equal(result.status, 1);
    assert.ok(existsSync(path.join(target.stateDir, 'deploy-transaction.json')));
    assert.equal(
      readFileSync(path.join(target.quadletDir, 'codexia-api.container'), 'utf8').includes(target.env.CODEXIA_TEST_CANDIDATE_IMAGE),
      true,
    );
    assert.deepEqual(JSON.parse(readFileSync(path.join(target.stateDir, 'deployed-release.json'), 'utf8')), target.candidate.record);
    assert.doesNotMatch(readFileSync(target.logFile, 'utf8'), /publication gate open/u);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('recovery before first API unit installation does not require a nonexistent service stop', () => {
  const target = fixture();
  const intentPath = path.join(target.stateDir, 'deploy-transaction.json');
  const intent = JSON.parse(readFileSync(intentPath, 'utf8'));
  writeFileSync(
    intentPath,
    JSON.stringify({ ...intent, hadUnit: false, gateWasOpen: false, gateHeldForActivation: false, releasePresent: false }),
  );
  writeFileSync(path.join(target.stateDir, 'deployed-release.json.tmp'), 'partial');
  rmSync(path.join(target.stateDir, 'rollback-api.container'));
  rmSync(path.join(target.stateDir, 'rollback-release.json'));
  target.env.CODEXIA_TEST_API_LOAD_STATE = 'not-found';
  target.env.CODEXIA_TEST_API_CONTAINER = 'absent';
  writeFileSync(target.env.CODEXIA_TEST_GATE_STATE_FILE, 'closed\n');
  try {
    const result = runRecovery(target);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /RECOVERED_PREVIOUS_RELEASE/u);
    assert.equal(existsSync(intentPath), false);
    assert.equal(existsSync(path.join(target.stateDir, 'deployed-release.json.tmp')), false);
    assert.equal(existsSync(path.join(target.quadletDir, 'codexia-api.container')), false);
    assert.doesNotMatch(readFileSync(target.logFile, 'utf8'), /stop codexia-api\.service/u);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('interrupted R3 completes partial publication closure before removing the unpublished API', () => {
  const target = fixture();
  const intentPath = path.join(target.stateDir, 'deploy-transaction.json');
  const intent = JSON.parse(readFileSync(intentPath, 'utf8'));
  writeFileSync(
    intentPath,
    JSON.stringify({
      ...intent,
      hadUnit: false,
      gateWasOpen: false,
      gateHeldForActivation: true,
      releasePresent: false,
      recoveryOperationId: 'restore-one',
      recoveryEvidenceSha256: 'c'.repeat(64),
    }),
  );
  writeFileSync(target.env.CODEXIA_TEST_GATE_STATE_FILE, 'partial\n');
  try {
    const blocked = runRecovery({ ...target, env: { ...target.env, CODEXIA_TEST_GATE_CLOSE_FAIL: 'true' } });
    assert.notEqual(blocked.status, 0);
    assert.equal(existsSync(intentPath), true);
    assert.doesNotMatch(readFileSync(target.logFile, 'utf8'), /stop codexia-api\.service/u);
    const result = runRecovery(target);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(intentPath), false);
    assert.equal(existsSync(path.join(target.quadletDir, 'codexia-api.container')), false);
    const calls = readFileSync(target.logFile, 'utf8');
    assert.match(calls, /codexia-api-gate close[\s\S]*stop codexia-api\.service[\s\S]*daemon-reload/u);
    assert.doesNotMatch(calls, /codexia-api-gate open/u);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('missing API unit with a running container keeps recovery intent and does not remove its Quadlet', () => {
  const target = fixture();
  const intentPath = path.join(target.stateDir, 'deploy-transaction.json');
  const intent = JSON.parse(readFileSync(intentPath, 'utf8'));
  writeFileSync(
    intentPath,
    JSON.stringify({ ...intent, hadUnit: false, gateWasOpen: false, gateHeldForActivation: false, releasePresent: false }),
  );
  rmSync(path.join(target.stateDir, 'rollback-api.container'));
  rmSync(path.join(target.stateDir, 'rollback-release.json'));
  target.env.CODEXIA_TEST_API_LOAD_STATE = 'not-found';
  target.env.CODEXIA_TEST_API_RUNNING = 'true';
  writeFileSync(target.env.CODEXIA_TEST_GATE_STATE_FILE, 'closed\n');
  try {
    const result = runRecovery(target);
    assert.equal(result.status, 1);
    assert.ok(existsSync(intentPath));
    assert.equal(existsSync(path.join(target.quadletDir, 'codexia-api.container')), true);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('systemd load-state lookup failure keeps recovery intent', () => {
  const target = fixture();
  target.env.CODEXIA_TEST_SHOW_FAIL = 'true';
  try {
    const result = runRecovery(target);
    assert.equal(result.status, 1);
    assert.ok(existsSync(path.join(target.stateDir, 'deploy-transaction.json')));
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('healthy candidate image cannot satisfy prior release recovery', () => {
  const target = fixture();
  target.env.CODEXIA_TEST_RUNNING_IMAGE = target.env.CODEXIA_TEST_CANDIDATE_IMAGE;
  try {
    const result = runRecovery(target);
    assert.equal(result.status, 1);
    assert.ok(existsSync(path.join(target.stateDir, 'deploy-transaction.json')));
    assert.deepEqual(JSON.parse(readFileSync(path.join(target.stateDir, 'deployed-release.json'), 'utf8')), target.candidate.record);
    assert.doesNotMatch(readFileSync(target.logFile, 'utf8'), /codexia-api-gate open/u);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('recovery refuses a release record that disagrees with its prior Quadlet', () => {
  const target = fixture();
  writeFileSync(path.join(target.stateDir, 'rollback-release.json'), `${JSON.stringify(target.candidate.record)}\n`);
  try {
    const result = runRecovery(target);
    assert.equal(result.status, 1);
    assert.ok(existsSync(path.join(target.stateDir, 'deploy-transaction.json')));
    assert.equal(readFileSync(path.join(target.quadletDir, 'codexia-api.container'), 'utf8'), target.candidate.unit);
    assert.equal(existsSync(target.logFile), false, 'recovery must validate snapshots before changing services');
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('older pending token deployment is preserved for recovery with its original release', () => {
  const target = fixture();
  try {
    const priorUnit = path.join(target.stateDir, 'rollback-api.container');
    const priorRelease = path.join(target.stateDir, 'rollback-release.json');
    writeFileSync(
      priorUnit,
      [
        `Image=${target.env.CODEXIA_TEST_PREVIOUS_IMAGE}`,
        'Environment=CODEXIA_AUTH_MODE=token',
        'Environment=CODEXIA_AUTH_TOKEN_FILE=/run/secrets/codexia-auth-token',
        '',
      ].join('\n'),
    );
    writeFileSync(priorRelease, JSON.stringify({ image: target.env.CODEXIA_TEST_PREVIOUS_IMAGE, authMode: 'token' }));
    const files = [
      priorUnit,
      priorRelease,
      path.join(target.stateDir, 'host.lock'),
      path.join(target.stateDir, 'deploy-transaction.json'),
      path.join(target.stateDir, 'deployed-release.json'),
      path.join(target.quadletDir, 'codexia-api.container'),
      target.candidate.settingsFile,
      target.previous.settingsFile,
    ];
    const before = files.map(file => readFileSync(file));
    const result = runRecovery(target);
    assert.equal(result.status, 1);
    assert.deepEqual(
      files.map(file => readFileSync(file)),
      before,
    );
    assert.equal(existsSync(target.logFile), false, 'no service or container command may run');
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('recovery rejects changed Better Auth settings before stopping services', () => {
  const target = fixture();
  try {
    writeFileSync(target.previous.settingsFile, 'CODEXIA_PUBLIC_ORIGIN=https://other.example.test\n');
    const result = runRecovery(target);
    assert.equal(result.status, 1);
    assert.ok(existsSync(path.join(target.stateDir, 'deploy-transaction.json')));
    assert.equal(existsSync(target.logFile), false);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('recovery rejects a Better Auth release whose settings digest differs from its Quadlet', () => {
  const target = fixture();
  writeFileSync(
    path.join(target.stateDir, 'rollback-release.json'),
    `${JSON.stringify({
      ...target.previous.record,
      authSettingsSha256: target.candidate.record.authSettingsSha256,
    })}\n`,
  );
  try {
    const result = runRecovery(target);
    assert.equal(result.status, 1);
    assert.ok(existsSync(path.join(target.stateDir, 'deploy-transaction.json')));
    assert.equal(existsSync(target.logFile), false, 'recovery validates auth identity before changing services');
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('committed transaction only cleans snapshots and does not switch a healthy release', () => {
  const target = fixture({ phase: 'committed' });
  try {
    const result = runRecovery(target);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /CLEANED_COMMITTED_TRANSACTION/u);
    assert.equal(readFileSync(path.join(target.quadletDir, 'codexia-api.container'), 'utf8'), target.candidate.unit);
    assert.deepEqual(JSON.parse(readFileSync(path.join(target.stateDir, 'deployed-release.json'), 'utf8')), target.candidate.record);
    assert.equal(existsSync(path.join(target.stateDir, 'deploy-transaction.json')), false);
    assert.equal(existsSync(path.join(target.stateDir, 'rollback-api.container')), false);
    assert.equal(existsSync(path.join(target.stateDir, 'rollback-release.json')), false);
    assert.doesNotMatch(readFileSync(target.logFile, 'utf8'), /systemctl --user (?:start|stop|reset-failed|daemon-reload)/u);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('committed recovery retains its evidence when the live release cannot be reconciled', async t => {
  const cases = {
    'live image is the prior release': ({ env }) => {
      env.CODEXIA_TEST_RUNNING_IMAGE = env.CODEXIA_TEST_PREVIOUS_IMAGE;
    },
    'healthy prior runtime, Quadlet and release record agree': ({ env, stateDir, quadletDir, previous }) => {
      env.CODEXIA_TEST_RUNNING_IMAGE = env.CODEXIA_TEST_PREVIOUS_IMAGE;
      writeFileSync(path.join(quadletDir, 'codexia-api.container'), previous.unit);
      writeFileSync(path.join(stateDir, 'deployed-release.json'), JSON.stringify(previous.record));
    },
    'candidate image is running with the prior runtime settings': ({ stateDir, quadletDir, previous, candidate }) => {
      const unit = previous.unit.replace(previous.record.image, candidate.record.image);
      writeFileSync(path.join(quadletDir, 'codexia-api.container'), unit);
      writeFileSync(
        path.join(stateDir, 'deployed-release.json'),
        JSON.stringify({
          ...previous.record,
          image: candidate.record.image,
        }),
      );
    },
    'the committed intent omits its candidate identity': ({ stateDir }) => {
      const intentPath = path.join(stateDir, 'deploy-transaction.json');
      const intent = JSON.parse(readFileSync(intentPath, 'utf8'));
      delete intent.candidateImage;
      writeFileSync(intentPath, JSON.stringify(intent));
    },
    'the restored release disagrees with its protected recovery evidence': ({ stateDir, candidate }) => {
      const intentPath = path.join(stateDir, 'deploy-transaction.json');
      const intent = JSON.parse(readFileSync(intentPath, 'utf8'));
      writeFileSync(
        intentPath,
        JSON.stringify({
          ...intent,
          hadUnit: false,
          gateWasOpen: false,
          gateHeldForActivation: true,
          releasePresent: false,
          recoveryOperationId: 'restore-one',
          recoveryEvidenceSha256: 'c'.repeat(64),
        }),
      );
      writeFileSync(
        path.join(stateDir, 'deployed-release.json'),
        JSON.stringify({
          ...candidate.record,
          recoveryOperationId: 'restore-one',
          recoveryEvidenceSha256: 'd'.repeat(64),
        }),
      );
    },
    'live image is unhealthy': ({ env }) => {
      env.CODEXIA_TEST_HEALTH = 'unhealthy';
    },
    'API service is inactive': ({ env }) => {
      env.CODEXIA_TEST_API_ACTIVE = 'false';
    },
    'loaded API uses another Quadlet': ({ env, quadletDir }) => {
      env.CODEXIA_TEST_API_SOURCE_PATH = path.join(quadletDir, 'other.container');
    },
    'release record disagrees with the Quadlet': ({ stateDir, previous }) => {
      writeFileSync(path.join(stateDir, 'deployed-release.json'), JSON.stringify(previous.record));
    },
    'runtime settings changed': ({ candidate }) => {
      writeFileSync(candidate.settingsFile, 'CODEXIA_PUBLIC_ORIGIN=https://other.example.test\n');
    },
  };
  for (const [scenario, change] of Object.entries(cases)) {
    await t.test(scenario, () => {
      const target = fixture({ phase: 'committed' });
      try {
        change(target);
        const files = ['deploy-transaction.json', 'deployed-release.json', 'rollback-api.container', 'rollback-release.json'].map(name =>
          path.join(target.stateDir, name),
        );
        files.push(path.join(target.quadletDir, 'codexia-api.container'), target.candidate.settingsFile);
        const before = files.map(file => readFileSync(file));
        const result = runRecovery(target);
        assert.equal(result.status, 1, result.stderr);
        assert.doesNotMatch(result.stdout, /CLEANED_COMMITTED_TRANSACTION/u);
        assert.deepEqual(
          files.map(file => readFileSync(file)),
          before,
        );
        if (existsSync(target.logFile)) {
          assert.doesNotMatch(readFileSync(target.logFile, 'utf8'), /systemctl --user (?:start|stop|reset-failed|daemon-reload)/u);
        }
      } finally {
        rmSync(target.root, { recursive: true, force: true });
      }
    });
  }
});

test('CLI-10 cannot recover transaction evidence from another repository ID', () => {
  const target = fixture();
  try {
    const result = spawnSync('node', [recoveryScript.pathname, 'recover'], {
      encoding: 'utf8',
      env: { ...target.env, CODEXIA_TARGET_REPOSITORY_ID: '818' },
    });
    assert.equal(result.status, 1);
    assert.equal(existsSync(target.logFile), false);
    assert.equal(existsSync(path.join(target.stateDir, 'deploy-transaction.json')), true);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('host lock is exclusive across native lifecycle and protected backup transaction processes', async t => {
  const target = fixture();
  t.after(() => rmSync(target.root, { recursive: true, force: true }));
  const lock = path.join(target.stateDir, 'host.lock');
  // Event-driven synchronisation: the marker is printed only after flock owns
  // the same inode used by the native lifecycle and backup executor.
  const holder = spawn('flock', ['--exclusive', lock, 'sh', '-c', 'printf "LOCKED\n"; read answer'], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => holder.kill('SIGKILL'));
  const [chunk] = await once(holder.stdout, 'data', { signal: AbortSignal.timeout(10000) });
  assert.match(chunk.toString(), /LOCKED/u);
  const before = readFileSync(path.join(target.stateDir, 'deploy-transaction.json'), 'utf8');
  const blocked = runRecovery(target);
  assert.notEqual(blocked.status, 0, 'a second writer cannot enter the protected state machine');
  assert.equal(readFileSync(path.join(target.stateDir, 'deploy-transaction.json'), 'utf8'), before);
  assert.equal(existsSync(target.logFile), false, 'blocked admission never calls services');
  holder.stdin.end('release\n');
  await once(holder, 'exit', { signal: AbortSignal.timeout(10000) });
  const resumed = runRecovery(target);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /RECOVERED_PREVIOUS_RELEASE/u);
});

test('publication fence failure preserves the candidate and journal without stopping either writer', () => {
  const target = fixture();
  target.env.CODEXIA_TEST_GATE_CLOSE_FAIL = 'true';
  try {
    const pending = path.join(target.stateDir, 'deploy-transaction.json');
    const before = readFileSync(pending, 'utf8');
    const unit = readFileSync(path.join(target.quadletDir, 'codexia-api.container'), 'utf8');
    const result = runRecovery(target);
    assert.notEqual(result.status, 0, 'failed gate closure must fail the entire recovery');
    assert.equal(readFileSync(pending, 'utf8'), before, 'recovery intent must remain retriable');
    assert.equal(readFileSync(path.join(target.quadletDir, 'codexia-api.container'), 'utf8'), unit);
    assert.equal(readFileSync(target.env.CODEXIA_TEST_GATE_STATE_FILE, 'utf8'), 'open\n');
    const calls = readFileSync(target.logFile, 'utf8');
    assert.match(calls, /sudo -n \/usr\/local\/sbin\/codexia-api-gate close/u);
    assert.doesNotMatch(
      calls,
      /systemctl --user (stop|start) codexia-api\.service/u,
      'writer mutation is forbidden until the publication gate has closed',
    );
    assert.doesNotMatch(calls, /sudo -n \/usr\/local\/sbin\/codexia-api-gate open/u);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});

test('completed recovery is idempotent and never reopens or restarts an already restored writer', () => {
  const target = fixture();
  try {
    const recovered = runRecovery(target);
    assert.equal(recovered.status, 0, recovered.stderr);
    const before = readFileSync(target.logFile, 'utf8');
    const unit = readFileSync(path.join(target.quadletDir, 'codexia-api.container'), 'utf8');
    const release = readFileSync(path.join(target.stateDir, 'deployed-release.json'), 'utf8');
    const repeated = runRecovery(target);
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.equal(readFileSync(target.logFile, 'utf8'), before, 'no external commands on a clean recovery');
    assert.equal(readFileSync(path.join(target.quadletDir, 'codexia-api.container'), 'utf8'), unit);
    assert.equal(readFileSync(path.join(target.stateDir, 'deployed-release.json'), 'utf8'), release);
  } finally {
    rmSync(target.root, { recursive: true, force: true });
  }
});
