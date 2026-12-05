import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const { parse } = require('yaml');
const workflow = parse(readFileSync(new URL('../../../.github/workflows/backend-release.yml', import.meta.url), 'utf8'));
const handoff = parse(readFileSync(new URL('../../../.github/workflows/backend-deployment-handoff.yml', import.meta.url), 'utf8'));
const preflight = parse(readFileSync(new URL('../../../.github/workflows/production-preflight.yml', import.meta.url), 'utf8'));
const site = parse(readFileSync(new URL('../../../deploy/ansible/site.yml', import.meta.url), 'utf8'))[0];
const transactionTasks = parse(readFileSync(new URL('../../../deploy/ansible/deploy-transaction.yml', import.meta.url), 'utf8'));

test('pull request backend validation cannot obtain production credentials or deploy', () => {
  const validation = workflow.jobs['build-test'];
  assert.ok(validation, 'backend PR validation job is required');
  assert.equal(validation.environment, undefined, 'PR validation must not attach a production Environment');
  assert.equal(validation.permissions['id-token'], undefined, 'PR validation must not receive a production identity');
  for (const step of validation.steps) {
    for (const value of Object.values(step.env ?? {})) {
      assert.doesNotMatch(String(value), /secrets\./u, 'PR validation must not read GitHub Environment secrets');
    }
  }
});

test('production deployment consumes the verified Full digest and provenance certificate after main publication', () => {
  const deploy = handoff.jobs['deploy-production'];
  assert.ok(deploy, 'certified production deployment job is required');
  assert.match(deploy.if, /github\.event_name == 'workflow_run'/u);
  assert.match(deploy.if, /github\.event\.workflow_run\.event == 'workflow_run'/u);
  assert.match(deploy.if, /github\.event\.workflow_run\.head_branch == 'main'/u);
  assert.match(deploy.if, /needs\.verify-handoff\.outputs\.certified-full-image != ''/u);
  assert.match(deploy.if, /needs\.verify-handoff\.outputs\.deployment-certificate != ''/u);

  const ssh = deploy.steps.find(step => step.run === 'bash deploy/ansible/prepare-deploy-ssh.sh');
  assert.ok(ssh, 'production deployment must prepare its dedicated SSH key and pinned host key');
  assert.equal(ssh.env.CODEXIA_DEPLOY_SSH_PRIVATE_KEY, '${{ secrets.CODEXIA_DEPLOY_SSH_PRIVATE_KEY }}');
  assert.equal(ssh.env.CODEXIA_DEPLOY_SSH_KNOWN_HOSTS, '${{ vars.CODEXIA_DEPLOY_SSH_KNOWN_HOSTS }}');
  assert.equal(ssh.env.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET, '${{ vars.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET }}');
  assert.equal(ssh.run, 'bash deploy/ansible/prepare-deploy-ssh.sh');

  const liveUi = deploy.steps.find(step => step.run === 'node scripts/release/frontend/verify-compatibility.mjs backend-preflight');
  assert.ok(liveUi, 'the job must admit the deployed frontend against the verified backend epoch before deployment');
  assert.equal(liveUi.env.CODEXIA_ACCESS_CLIENT_ID, '${{ secrets.CODEXIA_ACCESS_CLIENT_ID }}');
  assert.equal(liveUi.env.CODEXIA_EXPECTED_BACKEND_API_EPOCH, '${{ needs.verify-handoff.outputs.certified-full-api-epoch }}');
  assert.equal(liveUi.run, 'node scripts/release/frontend/verify-compatibility.mjs backend-preflight');
  const ansible = deploy.steps.find(step => step.run?.includes('ansible-playbook') && step.run.includes('deploy/ansible/site.yml'));
  assert.ok(ansible, 'production deployment must apply the digest through Ansible');
  assert.equal(ansible.env.CODEXIA_CERTIFIED_FULL_IMAGE, '${{ needs.verify-handoff.outputs.certified-full-image }}');
  assert.equal(ansible.env.CODEXIA_PROFILE, 'full');
  assert.doesNotMatch(JSON.stringify(ansible), /BACKUP_(DESTINATION|AGE_RECIPIENT)|codexia_backup_/u);
  assert.equal(ansible.env.CODEXIA_DEPLOYMENT_CERTIFICATE_B64, '${{ needs.verify-handoff.outputs.deployment-certificate }}');
  assert.equal(ansible.env.CODEXIA_INITIAL_INSTALL_APPROVED, "${{ vars.CODEXIA_INITIAL_INSTALL_APPROVED || 'false' }}");
  assert.equal(ansible.env.CODEXIA_DATABASE_INITIALIZATION_APPROVED, "${{ vars.CODEXIA_DATABASE_INITIALIZATION_APPROVED || 'false' }}");
  assert.equal(ansible.env.CODEXIA_DATABASE_ADOPTION_APPROVED, "${{ vars.CODEXIA_DATABASE_ADOPTION_APPROVED || 'false' }}");
});

test('the convergence step forwards the certified identity, private certificate and typed approvals to Ansible', t => {
  const converge = handoff.jobs['deploy-production'].steps.find(step => step.run?.includes('ansible-playbook') && step.run.includes('deploy/ansible/site.yml'));
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-handoff-converge-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'codexia-ansible', 'bin');
  const invocation = path.join(directory, 'ansible-invocation');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'ansible-playbook'), '#!/bin/bash\nprintf "%s\\n" "$@" > "$RUNNER_TEMP/ansible-invocation"\n', { mode: 0o700 });
  symlinkSync(process.execPath, path.join(bin, 'node'));
  for (const command of ['base64', 'cat', 'chmod']) {
    const lookup = spawnSync('sh', ['-c', 'command -v "$1"', 'sh', command], { encoding: 'utf8' });
    assert.ifError(lookup.error);
    assert.equal(lookup.status, 0, `${command} must be installed`);
    symlinkSync(lookup.stdout.trim(), path.join(bin, command));
  }

  mkdirSync(path.join(directory, 'scripts', 'github'), { recursive: true });
  writeFileSync(path.join(directory, 'scripts', 'github', 'repository.mjs'),
    readFileSync(new URL('../../github/repository.mjs', import.meta.url)));
  const digest = `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`;
  const verified = 'b'.repeat(40);
  const producer = 'c'.repeat(40);
  const certificateBytes = Buffer.from('{"fixture":"certified release receipt"}\n');
  const admitted = {
    PATH: bin,
    RUNNER_TEMP: directory,
    GITHUB_STEP_SUMMARY: path.join(directory, 'summary'),
    GITHUB_REPOSITORY: 'yohn-jp/codexia', GITHUB_REPOSITORY_ID: '401', GITHUB_REPOSITORY_OWNER_ID: '502',
    CODEXIA_CERTIFIED_FULL_IMAGE: digest,
    CODEXIA_DEPLOYMENT_CERTIFICATE_B64: certificateBytes.toString('base64'),
    CODEXIA_VERIFIED_MAIN_SHA: verified,
    CODEXIA_SOURCE_SHA: producer,
    CODEXIA_PROFILE: 'full',
    CODEXIA_DEPLOYED_UI_EPOCH: '17',
    CODEXIA_INITIAL_INSTALL_APPROVED: 'true',
    CODEXIA_DATABASE_INITIALIZATION_APPROVED: 'false',
    CODEXIA_DATABASE_ADOPTION_APPROVED: 'false',
  };
  for (const [key, value] of Object.entries({
    CODEXIA_CERTIFIED_FULL_IMAGE: 'ghcr.io/yohn-jp/codexia-backend:latest',
    CODEXIA_DEPLOYMENT_CERTIFICATE_B64: '',
    CODEXIA_VERIFIED_MAIN_SHA: 'main',
    CODEXIA_SOURCE_SHA: 'main',
    CODEXIA_DEPLOYED_UI_EPOCH: '0',
    CODEXIA_INITIAL_INSTALL_APPROVED: 'yes',
    CODEXIA_DATABASE_INITIALIZATION_APPROVED: 'yes',
    CODEXIA_DATABASE_ADOPTION_APPROVED: 'yes',
  })) {
    const result = spawnSync('/bin/bash', ['-c', converge.run], {
      cwd: directory, env: { ...admitted, [key]: value }, encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, `invalid ${key} must be rejected`);
    assert.equal(existsSync(invocation), false, `invalid ${key} reached Ansible`);
  }

  for (const [installApproved, databaseApproved] of [[false, false], [true, false], [false, true], [true, true]]) {
    rmSync(invocation, { force: true });
    const env = {
      ...admitted,
      CODEXIA_INITIAL_INSTALL_APPROVED: String(installApproved),
      CODEXIA_DATABASE_INITIALIZATION_APPROVED: String(databaseApproved),
    };
    const result = spawnSync('/bin/bash', ['-c', converge.run], { cwd: directory, env, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(invocation, 'utf8').trimEnd().split('\n');
    assert.equal(args.length, 5);
    assert.equal(args[0], '-i');
    assert.equal(args[2], 'deploy/ansible/site.yml');
    assert.equal(args[3], '--extra-vars');
    assert.match(args[4], /^@/u);

    const inventory = parse(readFileSync(args[1], 'utf8'));
    assert.equal(inventory.all.hosts.codexia.codexia_stage, 'deploy');
    const { codexia_deployment_certificate_file: certificate, ...variables } =
      JSON.parse(readFileSync(args[4].slice(1), 'utf8'));
    assert.deepEqual(readFileSync(certificate), certificateBytes);
    assert.equal(statSync(certificate).mode & 0o777, 0o600);
    assert.deepEqual(variables, {
      codexia_image: digest,
      codexia_source_sha: producer,
      codexia_profile: 'full',
      codexia_verified_main_sha: verified,
      codexia_deployed_ui_epoch: 17,
      codexia_initial_install_approved: false,
      codexia_database_initialization_approved: false,
      codexia_database_adoption_approved: false,
    });
  }

  rmSync(invocation, { force: true });
  const manual = {
    ...admitted, CODEXIA_MANUAL_ACTIVATION: 'true', CODEXIA_DATABASE_INITIALIZATION_APPROVED: 'true',
    CODEXIA_BACKUP_DESTINATION: '', CODEXIA_BACKUP_AGE_RECIPIENT: '',
    GITHUB_SHA: 'd'.repeat(40), GITHUB_REPOSITORY: 'yohn-jp/codexia',
  };
  writeFileSync(path.join(bin, 'gh'), '#!/bin/bash\nprintf "%s\\n" "$GITHUB_SHA"\n', { mode: 0o700 });
  let result = spawnSync('/bin/bash', ['-c', converge.run], { cwd: directory, env: manual, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(invocation), false, 'manual invocation needs the verified R6 receipt');
  const binding = {
    hostId: 'a'.repeat(64), clusterId: '123', databaseOid: '456', settingsSha256: 'b'.repeat(64),
    ownerBindingSha256: 'sha256:' + 'c'.repeat(64), notBeforeMs: 1, notAfterMs: 2,
  };
  writeFileSync(path.join(directory, 'codexia-first-activation.json'), JSON.stringify(binding), { mode: 0o600 });
  result = spawnSync('/bin/bash', ['-c', converge.run], { cwd: directory, env: manual, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const vars = JSON.parse(readFileSync(path.join(directory, 'codexia-deploy-vars.json'), 'utf8'));
  assert.deepEqual(vars.codexia_expected_first_activation, binding);
  assert.equal(vars.codexia_backup_destination, undefined);
  assert.equal(vars.codexia_backup_recipient, undefined);
  assert.equal(vars.codexia_initial_install_approved, true);
  assert.equal(vars.codexia_database_initialization_approved, true);

  rmSync(invocation);
  const recovery = { ...manual, CODEXIA_FIRST_ACTIVATION_APPROVAL: 'PUBLISH_RESTORED_CODEXIA_BACKEND' };
  result = spawnSync('/bin/bash', ['-c', converge.run], { cwd: directory, env: recovery, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(invocation), false, 'R3 cannot use a verified R6 receipt');
  const restored = { ...binding, operationId: 'restore-fixture', evidenceSha256: 'c'.repeat(64) };
  writeFileSync(path.join(directory, 'codexia-recovery-activation.json'), JSON.stringify(restored), { mode: 0o600 });
  result = spawnSync('/bin/bash', ['-c', converge.run], { cwd: directory, env: recovery, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const recoveryVars = JSON.parse(readFileSync(path.join(directory, 'codexia-deploy-vars.json'), 'utf8'));
  assert.deepEqual(recoveryVars.codexia_expected_recovery_activation, restored);
  assert.equal(recoveryVars.codexia_expected_first_activation, undefined);
  assert.equal(recoveryVars.codexia_initial_install_approved, false);
  assert.equal(recoveryVars.codexia_database_initialization_approved, false);

  // An existing Better Auth owner is adopted through an independent reviewed
  // receipt and distinct approval; the fresh-install flags must stay false.
  rmSync(invocation);
  const adoption = { ...manual, CODEXIA_FIRST_ACTIVATION_APPROVAL: 'ADOPT_EXISTING_CODEXIA_BACKEND',
    CODEXIA_INITIAL_INSTALL_APPROVED: 'false', CODEXIA_DATABASE_INITIALIZATION_APPROVED: 'false',
    CODEXIA_DATABASE_ADOPTION_APPROVED: 'true' };
  result = spawnSync('/bin/bash', ['-c', converge.run], { cwd: directory, env: adoption, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, 'adoption cannot consume the first-install R6 receipt');
  assert.equal(existsSync(invocation), false);
  const adopted = { ...binding, preservationSha256: 'd'.repeat(64), secretSetSha256: 'e'.repeat(64) };
  writeFileSync(path.join(directory, 'codexia-adopt-activation.json'), JSON.stringify(adopted), { mode: 0o600 });
  result = spawnSync('/bin/bash', ['-c', converge.run], { cwd: directory, env: adoption, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const adoptionVars = JSON.parse(readFileSync(path.join(directory, 'codexia-deploy-vars.json'), 'utf8'));
  assert.deepEqual(adoptionVars.codexia_expected_adopt_activation, adopted);
  assert.equal(adoptionVars.codexia_database_adoption_approved, true);
  assert.equal(adoptionVars.codexia_initial_install_approved, false);
  assert.equal(adoptionVars.codexia_database_initialization_approved, false);
});

// Tests here verify external wiring, authorizations, and emitted task contracts.
// Host state transitions belong to recovery.test.mjs and the disposable rootless
// App/Auth lifecycle workflow. Never use source-code text offsets as a proxy for
// a safety property: function signatures and helper extraction are not contracts.
test('production and disposable deployments execute the same protected native lifecycle', () => {
  const deployment = parse(readFileSync(new URL('../../../deploy/ansible/deploy.yml', import.meta.url), 'utf8'));
  const disposable = parse(readFileSync(new URL('../../../deploy/ansible/deploy-lifecycle-fixture.yml', import.meta.url), 'utf8'));
  for (const playbook of [deployment, disposable]) {
    assert.ok(playbook.some(task => task['ansible.builtin.include_tasks'] === 'deploy-transaction.yml'),
      'production and fixture must reach the same certified transaction');
  }
  assert.equal(transactionTasks[0]['ansible.builtin.include_tasks'], 'deploy-prepare.yml');
  const transaction = transactionTasks.find(task => task['ansible.builtin.command']?.argv?.at(-1) === 'deploy');
  assert.ok(transaction, 'the native deployment transaction must be invoked');
  const command = transaction['ansible.builtin.command'];
  assert.equal(command.argv[0], 'node');
  assert.match(command.argv[1], /codexia-lifecycle\.mjs$/u);
  assert.ok(command.stdin && typeof command.stdin === 'string', 'the admitted plan is passed on stdin');
  assert.equal(transaction.no_log, true, 'secrets and approval inputs cannot leak into CI logs');
  assert.equal(transaction.failed_when, false, 'only the allowlisted failure reporter may expose deployment failures');
  assert.equal(transaction['ansible.builtin.shell'], undefined, 'no second shell transaction authority');
  const recovery = parse(readFileSync(new URL('../../../deploy/ansible/deploy-prepare.yml', import.meta.url), 'utf8'));
  const recoveryIndex = recovery.findIndex(task => task['ansible.builtin.script']?.includes('lifecycle.mjs recover'));
  const installIndex = recovery.findIndex(task =>
    task['ansible.builtin.copy']?.dest?.includes('/codexia-lifecycle.mjs'));
  assert.ok(recoveryIndex >= 0 && installIndex > recoveryIndex,
    'an interrupted transaction must be recovered from reviewed source before replacing the installed program');
  const reporter = transactionTasks.find(task => task['ansible.builtin.fail']?.msg?.includes('Deployment transaction failed'));
  assert.ok(reporter, 'a failed candidate must not become a successful deployment');
  assert.match(reporter.when, /codexia_deploy_transaction\.rc/u);
  assert.doesNotMatch(reporter['ansible.builtin.fail'].msg, /codexia_deploy_transaction\.stderr\s*\}\}/u,
    'raw error output must not expose service credentials');
});

test('explicit first activation approval is required by the Ansible admission boundary', () => {
  const approval = transactionTasks.find(task => Array.isArray(task['ansible.builtin.assert']?.that) && task['ansible.builtin.assert'].that.some(rule =>
    rule.includes('codexia_initial_install_approved')));
  assert.ok(approval, 'fresh installation needs explicit approval');
  assert.ok(approval['ansible.builtin.assert'].that.some(rule => rule.includes('codexia_database_initialization_approved')));
  assert.ok(approval['ansible.builtin.assert'].that.some(rule => rule.includes('codexia_expected_first_activation')));
  const deploy = handoff.jobs['deploy-production'];
  assert.equal(deploy.concurrency.group, 'codexia-production');
  const admit = deploy.steps.find(step => step.run?.includes('activate-backend.mjs admit'));
  const apply = deploy.steps.find(step => step.run?.includes('ansible-playbook') &&
    step.run.includes('deploy/ansible/site.yml'));
  assert.ok(admit && apply && deploy.steps.indexOf(admit) < deploy.steps.indexOf(apply),
    'protected production admission runs after entering the queue, before application');
});

test('actual approval-window predicate accepts both boundaries and rejects invalid windows', async () => {
  const { approvedWindow } = await import('../../../deploy/ansible/lifecycle.mjs');
  const approval = { notBeforeMs: 1000, notAfterMs: 2000 };
  assert.doesNotThrow(() => approvedWindow(approval, 1000));
  assert.doesNotThrow(() => approvedWindow(approval, 2000));
  assert.throws(() => approvedWindow(approval, 999));
  assert.throws(() => approvedWindow(approval, 2001));
  assert.throws(() => approvedWindow({ notBeforeMs: 2000, notAfterMs: 1000 }, 1500));
  assert.throws(() => approvedWindow({ notBeforeMs: 0, notAfterMs: 2000 }, 1500));
});

test('production admission uses the canonical base-runtime source and private network contract', () => {
  const preflight = transactionTasks.find(task =>
    task['ansible.builtin.include_tasks'] === 'verify-deploy-base-runtime.yml');
  assert.ok(preflight, 'base runtime admission cannot be bypassed');
  assert.equal(preflight.when, 'not (codexia_lifecycle_fixture | default(false) | bool)');
  const checks = parse(readFileSync(new URL('../../../deploy/ansible/verify-deploy-base-runtime.yml', import.meta.url), 'utf8'));
  const base = checks.find(task => task['ansible.builtin.stat']?.loop?.includes('codexia-db.container')) ??
    checks.find(task => task.loop?.includes('codexia-db.container'));
  assert.ok(base, 'canonical PostgreSQL Quadlet must be inspected');
  assert.ok(checks.some(task => task['ansible.builtin.include_tasks'] === 'verify-base-db-container.yml'),
    'PostgreSQL checks have one owner');
  const cloudflared = checks.find(task => task['ansible.builtin.command']?.argv?.includes('codexia-cloudflared.service'));
  assert.ok(cloudflared, 'management connector has its own liveness check');
  const privateNetwork = checks.find(task => task['ansible.builtin.command']?.argv?.includes('codexia-data'));
  assert.ok(privateNetwork, 'production private Podman network isolation must be checked');
});

test('auth configuration is staged before launch, with secret checks and canonical initialization', () => {
  const installGuard = transactionTasks.find(task => Array.isArray(task['ansible.builtin.assert']?.that) && task['ansible.builtin.assert'].that.some(rule =>
    rule.includes('CODEXIA_OIDC_')));
  assert.ok(installGuard, 'OIDC public configuration must be checked at admission');
  const secretProof = transactionTasks.find(task => {
    const argv = task['ansible.builtin.command']?.argv;
    return typeof argv === 'string' && argv.includes('codexia_auth_secret_names') &&
      argv.includes('podman') && argv.includes('secret') && argv.includes('inspect');
  });
  assert.ok(secretProof, 'Podman must inspect every required secret by name');
  assert.equal(secretProof.no_log, true, 'secret admission results stay private');
  assert.match(secretProof.failed_when, /codexia_auth_secret_names/u,
    'missing or replaced Podman secrets must prevent API activation');
  const candidate = transactionTasks.find(task =>
    task['ansible.builtin.copy']?.dest?.includes('codexia_candidate_unit_filename'));
  assert.ok(candidate, 'a digest-specific candidate is prepared outside the running writer');
  const authRuntime = parse(readFileSync(new URL('../../../deploy/ansible/auth-runtime.yml', import.meta.url), 'utf8'));
  const initialize = authRuntime.findIndex(task =>
    task['ansible.builtin.command']?.argv?.includes('initialize-application'));
  const converge = authRuntime.findIndex(task =>
    task['ansible.builtin.command']?.argv?.includes('converge'));
  assert.ok(initialize >= 0 && converge > initialize,
    'application ledger initialization must precede Better Auth convergence');
  const quadlet = readFileSync(new URL('../../../deploy/quadlet/codexia-api.container', import.meta.url), 'utf8');
  assert.match(quadlet, /^Environment=CODEXIA_AUTH_MODE=better-auth$/mu);
  assert.doesNotMatch(quadlet, /CODEXIA_AUTH_TOKEN|codexia-auth-token/u);
  assert.match(quadlet, /^ContainerName=codexia-api$/mu);
  assert.match(quadlet, /^PublishPort=127\.0\.0\.1:18081:3000\/tcp$/mu);
  const socket = readFileSync(new URL('../../../deploy/systemd/codexia-api.socket', import.meta.url), 'utf8');
  assert.match(socket, /^ListenStream=127\.0\.0\.1:18080$/mu);
});

test('both first-owner launchers require a clean API target under the deployment lock', t => {
  const home = mkdtempSync(path.join(tmpdir(), 'codexia-first-owner-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, '.local/bin');
  const state = path.join(home, '.local/state/codexia-deploy');
  const quadlet = path.join(home, '.config/containers/systemd');
  const auth = path.join(home, '.config/codexia-auth');
  for (const dir of [bin, state, quadlet, auth]) mkdirSync(dir, { recursive: true });
  const guard = path.join(bin, 'codexia-require-clean-api-target');
  copyFileSync(new URL('../../../deploy/ansible/require-clean-api-target.mjs', import.meta.url), guard);
  chmodSync(guard, 0o700);
  const mock = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  mock('id', 'echo codexia');
  mock('podman', `case "$1 $2" in
    'info --format') echo true;;
    'container exists') if [ "$3" = codexia-tunnel ]; then exit 1; else exit "$CONTAINER_STATUS"; fi;;
    'inspect --format') echo healthy;;
    'run --rm')
      flock --nonblock "$HOME/.local/state/codexia-deploy/host.lock" true && exit 89
      echo "STARTED $*";;
    *) exit 90;;
  esac`);
  mock('sudo', `[ "$*" = '-n /usr/local/sbin/codexia-api-gate status' ] && echo "$GATE_STATE"`);
  mock('systemctl', `case "$1 $2" in
    'is-active codexia-cloudflared.service') echo "$MANAGEMENT_STATE";;
    '--user show') printf '%s\\n' "$UNIT_STATE"; exit "$UNIT_STATUS";;
    '--user is-active') exit 0;;
    *) exit 90;;
  esac`);
  writeFileSync(path.join(auth, 'runtime.env'), [
    'CODEXIA_AUTH_PASSKEY_BOOTSTRAP_OWNER_ID=owner',
    'CODEXIA_AUTH_PASSKEY_BOOTSTRAP_OWNER_EMAIL=owner@example.test',
    'CODEXIA_AUTH_PASSKEY_BOOTSTRAP_OWNER_NAME=Owner',
  ].join('\n'), { mode: 0o600 });
  writeFileSync(path.join(auth, 'bootstrap.env'), [
    'CODEXIA_AUTH_BOOTSTRAP_ORIGIN=https://setup.example.test',
  ].join('\n'), { mode: 0o600 });
  for (const file of ['tls.crt', 'tls.key']) writeFileSync(path.join(auth, file), '', { mode: 0o600 });
  const env = {
    ...process.env, HOME: home, PATH: bin + path.delimiter + process.env.PATH,
    CODEXIA_IMAGE_REPOSITORY: 'ghcr.io/yohn-jp/codexia-backend',
    GATE_STATE: 'closed', MANAGEMENT_STATE: 'active',
    CONTAINER_STATUS: '1', UNIT_STATUS: '4', UNIT_STATE: 'LoadState=not-found\nActiveState=inactive',
  };
  const image = 'ghcr.io/yohn-jp/codexia-backend@sha256:' + 'a'.repeat(64);
  const unit = path.join(quadlet, 'codexia-api.container');
  for (const [source, cli] of [
    ['bootstrap-auth-registration.sh', 'bootstrap-auth.js'],
    ['grant-passkey-owner.sh', 'grant-passkey-owner.js'],
  ]) {
    const script = new URL('../../../deploy/ansible/' + source, import.meta.url).pathname;
    const run = (overrides = {}) => spawnSync('bash', [script, '--apply', image], {
      env: { ...env, ...overrides }, encoding: 'utf8',
    });
    for (const missingUnitStatus of ['0', '4']) {
      const fresh = run({ UNIT_STATUS: missingUnitStatus });
      assert.equal(fresh.status, 0, fresh.stderr);
      assert.ok(fresh.stdout.includes('STARTED ') && fresh.stdout.includes(cli));
    }
    const refused = overrides => {
      const result = run(overrides);
      assert.equal(result.status, 1, result.stderr);
      assert.doesNotMatch(result.stdout, /STARTED/u);
    };
    refused({ CONTAINER_STATUS: '0' }); // Includes a stopped container with no remaining unit.
    refused({ CONTAINER_STATUS: '125' });
    refused({ GATE_STATE: 'open' });
    refused({ GATE_STATE: 'closed ' }); // Noncanonical whitespace cannot bypass the publication gate.
    refused({ MANAGEMENT_STATE: 'inactive' });
    refused({ MANAGEMENT_STATE: 'active ' });
    refused({ UNIT_STATE: '', UNIT_STATUS: '1' }); // Unreachable user manager.
    refused({ UNIT_STATE: 'LoadState=loaded\nActiveState=inactive', UNIT_STATUS: '0' });
    refused({ UNIT_STATE: 'LoadState=not-found\nActiveState=active', UNIT_STATUS: '0' });
    writeFileSync(unit, 'Environment=CODEXIA_AUTH_TOKEN_FILE=/run/secrets/codexia-auth-token\n');
    refused({ CONTAINER_STATUS: '0', UNIT_STATE: 'LoadState=loaded\nActiveState=active', UNIT_STATUS: '0' });
    rmSync(unit);
    for (const marker of [unit, ...['deploy-transaction.json', 'deployed-release.json', 'rollback-api.container'].map(name => path.join(state, name))]) {
      symlinkSync('missing', marker);
      refused({});
      rmSync(marker);
    }
    // Preserve the prior clean-slot contract: unrelated temporary paths
    // are not active recovery markers and must not block first enrollment.
    for (const name of ['rollback-api.container.tmp', 'rollback-release.json.tmp', 'backup-transaction.tmp']) {
      const extra = path.join(state, name);
      writeFileSync(extra, 'unrelated');
      const admitted = run();
      assert.equal(admitted.status, 0, admitted.stderr);
      rmSync(extra);
    }
  }
});

test('the isolated registration launcher admits only complete OIDC or Passkey bootstrap tuples', () => {
  const launcher = readFileSync(new URL('../../../deploy/ansible/bootstrap-auth-registration.sh', import.meta.url), 'utf8');
  const validTuple = launcher.match(/^\s*!\s*\{\s*(\[\[[\s\S]*?\]\]\s*\|\|\s*\[\[[\s\S]*?\]\])\s*;\s*\}; then$/m);
  assert.ok(validTuple, 'the launcher must reject the valid-tuple predicate, not reject valid settings');
  const check = (runtimeOidc, bootstrapSubject, passkeyFields) => spawnSync('bash', ['-euc',
    `runtime_oidc=${runtimeOidc}; bootstrap_subject=${bootstrapSubject}; passkey_fields=${passkeyFields}; if { ${validTuple[1]}; }; then exit 0; else exit 1; fi`,
  ], { encoding: 'utf8' });
  for (const tuple of [['true', 'true', 0], ['false', 'false', 3]]) {
    assert.equal(check(...tuple).status, 0, `valid registration tuple was rejected: ${tuple.join('/')}`);
  }
  for (const tuple of [['true', 'false', 0], ['false', 'false', 2], ['true', 'true', 3]]) {
    assert.equal(check(...tuple).status, 1, `invalid registration tuple was accepted: ${tuple.join('/')}`);
  }
});

test('the recovery launcher audits sanitized counts without sending its one-use grant to the host journal', () => {
  const launcher = readFileSync(new URL('../../../deploy/ansible/grant-passkey-owner-recovery.sh', import.meta.url), 'utf8');
  const projection = launcher.match(/jq -ce '([^']+)'/u)?.[1];
  assert.ok(projection, 'the launcher must project a dedicated host audit event');
  assert.match(projection, /event:"passkey-owner-recovery"/u);
  assert.match(projection, /ownerId|owner_id/u);
  assert.match(projection, /sessionsRevoked/u);
  assert.match(projection, /accessGrantsRevoked/u);
  assert.match(projection, /refreshGrantsRevoked/u);
  assert.doesNotMatch(projection, /recoveryToken|\.token|token:/u, 'the journal projection must omit the one-use grant');
  assert.match(launcher, /logger --tag codexia-passkey-recovery/u);
  assert.match(launcher, /durably recorded in PostgreSQL/u);
});

test('production lifecycle preflight establishes Cloudflare SSH only for main in a protected Environment', () => {
  const job = preflight.jobs['lifecycle-host'];
  assert.match(job.if, /github.ref == 'refs\/heads\/main'/u, 'PR refs must not receive the deployment SSH secret');
  assert.match(job.if, /github.event.repository.name == 'codexia'/u);
  assert.match(job.if, /github.event.repository.default_branch == 'main'/u);
  assert.equal(job.permissions['id-token'], undefined, 'management uses a scoped Access Service Token');
  assert.ok(job.environment.includes('codexia-bootstrap') && job.environment.includes('codexia-production'));
  const ssh = job.steps.find(step => step.run === 'bash deploy/ansible/prepare-deploy-ssh.sh');
  assert.ok(ssh);
  assert.equal(ssh.env.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET, '${{ vars.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET }}');
  assert.equal(ssh.env.CODEXIA_MANAGEMENT_HOSTNAME, '${{ env.CODEXIA_MANAGEMENT_HOSTNAME }}');
  assert.equal(ssh.env.CODEXIA_SSH_ACCESS_CLIENT_ID, undefined, 'transport tokens are only available to SSH child processes');
  assert.equal(ssh.run, 'bash deploy/ansible/prepare-deploy-ssh.sh');
  assert.ok(job.steps.some(step => step.run === 'bash scripts/deployment/ssh/install-cloudflared.sh'));
  const access = job.steps.find(step => step.run?.includes("codexia-target 'sudo -n true'"));
  assert.equal(access.env.TUNNEL_SERVICE_TOKEN_ID, '${{ secrets.CODEXIA_SSH_ACCESS_CLIENT_ID }}');
  assert.equal(access.env.TUNNEL_SERVICE_TOKEN_SECRET, '${{ secrets.CODEXIA_SSH_ACCESS_CLIENT_SECRET }}');
});

test('the declared VM must resolve to a protected SSH pin in both diagnosis and deployment', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-ssh-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = path.join(directory, 'fixture');
  const keygen = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  assert.equal(keygen.error?.code, undefined, 'Environment prerequisite: ssh-keygen (openssh-client) must be installed');
  assert.equal(keygen.status, 0, String(keygen.stderr));
  const publicKey = readFileSync(key + '.pub', 'utf8').trim();
  const host = 'ssh.example.test';
  const pins = host + ' ' + publicKey;
  const script = new URL('../../../deploy/ansible/prepare-deploy-ssh.sh', import.meta.url).pathname;
  const targetContract = JSON.stringify({
    repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502,
    sshHostname: host, sshPolicyId: 'policy-789',
  });
  const targetMismatchesManagementHostname = JSON.stringify({
    repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502,
    sshHostname: 'other.example.test', sshPolicyId: 'policy-789',
  });
  function prepare(knownHosts, target) {
    const runner = mkdtempSync(path.join(directory, 'runner-'));
    const output = path.join(runner, 'output');
    const cloudflared = path.join(runner, 'cloudflared');
    writeFileSync(cloudflared, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const result = spawnSync('bash', [script], { encoding: 'utf8', env: {
      ...process.env, RUNNER_TEMP: runner, GITHUB_OUTPUT: output, CODEXIA_DEPLOY_HOST: target,
      CODEXIA_MANAGEMENT_HOSTNAME: host,
      GITHUB_REPOSITORY: 'yohn-jp/codexia', GITHUB_REPOSITORY_ID: '401', GITHUB_REPOSITORY_OWNER_ID: '502',
      CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: targetContract,
      CODEXIA_DEPLOY_SSH_KNOWN_HOSTS: knownHosts, CODEXIA_DEPLOY_SSH_PRIVATE_KEY: readFileSync(key, 'utf8'),
    } });
    return { result, runner, output, cloudflared };
  }
  const prepared = prepare(pins, host);
  assert.equal(prepared.result.status, 0, prepared.result.stderr);
  assert.equal(readFileSync(prepared.output, 'utf8'), 'host=' + host + '\n');
  const config = spawnSync('ssh', ['-G', '-F', path.join(prepared.runner, 'codexia-ssh/config'), 'codexia-target'], { encoding: 'utf8' });
  assert.equal(config.status, 0);
  for (const line of ['hostname ' + host, 'user codexia', 'stricthostkeychecking true', 'identitiesonly yes',
    'globalknownhostsfile /dev/null', 'userknownhostsfile ' + path.join(prepared.runner, 'codexia-ssh/known_hosts'),
    'proxycommand "' + new URL('../../../scripts/deployment/ssh/cloudflared-proxy.sh', import.meta.url).pathname + '" %h']) {
    assert.ok(config.stdout.split('\n').includes(line), line);
  }
  const capture = path.join(prepared.runner, 'cloudflared-capture');
  writeFileSync(prepared.cloudflared, [
    '#!/bin/sh',
    'printf "client_id=%s\\nclient_secret=%s\\nbrowser=%s\\nargs=%s\\n" "$TUNNEL_SERVICE_TOKEN_ID" "$TUNNEL_SERVICE_TOKEN_SECRET" "$BROWSER" "$*" > "$CLOUDFLARED_CAPTURE"',
    'case "$*" in *"$TUNNEL_SERVICE_TOKEN_SECRET"*) printf "secret_in_argv=yes\\n" >> "$CLOUDFLARED_CAPTURE";; *) printf "secret_in_argv=no\\n" >> "$CLOUDFLARED_CAPTURE";; esac',
    'test -z "$TUNNEL_SERVICE_DESTINATION$TUNNEL_SERVICE_URL$DISPLAY$WAYLAND_DISPLAY" || exit 24',
    'test "$HOME" = "$PATH" && test "$HOME" = "$XDG_CONFIG_HOME" && test "$HOME" != "$INHERITED_HOME" || exit 25',
    'test -d "$HOME" && test ! -e "$HOME/.cloudflared" || exit 26',
    'printf "%s\\n" "$HOME" >> "$CLOUDFLARED_CAPTURE"',
    'exit 23',
    '',
  ].join('\n'), { mode: 0o700 });
  const connection = spawnSync('ssh', ['-F', path.join(prepared.runner, 'codexia-ssh/config'), 'codexia-target', 'true'], {
    encoding: 'utf8', env: {
      ...process.env, RUNNER_TEMP: prepared.runner,
      TUNNEL_SERVICE_TOKEN_ID: 'fixture-service-id',
      TUNNEL_SERVICE_TOKEN_SECRET: 'fixture-service-secret', CLOUDFLARED_CAPTURE: capture,
      TUNNEL_SERVICE_DESTINATION: 'forbidden-destination', TUNNEL_SERVICE_URL: 'forbidden-listener',
      DISPLAY: ':1', WAYLAND_DISPLAY: 'forbidden-wayland', INHERITED_HOME: process.env.HOME ?? '',
    },
  });
  assert.notEqual(connection.status, 0, 'the fake connector exits before any network connection');
  const proxyCapture = readFileSync(capture, 'utf8').split('\n');
  assert.deepEqual(proxyCapture.slice(0, 5), [
    'client_id=fixture-service-id', 'client_secret=fixture-service-secret', 'browser=/usr/bin/false',
    'args=access ssh --hostname ' + host, 'secret_in_argv=no',
  ]);
  assert.equal(path.dirname(proxyCapture[5]), prepared.runner);
  assert.equal(existsSync(proxyCapture[5]), false, 'the isolated client profile is removed even on failure');
  assert.notEqual(prepare(pins, '').result.status, 0, 'host must be explicitly declared');
  assert.notEqual(prepare(pins, '192.0.2.1').result.status, 0, 'management transport must use a DNS name');
  assert.notEqual(prepare(pins, 'different.example.test').result.status, 0);
  assert.notEqual(prepare(pins, 'invalid\nHost other').result.status, 0);
  assert.notEqual(prepare('other.example.test ' + publicKey, host).result.status, 0,
    'the reviewed management hostname must match an explicit pinned host key');
  const targetEnvironment = {
    ...process.env, RUNNER_TEMP: directory, GITHUB_OUTPUT: path.join(directory, 'invalid-output'), CODEXIA_DEPLOY_HOST: host,
    CODEXIA_MANAGEMENT_HOSTNAME: host,
    CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: targetMismatchesManagementHostname,
    GITHUB_REPOSITORY: 'yohn-jp/codexia', GITHUB_REPOSITORY_ID: '401', GITHUB_REPOSITORY_OWNER_ID: '502',
    CODEXIA_DEPLOY_SSH_KNOWN_HOSTS: pins,
    CODEXIA_DEPLOY_SSH_PRIVATE_KEY: readFileSync(key, 'utf8'),
  };
  const targetRunner = path.join(directory, 'target-runner');
  mkdirSync(targetRunner);
  writeFileSync(path.join(targetRunner, 'cloudflared'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  targetEnvironment.RUNNER_TEMP = targetRunner;
  assert.notEqual(spawnSync('bash', [script], { encoding: 'utf8', env: targetEnvironment }).status, 0);
});
