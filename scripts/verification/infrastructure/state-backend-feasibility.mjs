#!/usr/bin/env node
// Reproducible feasibility probe for the adopted OpenTofu `pg` backend design
// (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc). It runs a real PostgreSQL 17 cluster and the
// real OpenTofu binary in a throwaway directory, never touches Cloudflare, and prints one JSON report.
// Verification only: nothing here is a deployment path or an Ansible/Bootstrap implementation.
//
//   POSTGRES_BIN_DIR=/path/with/{initdb,pg_ctl,postgres} TOFU_BIN=/path/tofu \
//     node scripts/verification/infrastructure/state-backend-feasibility.mjs
//
// Needs `psql` on PATH (or PSQL_BIN). Must not run as root (PostgreSQL refuses).
//
// POSTGRES_MODE=embedded (default): a PostgreSQL 17 build from POSTGRES_BIN_DIR on a private Unix socket.
// POSTGRES_MODE=podman: the digest-pinned PostgreSQL 17 OCI image declared in deploy/quadlet/codexia-db.container
//   (override with PG_IMAGE) run by rootless Podman with the production container shape: read-only root,
//   no published port, SCRAM-only hba file, the secret mounted as a file, and the host-visible Unix socket
//   directory owned by the container's mapped UID. Needs `podman` (PODMAN_BIN, optional PODMAN_RUNTIME such as runc)
//   and a user with subuid/subgid. If the runtime cannot mount the secret on a read-only root, the container is
//   retried with a writable root and the read-only requirement is reported BLOCKED.
//   Quadlet/systemd, the app-role init script and the Ubuntu 26.04 host are not reproduced.
// State and Plan are encrypted from the first write with OpenTofu's standard PBKDF2 key provider and
// AES-GCM; the passphrase is read from an owner-only file by `file()` inside the encryption block.
// The database password is read by the pg driver from an owner-only PGPASSFILE. Fault injection is
// synchronised on observed conditions (provisioner reached, advisory lock held, process exit), never on delays.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const mode = process.env.POSTGRES_MODE || 'embedded';
const pgBin = process.env.POSTGRES_BIN_DIR;
const tofu = process.env.TOFU_BIN;
const psqlBin = process.env.PSQL_BIN || 'psql';
const podmanBin = process.env.PODMAN_BIN || 'podman';
if (!['embedded', 'podman'].includes(mode)) { process.stderr.write('POSTGRES_MODE must be embedded or podman\n'); process.exit(2); }
if (!tofu || (mode === 'embedded' && !pgBin)) { process.stderr.write('TOFU_BIN (and POSTGRES_BIN_DIR for embedded mode) are required\n'); process.exit(2); }
if (process.getuid?.() === 0) { process.stderr.write('refusing to run as root\n'); process.exit(2); }

const WAIT_MS = 60_000; // upper bound for every observed condition; never a delay
const root = mkdtempSync(path.join(tmpdir(), 'codexia-state-feasibility-'));
const dataDir = path.join(root, 'data');
const sockDir = path.join(root, 'sock');
const work = path.join(root, 'work');
const flags = path.join(root, 'flags');
const passphraseFile = path.join(root, 'state.passphrase');
const pgpassFile = path.join(root, 'pgpass');
const hostLockFile = path.join(root, 'state', 'host.lock');
const suffix = randomBytes(4).toString('hex');
const names = { container: `codexia-state-probe-${suffix}`, volume: `codexia-state-probe-${suffix}`, secret: `codexia-state-probe-${suffix}` };
const adminUser = mode === 'podman' ? 'codexia_admin' : 'postgres';
const secrets = { admin: randomBytes(12).toString('hex'), app: randomBytes(12).toString('hex'), state: randomBytes(12).toString('hex') };
const passphrase = randomBytes(32).toString('base64');
const wrongPassphrase = randomBytes(32).toString('base64');
const marker = `MARKER-${randomBytes(12).toString('hex')}`;
const controlMarker = `CONTROL-${randomBytes(12).toString('hex')}`;
const strip = (text) => text.replace(/\u001b\[[0-9;]*m/g, '');
const flat = (text) => text.replace(/[│╷╵]/g, ' ').replace(/\s+/g, ' ');
const results = [];
const observations = [];
const transcript = [];

function record(id, status, evidence) { results.push({ id, status, evidence }); }
function check(id, condition, evidence) { record(id, condition ? 'VERIFIED' : 'FAILED', evidence); return condition; }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(label, condition, timeoutMs = WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await condition();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

function run(cmd, args, { env = {}, cwd = root, input } = {}) {
  const result = spawnSync(cmd, args, { cwd, input, encoding: 'utf8', timeout: WAIT_MS * 2, env: { PATH: process.env.PATH, HOME: root, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH ?? '', ...env } });
  const out = strip(`${result.stdout ?? ''}${result.stderr ?? ''}`);
  transcript.push(out);
  return { code: result.status, out };
}
const pg = (name, args) => run(path.join(pgBin, name), args);
function psql(user, password, db, sql) {
  return run(psqlBin, ['-qAt', '-v', 'ON_ERROR_STOP=1', '-h', sockDir, '-U', user, '-d', db, '-c', sql], { env: { PGPASSWORD: password } });
}
const admin = (db, sql) => psql(adminUser, secrets.admin, db, sql);
const podmanEnv = { HOME: process.env.HOME ?? root, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}` };
const podmanRuntime = process.env.PODMAN_RUNTIME ? ['--runtime', process.env.PODMAN_RUNTIME] : [];
const podman = (args) => run(podmanBin, [...podmanRuntime, ...args], { env: podmanEnv });

const connStr = `postgres://tfstate@/tofu_state?host=${sockDir}&sslmode=disable`;
// Encryption is configured in HCL; the path of the secret file is not secret, its content is read by file().
const encryptionBlock = (file) => `  encryption {
    key_provider "pbkdf2" "k" {
      passphrase = trimspace(file(pathexpand("${file}")))
    }
    method "aes_gcm" "m" {
      keys = key_provider.pbkdf2.k
    }
    state {
      method = method.aes_gcm.m
    }
    plan {
      method = method.aes_gcm.m
    }
  }
`;
function hcl(n, file = passphraseFile) {
  return `terraform {
  backend "pg" {
    conn_str    = "${connStr}"
    schema_name = "tofu"
  }
${encryptionBlock(file)}}
variable "n" { default = "${n}" }
variable "marker" {
  default   = "${marker}"
  sensitive = true
}
variable "gate" { default = "" }
resource "terraform_data" "a" {
  triggers_replace = var.n
  input            = var.marker
}
resource "terraform_data" "b" {
  triggers_replace = terraform_data.a.id
  provisioner "local-exec" {
    # Announce arrival, then hold until released (bounded) so the harness injects faults at a known point.
    command = "[ -z '\${var.gate}' ] || { : > '${flags}/\${var.gate}.reached'; i=0; while [ ! -e '${flags}/\${var.gate}.release' ] && [ $i -lt 1200 ]; do sleep 0.1; i=$((i+1)); done; }"
  }
}
`;
}
const tfEnv = () => ({ PGPASSFILE: pgpassFile, TF_IN_AUTOMATION: '1', TF_DATA_DIR: path.join(work, '.tfdata') });
const tf = (args) => run(tofu, args, { cwd: work, env: tfEnv() });
function tfBackground(args, gate, { hostLock = false } = {}) {
  const full = gate ? [...args, '-var', `gate=${gate}`] : args;
  const [cmd, cmdArgs] = hostLock ? ['flock', ['-xnF', hostLockFile, tofu, ...full]] : [tofu, full];
  const child = spawn(cmd, cmdArgs, { cwd: work, env: { PATH: process.env.PATH, HOME: root, ...tfEnv() }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  const done = new Promise((resolve) => child.on('close', (code, signal) => { transcript.push(strip(out)); resolve({ code, signal, out: strip(out) }); }));
  const reached = () => Promise.race([
    waitFor(`${gate} reached`, () => existsSync(path.join(flags, `${gate}.reached`))),
    done.then((result) => { throw new Error(`apply exited (${result.code ?? result.signal}) before ${gate}: ${flat(result.out).slice(-500)}`); }),
  ]);
  const release = () => writeFileSync(path.join(flags, `${gate}.release`), '');
  return { child, done, reached, release };
}
const advisoryLocks = () => Number(admin('tofu_state', "select count(*) from pg_locks where locktype='advisory'").out.trim());
const bounded = (promise, label) => Promise.race([promise, sleep(WAIT_MS).then(() => { throw new Error(`timed out waiting for ${label}`); })]);

async function main() {
  for (const dir of [sockDir, work, flags, path.dirname(hostLockFile)]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(root, 'pw'), secrets.admin, { mode: 0o600 });
  writeFileSync(passphraseFile, passphrase, { mode: 0o600 });
  writeFileSync(pgpassFile, `*:*:tofu_state:tfstate:${secrets.state}\n`, { mode: 0o600 });
  const tofuVersion = run(tofu, ['version']).out.split('\n')[0];
  const canonicalHba = 'local all all scram-sha-256\nhost all all all scram-sha-256\n';

  // Cluster lifecycle per mode. Every caller waits for observed readiness, never for a delay.
  const ready = () => waitFor('PostgreSQL ready over the Unix socket', () => admin('postgres', 'select 1').out.trim() === '1');
  let version;
  let startPg;
  let stopPg;
  let crashRestart;
  if (mode === 'embedded') {
    const init = pg('initdb', ['-D', dataDir, '-U', 'postgres', '--auth-local=scram-sha-256', '--auth-host=reject', `--pwfile=${path.join(root, 'pw')}`, '-E', 'UTF8', '--locale=C']);
    writeFileSync(path.join(dataDir, 'postgresql.conf'), `\nlisten_addresses = ''\nunix_socket_directories = '${sockDir}'\npassword_encryption = scram-sha-256\n`, { flag: 'a' });
    writeFileSync(path.join(dataDir, 'pg_hba.conf'), 'local all all scram-sha-256\n');
    const logFile = path.join(root, 'pg.log');
    version = pg('postgres', ['--version']).out.trim();
    startPg = async () => { pg('pg_ctl', ['-D', dataDir, '-l', logFile, '-w', 'start']); await ready(); };
    stopPg = () => pg('pg_ctl', ['-D', dataDir, '-m', 'fast', '-w', 'stop']);
    crashRestart = async () => { pg('pg_ctl', ['-D', dataDir, '-l', logFile, '-m', 'immediate', '-w', 'restart']); await ready(); };
    await startPg();
    check('pg.cluster-start', init.code === 0 && admin('postgres', 'select 1').out.trim() === '1', version);
  } else {
    const quadlet = readFileSync(new URL('../../../deploy/quadlet/codexia-db.container', import.meta.url), 'utf8');
    const image = process.env.PG_IMAGE || /^Image=(\S+@sha256:[0-9a-f]{64})$/m.exec(quadlet)?.[1];
    if (!image) throw new Error('no digest-pinned PostgreSQL image found');
    if (podman(['image', 'exists', image]).code !== 0) check('podman.pull-pinned-image', podman(['pull', '-q', image]).code === 0, image);
    const hba = path.join(root, 'pg_hba.conf');
    writeFileSync(hba, canonicalHba, { mode: 0o644 });
    chmodSync(sockDir, 0o755);
    const own = podman(['unshare', 'chown', '999:999', sockDir]);
    const idCheck = podman(['unshare', 'stat', '-c', '%u:%g:%a', sockDir]);
    check('podman.socket-dir-mapped-to-container-uid', own.code === 0 && idCheck.out.trim() === '999:999:755', `socket directory seen inside the user namespace as ${idCheck.out.trim()} (production requires 999:999:755)`);
    podman(['volume', 'create', names.volume]);
    podman(['secret', 'create', names.secret, path.join(root, 'pw')]);
    const runArgs = (readOnly) => ['run', '-d', '--name', names.container, '--network', 'none', ...(readOnly ? ['--read-only'] : []), '--security-opt', 'no-new-privileges',
      '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m', '--tmpfs', '/run/postgresql:rw,nosuid,nodev,noexec,size=16m',
      '-v', `${names.volume}:/var/lib/postgresql/data`, '-v', `${sockDir}:/run/codexia-backup-postgresql:rw,z`, '-v', `${hba}:/run/codexia-backup-pg_hba.conf:ro,z`,
      '--secret', `${names.secret},type=mount,target=/run/secrets/admin-password`,
      '-e', 'POSTGRES_DB=codexia', '-e', 'POSTGRES_USER=codexia_admin', '-e', 'POSTGRES_PASSWORD_FILE=/run/secrets/admin-password', '-e', 'PGDATA=/var/lib/postgresql/data/pgdata',
      image, 'postgres', '-c', 'unix_socket_directories=/var/run/postgresql,/run/codexia-backup-postgresql', '-c', 'hba_file=/run/codexia-backup-pg_hba.conf'];
    let started = podman(runArgs(true));
    if (started.code === 0) {
      record('podman.read-only-root', 'VERIFIED', 'the container runs with a read-only root filesystem as in the Quadlet unit');
    } else if (/read-only file system/i.test(started.out)) {
      record('podman.read-only-root', 'BLOCKED', `this runtime cannot create the secret mountpoint on a read-only root (${flat(started.out).slice(-160)}); retried with a writable root`);
      podman(['rm', '-f', names.container]);
      started = podman(runArgs(false));
    }
    check('podman.container-start', started.code === 0, `${image} under rootless ${podman(['--version']).out.trim()}${podmanRuntime.length ? ` with runtime ${podmanRuntime[1]}` : ''}`);
    startPg = async () => { podman(['start', names.container]); await ready(); };
    stopPg = () => podman(['stop', '-t', '30', names.container]);
    crashRestart = async () => { podman(['kill', '--signal', 'KILL', names.container]); await startPg(); };
    // On first start the image entrypoint runs a temporary server that already answers on the host-visible socket
    // directory; readiness must therefore wait for the end of initialisation, then for the permanent server.
    const earlyAnswer = await Promise.race([ready().then(() => true), waitFor('init completion', () => /init process complete/.test(podman(['logs', names.container]).out)).then(() => false)]);
    await waitFor('init completion', () => /init process complete/.test(podman(['logs', names.container]).out));
    await waitFor('permanent server accepting connections', () => /ready to accept connections/.test(podman(['logs', names.container]).out.split('init process complete')[1] ?? ''));
    await ready();
    if (earlyAnswer) observations.push('the temporary initialisation server answered on the host-visible Unix socket before the permanent server started: readiness checks must wait for initialisation to finish, not just for a successful connection');
    version = podman(['exec', names.container, 'postgres', '--version']).out.trim();
    check('podman.no-published-port', podman(['port', names.container]).out.trim() === '', 'no host port is published for the container');
  }
  const listeners = readFileSync('/proc/net/tcp', 'utf8').split('\n').filter((line) => /:1538\s/.test(line) && /\s0A\s/.test(line));
  check('pg.no-host-tcp-listener', listeners.length === 0, 'no host socket is listening on TCP 5432');
  if (mode === 'embedded') check('pg.no-tcp-listener', admin('postgres', 'show listen_addresses').out.trim() === '', 'listen_addresses is empty; only the Unix socket exists');
  const nonScram = admin('postgres', "select count(*) from pg_hba_file_rules where auth_method <> 'scram-sha-256'");
  check('pg.scram-only', nonScram.out.trim() === '0', `pg_hba_file_rules rules with a non-SCRAM method: ${flat(nonScram.out)}`);
  const whoami = admin('postgres', 'select current_user');
  check('pg.host-user-connects-over-socket', whoami.out.trim() === adminUser, `the unprivileged host user authenticates by SCRAM over the Unix socket as ${flat(whoami.out)}`);

  admin('postgres', `create role app login password '${secrets.app}'; create role tfstate login password '${secrets.state}';`);
  if (mode === 'embedded') admin('postgres', 'create database codexia owner app');
  admin('postgres', 'create database tofu_state owner tfstate');
  // Baseline: without REVOKE the default PUBLIC CONNECT privilege lets either role reach the other database.
  const baselineState = psql('tfstate', secrets.state, 'codexia', 'select 1');
  const baselineApp = psql('app', secrets.app, 'tofu_state', 'select 1');
  check('pg.default-public-connect-crosses-databases', baselineState.code === 0 && baselineApp.code === 0, 'before any REVOKE, tfstate can connect to the product database and app to the State database (default PUBLIC CONNECT)');
  for (const [db, role] of [['codexia', 'app'], ['tofu_state', 'tfstate']]) {
    admin('postgres', `revoke connect on database ${db} from public`);
    admin('postgres', `grant connect on database ${db} to ${role}`);
  }
  admin('codexia', 'revoke all on schema public from public; create table manuscripts(id int); insert into manuscripts values (1)');
  admin('tofu_state', 'revoke all on schema public from public; create schema tofu authorization tfstate');
  check('pg.state-role-cannot-reach-app-db', /permission denied for database/.test(psql('tfstate', secrets.state, 'codexia', 'select 1').out), 'tfstate -> codexia refused');
  check('pg.app-role-cannot-reach-state-db', /permission denied for database/.test(psql('app', secrets.app, 'tofu_state', 'select 1').out), 'app -> tofu_state refused');
  check('pg.wrong-password-rejected', /password authentication failed/.test(psql('tfstate', 'wrong', 'tofu_state', 'select 1').out), 'bad SCRAM password refused');

  // Positive control for the residue scan: a known plaintext marker in an unrelated database must be findable.
  admin('postgres', 'create database control');
  admin('control', `create table c(v text); insert into c values ('${controlMarker}')`);
  admin('postgres', 'checkpoint');

  // A-3/A-4: first State write is already encrypted (fresh database); password via PGPASSFILE, key via file().
  writeFileSync(path.join(work, 'main.tf'), hcl('v1'));
  const initRun = tf(['init', '-input=false']);
  check('tofu.backend-init', initRun.code === 0 && /pg/.test(initRun.out), tofuVersion);
  const first = tfBackground(['apply', '-auto-approve', '-input=false'], 'first');
  await first.reached();
  const procEnv = readFileSync(`/proc/${first.child.pid}/environ`, 'latin1');
  const procCmd = readFileSync(`/proc/${first.child.pid}/cmdline`, 'latin1');
  const exposed = [passphrase, secrets.state, marker].some((s) => procEnv.includes(s) || procCmd.includes(s));
  check('enc.no-secret-in-argv-or-environment', !exposed, 'running tofu process: passphrase, DB password and sensitive input absent from /proc argv and environ (only the PGPASSFILE path is in the environment)');
  first.release();
  const firstResult = await bounded(first.done, 'first apply');
  check('tofu.apply-first', firstResult.code === 0, 'first apply with encryption enabled from the first State write');
  check('tofu.rerun-noop', tf(['plan', '-detailed-exitcode', '-input=false']).code === 0, 'plan -detailed-exitcode exits 0');
  const stored = admin('tofu_state', 'select data from tofu.states').out;
  check('enc.first-write-encrypted', stored.includes('"encrypted_data"') && !stored.includes(marker) && admin('tofu_state', 'select count(*) from tofu.states').out.trim() === '1', 'the only State row holds encrypted_data and no plaintext marker');
  const planFile = path.join(work, 'p.plan');
  const planRun = tf(['plan', '-input=false', '-var', 'n=enc2', `-out=${planFile}`]);
  check('enc.plan-file-encrypted', planRun.code === 0 && readFileSync(planFile, 'utf8').slice(0, 400).includes('key_provider.pbkdf2.k') && !readFileSync(planFile, 'latin1').includes(marker), 'saved plan carries encryption meta and no plaintext marker');
  rmSync(planFile);

  // Key failure modes with the standard provider.
  writeFileSync(passphraseFile, wrongPassphrase);
  const wrong = tf(['plan', '-input=false']);
  check('enc.wrong-key-fails-closed', wrong.code !== 0 && /decryption failed/.test(wrong.out), 'wrong passphrase: decryption failed, State untouched');
  writeFileSync(passphraseFile, passphrase);
  const missingFile = path.join(root, 'absent.passphrase');
  writeFileSync(path.join(work, 'main.tf'), hcl('v1', missingFile));
  const lost = tf(['plan', '-input=false']);
  const crashed = /OPENTOFU CRASH/.test(lost.out);
  check('enc.lost-key-fails-closed', lost.code !== 0 && (crashed || /no file exists/.test(flat(lost.out))), `passphrase file absent: non-zero exit before any State access (${crashed ? 'this OpenTofu version panics' : 'clean configuration error'})`);
  if (crashed) observations.push('a missing passphrase file makes this OpenTofu version panic ("not a string") instead of reporting a configuration error: fail-closed, but Bootstrap must check the file (existence, owner, mode) before starting tofu');
  writeFileSync(path.join(work, 'main.tf'), hcl('v1'));
  const bareDir = path.join(root, 'bare');
  mkdirSync(bareDir, { recursive: true });
  writeFileSync(path.join(bareDir, 'main.tf'), `terraform {\n  backend "pg" {\n    conn_str    = "${connStr}"\n    schema_name = "tofu"\n  }\n}\nresource "terraform_data" "a" { input = "x" }\n`);
  const bareEnv = { ...tfEnv(), TF_DATA_DIR: path.join(bareDir, '.d') };
  run(tofu, ['init', '-input=false'], { cwd: bareDir, env: bareEnv });
  const bare = run(tofu, ['plan', '-input=false'], { cwd: bareDir, env: bareEnv });
  check('enc.no-config-cannot-read-encrypted-state', bare.code !== 0 && /encrypted and can not be read/.test(flat(bare.out)), 'a working directory without encryption configuration refuses the encrypted State');
  observations.push(`OpenTofu does not check the passphrase file mode (0600 here, set by this harness): Ansible must create it owner-only and Bootstrap must verify owner and mode before running`);

  // A-3 lock: host lock (flock -xn, as the deployment flow uses) first, then the State advisory lock.
  const holder = tfBackground(['apply', '-auto-approve', '-input=false', '-var', 'n=lock1'], 'lock', { hostLock: true });
  await holder.reached();
  await waitFor('advisory lock held', () => advisoryLocks() === 1);
  const hostContender = run('flock', ['-xn', hostLockFile, tofu, 'apply', '-auto-approve', '-input=false', '-var', 'n=lock2'], { cwd: work, env: tfEnv() });
  check('lock.host-lock-stops-contender-before-state', hostContender.code === 1 && advisoryLocks() === 1, `a second operator is refused by the host lock (exit ${hostContender.code}) without reaching OpenTofu; the State advisory lock count stays ${advisoryLocks()}`);
  const second = tf(['apply', '-auto-approve', '-input=false', '-var', 'n=lock2']);
  check('lock.state-lock-backstops-host-lock-bypass', second.code !== 0 && /already locked/.test(second.out), 'an apply that bypasses the host lock is still refused by the State lock: Workspace is already locked');
  holder.release();
  const holderResult = await bounded(holder.done, 'lock holder');
  check('lock.holder-completes', holderResult.code === 0, 'the apply holding host lock then State lock finished successfully after release');
  const doomed = tfBackground(['apply', '-auto-approve', '-input=false', '-var', 'n=kill1'], 'kill', { hostLock: true });
  await doomed.reached();
  doomed.child.kill('SIGKILL');
  const killed = await bounded(doomed.done, 'killed apply');
  check('lock.killed-process-exited', killed.signal === 'SIGKILL', 'apply terminated by SIGKILL at the provisioner');
  await waitFor('advisory lock released', () => advisoryLocks() === 0);
  const hostHeldByOrphan = run('flock', ['-xn', hostLockFile, 'true']).code !== 0;
  writeFileSync(path.join(flags, 'kill.release'), '');
  await waitFor('host lock released after the orphaned provisioner exits', () => run('flock', ['-xn', hostLockFile, 'true']).code === 0);
  check('lock.sigkill-releases-lock', true, 'the State advisory lock was released at once; the host lock was released once the orphaned provisioner child exited');
  if (hostHeldByOrphan) observations.push('after SIGKILL of tofu the host lock stayed held by the orphaned provisioner child that inherited its descriptor until that child exited: recovery must wait for or terminate such children before re-acquiring the host lock');
  check('lock.resume-after-sigkill', tf(['plan', '-input=false', '-var', 'n=kill1']).code === 0, 'plan works after abnormal termination');

  // A-3 restart: PostgreSQL crash-restart while an apply holds both locks.
  const survivor = tfBackground(['apply', '-auto-approve', '-input=false', '-var', 'n=rs1'], 'restart', { hostLock: true });
  await survivor.reached();
  await waitFor('advisory lock held before restart', () => advisoryLocks() === 1);
  await crashRestart();
  const lockAfterRestart = advisoryLocks();
  const hostAfterRestart = run('flock', ['-xn', hostLockFile, 'true']);
  const bareAfterRestart = tf(['plan', '-input=false', '-var', 'n=rs1']);
  check('lock.host-lock-survives-state-restart', hostAfterRestart.code === 1, `after the PostgreSQL crash-restart the host lock is still held by the running apply (flock exit ${hostAfterRestart.code})`);
  check('lock.state-lock-lost-after-restart', lockAfterRestart === 0 && !/already locked/.test(bareAfterRestart.out), `the State advisory lock is gone (${lockAfterRestart} held) and a bare plan acquired the State lock while the apply was still running: the host lock is the only remaining guard`);
  survivor.release();
  const survived = await bounded(survivor.done, 'restarted apply');
  const afterRestart = tf(['plan', '-detailed-exitcode', '-input=false', '-var', 'n=rs1']);
  record('pg.restart-during-apply', survived.code === 0 && afterRestart.code === 0 && lockAfterRestart === 0 ? 'PARTIAL' : 'FAILED',
    `lock held before restart; ${lockAfterRestart} advisory locks after it; apply exit=${survived.code}; post-restart plan exit=${afterRestart.code}. The apply continued without its State lock, so State-lock exclusion for the rest of that run is not guaranteed`);

  // A-3/A-4 backend loss mid-apply: local errored.tfstate, encrypted; recovery only under safety conditions.
  rmSync(path.join(work, 'errored.tfstate'), { force: true });
  const loss = tfBackground(['apply', '-auto-approve', '-input=false', '-var', 'n=loss1'], 'loss');
  await loss.reached();
  stopPg();
  loss.release();
  const lossResult = await bounded(loss.done, 'apply after backend loss');
  const errored = path.join(work, 'errored.tfstate');
  // Open once and read through the descriptor: no check-then-use window on the fallback file.
  let erroredBytes = null;
  let erroredMode = 0;
  try {
    const fd = openSync(errored, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { erroredMode = fstatSync(fd).mode & 0o777; erroredBytes = readFileSync(fd); } finally { closeSync(fd); }
  } catch { /* absent: reported by the check below */ }
  check('loss.local-state-written', lossResult.code !== 0 && erroredBytes !== null, 'backend stopped at the provisioner; errored.tfstate left in the working directory');
  await startPg();
  if (erroredBytes !== null) {
    const erroredText = erroredBytes.toString('utf8');
    check('loss.local-state-encrypted', erroredText.includes('encrypted_data') && !erroredText.includes(marker), 'local fallback state is encrypted');
    observations.push(`errored.tfstate mode ${erroredMode.toString(8)} in the working directory: Bootstrap must secure and remove it`);
    const recoverDir = path.join(root, 'recover');
    mkdirSync(recoverDir);
    writeFileSync(path.join(recoverDir, 'terraform.tfstate'), erroredBytes);
    writeFileSync(path.join(recoverDir, 'main.tf'), `terraform {\n${encryptionBlock(passphraseFile)}}\n`);
    const recoverEnv = { TF_DATA_DIR: path.join(recoverDir, '.d') };
    run(tofu, ['init', '-input=false'], { cwd: recoverDir, env: recoverEnv });
    const pull = run(tofu, ['state', 'pull'], { cwd: recoverDir, env: recoverEnv });
    const local = JSON.parse(pull.out);
    const remote = JSON.parse(tf(['state', 'pull']).out);
    const consistent = local.lineage === remote.lineage && local.serial > remote.serial;
    check('recover.preconditions-observable', pull.code === 0 && Number.isInteger(local.serial) && Number.isInteger(remote.serial), `local lineage/serial and remote lineage/serial are readable (local ${local.serial} > remote ${remote.serial}, same lineage: ${local.lineage === remote.lineage})`);
    const direct = tf(['state', 'push', errored]);
    check('recover.encrypted-file-not-pushable-directly', direct.code !== 0 && /encrypted and can not be read/.test(flat(direct.out)), `direct push of the encrypted fallback file with the encryption configuration present: exit ${direct.code} (${direct.out.replace(/\s+/g, ' ').slice(0, 160)})`);
    const tamper = (change) => { const file = path.join(recoverDir, 'tampered.json'); writeFileSync(file, JSON.stringify({ ...local, ...change }), { mode: 0o600 }); const r = tf(['state', 'push', file]); rmSync(file); return r; };
    const otherLineage = tamper({ lineage: '00000000-0000-0000-0000-000000000000' });
    check('recover.lineage-mismatch-refused', otherLineage.code !== 0 && /lineage/i.test(otherLineage.out), 'push of a different lineage is refused without -force');
    const olderSerial = tamper({ serial: remote.serial - 1 });
    check('recover.older-serial-refused', olderSerial.code !== 0 && /serial/i.test(olderSerial.out), 'push of an older serial over newer remote State is refused without -force');
    if (consistent) {
      const plain = path.join(recoverDir, 'plain.json');
      writeFileSync(plain, pull.out, { mode: 0o600 });
      const push = tf(['state', 'push', plain]);
      rmSync(plain, { force: true });
      const after = tf(['plan', '-input=false', '-var', 'n=loss1', '-detailed-exitcode']);
      check('recover.pull-push-when-lineage-and-serial-agree', push.code === 0 && [0, 2].includes(after.code), `push accepted only because lineage matched and the fallback serial was newer; follow-up plan exit ${after.code} (0 no-op, 2 reconcile) must still be reviewed against real resources before apply`);
    } else {
      record('recover.pull-push-when-lineage-and-serial-agree', 'FAILED', 'fallback State was not newer than the remote State of the same lineage');
    }
  }

  // State DB loss: fails closed; an empty re-created DB would duplicate, so observation and import must precede apply.
  admin('postgres', 'drop database tofu_state');
  const missing = tf(['plan', '-input=false', '-var', 'n=loss1']);
  check('state.db-missing-fails-closed', missing.code !== 0 && /does not exist/.test(missing.out), 'no automatic database creation');
  admin('postgres', 'create database tofu_state owner tfstate');
  admin('postgres', 'revoke connect on database tofu_state from public');
  admin('postgres', 'grant connect on database tofu_state to tfstate');
  admin('tofu_state', 'create schema tofu authorization tfstate');
  const empty = tf(['plan', '-input=false', '-var', 'n=loss1']);
  check('state.empty-db-plans-duplicate-creates', /Plan: [1-9]\d* to add/.test(empty.out), 'empty State DB plans to add existing resources: observation and import must precede apply');

  // Residue: key, passwords and the sensitive marker, with a positive control proving the scan can see plaintext.
  admin('postgres', 'checkpoint');
  const found = { secret: [], marker: [], control: [] };
  const scan = (dir) => { for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { scan(p); continue; }
    if (!entry.isFile() || [passphraseFile, pgpassFile, path.join(root, 'pw'), path.join(root, 'flags')].includes(p)) continue;
    let text;
    try { text = readFileSync(p, 'latin1'); } catch (error) { if (error.code === 'EACCES') continue; throw error; } // owned by the container's mapped UID: covered by the podman unshare scan
    for (const value of [passphrase, wrongPassphrase, ...Object.values(secrets)]) if (text.includes(value)) found.secret.push(path.relative(root, p));
    if (text.includes(marker) && path.basename(p) !== 'main.tf') found.marker.push(path.relative(root, p));
    if (text.includes(controlMarker)) found.control.push(path.relative(root, p));
  } };
  scan(root);
  if (mode === 'podman') {
    const mount = podman(['volume', 'inspect', '--format', '{{.Mountpoint}}', names.volume]).out.trim();
    const volumeHas = (value) => podman(['unshare', 'grep', '-rlF', '--', value, mount]).code === 0;
    for (const value of [passphrase, wrongPassphrase, ...Object.values(secrets)]) if (volumeHas(value)) found.secret.push('podman volume');
    if (volumeHas(marker)) found.marker.push('podman volume');
    if (volumeHas(controlMarker)) found.control.push('podman volume');
    const logs = podman(['logs', names.container]).out;
    if ([passphrase, wrongPassphrase, ...Object.values(secrets)].some((value) => logs.includes(value))) found.secret.push('podman logs');
    const inspect = podman(['inspect', names.container]).out;
    check('podman.secret-not-in-container-config', ![secrets.admin, secrets.state, secrets.app].some((value) => inspect.includes(value)), 'the admin password is mounted as a file: it does not appear in podman inspect (environment or arguments)');
  }
  check('residue.scan-positive-control', found.control.length > 0, `plaintext control marker found in ${found.control[0] ?? 'nothing'}: the scan can detect plaintext in PostgreSQL files`);
  check('residue.no-passphrase-or-password-in-files', found.secret.length === 0, found.secret.length ? found.secret.join(', ') : 'no passphrase or role/admin password in work, data-dir or log files');
  check('residue.no-plaintext-marker-in-state-wal-cache', found.marker.length === 0, found.marker.length ? found.marker.join(', ') : 'sensitive marker absent from data files, WAL, .tfdata cache, errored.tfstate and logs');
  const output = transcript.join('\n');
  check('residue.no-secret-in-cli-output', ![passphrase, wrongPassphrase, ...Object.values(secrets)].some((s) => output.includes(s)), 'no passphrase or password in any command output');
  if (output.includes(marker)) observations.push('a sensitive input echoed via terraform_data.output appeared in plan output: CLI redaction depends on provider sensitive flags, so Bootstrap must treat tofu output as secret-bearing');

  stopPg();
  return { mode, postgres: version, opentofu: tofuVersion };
}

let exit = 0;
try {
  const versions = await main();
  const failed = results.filter((r) => r.status === 'FAILED');
  process.stdout.write(`${JSON.stringify({ versions, results, observations, summary: { total: results.length, failed: failed.length } }, null, 2)}\n`);
  exit = failed.length ? 1 : 0;
} catch (error) {
  process.stderr.write(`probe error: ${error.message}\n`);
  exit = 3;
} finally {
  if (mode === 'embedded' && pgBin) pg('pg_ctl', ['-D', dataDir, '-m', 'immediate', 'stop']);
  if (mode === 'podman') {
    podman(['rm', '-f', names.container]);
    podman(['volume', 'rm', '-f', names.volume]);
    podman(['secret', 'rm', names.secret]);
    podman(['unshare', 'rm', '-rf', root]);
  }
  rmSync(root, { recursive: true, force: true });
}
process.exit(exit);
