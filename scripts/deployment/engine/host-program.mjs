// Controller side of the target programs (`../host/main.mjs`). The connection is the only difference between origins:
// local runs the reviewed checkout in place; `ssh` (pinned config) and `sudo` (disposable fixture) receive the same
// fixed files over stdin into a private temporary directory. The operation is one of the program's fixed names.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRootOperation } from '../host/root-operation.mjs';

const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** Everything the target programs read; `host-program.test.mjs` runs them from exactly this set. */
export const HOST_PROGRAM_FILES = Object.freeze([
  ...[
    'auth-runtime',
    'backup-tools',
    'backup-database',
    'backup-runtime',
    'backup-release',
    'base-runtime',
    'candidate-identity',
    'common',
    'configure',
    'db-container',
    'deploy',
    'main',
    'observe',
    'owner-setup',
    'root-operation',
    'schema-plan',
    'secrets',
    'state-backend',
  ].map(name => `scripts/deployment/host/${name}.mjs`),
  'scripts/deployment/admission/validate.mjs',
  'scripts/deployment/engine/target.mjs',
  'scripts/deployment/engine/lock.mjs',
  'scripts/deployment/policy/decisions.mjs',
  'scripts/github/repository.mjs',
  'scripts/release/backend/update-identity.mjs',
  'scripts/release/components/version.mjs',
  'scripts/shared/api-epoch.mjs',
  'deploy/product-contract.json',
  'scripts/shared/aqua.mjs',
  ...['aqua.yaml', 'aqua-checksums.json', 'bootstrap-pin.json'].map(name => `deploy/tools/${name}`),
  ...[
    'host-lock-held.py',
    'lifecycle.mjs',
    'observe-postgres-cluster.sql',
    'owner-setup.container.j2',
    'owner-setup.sh',
    'preflight-observe.py',
    'preflight-writer-observe.sh',
    'provision-auth-database.sh',
    'recover-passkey-owner.sh',
    'require-clean-api-target.mjs',
  ].map(name => `deploy/ansible/${name}`),
  ...[
    '010-create-app-role.sh',
    'check-volume.mjs',
    'provision-state-database.sql',
    'recover-app-role.sql',
    'reset-absent-app-database.py',
    'state-backend-files.py',
    'verify-roles.sql',
  ].map(name => `deploy/postgres/${name}`),
  ...['backup-control.sh', 'backup-runner.sh', 'backup.sh', 'entrypoints.json'].map(name => `deploy/backup/${name}`),
  ...[
    'backup-extract-runtime.sh',
    'follow-release.sh',
    'dormant-state.sql',
    'database-state.sql',
    'database-socket-policy.sql',
    'database-login.sql',
    'prepare-console-roles.sql',
    'verify-console-roles.sql',
    'sealing-key-state.sql',
    'verify-dispatch.sql',
  ].map(name => `deploy/backup/${name}`),
  ...[
    'codexia-backup-deploy@.service',
    'codexia-backup-dispatch.path',
    'codexia-backup-dispatch.service',
    'codexia-backup-dispatch.timer',
    'codexia-backup-probe@.service',
    'codexia-backup-recover.service',
    'codexia-backup-run@.service',
    'codexia-backup-scheduled@.service',
  ].map(name => `deploy/backup/${name}`),
  ...[
    'codexia-api.container',
    'codexia-data.network',
    'codexia-data.volume',
    'codexia-db.container',
    'codexia-postgres.volume',
    'codexia.network',
  ].map(name => `deploy/quadlet/${name}`),
  ...['codexia-api-gate', 'codexia-api-gate.service', 'codexia-api.socket', 'codexia-cloudflared.service'].map(
    name => `deploy/systemd/${name}`,
  ),
]);

const labels = {
  observe: 'observation',
  inspect: 'observation',
  'schema-plan': 'schema plan',
  deploy: 'stage deploy',
  'base-runtime': 'base runtime',
  'base-secrets': 'base secrets',
  'managed-secrets': 'managed secrets',
  'auth-runtime': 'Auth runtime',
  'configure-host': 'host setup',
  connector: 'connector setup',
  'verify-connector': 'connector verification',
  'backup-release': 'backup release follow',
  'backup-runtime': 'backup runtime provision',
  owner: 'Owner setup',
};
const readOnlyOperations = ['observe', 'inspect', 'verify-connector'];
// The staged run needs Node on the target; a host that has none yet is retried once with the controller's own binary.
const NEEDS_NODE = 86;

export class HostProgramFailure extends Error {
  constructor({ operation, kind, exitCode = null, signal = null, task = null, message, reason = null, timeoutMs = null }) {
    const label = labels[operation];
    super(
      `Host ${label} ${kind === 'timeout' ? 'timed out' : kind === 'signal' ? `was stopped by ${signal}` : 'failed'}${task ? ` at step "${task}"` : ''}: ${message}`,
    );
    const readOnly = readOnlyOperations.includes(operation);
    this.code =
      { unreachable: 'HOST_UNREACHABLE', timeout: 'HOST_TIMEOUT', signal: 'HOST_SIGNALED', start: 'HOST_START_FAILED' }[kind] ??
      'HOST_OPERATION_FAILED';
    this.task = task;
    this.hostReason = reason;
    this.diagnostic = Object.freeze({
      program: 'node',
      label,
      kind,
      exitCode,
      signal,
      task,
      message,
      ...(reason && { hostReason: reason }),
      censored: false,
      changed: readOnly ? 'NONE_REPORTED' : 'UNKNOWN',
      origin: null,
      assertion: null,
      failures: [],
      warnings: 0,
      timeoutMs,
      readOnly,
    });
  }
}

function spawnProgram({ program, args, env, input, operation, timeoutMs, onProgress, operatorLockFd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      env,
      ...(operatorLockFd !== null && { cwd: env.HOME }),
      stdio: operatorLockFd === null ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', ...Array(6).fill('ignore'), operatorLockFd],
      detached: timeoutMs !== null,
    });
    const stdout = [];
    let pending = '';
    let task = null;
    let failure = null;
    let failureReason = null;
    let index = 0;
    let timedOut = false;
    const stop = signal => {
      try {
        process.kill(-child.pid, signal);
      } catch {
        /* already gone */
      }
    };
    const timer =
      timeoutMs === null
        ? null
        : setTimeout(() => {
            timedOut = true;
            stop('SIGTERM');
            setTimeout(() => stop('SIGKILL'), 5000).unref();
          }, timeoutMs);
    child.stdout.on('data', part => stdout.push(part));
    child.stderr.setEncoding('utf8').on('data', part => {
      const rows = (pending + part).split('\n');
      pending = rows.pop().slice(-4096);
      for (const row of rows) {
        if (row.startsWith('CODEXIA_STEP ')) {
          task = row.slice('CODEXIA_STEP '.length);
          index += 1;
          try {
            onProgress?.({ label: labels[operation], task, index });
          } catch {
            /* a display failure never changes the run */
          }
        } else if (row.startsWith('CODEXIA_FAILURE ')) {
          try {
            const { message, reason } = JSON.parse(row.slice('CODEXIA_FAILURE '.length));
            failure = typeof message === 'string' ? message : null;
            failureReason =
              typeof reason === 'string' &&
              /^(?:PACKAGE_DIRECTORY_(?:UNAVAILABLE|UNSAFE)|EXECUTABLE_(?:UNAVAILABLE|UNSAFE)|VERSION_(?:EXECUTION_FAILED|PIN_MISMATCH))$/u.test(
                reason,
              )
                ? reason
                : null;
          } catch {
            failure = null;
            failureReason = null;
          }
        }
      }
    });
    child.on('error', error => {
      clearTimeout(timer);
      reject(new HostProgramFailure({ operation, kind: 'start', message: error.code ?? 'spawn failed' }));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
    // The run is finished only when every holder of its pipes has exited, so the host lock is never released early.
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout: Buffer.concat(stdout).toString('utf8'), task, failure, failureReason, timedOut });
    });
  });
}

function archive(files, { directory, extra }) {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-cf', '-', '-C', repositoryRoot, ...files, '-C', directory, ...extra], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parts = [];
    child.stdout.on('data', part => parts.push(part));
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(Buffer.concat(parts)) : reject(new Error('The host program archive failed'))));
  });
}

/** The only remote command: unpack the fixed files privately, run the fixed entry, remove them. */
export function remoteScript(operation) {
  const script = [
    'set -eu',
    'umask 077',
    'd=$(mktemp -d /tmp/codexia-host.XXXXXX)',
    `trap 'rm -rf -- "$d"' EXIT`,
    'tar -C "$d" -xf -',
    'n=$(command -v node || true)',
    'if [ -x "$d/node" ] && [ -z "$n" ]; then n="$d/node"; fi',
    `[ -n "$n" ] || exit ${NEEDS_NODE}`,
    `"$n" "$d/scripts/deployment/host/main.mjs" ${operation} < "$d/request.json"`,
  ].join('; ');
  // Stage as the identity that must read the bundle. The directory stays private even for SSH from an administrator.
  if (
    !['observe', 'inspect', 'auth-runtime', 'base-secrets', 'managed-secrets', 'owner', 'backup-release', 'backup-runtime'].includes(
      operation,
    )
  )
    return script;
  const quoted = `'${script.replaceAll("'", "'\\''")}'`;
  return `s=${quoted}; if id -u codexia >/dev/null 2>&1 && [ "$(id -un)" != codexia ]; then exec sudo -n -H -u codexia -- sh -c "$s"; fi; exec sh -c "$s"`;
}

export async function remoteCommand({ connection, operation, env = {} }) {
  if (isRootOperation(operation)) throw new Error('Root host operations are local operator-only');
  if (connection.kind === 'ssh') return { program: 'ssh', args: ['-F', connection.config, connection.host, remoteScript(operation)] };
  if (connection.kind === 'sudo')
    return {
      program: 'sudo',
      args: [
        '-n',
        '-u',
        connection.user,
        '-H',
        '--',
        'env',
        ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
        'sh',
        '-c',
        remoteScript(operation),
      ],
    };
  throw new Error('Unknown host connection');
}

/** Runs one operation on the target and returns its JSON result. */
export async function runHostProgram({
  operation,
  request,
  connection = { kind: 'local' },
  env = process.env,
  targetEnvironment = {},
  timeoutMs = null,
  onProgress = null,
  operatorLockFd = null,
}) {
  if (!Object.hasOwn(labels, operation)) throw new Error('Unknown host operation');
  if (
    operatorLockFd !== null &&
    (connection.kind !== 'local' ||
      !isRootOperation(operation) ||
      process.getuid?.() !== 0 ||
      !Number.isSafeInteger(operatorLockFd) ||
      operatorLockFd < 3)
  )
    throw new Error('Invalid local operator lock descriptor');
  const run = async options => spawnProgram({ operation, timeoutMs, onProgress, operatorLockFd, ...options });
  let result;
  if (connection.kind === 'local') {
    result = await run({
      program: process.execPath,
      args: [join(repositoryRoot, 'scripts/deployment/host/main.mjs'), operation],
      env,
      input: JSON.stringify(request),
    });
  } else {
    const directory = await mkdtemp(join(tmpdir(), 'codexia-program-'));
    try {
      // Requests may carry protected credential material. The archive is streamed only to the pinned target; the
      // controller-side staging copy is private and removed even when the remote call fails.
      await writeFile(join(directory, 'request.json'), JSON.stringify(request), { mode: 0o600, flag: 'wx' });
      const { program, args } = await remoteCommand({ connection, operation, env: targetEnvironment });
      const attempt = async extra =>
        run({
          program,
          args,
          env,
          input: await archive(extra ? [...HOST_PROGRAM_FILES, '-C', dirname(process.execPath), 'node'] : HOST_PROGRAM_FILES, {
            directory,
            extra: ['request.json'],
          }),
        });
      result = await attempt(false);
      if (result.code === NEEDS_NODE) result = await attempt(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  const failed = (kind, message) =>
    new HostProgramFailure({
      operation,
      kind,
      message,
      exitCode: result.code,
      signal: result.signal,
      task: result.task,
      reason: result.failureReason,
      timeoutMs: kind === 'timeout' ? timeoutMs : null,
    });
  if (result.timedOut) throw failed('timeout', 'the time limit was exceeded');
  if (connection.kind === 'ssh' && result.code === 255) throw failed('unreachable', 'the pinned SSH connection failed');
  if (result.signal) throw failed('signal', result.failure ?? 'the program was stopped');
  if (result.code !== 0) throw failed('failed', result.failure ?? 'the program ended without a reported cause');
  try {
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  } catch {
    throw failed('failed', 'the program returned no machine-readable result');
  }
}
