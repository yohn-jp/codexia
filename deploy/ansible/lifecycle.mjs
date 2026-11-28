#!/usr/bin/env node
/**
 * Single-writer host lifecycle authority. Ansible supplies the admitted source
 * binding; this file owns host-lock lifetime, durable journal and restoration.
 * All paths are verified, no dynamic shell evaluation is ever performed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const HOME = process.env.HOME;
if (!HOME?.startsWith('/') || HOME.includes('\n')) throw Error('Invalid service home');
const state = process.env.CODEXIA_PUSH_STATE_DIR ?? path.join(HOME, '.local/state/codexia-deploy');
const quadlet = process.env.CODEXIA_PUSH_QUADLET_DIR ?? path.join(HOME, '.config/containers/systemd');
if (![state, quadlet].every(p => p.startsWith('/') && !p.includes('\n'))) throw Error('Invalid deployment paths');
const active = path.join(quadlet, 'codexia-api.container');
const link = path.join(quadlet, 'default.target.wants/codexia-api.service');
const intent = path.join(state, 'deploy-transaction.json');
const release = path.join(state, 'deployed-release.json');
const lock = path.join(state, 'host.lock');
const backupControl = path.join(HOME, '.local/bin/codexia-backup-control');
const gateTool = '/usr/local/sbin/codexia-api-gate';
const target = {
  repository: process.env.CODEXIA_TARGET_REPOSITORY,
  repositoryId: Number(process.env.CODEXIA_TARGET_REPOSITORY_ID),
  ownerId: Number(process.env.CODEXIA_TARGET_OWNER_ID),
};
const owner = /^([A-Za-z0-9-]+)\/codexia$/.exec(target.repository ?? '')?.[1];
const imageRepo = owner ? 'ghcr.io/' + owner.toLowerCase() + '/codexia-backend' : '';
const hash64 = /^[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const digestImage = image => typeof image === 'string' && image.startsWith(imageRepo + '@sha256:') &&
  hash64.test(image.slice(imageRepo.length + '@sha256:'.length));

function requireState(condition, message) { if (!condition) throw Error(message); }
function info(file) { return fs.lstatSync(file, { throwIfNoEntry: false }); }
function exists(file) { return Boolean(info(file)); }
function regular(file, strict = true) {
  const stat = info(file);
  return Boolean(stat?.isFile() && (!strict || (stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600)));
}
function read(file) { return fs.readFileSync(file, 'utf8'); }
function sha(content) { return createHash('sha256').update(content).digest('hex'); }
function json(file) { return JSON.parse(read(file)); }
function matchTarget(v) { return v?.repository === target.repository && v.repositoryId === target.repositoryId && v.ownerId === target.ownerId; }
function fields(text, prefix) {
  return [...text.matchAll(new RegExp('^' + prefix + '=([^\\r\\n]*)$', 'gm'))].map(m => m[1]);
}
function only(text, prefix) { const v = fields(text, prefix); requireState(v.length === 1, 'Noncanonical Quadlet identity'); return v[0]; }
function snapshot(file, copy) {
  const record = fs.statSync(file);
  fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(copy, record.mode & 0o777);
}
function install(file, destination) { requireState(regular(file, false), 'Missing regular deployment snapshot'); fs.copyFileSync(file, destination); fs.chmodSync(destination, 0o600); }
function remove(...files) { for (const file of files) fs.rmSync(file, { force: true }); }
function durableWrite(file, data, exclusive = true) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | (exclusive ? fs.constants.O_EXCL : fs.constants.O_TRUNC), 0o600);
  try { fs.writeFileSync(fd, typeof data === 'string' ? data : JSON.stringify(data) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
function fsyncDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function commitJSON(file, value) { const tmp = file + '.tmp'; durableWrite(tmp, value); fs.renameSync(tmp, file); fsyncDirectory(path.dirname(file)); }
function cleanJournal() { remove(intent, intent + '.tmp', release + '.tmp', path.join(state, 'rollback-api.container'), path.join(state, 'rollback-release.json')); }

function command(program, args, { allow = [0], input, timeout = 120000, log = false, inheritLock = false } = {}) {
  return new Promise(resolve => {
    if (inheritLock) {
      const stdio = ['pipe', 'pipe', 'pipe', ...Array(6).fill('ignore'), 9];
      const child = spawn(program, args, { stdio });
      let stdout = '', stderr = '';
      const deadline = setTimeout(() => child.kill('SIGKILL'), timeout);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', part => { stdout += part; if (stdout.length > 8 * 1024 * 1024) child.kill(); });
      child.stderr.on('data', part => { stderr += part; if (stderr.length > 8 * 1024 * 1024) child.kill(); });
      child.on('error', () => {});
      child.on('close', rc => {
        clearTimeout(deadline);
        const code = rc ?? -1;
        resolve({ code, ok: allow.includes(code), stdout: stdout.replace(/\n+$/u, ''), stderr: log ? stderr : '' });
      });
      child.stdin.end(input);
      return;
    }
    const child = execFile(program, args, { timeout, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const rc = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      resolve({ code: rc, ok: allow.includes(rc), stdout: stdout.replace(/\n+$/u, ''), stderr: log ? stderr : '' });
    });
    if (input === undefined) child.stdin?.end();
    else child.stdin?.end(input);
  });
}
async function checked(program, args, options = {}) {
  const result = await command(program, args, options);
  requireState(result.ok, 'Host lifecycle operation failed: ' + program);
  return result.stdout;
}
const sys = (...args) => checked('systemctl', args);
const pod = (...args) => checked('podman', args);
const gate = (...args) => checked('sudo', ['-n', gateTool, ...args]);
const health = async () => {
  const response = await fetch('http://127.0.0.1:18081/health/ready', { signal: AbortSignal.timeout(3000) });
  requireState(response.ok, 'Host loopback health was not ready');
};
const assertClosed = () => requireState(!exists(path.join(state, 'cutover-transaction.json')), 'Coordinated API epoch maintenance is pending');
function reviewedRelease(unitPath, releasePath, phase) {
  requireState(regular(unitPath, false), 'Prior unit is not a regular file');
  const text = read(unitPath);
  const image = only(text, 'Image');
  const mode = only(text, 'Environment=CODEXIA_AUTH_MODE');
  const digest = only(text, 'Environment=CODEXIA_AUTH_SETTINGS_SHA256');
  const envFile = only(text, 'EnvironmentFile');
  requireState(digestImage(image) && mode === 'better-auth' && hash64.test(digest) &&
    envFile.startsWith('/') && envFile.endsWith('/.config/codexia-auth/runtime-' + digest + '.env'),
  'Unreviewed previous release identity');
  requireState(regular(envFile) && sha(fs.readFileSync(envFile)) === digest, 'Previous Auth settings changed');
  requireState(regular(releasePath, false), 'Previous release record is not regular');
  const record = json(releasePath);
  const binding = ['repository', 'repositoryId', 'ownerId'].some(key => Object.hasOwn(record, key));
  requireState((!binding && phase !== 'committed') || matchTarget(record), 'Previous release owner mismatch');
  requireState(record.authMode === 'better-auth' && record.authSettingsSha256 === digest && record.image === image,
    'Previous release and Quadlet mismatch');
  if (phase === 'committed') {
    requireState(record.format === 'codexia-push-deployment/v1' && regular(unitPath) && regular(releasePath),
      'Committed release has invalid protection');
  }
  return { image, record, digest };
}
function parseIntent() {
  const v = json(intent);
  if (v.format === 'codexia-deploy-transaction/v1')
    throw Error('Legacy v1 transaction requires the exact protected prior-source recovery; state retained');
  requireState(matchTarget(v) && v.format === 'codexia-deploy-transaction/v2' &&
    ['pending', 'committed'].includes(v.phase) &&
    ['hadUnit', 'gateWasOpen', 'apiLinkCreated', 'gateHeldForActivation', 'releasePresent']
      .every(k => typeof v[k] === 'boolean') &&
    (v.hadUnit || !v.gateWasOpen) && (!v.gateHeldForActivation || !v.gateWasOpen) &&
    (v.backupRunId === undefined || (typeof v.backupRunId === 'string' && uuid.test(v.backupRunId))),
    'Invalid deployment transaction intent');
  if (v.recoveryOperationId !== undefined || v.recoveryEvidenceSha256 !== undefined)
    requireState(!v.hadUnit && !v.gateWasOpen && !v.releasePresent && v.gateHeldForActivation &&
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(v.recoveryOperationId ?? '') &&
      hash64.test(v.recoveryEvidenceSha256 ?? ''), 'Invalid restored deployment intent');
  const prior = v.phase === 'committed'
    ? reviewedRelease(active, release, v.phase)
    : v.hadUnit
      ? reviewedRelease(path.join(state, 'rollback-api.container'), path.join(state, 'rollback-release.json'), v.phase)
      : null;
  if (v.phase === 'pending') requireState(!v.hadUnit || v.releasePresent, 'Previous release snapshot missing');
  if (v.phase === 'committed')
    requireState(prior && v.candidateImage === prior.image &&
      v.authSettingsSha256 === prior.digest &&
      v.recoveryOperationId === prior.record.recoveryOperationId &&
      v.recoveryEvidenceSha256 === prior.record.recoveryEvidenceSha256,
    'Committed deployment identity mismatch');
  return { ...v, prior: prior?.image };
}
async function stopLoadedAPI() {
  const load = await sys('--user', 'show', '--property=LoadState', '--value', 'codexia-api.service');
  if (load === 'not-found') return false;
  requireState(load === 'loaded', 'Unexpected systemd load state during recovery');
  await sys('--user', 'stop', 'codexia-api.service');
  requireState((await sys('--user', 'show', '--property=ActiveState', '--value', 'codexia-api.service')) === 'inactive',
    'Systemd API remained active after stop');
  return true;
}
async function recover() {
  assertClosed();
  if (!exists(intent)) return;
  requireState(regular(intent, false), 'Deployment journal is not a regular file');
  let v;
  try { v = parseIntent(); }
  catch (err) { throw Error('Invalid deployment transaction or prior release snapshot; recovery state retained'); }
  if (v.phase === 'committed') {
    const [stateGate, source, activeStatus, running] = await Promise.all([
      gate('status'), sys('--user', 'show', '--property=SourcePath', '--value', 'codexia-api.service'),
      command('systemctl', ['--user', 'is-active', '--quiet', 'codexia-api.service']),
      pod('inspect', '--format', '{{.State.Running}} {{.State.Health.Status}} {{.ImageName}}', 'codexia-api'),
    ]);
    requireState(stateGate === 'open' && source === active && activeStatus.ok &&
      running === 'true healthy ' + v.prior, 'Committed transaction does not match live healthy API');
    await health();
    cleanJournal(); fsyncDirectory(state);
    console.log('CLEANED_COMMITTED_TRANSACTION');
    return;
  }
  await gate('close');
  requireState((await gate('status')) === 'closed', 'Could not fence publication for recovery');
  const loaded = await stopLoadedAPI();
  if (!loaded) {
    requireState(!v.hadUnit, 'Prior API unit disappeared during interrupted deployment');
    const presence = await command('podman', ['container', 'exists', 'codexia-api'], { allow: [0, 1] });
    requireState(presence.ok, 'Could not inspect orphan API container');
    if (presence.code === 0)
      requireState((await pod('inspect', '--format', '{{.State.Running}}', 'codexia-api')) === 'false',
        'Orphan API container is still running');
  }
  if (v.hadUnit) {
    install(path.join(state, 'rollback-api.container'), active);
    await sys('--user', 'daemon-reload');
    await sys('--user', 'reset-failed', 'codexia-api.service');
    await sys('--user', 'start', 'codexia-api.service');
    const [healthState, image] = await Promise.all([
      pod('inspect', '--format', '{{.State.Health.Status}}', 'codexia-api'),
      pod('inspect', '--format', '{{.ImageName}}', 'codexia-api'),
    ]);
    requireState(healthState === 'healthy' && image === v.prior, 'Recovered prior API is not the exact healthy writer');
  } else {
    remove(active);
    if (v.apiLinkCreated && exists(link)) {
      requireState(info(link)?.isSymbolicLink() && fs.readlinkSync(link) === '../codexia-api.service',
        'Unexpected API activation link during recovery');
      remove(link);
    }
    await sys('--user', 'daemon-reload');
  }
  if (v.releasePresent) install(path.join(state, 'rollback-release.json'), release);
  else remove(release);
  if (v.hadUnit) {
    await health();
    if (v.gateWasOpen) {
      await gate('open');
      requireState((await gate('status')) === 'open', 'Recovered publication gate did not reopen');
    } else if (v.gateHeldForActivation) {
      requireState((await gate('status')) === 'closed', 'Restored activation unexpectedly opened publication');
    }
  } else {
    requireState((await gate('status')) === 'closed', 'API-less recovery must keep publication closed');
  }
  if (v.backupRunId) await checked(backupControl, ['deploy-interrupted', v.backupRunId]);
  cleanJournal(); fsyncDirectory(state);
  console.log('RECOVERED_PREVIOUS_RELEASE');
}
async function locked(mode) {
  if (mode === 'recover-locked') return recover();
  if (mode === 'deploy-locked') return deploy();
  throw Error('Unsupported host lifecycle operation');
}
async function entry() {
  const mode = process.argv[2] ?? process.argv[1];
  if (!owner || !Number.isSafeInteger(target.repositoryId) || target.repositoryId <= 0 ||
      !Number.isSafeInteger(target.ownerId) || target.ownerId <= 0) throw Error('Missing repository identity');
  if (mode === 'recover-locked' || mode === 'deploy-locked') return locked(mode);
  requireState(mode === 'recover' || mode === 'deploy', 'Unexpected lifecycle command');
  assertClosed();
  if (mode === 'recover') {
    if (!exists(intent)) return;
    requireState(regular(lock, false), 'Deployment lock is missing or not regular; recovery state retained');
  } else {
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600));
  }
  const script = process.argv[1];
  requireState(script?.startsWith('/') && fs.existsSync(script), 'Executable lifecycle source is unavailable');
  // Descriptor 9 is the same independently verified lock inode used by the
  // backup executor's --lock-fd=9 proof. Keep it inherited by the child process.
  const fd9 = fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
  const descriptors = ['inherit', 'inherit', 'inherit', ...Array(6).fill('ignore'), fd9];
  const spawned = spawnSync('flock', ['--exclusive', '--nonblock', '-E', '75', '9',
    process.execPath, script, mode + '-locked'], { stdio: descriptors, env: process.env });
  fs.closeSync(fd9);
  process.exit(spawned.status ?? 1);
}
entry().catch(err => { console.error(err.message ?? 'Host lifecycle failed'); process.exit(1); });
