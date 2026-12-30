#!/usr/bin/env node
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
/**
 * Single-writer host lifecycle authority. Ansible supplies the admitted source
 * binding; this file owns host-lock lifetime, durable journal and restoration.
 * All paths are verified, no dynamic shell evaluation is ever performed.
 */
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const HOME = process.env.HOME ?? homedir();
const state = process.env.CODEXIA_PUSH_STATE_DIR ?? path.join(HOME, '.local/state/codexia-deploy');
const quadlet = process.env.CODEXIA_PUSH_QUADLET_DIR ?? path.join(HOME, '.config/containers/systemd');
const active = path.join(quadlet, 'codexia-api.container');
const link = path.join(quadlet, 'default.target.wants/codexia-api.service');
const intent = path.join(state, 'deploy-transaction.json');
const release = path.join(state, 'deployed-release.json');
const lock = path.join(state, 'host.lock');
const backupDropin = path.join(quadlet, 'codexia-api.container.d/10-backup-console.conf');
const backupDropinTemp = `${backupDropin}.tmp`;
// Present only while a change is held: the parked prior unit must not be started by a reboot either.
const holdDropin = path.join(quadlet, 'codexia-api.container.d/50-held.conf');
const backupAttachStaging = path.join(state, 'backup-attach-intent.tmp');
const backupControl = path.join(HOME, '.local/bin/codexia-backup-control');
const gateTool = '/usr/local/sbin/codexia-api-gate';
// Backup and auth helpers follow the certified source of an update: Ansible stages them, only the lock holder swaps them.
const authHelper = 'codexia-auth-runtime-bootstrap';
const runtimeHelpers = ['codexia-backup', 'codexia-backup-runner', 'codexia-backup-control', authHelper];
const installedHelper = name => path.join(HOME, '.local/bin', name);
const stagedHelper = name => path.join(state, `candidate-${name}`);
const priorHelper = name => path.join(state, `rollback-${name}`);
let lockFd = null;
const target = {
  repository: process.env.CODEXIA_TARGET_REPOSITORY,
  repositoryId: Number(process.env.CODEXIA_TARGET_REPOSITORY_ID),
  ownerId: Number(process.env.CODEXIA_TARGET_OWNER_ID),
};
const owner = /^([A-Za-z0-9-]+)\/codexia$/.exec(target.repository ?? '')?.[1];
const imageRepo = owner ? `ghcr.io/${owner.toLowerCase()}/codexia-backend` : '';
const hash64 = /^[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const digestImage = image =>
  typeof image === 'string' && image.startsWith(`${imageRepo}@sha256:`) && hash64.test(image.slice(imageRepo.length + '@sha256:'.length));

// deploy-transaction.yml reports these fixed, non-secret values; it never reads the message text.
function failure(message, stage, remedy) {
  return Object.assign(Error(message), { stage, remedy });
}
function requireState(condition, message, stage, remedy) {
  if (!condition) throw failure(message, stage, remedy);
}
const STALE = 'stale admission';
const OFF_VM_BACKUP = 'off-VM backup admission';
const RUN_BASE_STAGE = 'run the approved base stage with verified production data under the codexia service account';
function info(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}
function exists(file) {
  return Boolean(info(file));
}
function regular(file, strict = true) {
  const stat = info(file);
  return Boolean(stat?.isFile() && (!strict || (stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600)));
}
function read(file) {
  return fs.readFileSync(file, 'utf8');
}
function sha(content) {
  return createHash('sha256').update(content).digest('hex');
}
function json(file) {
  return JSON.parse(read(file));
}
function matchTarget(v) {
  return v?.repository === target.repository && v.repositoryId === target.repositoryId && v.ownerId === target.ownerId;
}
function fields(text, prefix) {
  return [...text.matchAll(new RegExp(`^${prefix}=([^\\r\\n]*)$`, 'gm'))].map(m => m[1]);
}
function only(text, prefix) {
  const v = fields(text, prefix);
  requireState(v.length === 1, 'Noncanonical Quadlet identity');
  return v[0];
}
function snapshot(file, copy) {
  const record = fs.statSync(file);
  fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(copy, record.mode & 0o777);
}
function install(file, destination) {
  requireState(regular(file, false), 'Missing regular deployment snapshot');
  fs.copyFileSync(file, destination);
  fs.chmodSync(destination, 0o600);
  const fd = fs.openSync(destination, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fsyncDirectory(path.dirname(destination));
}
// deploy-finish owns the off-VM transfer, whose inner SIGKILL limit is 60 minutes (backup-console-control.ts);
// the outer limit adds time for that kill and for the control to record the failure before the candidate is refused.
const OFF_VM_RECEIPT_TIMEOUT_MS = (60 + 5) * 60_000;
function remove(...files) {
  for (const file of files) fs.rmSync(file, { force: true });
}
function durableWrite(file, data, exclusive = true, mode = 0o600) {
  const fd = fs.openSync(
    file,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | (exclusive ? fs.constants.O_EXCL : fs.constants.O_TRUNC),
    mode,
  );
  try {
    fs.writeFileSync(fd, typeof data === 'string' ? data : `${JSON.stringify(data)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function fsyncDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function commitJSON(file, value, tmp = `${file}.tmp`) {
  durableWrite(tmp, value);
  fs.renameSync(tmp, file);
  fsyncDirectory(path.dirname(file));
}
function cleanJournal() {
  // The journal goes durably first: recovery restores whatever snapshots it finds, so a half-deleted set must never be
  // read. Leftover snapshots without a journal are discarded by the next deployment.
  remove(intent, `${intent}.tmp`, `${release}.tmp`);
  fsyncDirectory(state);
  remove(...runtimeHelpers.map(priorHelper), path.join(state, 'rollback-api.container'), path.join(state, 'rollback-release.json'));
}
// Staging happens outside the host lock, so only bytes matching the digests of this run's certified source are used,
// and exactly those bytes are kept for the whole transaction.
function certifiedHelpers(digests) {
  return new Map(
    runtimeHelpers.map(name => {
      requireState(regular(stagedHelper(name), false), 'The certified runtime helpers of an update are not staged');
      const content = read(stagedHelper(name));
      requireState(sha(content) === digests?.[name], 'Staged runtime helpers differ from the certified source');
      return [name, content];
    }),
  );
}
// A staged helper can run during admission without replacing the installed one.
const uninstalled = (staged, name) => ['bash', '-c', staged.get(name), name];
// A rename keeps the old inode for a helper that is already executing, so no service needs a restart.
function placeHelper(content, destination) {
  const next = `${destination}.next`;
  remove(next);
  durableWrite(next, content, true, 0o700);
  fs.renameSync(next, destination);
  fsyncDirectory(path.dirname(destination));
}
function copyHelper(source, destination) {
  requireState(regular(source, false), 'Missing regular runtime helper');
  placeHelper(read(source), destination);
}
// An existing snapshot is kept: a held resumption still rolls back to the release before the interrupted update.
function activateHelpers(staged) {
  for (const name of runtimeHelpers) {
    if (!exists(priorHelper(name))) copyHelper(installedHelper(name), priorHelper(name));
    placeHelper(staged.get(name), installedHelper(name));
  }
}
// Uses no helper itself, so it runs before any step that depends on one: a defective candidate cannot block it.
function restoreHelpers() {
  for (const name of runtimeHelpers) if (exists(priorHelper(name))) copyHelper(priorHelper(name), installedHelper(name));
}
// Mixed helpers must not serve anyone: an unrestorable set closes publication and keeps the journal, which the backup
// runner refuses to start under.
async function restoreHelpersOrClose() {
  try {
    restoreHelpers();
  } catch (error) {
    await gate('close');
    throw Error(`Prior runtime helpers could not be restored; publication closed and journal retained: ${error.message}`);
  }
}
// Admission of the backup staging already runs the candidate's helpers; a refusal restores the prior ones.
async function admitHelpers(staged, backupOmitted = false) {
  try {
    activateHelpers(staged);
    requireState(
      backupOmitted || (await command(backupControl, ['deploy-check'], { inheritLock: true })).ok,
      'Off-VM backup admission failed; candidate was not applied',
      OFF_VM_BACKUP,
    );
  } catch (error) {
    await restoreHelpersOrClose();
    cleanJournal();
    throw error;
  }
}

function abortPendingHostMutation(reason) {
  try {
    fs.writeSync(
      2,
      `${reason}; no rollback was attempted. Existing recovery evidence was retained. ` +
        'Check the operation via the management path and retry recovery only after the host lock is free.\n',
    );
  } finally {
    process.exit(1);
  }
}

function command(
  program,
  args,
  { allow = [0], input, timeout = 120000, log = false, inheritLock = false, processGroup = false, env = process.env } = {},
) {
  return new Promise(resolve => {
    if (inheritLock) {
      const stdio = ['pipe', 'pipe', 'pipe', ...Array(6).fill('ignore'), lockFd];
      const child = spawn(program, args, { stdio, env, detached: processGroup });
      const abortBackup = reason => {
        // A descendant may be outside the process group and keep the pipes
        // open. Do not wait for close or attempt rollback: any surviving
        // holder of FD 9 continues to fence recovery.
        try {
          // An exited leader no longer identifies a process group we own.
          if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL');
          else reason += '; backup process group termination could not be confirmed';
        } catch (error) {
          if (error.code !== 'ESRCH') reason += '; backup process group termination could not be confirmed';
        }
        abortPendingHostMutation(reason);
      };
      let stdout = '',
        stderr = '';
      let timedOut = false;
      const deadline = setTimeout(() => {
        if (processGroup) abortBackup('Pre-change backup exceeded its deadline');
        timedOut = true;
        child.kill('SIGKILL');
      }, timeout);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', part => {
        stdout += part;
        if (stdout.length > 8 * 1024 * 1024) {
          if (processGroup) abortBackup('Pre-change backup exceeded its output limit');
          child.kill();
        }
      });
      child.stderr.on('data', part => {
        stderr += part;
        if (stderr.length > 8 * 1024 * 1024) {
          if (processGroup) abortBackup('Pre-change backup exceeded its output limit');
          child.kill();
        }
      });
      child.on('error', () => {});
      child.on('close', rc => {
        clearTimeout(deadline);
        const code = timedOut ? -1 : (rc ?? -1);
        resolve({ code, ok: allow.includes(code), stdout: stdout.replace(/\n+$/u, ''), stderr: log ? stderr : '' });
      });
      child.stdin.end(input);
      return;
    }
    const child = execFile(program, args, { timeout, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', env }, (err, stdout, stderr) => {
      const rc = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      resolve({ code: rc, ok: allow.includes(rc), stdout: stdout.replace(/\n+$/u, ''), stderr: log ? stderr : '' });
    });
    if (input === undefined) child.stdin?.end();
    else child.stdin?.end(input);
  });
}
async function checked(program, args, options = {}) {
  const result = await command(program, args, options);
  requireState(result.ok, `Host lifecycle operation failed: ${program}`);
  return result.stdout;
}
const sys = (...args) => checked('systemctl', args);
const pod = (...args) => checked('podman', args);
// A mutation's outcome is unknown if its waiting CLI has not returned. End
// this invocation without rollback, but let the detached waiter keep FD 9
// until systemd or sudo settles. No staged file or lifecycle pipe is used.
function mutate(program, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { detached: true, stdio: [...Array(9).fill('ignore'), lockFd] });
    const deadline = setTimeout(() => abortPendingHostMutation('Host mutation has not settled'), 120000);
    child.once('error', error => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once('close', code => {
      clearTimeout(deadline);
      if (code === 0) resolve();
      else reject(Error(`Host lifecycle mutation failed: ${program}`));
    });
  });
}
const mutateSystemctl = (...args) => mutate('systemctl', args);
// sudo may close FD 9. The fixed shell remains the unprivileged lock-holder
// while waiting for the privileged helper; it never interpolates arguments.
const gate = verb =>
  verb === 'status'
    ? checked('sudo', ['-n', gateTool, verb])
    : mutate('/bin/sh', ['-c', '"$@"; exit "$?"', 'codexia-gate', 'sudo', '-n', gateTool, verb]);
const health = async () => {
  // Preserve the exact private socket/timeout proof while moving its control
  // flow into the native transaction authority.
  await checked(
    'curl',
    [
      '--noproxy',
      '*',
      '--fail',
      '--silent',
      '--show-error',
      '--max-time',
      '3',
      '--unix-socket',
      '/var/lib/codexia-origin/api.sock',
      'http://localhost/health/ready',
    ],
    { timeout: 4000 },
  );
};
const assertClosed = () =>
  requireState(!exists(path.join(state, 'cutover-transaction.json')), 'Coordinated API epoch maintenance is pending');
function reviewedRelease(unitPath, releasePath, phase) {
  requireState(regular(unitPath, false), 'Prior unit is not a regular file');
  const text = read(unitPath);
  const image = only(text, 'Image');
  const mode = only(text, 'Environment=CODEXIA_AUTH_MODE');
  const digest = only(text, 'Environment=CODEXIA_AUTH_SETTINGS_SHA256');
  const envFile = only(text, 'EnvironmentFile');
  requireState(
    digestImage(image) &&
      mode === 'better-auth' &&
      hash64.test(digest) &&
      envFile.startsWith('/') &&
      envFile.endsWith(`/.config/codexia-auth/runtime-${digest}.env`),
    'Unreviewed previous release identity',
  );
  requireState(regular(envFile) && sha(fs.readFileSync(envFile)) === digest, 'Previous Auth settings changed');
  requireState(regular(releasePath, false), 'Previous release record is not regular');
  const record = json(releasePath);
  const binding = ['repository', 'repositoryId', 'ownerId'].some(key => Object.hasOwn(record, key));
  requireState((!binding && phase !== 'committed') || matchTarget(record), 'Previous release owner mismatch');
  requireState(
    record.authMode === 'better-auth' && record.authSettingsSha256 === digest && record.image === image,
    'Previous release and Quadlet mismatch',
  );
  if (phase === 'committed') {
    requireState(
      record.format === 'codexia-push-deployment/v1' && regular(unitPath) && regular(releasePath),
      'Committed release has invalid protection',
    );
  }
  return { image, record, digest };
}
function parseIntent() {
  const v = json(intent);
  if (v.format === 'codexia-deploy-transaction/v1')
    throw Error('Legacy v1 transaction requires the exact prior source revision that wrote this pending v1 journal; state retained');
  requireState(
    matchTarget(v) &&
      v.format === 'codexia-deploy-transaction/v2' &&
      ['pending', 'committed'].includes(v.phase) &&
      ['hadUnit', 'gateWasOpen', 'apiLinkCreated', 'gateHeldForActivation', 'releasePresent'].every(k => typeof v[k] === 'boolean') &&
      (v.hadUnit || !v.gateWasOpen) &&
      (!v.gateHeldForActivation || !v.gateWasOpen) &&
      (v.backupRunId === undefined || (typeof v.backupRunId === 'string' && uuid.test(v.backupRunId))) &&
      (v.backupOmitted === undefined || (v.backupOmitted === true && v.hadUnit && v.backupRunId === undefined)) &&
      (v.schemaChange === undefined ||
        (v.hadUnit &&
          (v.schemaChange.authCatalogSha256 === undefined || /^sha256:[a-f0-9]{64}$/u.test(v.schemaChange.authCatalogSha256)) &&
          /^sha256:[a-f0-9]{64}$/u.test(v.schemaChange.planDigest ?? '') &&
          /^sha256:[a-f0-9]{64}$/u.test(v.schemaChange.from ?? '') &&
          /^sha256:[a-f0-9]{64}$/u.test(v.schemaChange.stepsDigest ?? '') &&
          /^[^\s@]+@sha256:[a-f0-9]{64}$/u.test(v.schemaChange.image ?? ''))) &&
      (v.apiEpochUpgrade === undefined ||
        (v.hadUnit &&
          (v.backupOmitted === true ? v.backupRunId === undefined : v.backupRunId !== undefined) &&
          Number.isSafeInteger(v.apiEpochUpgrade.from) &&
          v.apiEpochUpgrade.from >= 8 &&
          Number.isSafeInteger(v.apiEpochUpgrade.to) &&
          v.apiEpochUpgrade.to > v.apiEpochUpgrade.from &&
          /^[^\s@]+@sha256:[a-f0-9]{64}$/u.test(v.apiEpochUpgrade.image ?? '') &&
          [undefined, true].includes(v.apiEpochUpgrade.frontendPending))),
    'Invalid deployment transaction intent',
  );
  if (v.recoveryOperationId !== undefined || v.recoveryEvidenceSha256 !== undefined)
    requireState(
      !v.hadUnit &&
        !v.gateWasOpen &&
        !v.releasePresent &&
        v.gateHeldForActivation &&
        /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(v.recoveryOperationId ?? '') &&
        hash64.test(v.recoveryEvidenceSha256 ?? ''),
      'Invalid restored deployment intent',
    );
  if (v.backupAttach !== undefined)
    requireState(
      v.phase === 'pending' &&
        v.hadUnit &&
        v.releasePresent &&
        !v.apiLinkCreated &&
        !v.gateHeldForActivation &&
        v.backupRunId === undefined &&
        v.backupOmitted === undefined &&
        v.schemaChange === undefined &&
        typeof v.backupAttach?.digest === 'string' &&
        hash64.test(v.backupAttach.digest) &&
        typeof v.backupAttach.wasInstalled === 'boolean',
      'Invalid backup attachment intent',
    );
  const prior =
    v.phase === 'committed'
      ? reviewedRelease(active, release, v.phase)
      : v.hadUnit
        ? reviewedRelease(path.join(state, 'rollback-api.container'), path.join(state, 'rollback-release.json'), v.phase)
        : null;
  if (v.phase === 'pending') requireState(!v.hadUnit || v.releasePresent, 'Previous release snapshot missing');
  if (v.phase === 'committed')
    requireState(
      prior &&
        v.candidateImage === prior.image &&
        v.authSettingsSha256 === prior.digest &&
        v.recoveryOperationId === prior.record.recoveryOperationId &&
        v.recoveryEvidenceSha256 === prior.record.recoveryEvidenceSha256,
      'Committed deployment identity mismatch',
    );
  return { ...v, prior: prior?.image };
}
async function stopLoadedAPI() {
  const load = await sys('--user', 'show', '--property=LoadState', '--value', 'codexia-api.service').catch(() => {
    throw Error('Could not inspect systemd load state for codexia-api.service');
  });
  if (load === 'not-found') return false;
  requireState(load === 'loaded', 'Unexpected systemd load state during recovery');
  await mutateSystemctl('--user', 'stop', 'codexia-api.service').catch(() => {
    throw Error('Could not stop and verify the active API');
  });
  const stopped = await sys('--user', 'show', '--property=ActiveState', '--value', 'codexia-api.service').catch(() => {
    throw Error('Could not stop and verify the active API');
  });
  requireState(stopped === 'inactive', 'Could not stop and verify the active API');
  return true;
}
/** Native verification runs only the authenticated candidate, not the retained previous executable. */
async function candidateHelper([program, ...prefix], image, operation, args = []) {
  return command(program, [...prefix, operation, lock, image, ...args], {
    inheritLock: true,
    timeout: 600000,
    env: { ...process.env, CODEXIA_IMAGE_REPOSITORY: imageRepo },
  });
}
async function candidateSchema(helper, image, operation, args = []) {
  const result = await candidateHelper(helper, image, operation, args);
  if (!result.ok) return null;
  try {
    return JSON.parse(result.stdout.split(/\r?\n/u).at(-1));
  } catch {
    return null;
  }
}
function priorPlanArgs(identity) {
  requireState(
    /^sha256:[a-f0-9]{64}$/u.test(identity?.migrationFingerprint ?? '') &&
      Number.isSafeInteger(identity?.apiEpoch) &&
      identity.apiEpoch > 0,
    'The retained prior release identity is not proven',
  );
  return [identity.migrationFingerprint, String(identity.apiEpoch)];
}
/** Restore the old writer only after re-proving the approved pre-change state using the current candidate.
 * A receipt alone, an unavailable candidate, a changed plan or an unverified Auth catalog cannot authorize rollback. */
async function schemaUntouched(change, priorImage, candidateImage, helper) {
  if (candidateImage !== change.image || !digestImage(candidateImage) || !helper || !change.authCatalogSha256) return false;
  try {
    const prior = reviewedRelease(path.join(state, 'rollback-api.container'), path.join(state, 'rollback-release.json'), 'pending');
    if (prior.image !== priorImage || prior.record.identity?.migrationFingerprint !== change.from) return false;
    const receipt = await candidateSchema(helper, candidateImage, 'schema-receipt');
    if (receipt?.state !== 'bound' || receipt.fingerprint !== change.from) return false;
    const plan = await candidateSchema(helper, candidateImage, 'plan-maintenance', priorPlanArgs(prior.record.identity));
    if (plan?.digest !== change.planDigest || plan.from !== change.from || plan.target !== change.target) return false;
    return (await candidateHelper(helper, candidateImage, 'verify-clients', [prior.digest, change.authCatalogSha256])).ok;
  } catch {
    return false;
  }
}
// Durable before it matters: neither a reboot nor a manual start runs the installed unit while the drop-in exists.
async function holdAPI() {
  fs.mkdirSync(path.dirname(holdDropin), { recursive: true, mode: 0o700 });
  // Replaced by rename: an existing hold is never observed truncated.
  const next = `${holdDropin}.tmp`;
  durableWrite(next, '[Unit]\nConditionPathExists=/dev/null/held\n', false);
  fs.renameSync(next, holdDropin);
  fsyncDirectory(path.dirname(holdDropin));
  fsyncDirectory(quadlet);
  await mutateSystemctl('--user', 'daemon-reload');
}
// A held DDL change keeps the prior unit definition, not a running prior API. The candidate may already have replaced
// the Quadlet before failing, but it must never be restarted against the changed database. The candidate may also have
// published its release record; the approved resumption is admitted against the prior one.
async function parkPriorRelease(priorImage, releasePresent) {
  const snapshot = path.join(state, 'rollback-api.container');
  requireState(
    regular(snapshot, false) && (!exists(active) || regular(active, false)),
    'Cannot restore the retained prior Quadlet while the schema change is held',
  );
  requireState(only(read(snapshot), 'Image') === priorImage, 'Held prior Quadlet image differs from the journal');
  // The hold precedes the prior definition: the old unit is never installed startable.
  await holdAPI();
  if (!exists(active) || !fs.readFileSync(active).equals(fs.readFileSync(snapshot))) {
    install(snapshot, active);
    await mutateSystemctl('--user', 'daemon-reload');
  }
  requireState(
    !(await command('systemctl', ['--user', 'is-active', '--quiet', 'codexia-api.service'])).ok,
    'The prior API must remain stopped while the schema change is held',
  );
  if (releasePresent) install(path.join(state, 'rollback-release.json'), release);
}
async function recover({ backupOnly = false, candidateImage = null } = {}) {
  assertClosed();
  if (!exists(intent)) return;
  requireState(regular(intent, false), 'Deployment journal is not a regular file');
  let v;
  try {
    v = parseIntent();
  } catch (err) {
    if (err.message?.includes('Legacy v1 transaction')) throw err;
    throw Error('Invalid deployment transaction or prior release snapshot; recovery state retained');
  }
  requireState(!backupOnly || v.backupAttach !== undefined, 'Pending deployment requires normal recovery before backup attachment');
  if (v.phase === 'committed') {
    const [stateGate, source, activeStatus, running] = await Promise.all([
      gate('status'),
      sys('--user', 'show', '--property=SourcePath', '--value', 'codexia-api.service'),
      command('systemctl', ['--user', 'is-active', '--quiet', 'codexia-api.service']),
      pod('inspect', '--format', '{{.State.Running}} {{.State.Health.Status}} {{.ImageName}}', 'codexia-api'),
    ]);
    requireState(
      stateGate === 'open' && source === active && activeStatus.ok && running === `true healthy ${v.prior}`,
      'Committed transaction does not match live healthy API',
    );
    await health();
    cleanJournal();
    fsyncDirectory(state);
    console.log('CLEANED_COMMITTED_TRANSACTION');
    return;
  }
  await gate('close');
  requireState((await gate('status')) === 'closed', 'Could not fence publication for recovery');
  const loaded = await stopLoadedAPI();
  // An approved DDL plan may already be applied, and restoring the prior Quadlet is not a database restore. The prior
  // image is restarted only when the database proves it still carries the prior release (nothing was applied);
  // otherwise publication stays closed, the API stopped and the journal retained for an explicit restore. Once an API
  // epoch step has passed its readiness proof the certified Frontend may already be switched, so the prior epoch is
  // never restarted.
  if (
    v.apiEpochUpgrade?.frontendPending ||
    (v.schemaChange &&
      !(await schemaUntouched(v.schemaChange, v.prior, candidateImage, [
        'bash',
        path.join(import.meta.dirname, 'provision-auth-database.sh'),
      ])))
  ) {
    // Held: publication closed and the writer stopped are proven above; the journal, the prior release snapshot and the
    // pre-change backup run stay as they are. The regular update path resolves the same steps, asks for approval again
    // and resumes; an explicit restore remains the only other way out.
    await parkPriorRelease(v.prior, v.releasePresent);
    console.log(v.apiEpochUpgrade ? 'HELD_API_EPOCH_UPGRADE' : 'HELD_SCHEMA_CHANGE');
    return;
  }
  restoreHelpers();
  if (!loaded) {
    requireState(!v.hadUnit, 'Prior API unit disappeared during interrupted deployment');
    const presence = await command('podman', ['container', 'exists', 'codexia-api'], { allow: [0, 1] });
    requireState(presence.ok, 'Could not inspect orphan API container');
    if (presence.code === 0)
      requireState(
        (await pod('inspect', '--format', '{{.State.Running}}', 'codexia-api')) === 'false',
        'API container may still be running without a loaded systemd unit; recovery intent retained',
      );
  }
  if (v.backupAttach) {
    // Attach never changes the base Quadlet or release record. Drift requires
    // operator reconciliation and cannot be overwritten by attachment recovery.
    requireState(
      regular(active, false) &&
        regular(release) &&
        read(active) === read(path.join(state, 'rollback-api.container')) &&
        read(release) === read(path.join(state, 'rollback-release.json')),
      'Backup attachment release changed during recovery; publication remains closed',
    );
    const installed = exists(backupDropin);
    const staged = exists(backupDropinTemp);
    const matches = file => regular(file) && sha(fs.readFileSync(file)) === v.backupAttach.digest;
    requireState(!installed || matches(backupDropin), 'Backup API drop-in changed during recovery; publication remains closed');
    if (v.backupAttach.wasInstalled) {
      // Preserve the original file across restart and across another interruption.
      // The prior running API used no attachment, so park the file during restart.
      requireState(
        installed !== staged && matches(installed ? backupDropin : backupDropinTemp),
        'Prior backup API drop-in cannot be proven; publication remains closed',
      );
      if (installed) fs.renameSync(backupDropin, backupDropinTemp);
    } else {
      requireState(!staged || regular(backupDropinTemp), 'Unexpected backup API staging file; publication remains closed');
      remove(backupDropin, backupDropinTemp);
    }
    if (exists(path.dirname(backupDropin))) fsyncDirectory(path.dirname(backupDropin));
  }
  if (v.hadUnit) {
    if (!v.backupAttach) install(path.join(state, 'rollback-api.container'), active);
    remove(holdDropin);
    await mutateSystemctl('--user', 'daemon-reload');
    await mutateSystemctl('--user', 'reset-failed', 'codexia-api.service');
    await mutateSystemctl('--user', 'start', 'codexia-api.service');
    // One Podman snapshot proves health and image identity at the same instant.
    const [healthState, image] = (await pod('inspect', '--format', '{{.State.Health.Status}} {{.ImageName}}', 'codexia-api')).split(' ');
    requireState(healthState === 'healthy', 'Prior API did not recover from interrupted deployment');
    requireState(image === v.prior, 'Recovered API image does not match the recorded prior release');
  } else {
    remove(active);
    if (v.apiLinkCreated && exists(link)) {
      requireState(
        info(link)?.isSymbolicLink() && fs.readlinkSync(link) === '../codexia-api.service',
        'Unexpected API activation link during recovery',
      );
      remove(link);
    }
    await mutateSystemctl('--user', 'daemon-reload');
  }
  if (!v.backupAttach) {
    if (v.releasePresent) install(path.join(state, 'rollback-release.json'), release);
    else remove(release);
  }
  if (v.hadUnit) {
    if (v.backupAttach) {
      await confirmAPISource();
      await priorRelease(true, v.prior, read(active));
    }
    await health();
    if (v.backupAttach?.wasInstalled) {
      fs.renameSync(backupDropinTemp, backupDropin);
      fsyncDirectory(path.dirname(backupDropin));
    }
    if (v.gateWasOpen) {
      if (v.backupAttach) await sys('is-active', '--quiet', 'codexia-cloudflared.service');
      await gate('open');
      requireState((await gate('status')) === 'open', 'Recovered publication gate did not reopen');
    } else if (v.gateHeldForActivation || v.backupAttach) {
      requireState((await gate('status')) === 'closed', 'Recovery unexpectedly opened publication');
    }
  } else {
    requireState((await gate('status')) === 'closed', 'API-less recovery must keep publication closed');
  }
  if (v.backupRunId) await checked(backupControl, ['deploy-interrupted', v.backupRunId]);
  cleanJournal();
  fsyncDirectory(state);
  console.log('RECOVERED_PREVIOUS_RELEASE');
}
async function confirmAPISource() {
  await sys('--user', 'is-active', '--quiet', 'codexia-api.service');
  const source = await sys('--user', 'show', '--property=SourcePath', '--value', 'codexia-api.service');
  requireState(source === active, 'Backup attachment API is not running from the reviewed Quadlet');
}

async function attachBackup(image) {
  requireState(
    !exists(intent) && !exists(path.join(state, 'backup-transaction')),
    'Pending transaction requires recovery before backup attachment',
  );
  const current = reviewedRelease(active, release, 'pending');
  requireState(
    current.image === image && current.record.format === 'codexia-push-deployment/v1' && regular(release),
    'Backup attachment requires the installed reviewed release',
  );
  const expected = (await pod('image', 'inspect', '--format', '{{.Id}}', image)).replace(/^sha256:/u, '');
  const confirmAPI = async () => {
    const live = await pod('inspect', '--format', '{{.Image}} {{.State.Health.Status}}', 'codexia-api');
    requireState(
      hash64.test(expected) && live.replace(/^sha256:/u, '') === `${expected} healthy`,
      'Backup attachment requires the expected healthy API image',
    );
    await confirmAPISource();
    await priorRelease(true, image, read(active));
    await health();
  };
  const attached = async () => {
    const observed = await command('podman', [
      'exec',
      'codexia-api',
      'sh',
      '-ec',
      'test -n "$CODEXIA_BACKUP_API_DATABASE_URL" && test -r "$CODEXIA_BACKUP_PUBLIC_KEY_FILE" && test -r "$CODEXIA_BACKUP_POLICY_FILE"',
    ]);
    return observed.ok;
  };
  await confirmAPI();
  await checked(backupControl, ['deploy-check'], { inheritLock: true });
  const staged = path.join(HOME, '.config/codexia-backup/api-quadlet.conf');
  requireState(regular(staged), 'Missing protected backup API settings');
  const content = read(staged);
  const digest = sha(content);
  const installed = exists(backupDropin);
  requireState(!exists(backupDropinTemp) || (!installed && regular(backupDropinTemp)), 'Unexpected backup API staging file');
  requireState(
    !installed || (regular(backupDropin) && sha(fs.readFileSync(backupDropin)) === digest),
    'Installed backup API settings differ from reviewed settings',
  );
  const installDropin = () => {
    if (installed) return;
    fs.mkdirSync(path.dirname(backupDropin), { recursive: true, mode: 0o700 });
    requireState(!exists(backupDropinTemp) || regular(backupDropinTemp), 'Unexpected backup API staging file');
    remove(backupDropinTemp);
    durableWrite(backupDropinTemp, content);
    fs.renameSync(backupDropinTemp, backupDropin);
    fsyncDirectory(path.dirname(backupDropin));
  };
  if (await attached()) {
    installDropin();
    return;
  }

  await sys('is-active', '--quiet', 'codexia-cloudflared.service');
  const gateState = await gate('status');
  requireState(gateState === 'open' || gateState === 'closed', 'Publication gate state is not canonical');
  clearOrphanRollbackCopies(current.record.previousImage);
  durableWrite(path.join(state, 'rollback-api.container'), read(active));
  durableWrite(path.join(state, 'rollback-release.json'), read(release));
  // Before the rename, only inert staging and the existing rollback copies
  // can remain. Same-image deployment already verifies and clears those copies.
  requireState(!exists(backupAttachStaging) || regular(backupAttachStaging), 'Unexpected backup attachment intent staging file');
  remove(backupAttachStaging);
  commitJSON(
    intent,
    {
      format: 'codexia-deploy-transaction/v2',
      phase: 'pending',
      ...target,
      hadUnit: true,
      releasePresent: true,
      apiLinkCreated: false,
      gateHeldForActivation: false,
      gateWasOpen: gateState === 'open',
      backupAttach: { digest, wasInstalled: installed },
    },
    backupAttachStaging,
  );
  try {
    await gate('close');
    requireState((await gate('status')) === 'closed', 'Could not fence publication for backup attachment');
    installDropin();
    await mutateSystemctl('--user', 'daemon-reload');
    await mutateSystemctl('--user', 'restart', 'codexia-api.service');
    requireState(await attached(), 'Restarted API did not load backup settings');
    await confirmAPI();
    if (gateState === 'open') await gate('open');
    requireState((await gate('status')) === gateState, 'Could not restore publication after backup attachment');
  } catch (error) {
    try {
      await recover();
    } catch (recoveryError) {
      throw Error(`${error.message}; backup attachment recovery pending: ${recoveryError.message}`);
    }
    throw error;
  }
  cleanJournal();
  fsyncDirectory(state);
  console.log('API_CONFIGURED');
}

// Ansible transfers this file alone for recovery. Both native and common-engine mutations call this admission
// after acquiring host.lock; maintainer hooks probe that same flock while dpkg owns its database lock.
export function assertPackageManagerIdle() {
  let busy;
  try {
    const locks = fs.readFileSync('/proc/locks', 'utf8');
    busy = ['/var/lib/dpkg/lock-frontend', '/var/lib/dpkg/lock'].some(file => {
      let stat;
      try {
        stat = fs.statSync(file, { bigint: true });
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
      if (!stat.isFile()) throw Error('The package manager lock is not a regular file');
      // Linux major()/minor(); /proc/locks identifies the lock by device and inode, not inode alone.
      const major = ((stat.dev >> 8n) & 0xfffn) | ((stat.dev >> 32n) & ~0xfffn);
      const minor = (stat.dev & 0xffn) | ((stat.dev >> 12n) & ~0xffn);
      return locks.split('\n').some(line => {
        const match = /^\d+:\s+POSIX\s+ADVISORY\s+WRITE\s+\d+\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s/u.exec(line);
        return match && BigInt(`0x${match[1]}`) === major && BigInt(`0x${match[2]}`) === minor && BigInt(match[3]) === stat.ino;
      });
    });
  } catch (error) {
    throw Error(`The package manager lock could not be observed; deployment refused: ${error.message}`);
  }
  if (busy) throw Error('apt/dpkg is changing packages; retry the deployment after it finishes');
}

async function entry() {
  if (!process.env.HOME?.startsWith('/') || HOME.includes('\n')) throw Error('Invalid service home');
  if (![state, quadlet].every(p => p.startsWith('/') && !p.includes('\n'))) throw Error('Invalid deployment paths');
  const mode = process.argv[2];
  const recovery = mode === 'recover' || mode === 'recover-backup';
  if (
    !owner ||
    !Number.isSafeInteger(target.repositoryId) ||
    target.repositoryId <= 0 ||
    !Number.isSafeInteger(target.ownerId) ||
    target.ownerId <= 0
  )
    throw Error('Missing repository identity');
  requireState(recovery || mode === 'deploy' || mode === 'attach-backup', 'Unexpected lifecycle command');
  assertClosed();
  if (recovery) {
    if (!exists(intent)) return;
    requireState(regular(lock, false), 'Deployment lock is missing or not regular; recovery state retained');
  } else if (mode === 'attach-backup') {
    requireState(regular(lock, false), 'Deployment lock is missing or not regular');
  } else {
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600));
  }
  // Linux flock(2) attaches the lock to the shared open-file description.
  // The parent keeps this descriptor until the native lifecycle operation ends.
  const lockStartedAt = process.hrtime.bigint();
  lockFd = fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
  try {
    const descriptors = ['ignore', 'ignore', 'pipe', ...Array(6).fill('ignore'), lockFd];
    const acquired = spawnSync('flock', ['--exclusive', '--nonblock', '-E', '75', '9'], { stdio: descriptors, encoding: 'utf8' });
    requireState(acquired.status === 0, 'Another Codexia deployment or backup holds the host lock', 'host lock admission');
    assertPackageManagerIdle();
    if (recovery)
      await recover({ backupOnly: mode === 'recover-backup', candidateImage: digestImage(process.argv[3]) ? process.argv[3] : null });
    else if (mode === 'attach-backup') await attachBackup(process.argv[3]);
    else await deploy(lockStartedAt);
  } finally {
    fs.closeSync(lockFd);
    lockFd = null;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  entry().catch(err => {
    console.error(err.message ?? 'Host lifecycle failed');
    if (err.stage) console.log(`FAILURE_STAGE=${err.stage}`);
    if (err.remedy) console.log(`FAILURE_REMEDY=${err.remedy}`);
    process.exit(1);
  });

async function ownerDatabase() {
  return readAdminSql(
    "SELECT system_identifier || ' ' || (SELECT oid FROM pg_database WHERE datname=current_database()) ||" +
      " ' sha256:' || encode(sha256(convert_to(setup.owner_id::text,'UTF8')),'hex') " +
      'FROM pg_control_system() CROSS JOIN codexia_auth.owner_setup setup ' +
      "WHERE setup.id='first-owner' AND setup.consumed_at IS NOT NULL " +
      'AND (SELECT count(*) FROM codexia_auth."user") = 1 ' +
      'AND EXISTS (SELECT FROM codexia_auth."user" u JOIN codexia_auth."passkey" p ON p."userId"=u.id ' +
      'WHERE u.id=setup.owner_id);',
  );
}
async function readAdminSql(sql) {
  const password = await checked('podman', [
    'secret',
    'inspect',
    '--showsecret',
    '--format',
    '{{.SecretData}}',
    'codexia-postgres-admin-password',
  ]);
  requireState(hash64.test(password), 'Invalid PostgreSQL administrator secret');
  return checked(
    'psql',
    [
      '-X',
      '-qAtw',
      '-v',
      'ON_ERROR_STOP=1',
      '-h',
      path.join(HOME, '.local/share/codexia-backup-postgres/socket'),
      '-U',
      'codexia_admin',
      '-d',
      'codexia',
    ],
    {
      input: `${sql}\n`,
      env: {
        ...process.env,
        PGPASSWORD: password,
        PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=10000',
      },
    },
  );
}
export function approvedWindow(record, now = Date.now()) {
  requireState(
    Number.isSafeInteger(record.notBeforeMs) &&
      Number.isSafeInteger(record.notAfterMs) &&
      record.notBeforeMs > 0 &&
      record.notAfterMs > record.notBeforeMs,
    'Invalid first activation window',
  );
  requireState(
    now >= record.notBeforeMs && now <= record.notAfterMs,
    'First activation approval window expired before publication',
    'first activation approval window expired',
  );
}
function approvedHost(record) {
  requireState(hash64.test(record.hostId) && sha(read('/etc/machine-id').trim()) === record.hostId, 'Approved host identity changed');
}
function ownerMarkers(cluster) {
  for (const name of ['owner-setup.installation', 'owner-setup.intent', 'owner-setup.promoted'])
    requireState(regular(path.join(state, name)), 'Prepared owner markers are unavailable');
  requireState(read(path.join(state, 'owner-setup.installation')).trimEnd() === cluster, 'Prepared cluster identity changed');
}
function verifySettings(file, digest) {
  return hash64.test(digest) && regular(file) && sha(fs.readFileSync(file)) === digest;
}
function approvedDatabaseRecord(record) {
  requireState(
    /^[1-9][0-9]{0,19}$/u.test(record.clusterId) &&
      /^[1-9][0-9]{0,9}$/u.test(record.databaseOid) &&
      /^sha256:[a-f0-9]{64}$/u.test(record.ownerBindingSha256),
    'Invalid approved database binding',
  );
}
async function verifySecretSet(digest) {
  requireState(hash64.test(digest), 'Approved secret-set identity is missing');
  await checked(path.join(HOME, '.local/bin/codexia-preflight-observe'), ['verify-secret-identities', digest], { inheritLock: true });
}
async function approvedActivation(cfg, hadUnit) {
  const first = cfg.firstActivation;
  const adoption = cfg.adoptionActivation;
  const restored = cfg.recoveryActivation;
  const approvals = [first, adoption, restored].filter(Boolean);
  requireState(approvals.length <= 1, 'Conflicting protected activation approvals');
  if (!hadUnit && cfg.production) requireState(approvals.length === 1, 'First activation requires an approved R6 or restored R3 plan');
  if (first || adoption) {
    const v = first || adoption;
    requireState(!hadUnit && hash64.test(v.settingsSha256), 'Unexpected existing API for approved activation');
    approvedWindow(v);
    approvedHost(v);
    approvedDatabaseRecord(v);
    requireState(
      cfg.authSettingsDigest === v.settingsSha256 && verifySettings(path.join(HOME, '.config/codexia-auth/runtime.env'), v.settingsSha256),
      'Approved Better Auth runtime settings changed',
    );
    if (first) {
      ownerMarkers(first.clusterId);
      const setupUnit = path.join(HOME, '.config/codexia-auth/owner-setup.container');
      requireState(regular(setupUnit) && only(read(setupUnit), 'Image') === cfg.image, 'The prepared owner setup image changed');
      requireState(
        read(path.join(state, 'owner-setup.intent')).trimEnd() ===
          `${target.repository}:${target.repositoryId}:${target.ownerId}:${v.clusterId}:${v.databaseOid}:${cfg.image}`,
        'The fresh installation identity changed',
      );
      requireState(read(path.join(state, 'owner-setup.promoted')).trimEnd() === 'activation-ready', 'The owner readiness marker changed');
    } else {
      requireState(hash64.test(v.secretSetSha256) && hash64.test(v.preservationSha256), 'Existing-owner adoption lacks preservation proof');
    }
    requireState(
      (await ownerDatabase()) === `${v.clusterId} ${v.databaseOid} ${v.ownerBindingSha256}`,
      'Approved database or owner identity changed',
    );
    await verifySecretSet(first ? v.secretSetSha256 : adoption.secretSetSha256);
  }
  if (restored) {
    requireState(
      !hadUnit &&
        hash64.test(restored.settingsSha256) &&
        hash64.test(restored.evidenceSha256) &&
        cfg.authSettingsDigest === restored.settingsSha256 &&
        /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(restored.operationId) &&
        typeof restored.authSchemaQuery === 'string' &&
        restored.authSchemaQuery.length > 0,
      'Invalid restored R3 approval',
      'restored R3 approval admission',
    );
    const observer = path.join(HOME, '.local/bin/codexia-preflight-observe');
    const result = await command(
      observer,
      ['verify-recovery-handoff', restored.evidenceSha256, restored.operationId, cfg.image, cfg.sourceSha],
      {
        inheritLock: true,
        timeout: 30000,
        env: { ...process.env, CODEXIA_IMAGE_REPOSITORY: imageRepo, CODEXIA_AUTH_SCHEMA_QUERY: restored.authSchemaQuery },
      },
    );
    // command() uses a fixed inherited host environment; the extra reviewed
    // schema observer is a source-bound control input. It must be supplied.
    requireState(result.ok, 'Restored target identity, fence or approval changed', 'restored R3 handoff admission');
    const fingerprint = await command(
      path.join(HOME, '.local/bin/codexia-backup'),
      ['fingerprint-restored-target', '--lock-file', lock, '--lock-fd', '9'],
      { inheritLock: true },
    );
    requireState(
      fingerprint.ok && fingerprint.stdout === result.stdout,
      'Restored database fingerprint changed',
      'restored R3 fingerprint admission',
    );
  }
  return approvals.length ? approvals[0] : null;
}
async function nativeCleanTarget() {
  const check = await command(path.join(HOME, '.local/bin/codexia-require-clean-api-target'), []);
  return check.ok;
}
function profileReporter(enabled, startedAt = process.hrtime.bigint()) {
  let since = startedAt;
  const record = (stage, started, ended) => {
    if (!enabled) return;
    const milliseconds = Number((ended - started) / 1000000n);
    try {
      fs.appendFileSync(path.join(state, 'deploy-transaction.timings'), `${stage} ${milliseconds}\n`, { mode: 0o600 });
    } catch {
      /* profiling must not affect lifecycle acceptance */
    }
  };
  const checkpoint = stage => {
    if (!enabled) return;
    const now = process.hrtime.bigint();
    record(stage, since, now);
    since = now;
  };
  // Nested operation timings do not advance the aggregate phase boundary.
  // finally records failed commands too, without changing their outcome.
  checkpoint.measure = async (stage, operation) => {
    if (!enabled) return operation();
    const start = process.hrtime.bigint();
    try {
      return await operation();
    } finally {
      record(`detail_${stage}`, start, process.hrtime.bigint());
    }
  };
  return checkpoint;
}
async function priorRelease(hadUnit, currentImage, priorUnit) {
  const present = exists(release);
  requireState(!present || regular(release, false), 'Previous release record is not regular');
  if (hadUnit) {
    requireState(present, 'Installed API requires a previous release record');
    const value = json(release);
    const digest = only(priorUnit, 'Environment=CODEXIA_AUTH_SETTINGS_SHA256');
    const identity = JSON.parse(await pod('exec', 'codexia-api', 'cat', '/app/update-identity.json'));
    const bound = ['repository', 'repositoryId', 'ownerId'].some(k => Object.hasOwn(value, k));
    requireState(
      (!bound || matchTarget(value)) &&
        value.format === 'codexia-push-deployment/v1' &&
        value.authMode === 'better-auth' &&
        value.authSettingsSha256 === digest &&
        value.image === currentImage &&
        isDeepStrictEqual(value.identity, identity) &&
        identity.format === 'codexia-backend-identity/v1' &&
        identity.profile === 'full',
      'Prior deployment record mismatches Quadlet, identity or settings',
    );
  }
  return present;
}
async function currentAPI() {
  const presence = await command('podman', ['container', 'exists', 'codexia-api'], { allow: [0, 1] });
  requireState(presence.ok, 'Unable to inspect running API presence');
  if (presence.code === 1) return '';
  return pod('inspect', '--format', '{{.Id}} {{.Image}} {{.ImageName}} {{.State.Running}} {{.State.Health.Status}}', 'codexia-api');
}
async function restorePrevious(s) {
  let failed = false;
  const tryStep = async fn => {
    try {
      await fn();
    } catch {
      failed = true;
    }
  };
  await tryStep(() => s.checkpoint.measure('rollback_gate_close', () => gate('close')));
  if (failed) {
    // Fail closed. Never stop/restart a writer unless the host publication
    // gate was successfully fenced, even when handling a failed candidate.
    s.checkpoint('failed_transition');
    return false;
  }
  let helpersRestored = true;
  await restoreHelpersOrClose().catch(() => {
    helpersRestored = false;
  });
  if (s.hadUnit || exists(active))
    await tryStep(() => s.checkpoint.measure('rollback_stop', () => mutateSystemctl('--user', 'stop', 'codexia-api.service')));
  if (!helpersRestored) {
    // Publication stays closed and the writer stopped; recovery retries from the retained journal.
    s.checkpoint('rollback');
    return false;
  }
  if (s.hadUnit) {
    await tryStep(async () => {
      await s.checkpoint.measure('rollback_install', () => install(path.join(state, 'rollback-api.container'), active));
      remove(holdDropin);
      await s.checkpoint.measure('rollback_reload', () => mutateSystemctl('--user', 'daemon-reload'));
      await s.checkpoint.measure('rollback_reset_failed', () => mutateSystemctl('--user', 'reset-failed', 'codexia-api.service'));
      await s.checkpoint.measure('rollback_start', () => mutateSystemctl('--user', 'start', 'codexia-api.service'));
      const restored = await s.checkpoint.measure('rollback_inspect', () =>
        pod('inspect', '--format', '{{.State.Health.Status}} {{.ImageName}}', 'codexia-api'),
      );
      requireState(restored === `healthy ${s.rollbackImage}`, 'Previous API failed to recover with exact image');
      if (s.gateWasOpen) await s.checkpoint.measure('rollback_gate_open', () => gate('open'));
    });
  } else {
    await tryStep(async () => {
      remove(active);
      if (s.apiLinkCreated) remove(link);
      await mutateSystemctl('--user', 'daemon-reload');
    });
  }
  if (!failed) {
    await tryStep(async () => {
      await s.checkpoint.measure('rollback_release', () => {
        if (s.releasePresent) install(path.join(state, 'rollback-release.json'), release);
        else remove(release);
      });
    });
    if (s.backupPendingId)
      await tryStep(() =>
        s.checkpoint.measure('rollback_backup', () =>
          checked(backupControl, ['deploy-interrupted', s.backupPendingId], { inheritLock: true }),
        ),
      );
  }
  if (!failed)
    await s.checkpoint.measure('rollback_cleanup', () => {
      cleanJournal();
      fsyncDirectory(state);
    });
  s.checkpoint('rollback');
  return !failed;
}
/**
 * Without a journal no transaction is recoverable. An interruption between snapshot and intent creation, or during
 * journal cleanup after commit, leaves rollback copies behind. Under the host lock only copies proven to be ours are
 * cleared: a (possibly truncated) prefix of the live source, or the prior record of the committed release whose Quadlet
 * and release record still agree with each other, with the previous image and with their retained Auth settings. Any
 * other content, including a copy that cannot be proven, is an unknown state and stays for the owner.
 */
export function clearOrphanRollbackCopies(verifiedPreviousImage) {
  const unitCopy = path.join(state, 'rollback-api.container');
  const releaseCopy = path.join(state, 'rollback-release.json');
  // The previous image comes only from a current release that locked admission already verified against the running
  // Quadlet, identity and settings (priorRelease); this function never reads an unverified release record.
  const previousImage = verifiedPreviousImage;
  const refuse = () => {
    throw failure('Unrecognized rollback snapshot without a deployment journal', 'unrecognized rollback snapshot (retained for the owner)');
  };
  for (const file of [unitCopy, releaseCopy]) if (exists(file) && !regular(file, false)) refuse();
  // Each file is read once and compared from those bytes, so nothing is checked and then re-read.
  const prefixOfLive = (file, live) => {
    try {
      const copy = fs.readFileSync(file);
      return fs.readFileSync(live).subarray(0, copy.length).equals(copy);
    } catch {
      return false;
    }
  };
  // The prior release as it was committed: both copies agree (reviewedRelease) and are the recorded previous image.
  // Cleanup removes the Quadlet copy first, so a lone release copy is checked on the same Auth and owner facts.
  const priorProven = () => {
    if (previousImage === undefined) return false;
    try {
      if (exists(unitCopy) && exists(releaseCopy)) return reviewedRelease(unitCopy, releaseCopy, 'pending').image === previousImage;
      if (exists(releaseCopy)) {
        const record = json(releaseCopy);
        const binding = ['repository', 'repositoryId', 'ownerId'].some(key => Object.hasOwn(record, key));
        const envFile = path.join(HOME, '.config/codexia-auth', `runtime-${record.authSettingsSha256}.env`);
        return (
          record.image === previousImage &&
          record.authMode === 'better-auth' &&
          hash64.test(record.authSettingsSha256) &&
          (!binding || matchTarget(record)) &&
          regular(envFile) &&
          sha(fs.readFileSync(envFile)) === record.authSettingsSha256
        );
      }
    } catch {
      /* an unverifiable copy is not proven */
    }
    return false;
  };
  const present = [unitCopy, releaseCopy].filter(exists);
  if (!present.length) return [];
  const proven = priorProven() || present.every((file, _i) => prefixOfLive(file, file === unitCopy ? active : release));
  if (!proven) refuse();
  remove(...present);
  fsyncDirectory(state);
  return present.map(file => path.basename(file));
}
/**
 * Resumption of a held schema change, by the interrupted release or a corrected one. The retained journal, the certified
 * prior release, the database identity (release receipt of the prior, interrupted or approved image) and the verified
 * pre-change backup run must all agree with the residual change the operator just approved; otherwise nothing is adopted
 * and only an explicit restore remains. Whether the approved release continues the committed steps is proven by
 * apply-maintenance itself.
 */
async function heldJournal(cfg, staged) {
  const held = cfg.heldSchemaChange;
  requireState(held && exists(intent) && regular(intent, false), 'No held schema change to resume');
  let v;
  try {
    v = parseIntent();
  } catch {
    throw Error('Held deployment journal is invalid; recovery state retained');
  }
  requireState(
    v.phase === 'pending' &&
      v.hadUnit &&
      (v.schemaChange
        ? cfg.schemaChange &&
          v.schemaChange.from === held.from &&
          v.schemaChange.target === held.target &&
          cfg.schemaChange.from === held.from
        : // Without SQL in the journal a later migration could not be recorded before it commits, so none is admitted.
          v.apiEpochUpgrade?.frontendPending === true &&
          held.from === undefined &&
          (!cfg.schemaChange || cfg.schemaChange.from === cfg.schemaChange.target)) &&
      v.backupRunId === held.backupRunId &&
      v.backupOmitted === held.backupOmitted &&
      (!v.backupOmitted || cfg.backupOmissionApproved === true) &&
      v.prior === held.prior &&
      v.prior === cfg.admittedUnitImage,
    'Held schema change does not match the approved resumption',
    'held schema change admission',
  );
  requireState(
    (await gate('status')) === 'closed' && !(await command('systemctl', ['--user', 'is-active', '--quiet', 'codexia-api.service'])).ok,
    'A held schema change requires publication closed and the API stopped',
  );
  // Read the receipt once with the staged authenticated candidate. Its residual migration separately proves the
  // real catalog and completion under the existing lock; older artifacts are not executed to identify that state.
  const auth = uninstalled(staged, authHelper);
  const receipt = await candidateSchema(auth, cfg.image, 'schema-receipt');
  const from = held.from ?? json(path.join(state, 'rollback-release.json')).identity?.migrationFingerprint;
  requireState(
    (receipt?.state === 'bound' && [from, held.target, cfg.schemaChange?.target].includes(receipt.fingerprint)) ||
      (receipt?.state === 'migrating' && receipt.digest === v.schemaChange?.stepsDigest),
    'Database release identity does not match the held schema change',
  );
  const [shell, ...control] = uninstalled(staged, 'codexia-backup-control');
  if (!v.backupOmitted) await checked(shell, [...control, 'deploy-finished', v.backupRunId], { inheritLock: true });
  const { prior, ...raw } = v;
  return { ...held, from, raw, gateWasOpen: v.gateWasOpen, apiLinkCreated: v.apiLinkCreated, releasePresent: v.releasePresent };
}
async function deploy(lockStartedAt = process.hrtime.bigint()) {
  assertClosed();
  const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
  requireState(
    cfg &&
      typeof cfg === 'object' &&
      (digestImage(cfg.image) ||
        (cfg.production === false &&
          typeof cfg.fixtureImageRepository === 'string' &&
          cfg.image.startsWith(`${cfg.fixtureImageRepository}@sha256:`) &&
          hash64.test(cfg.image.split('@sha256:')[1] ?? ''))) &&
      /^[a-f0-9]{40}$/u.test(cfg.sourceSha) &&
      /^[a-f0-9]{64}$/u.test(cfg.authSettingsDigest) &&
      (!cfg.schemaChange ||
        [cfg.schemaChange.planDigest, cfg.schemaChange.stepsDigest].every(digest => /^sha256:[a-f0-9]{64}$/u.test(digest ?? ''))) &&
      cfg.candidateUnit?.startsWith(`${state}/`) &&
      cfg.authSettingsFile?.startsWith(`${HOME}/.config/codexia-auth/`),
    'Invalid signed deployment inputs',
  );
  const checkpoint = profileReporter(cfg.profile === true, lockStartedAt);
  checkpoint('lock_acquire');
  const staged = cfg.admittedUnitSha256 ? certifiedHelpers(cfg.helperDigests) : null;
  const held = cfg.heldSchemaChange ? await heldJournal(cfg, staged) : null;
  requireState(
    (held || !exists(intent)) && !exists(path.join(state, 'backup-transaction')),
    'Stale deployment admission: pending journal requires recovery',
    STALE,
  );
  // A crash between the durable temporary write and rename leaves only our own temporary files.
  // The held journal, prior release, backup and host lock have already been verified; do not let stale
  // scratch files block the next explicitly approved resumption.
  if (held) remove(`${intent}.tmp`, `${release}.tmp`);
  const [dbActive, dbHealth, dbSource, connector, gateState, observed] = await Promise.all([
    command('systemctl', ['--user', 'is-active', '--quiet', 'codexia-db.service']),
    command('podman', ['inspect', '--format', '{{.State.Health.Status}}', 'codexia-db']),
    sys('--user', 'show', '--property=SourcePath', '--value', 'codexia-db.service'),
    command('systemctl', ['is-active', 'codexia-cloudflared.service']),
    gate('status'),
    currentAPI(),
  ]);
  requireState(
    dbActive.ok && dbHealth.ok && dbHealth.stdout === 'healthy',
    'Deployment base runtime requires a healthy rootless PostgreSQL Quadlet',
    'base runtime admission (PostgreSQL)',
    RUN_BASE_STAGE,
  );
  requireState(
    dbSource === path.join(quadlet, 'codexia-db.container'),
    'Deployment base runtime requires the canonical generated PostgreSQL unit',
    'base runtime admission (database unit)',
    RUN_BASE_STAGE,
  );
  requireState(
    connector.ok && connector.stdout === 'active',
    'Deployment requires the independent host Cloudflare connector',
    'base runtime admission (Cloudflare connector)',
  );
  requireState(['open', 'closed'].includes(gateState), 'Publication gate state is not canonical', 'product publication gate admission');
  // A held schema change stopped the writer on purpose: it is admitted from the retained journal, never from a live container.
  requireState(
    held ? !observed.split(' ')[3]?.startsWith('true') : observed === cfg.admittedContainer,
    'Stale deployment admission: API container changed',
    STALE,
  );
  const hadUnit = Boolean(cfg.admittedUnitSha256);
  let priorUnit = '';
  let rollbackImage = '';
  let currentImage = '';
  if (hadUnit) {
    requireState(regular(active, false), 'Stale deployment admission: prior Quadlet unavailable', STALE);
    priorUnit = read(active);
    requireState(sha(fs.readFileSync(active)) === cfg.admittedUnitSha256, 'Stale deployment admission: Quadlet changed', STALE);
    rollbackImage = only(priorUnit, 'Image');
    requireState(
      (digestImage(rollbackImage) || (cfg.production === false && rollbackImage.startsWith(`${cfg.fixtureImageRepository}@sha256:`))) &&
        rollbackImage === cfg.admittedUnitImage,
      'Stale deployment admission: prior image changed',
      STALE,
    );
    if (held) {
      // The writer was stopped by the interrupted transaction: the prior release is proven by its retained snapshot.
      requireState(
        rollbackImage === held.prior && fs.readFileSync(active).equals(fs.readFileSync(path.join(state, 'rollback-api.container'))),
        'Stale deployment admission: held prior Quadlet changed',
        STALE,
      );
    } else {
      const parts = observed.split(' ');
      requireState(
        parts.length === 5 && parts[2] === rollbackImage && parts[3] === 'true' && parts[4] === 'healthy',
        'Stale deployment admission: running API identity changed',
        STALE,
      );
      const [activeService, liveHealth] = await Promise.all([
        command('systemctl', ['--user', 'is-active', '--quiet', 'codexia-api.service']),
        pod('inspect', '--format', '{{.State.Health.Status}}', parts[0]),
      ]);
      requireState(activeService.ok && liveHealth === 'healthy', 'Stale deployment admission: API is no longer healthy', STALE);
    }
    currentImage = rollbackImage;
  } else {
    requireState(
      await nativeCleanTarget(),
      'Stale deployment admission: first activation requires a clean API target',
      'first activation requires a clean API target',
    );
  }
  const approval = await approvedActivation(cfg, hadUnit);
  const releasePresent = held
    ? held.releasePresent &&
      (() => {
        requireState(
          fs.readFileSync(release).equals(fs.readFileSync(path.join(state, 'rollback-release.json'))),
          'Stale deployment admission: held previous release record changed',
          STALE,
        );
        return true;
      })()
    : await priorRelease(hadUnit, currentImage, priorUnit);
  requireState(
    verifySettings(cfg.authSettingsFile, cfg.authSettingsDigest),
    'Candidate Better Auth settings snapshot is invalid',
    'Better Auth settings snapshot',
  );
  if (hadUnit) {
    const priorDigest = only(priorUnit, 'Environment=CODEXIA_AUTH_SETTINGS_SHA256');
    const priorPath = path.join(HOME, `.config/codexia-auth/runtime-${priorDigest}.env`);
    requireState(
      hash64.test(priorDigest) &&
        priorUnit.split(/\r?\n/u).includes(`EnvironmentFile=${priorPath}`) &&
        verifySettings(priorPath, priorDigest),
      'Prior Better Auth settings snapshot is invalid',
      'Better Auth settings snapshot',
    );
    if (!held) {
      const auth = uninstalled(staged, authHelper);
      const expectedCatalog = cfg.schemaChange ? cfg.authCatalogSha256 : 'current';
      requireState(
        !cfg.schemaChange || /^sha256:[a-f0-9]{64}$/u.test(expectedCatalog ?? ''),
        'An approved source Auth catalog is required for schema maintenance',
      );
      requireState(
        (
          await candidateHelper(auth, cfg.image, 'verify-clients', [
            cfg.schemaChange ? priorDigest : cfg.authSettingsDigest,
            expectedCatalog,
          ])
        ).ok,
        'Better Auth schema or registered clients failed verification before service changes',
        'Better Auth client registration verification',
      );
      if (cfg.schemaChange) {
        // Reject a stale plan before stopping the healthy writer. The apply still re-plans after quiescence and backup.
        const exact = await candidateSchema(auth, cfg.image, 'plan-maintenance', priorPlanArgs(json(release).identity));
        requireState(
          exact?.digest === cfg.schemaChange.planDigest && exact.from === cfg.schemaChange.from && exact.target === cfg.schemaChange.target,
          'The database no longer matches the approved schema plan',
          'approved schema maintenance',
        );
      }
    }
  }
  // Only now, with the current release, running identity and Auth settings verified under the host lock, can a leftover
  // rollback copy be classified against the recorded previous image. A held resumption keeps its own retained snapshots.
  if (!held) {
    clearOrphanRollbackCopies(hadUnit && releasePresent ? json(release).previousImage : undefined);
    remove(...runtimeHelpers.map(priorHelper));
  }
  requireState(regular(cfg.candidateUnit), 'Staged candidate Quadlet is not protected');
  // A swap snapshots what is installed; a missing one could not be restored.
  requireState(
    !hadUnit || runtimeHelpers.every(name => regular(installedHelper(name), false)),
    'The installed runtime helpers of the existing release are missing or irregular',
  );
  const backupOmitted = cfg.backupOmissionApproved === true;
  if (backupOmitted) {
    requireState(hadUnit, 'Backup omission is only allowed for an existing release');
    if (held) requireState(held.raw.backupOmitted === true, 'Held update has different backup admission');
    else {
      const schema = await readAdminSql("SELECT to_regnamespace('codexia_backup') IS NOT NULL;");
      requireState(['t', 'f'].includes(schema), 'Backup destination observation is unknown');
      requireState(
        schema === 'f'
          ? !exists(backupDropin)
          : (await readAdminSql('SELECT active_revision IS NOT NULL FROM codexia_backup.state WHERE singleton;')) === 'f',
        'Backup destination is configured or unknown; backup omission refused',
      );
    }
  }
  const unchanged =
    !cfg.schemaChange &&
    !held &&
    hadUnit &&
    currentImage === cfg.image &&
    fs.readFileSync(active).equals(fs.readFileSync(cfg.candidateUnit));
  // The API epoch may move forward with its own approval and a pre-change backup or separately approved omission. A held resumption
  // uses the retained prior release record verified above.
  const priorIdentity = hadUnit ? json(release).identity : undefined;
  const epochUpgrade =
    priorIdentity?.apiEpoch !== undefined && cfg.identity?.apiEpoch !== priorIdentity.apiEpoch
      ? { from: priorIdentity.apiEpoch, to: cfg.identity.apiEpoch, image: cfg.image }
      : undefined;
  requireState(
    !epochUpgrade ||
      (cfg.apiEpochUpgradeApproved === true &&
        Number.isSafeInteger(epochUpgrade.from) &&
        epochUpgrade.from >= 8 &&
        Number.isSafeInteger(epochUpgrade.to) &&
        epochUpgrade.to > epochUpgrade.from &&
        cfg.identity.persistenceFormat === priorIdentity.persistenceFormat),
    'Stale deployment admission: the API epoch step is not approved for this release',
    STALE,
  );
  requireState(
    !held?.raw.apiEpochUpgrade || epochUpgrade?.to === held.raw.apiEpochUpgrade.to,
    'Held API epoch step does not match this release',
    'held schema change admission',
  );
  // The certified Frontend is switched between two runs: this one proves the candidate and leaves publication closed.
  // A corrected release on a held step is proven and held again; the earlier candidate's readiness is not its own.
  const awaitsFrontend =
    Boolean(epochUpgrade) && (cfg.deployedUiEpoch !== epochUpgrade.to || (Boolean(held) && held.raw.apiEpochUpgrade?.image !== cfg.image));
  // Admission completes only after owner approval, prior-release binding,
  // Better Auth verification and candidate snapshot checks. This is the
  // same mutation boundary that the former Bash checkpoint measured.
  checkpoint('locked_admission');
  const wants = path.dirname(link);
  fs.mkdirSync(wants, { recursive: true, mode: 0o700 });
  const existingLink = info(link);
  requireState(
    !existingLink || (existingLink.isSymbolicLink() && fs.readlinkSync(link) === '../codexia-api.service'),
    'Unexpected systemd activation link',
  );
  const apiLinkCreated = held ? held.apiLinkCreated : !existingLink;
  const installLink = () => {
    if (apiLinkCreated && !info(link)) fs.symlinkSync('../codexia-api.service', link);
  };
  const journalHeader = { format: 'codexia-deploy-transaction/v2', phase: 'pending', ...target, hadUnit, releasePresent };
  if (unchanged) {
    // The locked identity check already read Podman's last health result. Verify the host path now,
    // before recreating the activation link for an API that may no longer respond.
    await health().catch(() => {
      throw failure('Stale deployment admission: unchanged API readiness failed', STALE);
    });
    // The same image and Quadlet can still carry the helpers of an earlier source. The swap changes no service, but the
    // ordinary journal protects it: no backup starts on a mixed set, and recovery restores the prior one.
    const stale = runtimeHelpers.some(name => read(installedHelper(name)) !== staged.get(name));
    if (stale) {
      snapshot(active, path.join(state, 'rollback-api.container'));
      snapshot(release, path.join(state, 'rollback-release.json'));
      durableWrite(intent, {
        ...journalHeader,
        gateWasOpen: gateState === 'open',
        apiLinkCreated: false,
        gateHeldForActivation: false,
      });
      fsyncDirectory(state);
      await admitHelpers(staged, backupOmitted);
      cleanJournal();
      fsyncDirectory(state);
    }
    installLink();
    if (apiLinkCreated) await mutateSystemctl('--user', 'daemon-reload');
    checkpoint('reapply');
    console.log((apiLinkCreated || stale ? 'REPAIRED ' : 'UNCHANGED ') + cfg.image);
    return;
  }
  const s = {
    hadUnit,
    gateWasOpen: held ? held.gateWasOpen : gateState === 'open',
    apiLinkCreated,
    releasePresent,
    rollbackImage,
    backupPendingId: held ? held.raw.backupRunId : hadUnit && !backupOmitted ? randomUUID() : '',
    checkpoint,
  };
  if (approval && s.gateWasOpen) throw failure('Stale deployment admission: initial publication gate opened before activation', STALE);
  if (hadUnit && !held) snapshot(active, path.join(state, 'rollback-api.container'));
  if (releasePresent && !held) snapshot(release, path.join(state, 'rollback-release.json'));
  const activationHold = Boolean(approval);
  const approvedChange = cfg.schemaChange && {
    planDigest: cfg.schemaChange.planDigest,
    from: cfg.schemaChange.from,
    target: cfg.schemaChange.target,
    stepsDigest: cfg.schemaChange.stepsDigest,
    image: cfg.image,
    ...(cfg.authCatalogSha256 && { authCatalogSha256: cfg.authCatalogSha256 }),
  };
  // A held journal, its prior snapshot and backup run stay; it records the approved release only once that release's
  // migration has been applied, so until then it keeps naming the steps the database actually carries.
  const journal = held
    ? held.raw
    : {
        ...journalHeader,
        gateWasOpen: s.gateWasOpen,
        apiLinkCreated,
        gateHeldForActivation: activationHold,
        ...(approvedChange && { schemaChange: approvedChange }),
        ...(epochUpgrade && { apiEpochUpgrade: epochUpgrade }),
        ...(s.backupPendingId && { backupRunId: s.backupPendingId }),
        ...(backupOmitted && { backupOmitted: true }),
        ...(cfg.recoveryActivation && {
          recoveryOperationId: cfg.recoveryActivation.operationId,
          recoveryEvidenceSha256: cfg.recoveryActivation.evidenceSha256,
        }),
      };
  if (held) {
    // Admission is complete and the writer stopped; the resumption continues with this source's helpers. The retained
    // journal already covers an interruption from here.
    activateHelpers(staged);
  } else {
    durableWrite(intent, journal);
    fsyncDirectory(state);
  }
  // The journal is durable, so an interruption from here restores the prior helpers. A refusal changes no service.
  if (hadUnit && !held) await admitHelpers(staged, backupOmitted);
  checkpoint('backup_admission');
  if (s.backupPendingId && !held) {
    const start = await command(
      backupControl,
      ['deploy-start', s.backupPendingId, cfg.priorSourceSha, currentImage.split('@').at(-1), cfg.sourceSha, cfg.image.split('@').at(-1)],
      { inheritLock: true },
    );
    if (!start.ok || start.stdout !== s.backupPendingId) {
      await restoreHelpersOrClose();
      const stop = await command(backupControl, ['deploy-interrupted', s.backupPendingId], { inheritLock: true });
      if (stop.ok) cleanJournal();
      throw failure('Off-VM backup admission failed; candidate was not applied', OFF_VM_BACKUP);
    }
  }
  checkpoint('transaction_prepare');
  try {
    await gate('close');
    installLink();
    if (hadUnit) await checkpoint.measure('quiesce_stop', () => mutateSystemctl('--user', 'stop', 'codexia-api.service'));
  } catch {
    throw failure('Could not close publication or stop API; transaction retained for recovery', 'publication close or API stop');
  }
  checkpoint('quiesce');
  const fail = async (error, stage) => {
    if (
      held?.raw.apiEpochUpgrade?.frontendPending ||
      held ||
      (s.schemaApplying && !(await schemaUntouched(approvedChange, rollbackImage, cfg.image, uninstalled(staged, authHelper))))
    ) {
      // The database may already carry the approved migration: never restart the prior image on it. Close publication and
      // stop the writer, prove both, and keep the journal; what cannot be proven is reported as such.
      let closed = true;
      await gate('close').catch(() => {
        closed = false;
      });
      await mutateSystemctl('--user', 'stop', 'codexia-api.service').catch(() => {
        closed = false;
      });
      const [gateNow, activeNow] = await Promise.all([
        gate('status').catch(() => ''),
        command('systemctl', ['--user', 'is-active', '--quiet', 'codexia-api.service']),
      ]);
      closed = closed && gateNow === 'closed' && !activeNow.ok;
      if (closed) {
        try {
          await parkPriorRelease(rollbackImage, s.releasePresent);
        } catch {
          throw failure(`${error}; prior release could not be parked safely; publication remains closed and journal retained`, stage);
        }
      }
      throw failure(
        error +
          (closed
            ? '; publication closed, API stopped and prior Quadlet parked; the database may already carry the approved migration. Plan and approve it again to resume, or restore explicitly; journal retained'
            : '; could not verify that publication is closed and the API stopped; journal retained'),
        stage,
      );
    }
    const restored = await checkpoint.measure('rollback_total', () => restorePrevious(s));
    if (!restored) throw failure(`${error}; rollback is unverified and journal retained`, stage);
    throw failure(error, stage);
  };
  if (s.backupPendingId && !held) {
    const artifact = await command(backupControl, ['deploy-backup', s.backupPendingId], {
      inheritLock: true,
      processGroup: true,
      timeout: OFF_VM_RECEIPT_TIMEOUT_MS,
    });
    if (!artifact.ok) {
      await command(backupControl, ['deploy-fail', s.backupPendingId, 'backup_failed'], { inheritLock: true });
      return fail('Encrypted backup failed; candidate was not applied', 'encrypted backup');
    }
    let receipt;
    try {
      receipt = JSON.parse(artifact.stdout);
    } catch {
      receipt = null;
    }
    const validReceipt =
      receipt &&
      Number.isSafeInteger(receipt.revision) &&
      receipt.revision > 0 &&
      ['repositoryId', 'snapshotId', 'databaseFingerprint', 'dumpSha256'].every(
        key => typeof receipt[key] === 'string' && /^[a-f0-9]{64}$/u.test(receipt[key]),
      );
    if (!validReceipt)
      return fail('Off-VM backup admission failed; candidate was not applied', OFF_VM_BACKUP);
  }
  checkpoint('backup');
  if (cfg.schemaChange) {
    // Approved migration steps, applied after the pre-change backup with the writer stopped and publication closed.
    // The steps commit together; a failure after that commit keeps everything closed.
    requireState(hadUnit, 'Invalid approved schema change');
    // The prior unit must not start once the steps can be committed, even if no failure handler gets to run.
    try {
      await holdAPI();
    } catch {
      return fail('Could not hold the prior API before schema maintenance', 'approved schema maintenance');
    }
    s.schemaApplying = true;
    const applied = await checkpoint.measure('schema_maintenance', () =>
      command(
        path.join(HOME, '.local/bin/codexia-auth-runtime-bootstrap'),
        [
          'apply-maintenance',
          lock,
          cfg.image,
          ...priorPlanArgs(priorIdentity),
          cfg.schemaChange.planDigest,
          ...(held?.raw.schemaChange
            ? [
                held.raw.schemaChange.target,
                held.raw.schemaChange.stepsDigest,
                String(held.raw.apiEpochUpgrade?.to ?? priorIdentity.apiEpoch),
              ]
            : []),
        ],
        { inheritLock: true, timeout: 600000, env: { ...process.env, CODEXIA_IMAGE_REPOSITORY: imageRepo } },
      ),
    );
    if (!applied.ok) return fail('Approved schema maintenance failed', 'approved schema maintenance');
    if (held) {
      try {
        commitJSON(intent, {
          ...held.raw,
          schemaChange: approvedChange,
          ...(epochUpgrade && { apiEpochUpgrade: held.raw.apiEpochUpgrade }),
        });
      } catch {
        return fail('Could not record the applied schema change', 'deployment record commit');
      }
    }
    checkpoint('schema_maintenance');
  }
  if (
    !(
      await candidateHelper(staged ? uninstalled(staged, authHelper) : [installedHelper(authHelper)], cfg.image, 'verify-clients', [
        cfg.authSettingsDigest,
        'current',
      ])
    ).ok
  )
    return fail('Better Auth schema or registered clients failed verification', 'Better Auth client registration verification');
  if (!hadUnit && !cfg.adoptionActivation && !cfg.recoveryActivation) {
    // The fresh application receipt predates Auth setup. With the gate closed and no writer, certify the full catalog
    // before first publication, using the same candidate planner. This permits only the zero-step receipt refresh.
    const auth = [installedHelper(authHelper)];
    const args = priorPlanArgs(cfg.identity);
    const plan = await candidateSchema(auth, cfg.image, 'plan-maintenance', args);
    if (
      plan?.steps !== 0 ||
      plan.from !== cfg.identity.migrationFingerprint ||
      plan.target !== cfg.identity.migrationFingerprint ||
      !/^sha256:[a-f0-9]{64}$/u.test(plan.digest ?? '') ||
      typeof plan.receiptRequired !== 'boolean'
    )
      return fail('Fresh application and Auth catalogs have not converged', 'approved schema maintenance');
    if (plan.receiptRequired && !(await candidateHelper(auth, cfg.image, 'apply-maintenance', [...args, plan.digest])).ok)
      return fail('Could not certify the fresh application and Auth catalogs', 'approved schema maintenance');
  }
  if (!hadUnit || cfg.schemaChange) {
    const verifyCode =
      'import { readFileSync } from "node:fs";' +
      'import { verifyPostgresSchema } from "@codexia/persistence-postgres";' +
      'const pw = readFileSync(process.env.CODEXIA_DATABASE_PASSWORD_FILE, "utf8").trim();' +
      'if (!/^[a-fA-F0-9]{64}$/u.test(pw)) throw Error("Invalid database application secret");' +
      'await verifyPostgresSchema("postgres://codexia:" + pw + "@codexia-db:5432/codexia");';
    const schema = await command(
      'podman',
      [
        'run',
        '--rm',
        '--network',
        'codexia-data',
        '--secret=codexia-postgres-app-password,type=mount,target=/run/secrets/app-password',
        '--env',
        'CODEXIA_DATABASE_PASSWORD_FILE=/run/secrets/app-password',
        '--entrypoint=node',
        cfg.image,
        '--input-type=module',
        '-e',
        verifyCode,
      ],
      { timeout: 120000 },
    );
    if (!schema.ok) return fail('Fresh database schema verification failed; no API was activated', 'fresh database schema verification');
  }
  checkpoint('auth_schema');
  const approvalCurrent = async () => {
    if (cfg.firstActivation || cfg.adoptionActivation) approvedWindow(cfg.firstActivation ?? cfg.adoptionActivation);
    if (cfg.recoveryActivation) {
      const restored = cfg.recoveryActivation;
      const observed = await command(
        path.join(HOME, '.local/bin/codexia-preflight-observe'),
        ['verify-recovery-handoff', restored.evidenceSha256, restored.operationId, cfg.image, cfg.sourceSha],
        {
          inheritLock: true,
          env: { ...process.env, CODEXIA_IMAGE_REPOSITORY: imageRepo, CODEXIA_AUTH_SCHEMA_QUERY: restored.authSchemaQuery },
        },
      );
      requireState(observed.ok, 'Restored target approval or fence changed before publication');
    }
  };
  try {
    await approvalCurrent();
  } catch {
    return fail('First activation approval window expired before publication', 'first activation approval window expired');
  }
  // A restored database can reuse a project version on a different history. Retained /data indexes are not restore
  // artifacts; invalidate only Semantic's disposable indexes before a restored writer can observe them.
  // The existing R3 fence and host lock remain held, and an interrupted cleanup never opens publication.
  if (cfg.recoveryActivation) {
    const cleanupContainer = 'codexia-r3-semantic-invalidation';
    const cleanupAbsent = () => command('podman', ['container', 'exists', cleanupContainer], { allow: [1] });
    if (!(await cleanupAbsent()).ok) return fail('Previous semantic index invalidation is unresolved', 'restored indexes');
    const volume = await command('podman', ['volume', 'exists', 'codexia-data'], { allow: [0, 1] });
    if (!volume.ok) return fail('Cannot observe the product data volume for semantic index invalidation', 'restored indexes');
    if (volume.code === 0) {
      const observedVolume = await command('podman', ['volume', 'inspect', 'codexia-data']);
      let observed;
      try {
        observed = JSON.parse(observedVolume.stdout);
      } catch {
        return fail('Cannot identify the product data volume', 'restored indexes');
      }
      if (
        !observedVolume.ok ||
        !Array.isArray(observed) ||
        observed.length !== 1 ||
        observed[0]?.Name !== 'codexia-data' ||
        observed[0].Driver !== 'local' ||
        Object.keys(observed[0].Options ?? {}).length !== 0
      )
        return fail('Unexpected product data volume; semantic indexes are left untouched', 'restored indexes');
      const discarded = await command('podman', [
        'run',
        '--rm',
        '--name',
        cleanupContainer,
        '--pull=never',
        '--network',
        'none',
        '--read-only',
        '--cap-drop',
        'all',
        '--security-opt',
        'no-new-privileges',
        '--volume',
        'codexia-data:/data:rw,nocopy',
        '--entrypoint',
        'node',
        cfg.image,
        '--input-type=module',
        '-e',
        'import { invalidateSemanticIndexes } from "@codexia/module-semantic"; await invalidateSemanticIndexes("/data/module-cache/semantic");',
      ]);
      if (!discarded.ok || !(await cleanupAbsent()).ok)
        return fail('Cannot invalidate discarded semantic indexes; publication stays closed', 'restored indexes');
    }
  }
  try {
    await checkpoint.measure('candidate_install', () => install(cfg.candidateUnit, active));
    remove(holdDropin);
    await checkpoint.measure('candidate_reload', () => mutateSystemctl('--user', 'daemon-reload'));
    if (held) await mutateSystemctl('--user', 'reset-failed', 'codexia-api.service');
    await checkpoint.measure('candidate_start', () => mutateSystemctl('--user', 'start', 'codexia-api.service'));
  } catch {
    return fail('Candidate API failed to start', 'candidate API startup');
  }
  try {
    // Capture both observations in a single Podman invocation. The health
    // and immutable image proof must refer to the same container snapshot.
    const [status, image] = (
      await checkpoint.measure('candidate_inspect', () =>
        pod('inspect', '--format', '{{.State.Health.Status}} {{.ImageName}}', 'codexia-api'),
      )
    ).split(' ');
    if (status !== 'healthy') return fail('Candidate API readiness failed', 'candidate API readiness');
    if (image !== cfg.image)
      return fail('Candidate API image identity did not match the certified digest', 'candidate image identity verification');
    checkpoint('candidate_start');
    await health();
    await approvalCurrent();
    if (!awaitsFrontend) await gate('open');
  } catch {
    return fail('Candidate API readiness failed; publication gate remains closed', 'candidate API readiness');
  }
  if (awaitsFrontend) {
    // Held for the Frontend switch: the writer stops, the prior definition is parked and the journal records that the
    // prior epoch must not be restarted any more.
    try {
      await mutateSystemctl('--user', 'stop', 'codexia-api.service');
      await parkPriorRelease(rollbackImage, s.releasePresent);
      commitJSON(intent, { ...json(intent), apiEpochUpgrade: { ...epochUpgrade, frontendPending: true } });
    } catch {
      return fail('Could not hold the verified candidate for the Frontend switch', 'deployment record commit');
    }
    checkpoint('await_frontend');
    console.log(`HELD_FOR_FRONTEND ${cfg.image}`);
    return;
  }
  checkpoint('publication');
  try {
    durableWrite(`${release}.tmp`, {
      format: 'codexia-push-deployment/v1',
      image: cfg.image,
      previousImage: currentImage,
      ...target,
      identity: cfg.identity,
      authMode: 'better-auth',
      authSettingsSha256: cfg.authSettingsDigest,
      ...(s.backupPendingId && { backupRunId: s.backupPendingId }),
      ...(backupOmitted && { backupOmitted: true }),
      ...(cfg.recoveryActivation && {
        recoveryOperationId: cfg.recoveryActivation.operationId,
        recoveryEvidenceSha256: cfg.recoveryActivation.evidenceSha256,
      }),
    });
    fs.renameSync(`${release}.tmp`, release);
    fsyncDirectory(state);
    const pending = json(intent);
    requireState(pending.phase === 'pending', 'Unexpected commit phase');
    commitJSON(intent, {
      ...pending,
      phase: 'committed',
      candidateImage: cfg.image,
      authSettingsSha256: cfg.authSettingsDigest,
    });
  } catch {
    return fail('Could not commit the successful deployment record', 'deployment record commit');
  }
  cleanJournal();
  checkpoint('commit');
  console.log(`UPDATED ${cfg.image}`);
}
