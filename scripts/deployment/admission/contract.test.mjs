import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertActivationMode } from '../host/deploy.mjs';

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const { parse } = require('yaml');
const workflow = parse(readFileSync(new URL('../../../.github/workflows/backend-release.yml', import.meta.url), 'utf8'));
const handoff = parse(readFileSync(new URL('../../../.github/workflows/backend-deployment-handoff.yml', import.meta.url), 'utf8'));
const preflight = parse(readFileSync(new URL('../../../.github/workflows/production-preflight.yml', import.meta.url), 'utf8'));
const workflowValue = expression => `\${{ ${expression} }}`;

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

  const ssh = deploy.steps.find(
    step => step.env?.CODEXIA_DEPLOY_SSH_PRIVATE_KEY === workflowValue('secrets.CODEXIA_DEPLOY_SSH_PRIVATE_KEY'),
  );
  assert.ok(ssh, 'production deployment must prepare its dedicated SSH key and pinned host key');
  assert.equal(ssh.env.CODEXIA_DEPLOY_SSH_KNOWN_HOSTS, workflowValue('vars.CODEXIA_DEPLOY_SSH_KNOWN_HOSTS'));
  assert.equal(ssh.env.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET, workflowValue('vars.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET'));
  assert.match(ssh.run, /\bdeploy\/ansible\/prepare-deploy-ssh\.sh\b/u);

  const liveUi = deploy.steps.find(step => step.env?.CODEXIA_EXPECTED_BACKEND_API_EPOCH !== undefined);
  assert.ok(liveUi, 'the job must admit the deployed frontend against the verified backend epoch before deployment');
  assert.equal(liveUi.env.CODEXIA_EXPECTED_BACKEND_API_EPOCH, workflowValue('needs.verify-handoff.outputs.certified-full-api-epoch'));
  assert.match(liveUi.run, /\bscripts\/release\/frontend\/verify-compatibility\.mjs\b[^\n]*\bbackend-preflight\b/u);
  const apply = deploy.steps.find(step => step.run?.includes('scripts/deployment/handoff/deploy-backend.mjs'));
  assert.ok(apply, 'production deployment must apply the digest through the shared Backend deployment');
  assert.equal(apply.env.CODEXIA_CERTIFIED_FULL_IMAGE, workflowValue('needs.verify-handoff.outputs.certified-full-image'));
  assert.equal(apply.env.CODEXIA_PROFILE, 'full');
  assert.ok(deploy.steps.indexOf(ssh) < deploy.steps.indexOf(apply));
  assert.ok(deploy.steps.indexOf(liveUi) < deploy.steps.indexOf(apply));
  assert.equal(apply.env.CODEXIA_DEPLOYED_UI_EPOCH, `\${{ steps.${liveUi.id}.outputs.frontendApiEpoch }}`);
  assert.doesNotMatch(JSON.stringify(apply), /BACKUP_(DESTINATION|AGE_RECIPIENT)|codexia_backup_/u);
  assert.equal(apply.env.CODEXIA_DEPLOYMENT_CERTIFICATE_B64, workflowValue('needs.verify-handoff.outputs.deployment-certificate'));
  assert.equal(apply.env.CODEXIA_INITIAL_INSTALL_APPROVED, workflowValue("vars.CODEXIA_INITIAL_INSTALL_APPROVED || 'false'"));
  assert.equal(
    apply.env.CODEXIA_DATABASE_INITIALIZATION_APPROVED,
    workflowValue("vars.CODEXIA_DATABASE_INITIALIZATION_APPROVED || 'false'"),
  );
  assert.equal(apply.env.CODEXIA_DATABASE_ADOPTION_APPROVED, workflowValue("vars.CODEXIA_DATABASE_ADOPTION_APPROVED || 'false'"));
});

test('the convergence step forwards the certified identity, certificate and typed approvals to the Backend deployment', t => {
  const converge = handoff.jobs['deploy-production'].steps.find(step =>
    step.run?.includes('scripts/deployment/handoff/deploy-backend.mjs'),
  );
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-handoff-converge-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'codexia-ansible', 'bin');
  const invocation = path.join(directory, 'deploy-invocation');
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.join(directory, 'scripts', 'deployment', 'handoff'), { recursive: true });
  writeFileSync(
    path.join(directory, 'scripts', 'deployment', 'handoff', 'deploy-backend.mjs'),
    "import { writeFileSync } from 'node:fs';\nimport { join } from 'node:path';\nwriteFileSync(join(process.env.RUNNER_TEMP, 'deploy-invocation'), process.argv.slice(2).join('\\n'));\n",
  );
  mkdirSync(path.join(directory, 'deploy'));
  writeFileSync(
    path.join(directory, 'deploy', 'product-contract.json'),
    readFileSync(new URL('../../../deploy/product-contract.json', import.meta.url)),
  );
  symlinkSync(process.execPath, path.join(bin, 'node'));
  for (const command of ['base64', 'cat', 'chmod', 'jq']) {
    const lookup = spawnSync('sh', ['-c', 'command -v "$1"', 'sh', command], { encoding: 'utf8' });
    assert.ifError(lookup.error);
    assert.equal(lookup.status, 0, `${command} must be installed`);
    symlinkSync(lookup.stdout.trim(), path.join(bin, command));
  }

  mkdirSync(path.join(directory, 'scripts', 'github'), { recursive: true });
  writeFileSync(
    path.join(directory, 'scripts', 'github', 'repository.mjs'),
    readFileSync(new URL('../../github/repository.mjs', import.meta.url)),
  );
  const digest = `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`;
  const verified = 'b'.repeat(40);
  const producer = 'c'.repeat(40);
  const certificateBytes = Buffer.from('{"fixture":"certified release receipt"}\n');
  const admitted = {
    PATH: bin,
    RUNNER_TEMP: directory,
    GITHUB_STEP_SUMMARY: path.join(directory, 'summary'),
    GITHUB_REPOSITORY: 'yohn-jp/codexia',
    GITHUB_REPOSITORY_ID: '401',
    GITHUB_REPOSITORY_OWNER_ID: '502',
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
      cwd: directory,
      env: { ...admitted, [key]: value },
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, `invalid ${key} must be rejected`);
    assert.equal(existsSync(invocation), false, `invalid ${key} reached the deployment`);
  }

  for (const [installApproved, databaseApproved] of [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ]) {
    rmSync(invocation, { force: true });
    const env = {
      ...admitted,
      CODEXIA_INITIAL_INSTALL_APPROVED: String(installApproved),
      CODEXIA_DATABASE_INITIALIZATION_APPROVED: String(databaseApproved),
    };
    const result = spawnSync('/bin/bash', ['-c', converge.run], { cwd: directory, env, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(invocation, 'utf8').split('\n');
    assert.equal(args.length, 2);
    const inventory = parse(readFileSync(args[0], 'utf8'));
    assert.equal(inventory.all.hosts.codexia.ansible_user, 'codexia');
    assert.equal(inventory.all.hosts.codexia.codexia_service_uid, 1001);
    const variables = JSON.parse(readFileSync(args[1], 'utf8'));
    assert.equal(statSync(args[1]).mode & 0o777, 0o600);
    assert.deepEqual(variables, {
      codexia_image: digest,
      codexia_source_sha: producer,
      codexia_profile: 'full',
      codexia_verified_main_sha: verified,
      codexia_deployed_ui_epoch: 17,
      codexia_deployment_certificate: JSON.parse(certificateBytes),
      codexia_initial_install_approved: false,
      codexia_database_initialization_approved: false,
      codexia_database_adoption_approved: false,
    });
  }

  rmSync(invocation, { force: true });
  const manual = {
    ...admitted,
    CODEXIA_MANUAL_ACTIVATION: 'true',
    CODEXIA_DATABASE_INITIALIZATION_APPROVED: 'true',
    CODEXIA_BACKUP_DESTINATION: '',
    CODEXIA_BACKUP_AGE_RECIPIENT: '',
    GITHUB_SHA: 'd'.repeat(40),
    GITHUB_REPOSITORY: 'yohn-jp/codexia',
  };
  writeFileSync(path.join(bin, 'gh'), '#!/bin/bash\nprintf "%s\\n" "$GITHUB_SHA"\n', { mode: 0o700 });
  let result = spawnSync('/bin/bash', ['-c', converge.run], { cwd: directory, env: manual, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(invocation), false, 'manual invocation needs the verified R6 receipt');
  const binding = {
    hostId: 'a'.repeat(64),
    clusterId: '123',
    databaseOid: '456',
    settingsSha256: 'b'.repeat(64),
    ownerBindingSha256: `sha256:${'c'.repeat(64)}`,
    notBeforeMs: 1,
    notAfterMs: 2,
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
  const adoption = {
    ...manual,
    CODEXIA_FIRST_ACTIVATION_APPROVAL: 'ADOPT_EXISTING_CODEXIA_BACKEND',
    CODEXIA_INITIAL_INSTALL_APPROVED: 'false',
    CODEXIA_DATABASE_INITIALIZATION_APPROVED: 'false',
    CODEXIA_DATABASE_ADOPTION_APPROVED: 'true',
  };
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

test('explicit first activation approval is required by the Backend deployment admission', () => {
  const fresh = { apiPresent: false, fixture: false };
  const approved = {
    codexia_initial_install_approved: true,
    codexia_database_initialization_approved: true,
    codexia_expected_first_activation: {},
  };
  assert.doesNotThrow(() => assertActivationMode(approved, fresh));
  for (const key of Object.keys(approved)) {
    const { [key]: _omitted, ...partial } = approved;
    assert.throws(() => assertActivationMode(partial, fresh), /requires the approved R6 plan/u, key);
  }
  const deploy = handoff.jobs['deploy-production'];
  assert.equal(deploy.concurrency.group, 'codexia-production');
  const admit = deploy.steps.find(step => step.run?.includes('activate-backend.mjs admit'));
  const apply = deploy.steps.find(step => step.run?.includes('scripts/deployment/handoff/deploy-backend.mjs'));
  assert.ok(
    admit && apply && deploy.steps.indexOf(admit) < deploy.steps.indexOf(apply),
    'protected production admission runs after entering the queue, before application',
  );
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

test('auth configuration is staged before launch, with canonical initialization', () => {
  const authRuntime = parse(readFileSync(new URL('../../../deploy/ansible/auth-runtime.yml', import.meta.url), 'utf8'));
  const initialize = authRuntime.findIndex(task => task['ansible.builtin.command']?.argv?.includes('initialize-application'));
  const converge = authRuntime.findIndex(task => task['ansible.builtin.command']?.argv?.includes('converge'));
  assert.ok(initialize >= 0 && converge > initialize, 'application schema initialization must precede Better Auth convergence');
  const quadlet = readFileSync(new URL('../../../deploy/quadlet/codexia-api.container', import.meta.url), 'utf8');
  assert.match(quadlet, /^Environment=CODEXIA_AUTH_MODE=better-auth$/mu);
  assert.doesNotMatch(quadlet, /CODEXIA_AUTH_TOKEN|codexia-auth-token/u);
  assert.match(quadlet, /^ContainerName=codexia-api$/mu);
  assert.doesNotMatch(quadlet, /^PublishPort=/mu);
  const socket = readFileSync(new URL('../../../deploy/systemd/codexia-api.socket', import.meta.url), 'utf8');
  assert.match(socket, /^ListenStream=\/run\/codexia-ingress\.sock$/mu);
});

test('production lifecycle preflight establishes Cloudflare SSH only for main in a protected Environment', () => {
  const job = preflight.jobs['lifecycle-host'];
  assert.match(job.if, /github.ref == 'refs\/heads\/main'/u, 'PR refs must not receive the deployment SSH secret');
  assert.match(job.if, /github.event.repository.name == 'codexia'/u);
  assert.match(job.if, /github.event.repository.default_branch == 'main'/u);
  assert.equal(job.permissions['id-token'], undefined, 'management uses a scoped Access Service Token');
  assert.ok(job.environment.includes('codexia-bootstrap') && job.environment.includes('codexia-production'));
  const ssh = job.steps.find(step => step.env?.CODEXIA_DEPLOY_SSH_PRIVATE_KEY === workflowValue('secrets.CODEXIA_DEPLOY_SSH_PRIVATE_KEY'));
  assert.ok(ssh);
  assert.equal(ssh.env.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET, workflowValue('vars.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET'));
  assert.equal(ssh.env.CODEXIA_MANAGEMENT_HOSTNAME, workflowValue('env.CODEXIA_MANAGEMENT_HOSTNAME'));
  assert.equal(ssh.env.CODEXIA_SSH_ACCESS_CLIENT_ID, undefined, 'transport tokens are only available to SSH child processes');
  assert.match(ssh.run, /\bdeploy\/ansible\/prepare-deploy-ssh\.sh\b/u);
  assert.ok(job.steps.some(step => step.run?.includes('scripts/deployment/ssh/install-cloudflared.sh')));
  const access = job.steps.find(step => step.run?.includes("codexia-target 'sudo -n true'"));
  assert.equal(access.env.TUNNEL_SERVICE_TOKEN_ID, workflowValue('secrets.CODEXIA_SSH_ACCESS_CLIENT_ID'));
  assert.equal(access.env.TUNNEL_SERVICE_TOKEN_SECRET, workflowValue('secrets.CODEXIA_SSH_ACCESS_CLIENT_SECRET'));
});

test('the declared VM must resolve to a protected SSH pin in both diagnosis and deployment', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-ssh-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = path.join(directory, 'fixture');
  const keygen = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  assert.equal(keygen.error?.code, undefined, 'Environment prerequisite: ssh-keygen (openssh-client) must be installed');
  assert.equal(keygen.status, 0, String(keygen.stderr));
  const publicKey = readFileSync(`${key}.pub`, 'utf8').trim();
  const host = 'ssh.example.test';
  const pins = `${host} ${publicKey}`;
  const script = new URL('../../../deploy/ansible/prepare-deploy-ssh.sh', import.meta.url).pathname;
  const targetContract = JSON.stringify({
    repository: 'yohn-jp/codexia',
    repositoryId: 401,
    ownerId: 502,
    sshHostname: host,
    sshPolicyId: 'policy-789',
  });
  const targetMismatchesManagementHostname = JSON.stringify({
    repository: 'yohn-jp/codexia',
    repositoryId: 401,
    ownerId: 502,
    sshHostname: 'other.example.test',
    sshPolicyId: 'policy-789',
  });
  function prepare(knownHosts, target) {
    const runner = mkdtempSync(path.join(directory, 'runner-'));
    const output = path.join(runner, 'output');
    const cloudflared = path.join(runner, 'cloudflared');
    writeFileSync(cloudflared, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const result = spawnSync('bash', [script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_TEMP: runner,
        GITHUB_OUTPUT: output,
        CODEXIA_DEPLOY_HOST: target,
        CODEXIA_MANAGEMENT_HOSTNAME: host,
        GITHUB_REPOSITORY: 'yohn-jp/codexia',
        GITHUB_REPOSITORY_ID: '401',
        GITHUB_REPOSITORY_OWNER_ID: '502',
        CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: targetContract,
        CODEXIA_DEPLOY_SSH_KNOWN_HOSTS: knownHosts,
        CODEXIA_DEPLOY_SSH_PRIVATE_KEY: readFileSync(key, 'utf8'),
      },
    });
    return { result, runner, output, cloudflared };
  }
  const prepared = prepare(pins, host);
  assert.equal(prepared.result.status, 0, prepared.result.stderr);
  assert.equal(readFileSync(prepared.output, 'utf8'), `host=${host}\n`);
  const config = spawnSync('ssh', ['-G', '-F', path.join(prepared.runner, 'codexia-ssh/config'), 'codexia-target'], { encoding: 'utf8' });
  assert.equal(config.status, 0);
  for (const line of [
    `hostname ${host}`,
    'user codexia',
    'stricthostkeychecking true',
    'identitiesonly yes',
    'globalknownhostsfile /dev/null',
    `userknownhostsfile ${path.join(prepared.runner, 'codexia-ssh/known_hosts')}`,
    `proxycommand "${new URL('../../../scripts/deployment/ssh/cloudflared-proxy.sh', import.meta.url).pathname}" %h`,
  ]) {
    assert.ok(config.stdout.split('\n').includes(line), line);
  }
  const capture = path.join(prepared.runner, 'cloudflared-capture');
  writeFileSync(
    prepared.cloudflared,
    [
      '#!/bin/sh',
      'printf "client_id=%s\\nclient_secret=%s\\nbrowser=%s\\nargs=%s\\n" "$TUNNEL_SERVICE_TOKEN_ID" "$TUNNEL_SERVICE_TOKEN_SECRET" "$BROWSER" "$*" > "$CLOUDFLARED_CAPTURE"',
      'case "$*" in *"$TUNNEL_SERVICE_TOKEN_SECRET"*) printf "secret_in_argv=yes\\n" >> "$CLOUDFLARED_CAPTURE";; *) printf "secret_in_argv=no\\n" >> "$CLOUDFLARED_CAPTURE";; esac',
      'test -z "$TUNNEL_SERVICE_DESTINATION$TUNNEL_SERVICE_URL$DISPLAY$WAYLAND_DISPLAY" || exit 24',
      'test "$HOME" = "$PATH" && test "$HOME" = "$XDG_CONFIG_HOME" && test "$HOME" != "$INHERITED_HOME" || exit 25',
      'test -d "$HOME" && test ! -e "$HOME/.cloudflared" || exit 26',
      'printf "%s\\n" "$HOME" >> "$CLOUDFLARED_CAPTURE"',
      'exit 23',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  const connection = spawnSync('ssh', ['-F', path.join(prepared.runner, 'codexia-ssh/config'), 'codexia-target', 'true'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RUNNER_TEMP: prepared.runner,
      TUNNEL_SERVICE_TOKEN_ID: 'fixture-service-id',
      TUNNEL_SERVICE_TOKEN_SECRET: 'fixture-service-secret',
      CLOUDFLARED_CAPTURE: capture,
      TUNNEL_SERVICE_DESTINATION: 'forbidden-destination',
      TUNNEL_SERVICE_URL: 'forbidden-listener',
      DISPLAY: ':1',
      WAYLAND_DISPLAY: 'forbidden-wayland',
      INHERITED_HOME: process.env.HOME ?? '',
    },
  });
  assert.notEqual(connection.status, 0, 'the fake connector exits before any network connection');
  const proxyCapture = readFileSync(capture, 'utf8').split('\n');
  assert.deepEqual(proxyCapture.slice(0, 5), [
    'client_id=fixture-service-id',
    'client_secret=fixture-service-secret',
    'browser=/usr/bin/false',
    `args=access ssh --hostname ${host}`,
    'secret_in_argv=no',
  ]);
  assert.equal(path.dirname(proxyCapture[5]), prepared.runner);
  assert.equal(existsSync(proxyCapture[5]), false, 'the isolated client profile is removed even on failure');
  assert.notEqual(prepare(pins, '').result.status, 0, 'host must be explicitly declared');
  assert.notEqual(prepare(pins, '192.0.2.1').result.status, 0, 'management transport must use a DNS name');
  assert.notEqual(prepare(pins, 'different.example.test').result.status, 0);
  assert.notEqual(prepare(pins, 'invalid\nHost other').result.status, 0);
  assert.notEqual(
    prepare(`other.example.test ${publicKey}`, host).result.status,
    0,
    'the reviewed management hostname must match an explicit pinned host key',
  );
  const targetEnvironment = {
    ...process.env,
    RUNNER_TEMP: directory,
    GITHUB_OUTPUT: path.join(directory, 'invalid-output'),
    CODEXIA_DEPLOY_HOST: host,
    CODEXIA_MANAGEMENT_HOSTNAME: host,
    CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: targetMismatchesManagementHostname,
    GITHUB_REPOSITORY: 'yohn-jp/codexia',
    GITHUB_REPOSITORY_ID: '401',
    GITHUB_REPOSITORY_OWNER_ID: '502',
    CODEXIA_DEPLOY_SSH_KNOWN_HOSTS: pins,
    CODEXIA_DEPLOY_SSH_PRIVATE_KEY: readFileSync(key, 'utf8'),
  };
  const targetRunner = path.join(directory, 'target-runner');
  mkdirSync(targetRunner);
  writeFileSync(path.join(targetRunner, 'cloudflared'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  targetEnvironment.RUNNER_TEMP = targetRunner;
  assert.notEqual(spawnSync('bash', [script], { encoding: 'utf8', env: targetEnvironment }).status, 0);
});

test('an ordinary protected update resumes an interrupted backup runtime with the prepared Ansible environment', t => {
  const { steps } = handoff.jobs['deploy-production'];
  const prepare = steps.find(step => step.run?.includes('deploy/ansible/requirements.txt'));
  const converge = steps.find(step => step.run?.includes('scripts/deployment/handoff/deploy-backend.mjs'));
  // Resume does not need a first-install approval, so neither may the environment it runs in.
  assert.equal(prepare.if, converge.if);

  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-handoff-resume-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const invocation = path.join(directory, 'playbook-invocation');
  // The pinned target answers an applied update whose selected release still has no built executor.
  writeFileSync(
    path.join(directory, 'ssh'),
    `#!/bin/sh
cat >/dev/null
case "$*" in
  *'main.mjs" backup-release'*) echo '{"provisioningPending":true,"changed":false}' ;;
  *) echo '{"outcome":"UPDATED","image":"fixture","apiPresent":true,"backupRuntimeSelected":true}' ;;
esac
`,
    { mode: 0o700 },
  );
  writeFileSync(path.join(directory, 'ansible-playbook'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$RUNNER_TEMP/playbook-invocation"\n', {
    mode: 0o700,
  });
  const variables = path.join(directory, 'vars.json');
  writeFileSync(variables, JSON.stringify({ codexia_initial_install_approved: false }));
  const root = new URL('../../../', import.meta.url).pathname;
  const result = spawnSync(process.execPath, ['scripts/deployment/handoff/deploy-backend.mjs', 'inventory.yml', variables], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: `${directory}:${process.env.PATH}`,
      RUNNER_TEMP: directory,
      GITHUB_REPOSITORY: 'yohn-jp/codexia',
      GITHUB_REPOSITORY_ID: '401',
      GITHUB_REPOSITORY_OWNER_ID: '502',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(invocation, 'utf8').trim().split('\n'), [
    '-i',
    'inventory.yml',
    'deploy/ansible/prepare-dormant-backup.yml',
  ]);
});
