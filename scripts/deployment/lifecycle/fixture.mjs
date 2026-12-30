import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { backendImageName } from '../../github/repository.mjs';
import { runApplicationLifecycle, schemaBindingsForDeploy, seedDatabaseSentinel } from './fixture-app.mjs';
import { runBetterAuthLifecycle } from './fixture-auth.mjs';
import {
  activateBackupDestination,
  verifyBackupHost,
  verifyPrivateBackupSocket,
  verifyProductionRestore,
  verifyS3Restore,
} from './fixture-backup.mjs';
import { cleanupHost, setupHost, verifyUninstall } from './fixture-host.mjs';
import { createManagementFixture } from './fixture-management.mjs';
import { createFixtureProcess, must } from './fixture-process.mjs';
import { createFixtureReport } from './fixture-report.mjs';

process.umask(0o077);
const env = { ...process.env };
const { start: spawnFixture, run: runFixture } = createFixtureProcess(env);
const required = name => {
  assert.ok(env[name], `Missing required lifecycle setting: ${name}`);
  return env[name];
};
const repository = required('GITHUB_REPOSITORY');
assert.match(repository, /^[A-Za-z0-9-]+\/codexia$/u);
const sourceSha = required('CODEXIA_LIFECYCLE_SOURCE_SHA');
assert.match(sourceSha, /^[0-9a-f]{40}$/u);
const runId = Number(required('GITHUB_RUN_ID'));
const attempt = Number(required('GITHUB_RUN_ATTEMPT'));
assert.ok(Number.isSafeInteger(runId) && runId > 0 && Number.isSafeInteger(attempt) && attempt > 0);
const scenario = required('CODEXIA_LIFECYCLE_SCENARIO');
assert.ok(['app', 'app-baseline', 'auth'].includes(scenario), 'Unknown lifecycle scenario');
const runnerTemp = resolve(required('RUNNER_TEMP'));
const logsDir = join(runnerTemp, 'codexia-push-app-lifecycle');
const reportPath = join(logsDir, 'outcome.json');
const evidencePath = join(logsDir, 'evidence.json');
assert.equal(resolve(required('CODEXIA_LIFECYCLE_REPORT_FILE')), reportPath);
assert.equal(resolve(required('CODEXIA_LIFECYCLE_EVIDENCE_FILE')), evidencePath);
const repoRoot = (await runFixture('git', ['rev-parse', '--show-toplevel'])).stdout.trim();
const tmp = await mkdtemp(join(runnerTemp, 'codexia-lifecycle.'));
const fixtureUser = 'codexia';
const fixtureHome = '/home/codexia';
const fixtureUid = 22001;
const fixtureGid = 22001;
const imageRepository = backendImageName(repository);
const fixtureImageRepository = imageRepository.replace('ghcr.io/', 'localhost:5000/');
const state = {};
const active = new Map();
let interrupted = '';
let cleaning = false;
function start(file, args, options) {
  assert.ok(!interrupted || cleaning, `Lifecycle interrupted by ${interrupted}`);
  const child = spawnFixture(file, args, options);
  const settled = child
    .wait()
    .then(
      value => ({ value }),
      error => ({ error }),
    )
    .finally(() => active.delete(child));
  active.set(child, settled);
  return {
    pid: child.pid,
    kill: child.kill,
    async wait() {
      const { value, error } = await settled;
      if (error) throw error;
      return value;
    },
  };
}
const run = (file, args, options) => start(file, args, options).wait();
const onInterrupt = signal => {
  if (interrupted) return;
  interrupted = signal;
  for (const child of active.keys()) child.kill(signal);
};
process.on('SIGINT', onInterrupt);
process.on('SIGTERM', onInterrupt);

const rootless = (file, args = [], options) =>
  run(
    'sudo',
    [
      '-u',
      fixtureUser,
      '/usr/bin/env',
      `--chdir=${fixtureHome}`,
      `HOME=${fixtureHome}`,
      `XDG_CONFIG_HOME=${fixtureHome}/.config`,
      `XDG_DATA_HOME=${fixtureHome}/.local/share`,
      `XDG_STATE_HOME=${fixtureHome}/.local/state`,
      `XDG_RUNTIME_DIR=/run/user/${fixtureUid}`,
      `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${fixtureUid}/bus`,
      `CODEXIA_IMAGE_REPOSITORY=${imageRepository}`,
      `CODEXIA_TARGET_REPOSITORY=${repository}`,
      `CODEXIA_TARGET_REPOSITORY_ID=${required('GITHUB_REPOSITORY_ID')}`,
      `CODEXIA_TARGET_OWNER_ID=${required('GITHUB_REPOSITORY_OWNER_ID')}`,
      file,
      ...args,
    ],
    options,
  );
const podman = (args, options) => rootless('/usr/bin/podman', args, options);
const systemctl = (args, options) => rootless('/usr/bin/systemctl', ['--user', ...args], options);
const ctx = {
  repoRoot,
  env,
  tmp,
  logsDir,
  reportPath,
  evidencePath,
  sourceSha,
  runId,
  attempt,
  scenario,
  fixtureUser,
  fixtureHome,
  fixtureUid,
  fixtureGid,
  imageRepository,
  fixtureImageRepository,
  state,
  run,
  start,
  rootless,
  podman,
  systemctl,
  must,
};
const report = await createFixtureReport(ctx);
const management = createManagementFixture(ctx);
Object.freeze(
  Object.assign(ctx, {
    runPlaybook: report.runPlaybook,
    setState: report.setState,
    appendObservation: report.appendObservation,
    now: report.now,
    phase: report.phase,
    redactLog: report.redactLog,
    updateReport: report.update,
    async markUnavailable(reason) {
      await report.markUnavailable(reason);
      throw Object.assign(new Error(reason), { exitCode: 78 });
    },
    assertManagement: management.assertContinues,
    startManagement: management.start,
    cleanupManagement: management.cleanup,
    runApplicationLifecycle: () => runApplicationLifecycle(ctx),
    schemaBindingsForDeploy: key => schemaBindingsForDeploy(ctx, key),
    seedDatabaseSentinel: () => seedDatabaseSentinel(ctx),
    verifyPrivateBackupSocket: () => verifyPrivateBackupSocket(ctx),
    activateBackupDestination: () => activateBackupDestination(ctx),
    verifyBackupHost: (...args) => verifyBackupHost(ctx, ...args),
    verifyS3Restore: (...args) => verifyS3Restore(ctx, ...args),
    verifyProductionRestore: (...args) => verifyProductionRestore(ctx, ...args),
    runDeploy,
    observeRuntime,
  }),
);

async function runDeploy(
  key,
  {
    approved = false,
    faultPath,
    stage = `deploy-${key}-${randomUUID()}`,
    varsFile,
    allowFailure = false,
    sourceDirectory,
    omitSchemaPlan = false,
  } = {},
) {
  assert.match(stage, /^[a-z0-9-]+$/u);
  assert.equal(typeof approved, 'boolean');
  const values = {
    codexia_stage: 'deploy-lifecycle-fixture',
    codexia_service_user: fixtureUser,
    codexia_service_uid: fixtureUid,
    codexia_service_home: fixtureHome,
    codexia_lifecycle_verification_file: evidencePath,
    codexia_lifecycle_candidate_key: key,
    codexia_initial_install_approved: approved,
    codexia_database_initialization_approved: approved,
    ...(faultPath ? { codexia_lifecycle_fault_path: faultPath } : {}),
  };
  // Historical source is used solely to establish its own pre-existing fixture; never run its OCI through the current planner.
  if (!omitSchemaPlan && !sourceDirectory) {
    const api = await podman(['container', 'exists', 'codexia-api'], { allowFailure: true });
    const journal = await rootless('test', ['-e', join(fixtureHome, '.local/state/codexia-deploy/deploy-transaction.json')], {
      allowFailure: true,
    });
    if (api.code === 0 || journal.code === 0) Object.assign(values, await ctx.schemaBindingsForDeploy(key));
  }
  const vars = join(tmp, `${stage}-input.json`);
  await writeFile(vars, `${JSON.stringify(values)}\n`, { mode: 0o600 });
  const started = report.now();
  const execution = await report.runPlaybook(vars, stage, { overridesFile: varsFile, sourceDirectory });
  await report.update(value => {
    value.timings ??= {};
    value.timings.ansible ??= [];
    value.timings.ansible.push({ label: stage, durationMs: report.now() - started, exitCode: execution.code ?? 1 });
  });
  return allowFailure ? execution : must(execution, stage);
}

async function observeRuntime(key, role) {
  assert.equal((await rootless('sudo', ['-n', '/usr/local/sbin/codexia-api-gate', 'status'])).stdout.trim(), 'open');
  // The probe must hold only the ingress group, like the proxy. `sudo -g` needs a runas-group rule that the runner's
  // sudoers (sudo-rs on Ubuntu 26.04) does not grant, so drop privileges after becoming root instead.
  await run('sudo', [
    'setpriv',
    '--reuid=nobody',
    '--regid=codexia-ingress',
    '--clear-groups',
    'curl',
    '--noproxy',
    '*',
    '--fail',
    '--silent',
    '--show-error',
    '--max-time',
    '3',
    '--unix-socket',
    '/run/codexia-ingress.sock',
    'http://localhost/health/ready',
  ]);
  await management.assertContinues();
  await podman([
    'exec',
    'codexia-api',
    'node',
    '-e',
    'require("node:http").get({socketPath:"/run/codexia/api.sock",path:"/health/ready"},r=>process.exit(r.statusCode===200?0:1)).on("error",()=>process.exit(1))',
  ]);
  const observe = join(repoRoot, 'scripts/deployment/lifecycle/observe-runtime.mjs');
  const record = join(repoRoot, 'scripts/deployment/lifecycle/record-runtime-continuity.mjs');
  const snapshot = await rootless(process.execPath, [observe, fixtureHome]);
  await run(process.execPath, [record, reportPath, evidencePath, key, role], { input: snapshot.stdout });
  const inspect = async (template, container = 'codexia-api') => (await podman(['inspect', '--format', template, container])).stdout.trim();
  const id = await inspect('{{.Id}}');
  const image = await inspect('{{.Image}}');
  try {
    const health = await inspect('{{json .Created}}|{{json .State.StartedAt}}|{{json .State.Health.Log}}', id);
    const profile = await run(process.execPath, [join(repoRoot, 'scripts/performance/oci-startup.mjs'), key, id], { input: health });
    await appendFile(join(logsDir, 'oci-startup-bounded.log'), profile.stdout, { mode: 0o600 });
    process.stdout.write(profile.stdout);
  } catch {
    console.error(`OCI health history unavailable for ${key}`);
  }
  try {
    const times = await inspect('{{json .Created}}|{{json .State.StartedAt}}', id);
    const unit = await systemctl([
      'show',
      '--property=InactiveExitTimestampMonotonic',
      '--property=ActiveEnterTimestampMonotonic',
      'codexia-api.service',
    ]);
    const logs = await podman(['logs', '--tail', '1000', id]);
    await run(
      process.execPath,
      [
        join(repoRoot, 'scripts/performance/api-startup.mjs'),
        'capture',
        reportPath,
        evidencePath,
        key,
        role,
        id,
        image,
        times,
        unit.stdout.trimEnd(),
      ],
      { input: `${logs.stdout}\n${logs.stderr}` },
    );
  } catch {
    console.error(`API startup profile collection unavailable for ${key}`);
  }
}

let exitCode = 0;
let cleanupExitCode = 0;
await report.init();
try {
  await setupHost(ctx);
  const began = report.now();
  await runBetterAuthLifecycle(ctx);
  await report.phase(`${scenario}_transitions`, began + (state.extractionBenchmarkMs ?? 0));
  await verifyUninstall(ctx);
} catch (error) {
  exitCode = interrupted === 'SIGINT' ? 130 : interrupted ? 143 : (error.exitCode ?? (error.code === 78 ? 78 : 1));
  const location = error.stack?.match(/\/(fixture(?:-[a-z]+)?\.mjs):(\d+):\d+/u);
  if (exitCode !== 78)
    await report.recordFailure({
      exitCode,
      source: location?.[1] ?? basename(import.meta.url),
      line: Number(location?.[2] ?? 0),
      command: error.message,
    });
} finally {
  cleaning = true;
  const remaining = [...active];
  if (remaining.length) {
    const finished = Promise.all(remaining.map(([, settled]) => settled)).then(() => true);
    for (const [child] of remaining) child.kill();
    if (!(await Promise.race([finished, delay(1000, false, { ref: false })]))) {
      for (const [child] of remaining) child.kill('SIGKILL');
      if (!(await Promise.race([finished, delay(4000, false, { ref: false })]))) cleanupExitCode = 1;
    }
  }
  try {
    const cleanup = await cleanupHost(ctx);
    cleanupExitCode ||= cleanup.status;
    for (const error of cleanup.errors ?? []) console.error(error);
  } catch {
    cleanupExitCode = 1;
    console.error('Lifecycle fixture cleanup did not complete');
  }
  try {
    if (state.priorSourceDirectory) await rm(state.priorSourceDirectory, { recursive: true, force: true });
    await rm(tmp, { recursive: true, force: true });
  } catch {
    cleanupExitCode = 1;
    console.error('Lifecycle scratch cleanup did not complete');
  }
  process.off('SIGINT', onInterrupt);
  process.off('SIGTERM', onInterrupt);
  process.exitCode = await report.finalize({
    exitCode: exitCode || (interrupted === 'SIGINT' ? 130 : interrupted ? 143 : 0),
    cleanupExitCode,
  });
}
