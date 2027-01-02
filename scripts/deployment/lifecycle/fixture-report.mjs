import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const appStates = [
  'first_activation',
  'same_digest_reapply',
  'compatible_update',
  'failed_candidate_rollback',
  'durable_interruption_recovery',
  'database_volume_writer_quadlet_release_continuity',
  'schema_change_update',
  'schema_change_failure_hold',
  'schema_change_held_resume',
  'api_epoch_upgrade',
];
// The baseline scenario only records what happens to the oldest supported release: upgraded or refused.
const baselineStates = ['first_activation', 'published_pair'];
const authStates = ['better_auth_activation', 'better_auth_same_digest', 'better_auth_compatible_update', 'better_auth_rollback'];

function redact(value) {
  return value
    .replace(/(Bearer\s+)[A-Za-z0-9._~-]+/giu, '$1[REDACTED]')
    .replace(/(fixture-(?:auth|tunnel)-token-)[A-Za-z0-9]+/giu, '$1[REDACTED]')
    .replace(/((?:postgres(?:ql)?|mysql|redis):\/\/[^:/@]+:)[^@/\s]+@/giu, '$1[REDACTED]@')
    .replace(/((?:password|token)(?:_file)?[=: ]+)[^\s]+/giu, '$1[REDACTED]');
}

const phaseProfiles = [
  ['TASK_TIME', 'TASK_TIMING', /^(duration_ms=\d+\s+task=.*)$/u],
  ['SUMMARY', 'SUMMARY', /^(task_count=\d+\s+duration_ms=\d+\s+top20_duration_ms=\d+\s+tail_duration_ms=\d+)$/u],
  ['CATEGORY_TIME', 'CATEGORY_TIMING', /^(category=[a-z_]+\s+task_count=\d+\s+duration_ms=\d+)$/u],
];
const timingFiles = [
  ['backup-release', 'BACKUP', 'seconds', /^(extract_release|validate_release|stop_worker|recover_worker|start_worker) (\d+\.\d{3})$/u],
  [
    'deploy-transaction',
    'DEPLOY',
    'duration_ms',
    /^(lock_acquire|locked_admission|reapply|backup_admission|transaction_prepare|quiesce|backup|schema_maintenance|auth_schema|candidate_start|await_frontend|publication|commit|failed_transition|rollback|detail_(?:quiesce_stop|schema_maintenance|candidate_(?:install|reload|start|inspect)|rollback_(?:total|gate_close|stop|install|reload|reset_failed|start|inspect|gate_open|release|backup|cleanup))) (\d+)$/u,
  ],
];

export async function createFixtureReport(ctx) {
  const { env, tmp, logsDir, repoRoot, reportPath, sourceSha, runId, attempt, scenario, fixtureHome } = ctx;
  let queue = Promise.resolve();
  const timestamp = () => new Date().toISOString();
  const now = () => Number(process.hrtime.bigint() / 1_000_000n);
  async function save(value) {
    const staging = join(dirname(reportPath), `.fixture-report-${randomUUID()}.json`);
    try {
      await writeFile(staging, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(staging, reportPath);
    } finally {
      await rm(staging, { force: true });
    }
  }
  function update(mutate) {
    // Serialize this process's short writes, and re-read after awaited app.mjs commands.
    const action = queue.then(async () => {
      const value = JSON.parse(await readFile(reportPath, 'utf8'));
      const result = await mutate(value);
      if (result !== false) await save(value);
      return result;
    });
    queue = action.catch(() => {});
    return action;
  }
  async function init() {
    await mkdir(dirname(reportPath), { recursive: true, mode: 0o700 });
    await mkdir(logsDir, { recursive: true, mode: 0o700 });
    await save({
      schemaVersion: 1,
      sourceSha,
      runId: Number(runId),
      runAttempt: Number(attempt),
      scenario,
      status: 'IN_PROGRESS',
      states: Object.fromEntries(
        [...appStates, ...baselineStates, ...authStates, 'fixture_cleanup'].map(key => [key, { status: 'NOT_CHECKED' }]),
      ),
      images: [],
      observations: {},
      timings: {},
      logs: [],
      capabilities: {},
      createdAt: timestamp(),
    });
  }
  function setState(key, status, detail) {
    return update(value => {
      const updatedAt = timestamp();
      value.states[key] = { status, ...(detail ? { detail } : {}), updatedAt };
      value.updatedAt = updatedAt;
    });
  }
  function markUnavailable(reason) {
    return update(value => {
      const updatedAt = timestamp();
      for (const key of [...appStates.slice(0, -2), ...authStates])
        value.states[key] = { status: 'CAPABILITY_UNAVAILABLE', detail: reason, updatedAt };
      value.states.fixture_cleanup = { status: 'PASS', detail: 'no remaining fixture resources required cleanup', updatedAt };
      value.updatedAt = updatedAt;
    });
  }
  function appendObservation(key, observation) {
    const parsed = typeof observation === 'string' ? JSON.parse(observation) : observation;
    return update(value => {
      value.observations ??= {};
      value.observations[key] ??= [];
      value.observations[key].push(parsed);
      value.updatedAt = timestamp();
    });
  }
  async function phase(key, startedMs) {
    const durationMs = now() - startedMs;
    if (!Number.isSafeInteger(durationMs) || durationMs < 0) throw new Error(`Invalid phase duration: ${key}`);
    await update(value => {
      value.timings ??= {};
      value.timings.phases ??= {};
      value.timings.phases[key] = { durationMs };
    });
    console.log(`LIFECYCLE_TIMING ${key}=${durationMs}ms`);
    return durationMs;
  }
  function bounded(log, lines = 400) {
    return `${redact(log).replace(/\n$/u, '').split('\n').slice(-lines).join('\n')}\n`;
  }
  async function redactLog(source, dest) {
    const log = bounded(await readFile(source, 'utf8'));
    await writeFile(dest, log, { mode: 0o600 });
    return log;
  }
  async function captureRuntime() {
    const parts = [];
    async function capture(label, operation) {
      parts.push(label);
      try {
        const result = await operation();
        parts.push(result.stdout ?? '', result.stderr ?? '');
      } catch {
        parts.push('Diagnostic command unavailable');
      }
    }
    const opts = { allowFailure: true };
    for (const unit of ['codexia-api.service', 'codexia-db.service']) {
      await capture(`UNIT=${unit}`, () =>
        ctx.systemctl(['show', '--no-pager', '--property=LoadState,ActiveState,SubState,Result,ExecMainCode,ExecMainStatus', unit], opts),
      );
    }
    await capture('Rootless container state', () => ctx.podman(['ps', '--all', '--format', '{{.Names}} {{.Status}} {{.Image}}'], opts));
    for (const name of ['codexia-api', 'codexia-db', 'codexia-lifecycle-registry']) {
      try {
        if ((await ctx.podman(['container', 'exists', name], opts)).code === 0) {
          await capture(`Container log tail: ${name}`, () => ctx.podman(['logs', '--tail', '60', name], opts));
        }
      } catch {
        /* Continue collecting the remaining diagnostics. */
      }
    }
    // A failing ExecStartPre or podman run reports below warning priority, and its container is already removed.
    await capture('Recent rootless service journal', () =>
      ctx.rootless(
        'journalctl',
        ['--user', '--no-pager', '--since=5 minutes ago', '--lines=120', '-u', 'codexia-api.service', '-u', 'codexia-db.service'],
        opts,
      ),
    );
    await writeFile(join(logsDir, 'runtime-failure-bounded.log'), bounded(parts.join('\n')), { mode: 0o600 });
  }
  async function recordFailure({ exitCode, line = 0, command, source, runtimeReady = ctx.state?.runtimeReady }) {
    const sanitized = redact(command || 'unknown command').slice(0, 500);
    try {
      const first = await update(value => {
        if (value.failure) return false;
        value.failure = { exitCode: Number(exitCode), line: Number(line), command: sanitized };
        value.updatedAt = timestamp();
        return true;
      });
      if (!first) return exitCode;
      console.error(`Lifecycle fixture failed at ${source ?? 'fixture'}:${line} (exit ${exitCode}): ${sanitized}`);
      try {
        let latest;
        for (const entry of await readdir(tmp, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.log') || entry.name === 'runtime-failure.log') continue;
          const path = join(tmp, entry.name);
          const mtime = (await stat(path)).mtimeMs;
          if (!latest || mtime > latest.mtime) latest = { path, mtime };
        }
        if (latest) {
          const log = await redactLog(latest.path, join(logsDir, 'failure-bounded.log'));
          console.error(`Last sanitized fixture log (${latest.path}):\n${log}`);
        }
      } catch {
        /* Diagnostics must not replace the original failure. */
      }
      if (runtimeReady) {
        try {
          await captureRuntime();
        } catch {
          /* The original failure remains authoritative. */
        }
      }
    } catch {
      /* Return the original failure even if the report is unavailable. */
    }
    return exitCode;
  }
  async function finalize({ exitCode, cleanupExitCode = 0 }) {
    let passed = false;
    await update(async value => {
      value.cleanup = { status: cleanupExitCode ? 'FAIL' : 'PASS', exitCode: cleanupExitCode };
      value.states.fixture_cleanup = cleanupExitCode
        ? { status: 'FAIL', detail: 'fixture cleanup left a resource or mount' }
        : { status: 'PASS', detail: 'fixture resources removed' };
      value.logs = (await readdir(logsDir))
        .filter(file => file.endsWith('-bounded.log'))
        .sort()
        .map(file => ({ file, redacted: true }));
      if (cleanupExitCode) value.status = 'FAIL';
      else if (exitCode === 78) value.status = 'NOT_CHECKED';
      else if (exitCode) value.status = value.status === 'NOT_CHECKED' ? 'NOT_CHECKED' : 'FAIL';
      else {
        const required = { app: appStates, 'app-baseline': baselineStates, auth: authStates }[scenario] ?? [];
        passed = required.length > 0 && [...required, 'fixture_cleanup'].every(key => value.states[key]?.status === 'PASS');
        value.status = passed ? 'PASS' : 'NOT_CHECKED';
      }
    });
    if (!exitCode && !cleanupExitCode && !passed) console.error('Lifecycle report has unverified required transitions');
    return exitCode || cleanupExitCode || (passed ? 0 : 1);
  }
  const historicalEnvironments = new Map();
  async function historicalEnvironment(sourceDirectory) {
    if (!historicalEnvironments.has(sourceDirectory)) {
      const venv = join(tmp, 'historical-runtime');
      const envFile = join(tmp, 'historical-environment');
      await writeFile(envFile, '', { mode: 0o600 });
      await writeFile(
        join(tmp, 'inventory.yml'),
        [
          'all:',
          '  children:',
          '    codexia:',
          '      hosts:',
          '        localhost:',
          '          ansible_connection: local',
          '          ansible_python_interpreter: /usr/bin/python3',
          '      vars:',
          `        codexia_service_user: ${ctx.fixtureUser}`,
          `        codexia_service_group: ${ctx.fixtureUser}`,
          `        codexia_service_uid: ${ctx.fixtureUid}`,
          `        codexia_service_gid: ${ctx.fixtureGid}`,
          `        codexia_service_home: ${fixtureHome}`,
          '',
        ].join('\n'),
        { mode: 0o600 },
      );
      await ctx.run(
        'bash',
        [
          join(sourceDirectory, 'scripts/shared/python-env.sh'),
          'create',
          'python3',
          venv,
          '-r',
          join(sourceDirectory, 'deploy/ansible/requirements.txt'),
        ],
        { cwd: sourceDirectory },
      );
      await ctx.run(join(venv, 'bin/python'), [join(sourceDirectory, 'scripts/ci/ansible/strategy_env.py'), '--profile'], {
        cwd: sourceDirectory,
        env: { ...env, GITHUB_ENV: envFile },
      });
      const settings = Object.fromEntries(
        (await readFile(envFile, 'utf8'))
          .trim()
          .split('\n')
          .map(row => {
            const separator = row.indexOf('=');
            return [row.slice(0, separator), row.slice(separator + 1)];
          }),
      );
      historicalEnvironments.set(sourceDirectory, {
        ...settings,
        PATH: `${join(venv, 'bin')}:${env.PATH}`,
        ANSIBLE_PLAYBOOK: join(venv, 'bin/ansible-playbook'),
        ANSIBLE_LOCAL_TEMP: join(tmp, 'ansible-local'),
      });
    }
    return historicalEnvironments.get(sourceDirectory);
  }
  async function runPlaybook(varsPath, stage, { overridesFile, sourceDirectory, historical }) {
    if (!/^[a-z0-9-]+$/u.test(stage)) throw new Error('Invalid lifecycle playbook stage');
    const command = {
      program: historical.ANSIBLE_PLAYBOOK,
      cwd: sourceDirectory,
      historical,
      args: [
        '-i',
        join(tmp, 'inventory.yml'),
        join(sourceDirectory, 'deploy/ansible/site.yml'),
        '--extra-vars',
        'codexia_lifecycle_profile_backup=true',
        '--extra-vars',
        `@${varsPath}`,
        ...(overridesFile ? ['--extra-vars', `@${overridesFile}`] : []),
      ],
    };
    return runStage(stage, command);
  }
  /** The Backend deployment of the reviewed checkout; only a historical source still deploys through its own playbook. */
  async function runDeployment(varsPath, stage, { overridesFile, sourceDirectory = repoRoot } = {}) {
    const present = await stat(join(sourceDirectory, 'scripts/deployment/host/main.mjs')).then(
      () => true,
      () => false,
    );
    const legacy =
      sourceDirectory !== repoRoot &&
      (await stat(join(sourceDirectory, 'deploy/ansible/site.yml')).then(
        () => true,
        () => false,
      ));
    const historical = legacy ? await historicalEnvironment(sourceDirectory) : {};
    if (!present) return runPlaybook(varsPath, stage, { overridesFile, sourceDirectory, historical });
    if (!/^[a-z0-9-]+$/u.test(stage)) throw new Error('Invalid lifecycle deployment stage');
    // A historical source runs its own playbooks by repository-relative path, so it must run from its own root.
    return runStage(stage, {
      cwd: sourceDirectory,
      historical,
      program: process.execPath,
      args: [
        join(sourceDirectory, 'scripts/deployment/lifecycle/fixture-deploy.mjs'),
        ...(legacy ? [join(tmp, 'inventory.yml')] : []),
        varsPath,
        ...(overridesFile ? [overridesFile] : []),
      ],
    });
  }
  async function runStage(stage, { program, args, cwd, historical = {} }) {
    const log = join(tmp, `${stage}.log`);
    const started = now();
    const result = await ctx.run(program, args, {
      cwd,
      env: { ...env, ...historical },
      allowFailure: true,
      stdoutFile: log,
      stderrFile: log,
    });
    console.log(`LIFECYCLE_DEPLOYMENT_TIMING stage=${stage} duration_ms=${now() - started} status=${result.code}`);
    const output = await readFile(log, 'utf8');
    for (const row of output.split(/\r?\n/u)) {
      for (const [tag, reportTag, valid] of phaseProfiles) {
        const prefix = `CODEXIA_ANSIBLE_${tag} `;
        const fields = row.slice(prefix.length);
        if (row.startsWith(prefix) && valid.test(fields)) console.log(`LIFECYCLE_ANSIBLE_${reportTag} stage=${stage} ${redact(fields)}`);
      }
    }
    for (const [filename, tag, unit, valid] of timingFiles) {
      const input = join(fixtureHome, '.local/state/codexia-deploy', `${filename}.timings`);
      if ((await ctx.rootless('test', ['-f', input], { allowFailure: true })).code !== 0) continue;
      const { stdout } = await ctx.rootless('cat', [input]);
      await ctx.rootless('rm', ['--', input]);
      for (const row of stdout.replace(/\n$/u, '').split('\n').filter(Boolean)) {
        const match = row.trim().replace(/\s+/gu, ' ').match(valid);
        if (!match) throw new Error(`Invalid lifecycle timing record: ${filename}`);
        const line = `LIFECYCLE_${tag}_TIMING stage=${stage} phase=${match[1]} ${unit}=${match[2]}`;
        console.log(line);
        await appendFile(join(logsDir, `${filename}-timings-bounded.log`), `${line}\n`, { mode: 0o600 });
      }
    }
    const sanitized = bounded(output);
    await writeFile(join(logsDir, `${stage}-bounded.log`), sanitized, { mode: 0o600 });
    if (result.code !== 0 || result.signal) console.error(sanitized.trimEnd().split('\n').slice(-80).join('\n'));
    return { ...result, stdout: output };
  }
  return {
    init,
    update,
    setState,
    markUnavailable,
    appendObservation,
    now,
    phase,
    redactLog,
    recordFailure,
    finalize,
    runDeployment,
  };
}
