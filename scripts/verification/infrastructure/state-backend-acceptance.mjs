#!/usr/bin/env node
// Acceptance of the OpenTofu IaC foundation (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc). It runs a real
// PostgreSQL 18 cluster and the real, supply-verified OpenTofu binary in a throwaway directory and never touches
// Cloudflare. It exercises the shipped artifacts themselves, not copies of their design:
//   - deploy/ansible/provision-state-database.sql and deploy/ansible/state-backend-files.py (Ansible's State DB/role/schema
//     and credential files),
//   - the backend and encryption configuration of deploy/opentofu/cloudflare/versions.tf,
//   - the Cloudflare HCL planned against the real `pg` backend and judged by scripts/infrastructure/opentofu/plan-guard.mjs.
// Verification only: nothing here is a deployment path.
//
//   POSTGRES_MODE=podman TOFU_BIN=/path/tofu TF_CLI_CONFIG_FILE=/path/cli.tfrc \
//     node scripts/verification/infrastructure/state-backend-acceptance.mjs
//
// TOFU_BIN and TF_CLI_CONFIG_FILE come from `scripts/infrastructure/opentofu/supply.mjs mirror` (pinned binary and the
// filesystem-mirror Provider). Needs `psql` on PATH (or PSQL_BIN) and `python3`. Must not run as root.
//
// POSTGRES_MODE=embedded (default): a PostgreSQL 18 build from POSTGRES_BIN_DIR on a private Unix socket.
// POSTGRES_MODE=podman: the digest-pinned PostgreSQL 18 OCI image declared in deploy/quadlet/codexia-db.container
//   (override with PG_IMAGE) run by rootless Podman with the production container shape: read-only root,
//   no published port, SCRAM-only hba file, the secret mounted as a file, and the host-visible Unix socket
//   directory owned by the container's mapped UID. Needs `podman` (PODMAN_BIN, optional PODMAN_RUNTIME such as runc)
//   and a user with subuid/subgid. If the runtime cannot mount the secret on a read-only root, the container is
//   retried with a writable root and the read-only requirement is reported BLOCKED.
//   Quadlet/systemd, Ansible itself and the Ubuntu 26.04 host are not reproduced.
// State and Plan are encrypted from the first write with OpenTofu's standard PBKDF2 key provider and AES-GCM;
// the passphrase is read from an owner-only file by `file()` inside the encryption block. The database password
// is read by the pg driver from an owner-only PGPASSFILE. Fault injection is synchronised on observed conditions
// (provisioner reached, advisory lock held, process exit), never on delays.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import supply from '../../../deploy/opentofu/supply/manifest.json' with { type: 'json' };
import { acquireHostLock, hostLockFree, waitForHostLockRelease, withHostLock } from '../../deployment/engine/lock.mjs';
import {
  changeInfrastructure,
  ErroredStateRetained,
  PlanStopped,
  recoverErroredState,
  shippedEncryption,
  stateResourceIds,
} from '../../deployment/engine/tofu.mjs';
import { parsePostgresImage } from '../../shared/postgres-image.mjs';

const mode = process.env.POSTGRES_MODE || 'embedded';
const pgBin = process.env.POSTGRES_BIN_DIR;
const tofu = process.env.TOFU_BIN;
const psqlBin = process.env.PSQL_BIN || 'psql';
const podmanBin = process.env.PODMAN_BIN || 'podman';
const cliConfig = process.env.TF_CLI_CONFIG_FILE;
const repoRoot = new URL('../../../', import.meta.url).pathname;
if (!['embedded', 'podman'].includes(mode)) {
  process.stderr.write('POSTGRES_MODE must be embedded or podman\n');
  process.exit(2);
}
if (!tofu || !cliConfig || (mode === 'embedded' && !pgBin)) {
  process.stderr.write('TOFU_BIN and TF_CLI_CONFIG_FILE (and POSTGRES_BIN_DIR for embedded mode) are required\n');
  process.exit(2);
}
if (process.getuid?.() === 0) {
  process.stderr.write('refusing to run as root\n');
  process.exit(2);
}

const WAIT_MS = 60_000; // upper bound for every observed condition; never a delay
const root = mkdtempSync(path.join(tmpdir(), 'codexia-state-feasibility-'));
const dataDir = path.join(root, 'data');
const sockDir = path.join(root, 'sock');
const work = path.join(root, 'work');
const moduleDirectory = path.join(root, 'package/deploy/opentofu/cloudflare');
const contractDirectory = path.join(root, 'package/deploy/cloudflare');
const privateWork = path.join(root, 'state/opentofu');
const flags = path.join(root, 'flags');
const serviceHome = path.join(root, 'service-home');
const credentialDirectory = path.join(serviceHome, '.config/codexia-opentofu');
const passphraseFile = path.join(credentialDirectory, 'state.passphrase');
const pgpassFile = path.join(credentialDirectory, 'state.pgpass');
const hostLockFile = path.join(root, 'state', 'host.lock');
const suffix = randomBytes(4).toString('hex');
const names = {
  container: `codexia-state-probe-${suffix}`,
  volume: `codexia-state-probe-${suffix}`,
  secret: `codexia-state-probe-${suffix}`,
};
const adminUser = mode === 'podman' ? 'codexia_admin' : 'postgres';
const secrets = {
  admin: randomBytes(32).toString('hex'),
  app: randomBytes(32).toString('hex'),
  state: '',
  cloudflareToken: `cf-${randomBytes(20).toString('hex')}`,
};
let passphrase = '';
const wrongPassphrase = randomBytes(48).toString('base64url');
const marker = `MARKER-${randomBytes(12).toString('hex')}`;
const controlMarker = `CONTROL-${randomBytes(12).toString('hex')}`;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Strip literal ANSI terminal escapes from OpenTofu output.
const strip = text => text.replace(/\u001b\[[0-9;]*m/g, '');
const flat = text => text.replace(/[│╷╵]/g, ' ').replace(/\s+/g, ' ');
const results = [];
const observations = [];
const transcript = [];

function record(id, status, evidence) {
  results.push({ id, status, evidence });
}
function check(id, condition, evidence) {
  record(id, condition ? 'VERIFIED' : 'FAILED', evidence);
  return condition;
}
async function waitFor(label, condition, timeoutMs = WAIT_MS, signal) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await condition();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(25, undefined, { signal });
  }
}

function run(cmd, args, { env = {}, cwd = root, input } = {}) {
  const result = spawnSync(cmd, args, {
    cwd,
    input,
    encoding: 'utf8',
    timeout: WAIT_MS * 2,
    env: { PATH: process.env.PATH, HOME: root, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH ?? '', ...env },
  });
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
const podman = args => run(podmanBin, [...podmanRuntime, ...args], { env: podmanEnv });

const stateRole = 'codexia_state';
const connStr = `postgres://${stateRole}@/tofu_state?host=${sockDir}&sslmode=disable`;
// The backend and encryption configuration under test is the shipped file, verbatim.
const shippedVersions = readFileSync(path.join(repoRoot, 'deploy/opentofu/cloudflare/versions.tf'), 'utf8');
const encryptionBlock = shippedEncryption(shippedVersions);
function hcl(n) {
  return `${shippedVersions}
variable "state_passphrase_file" { type = string }
variable "n" { default = "${n}" }
variable "marker" {
  default   = "${marker}"
  sensitive = true
}
variable "gate" { default = "" }
variable "egate" { default = "" }
variable "account_id" { default = "" }
variable "zone_id" { default = "" }
variable "contract_directory" {
  type = string
  validation {
    condition     = fileexists(format("%s/fixture-contract.json", var.contract_directory))
    error_message = "The contract must come from the package directory."
  }
}
resource "terraform_data" "a" {
  triggers_replace = var.n
  input            = var.marker
}
resource "terraform_data" "g" {
  for_each = toset(compact(split(",", var.egate)))
  provisioner "local-exec" {
    command = "{ : > '${flags}/\${each.key}.reached'; i=0; while [ ! -e '${flags}/\${each.key}.release' ] && [ $i -lt 1200 ]; do sleep 0.1; i=$((i+1)); done; }"
  }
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
const tfEnv = (overrides = {}) => ({
  PGPASSFILE: pgpassFile,
  PG_CONN_STR: connStr,
  TF_VAR_state_passphrase_file: passphraseFile,
  TF_VAR_contract_directory: contractDirectory,
  TF_CLI_CONFIG_FILE: cliConfig,
  TF_IN_AUTOMATION: '1',
  TF_DATA_DIR: path.join(work, '.tfdata'),
  ...overrides,
});
const tf = (args, overrides) => run(tofu, args, { cwd: work, env: tfEnv(overrides) });
// The common deployment engine's canonical OpenTofu change path (scripts/deployment/engine/tofu.mjs): the caller's
// host lock, closed environment, saved Plan, ownership guard, the same Plan applied, re-observation.
const engineContract = { resources: { 'terraform_data.a': {}, 'terraform_data.b': {}, 'terraform_data.g': {} } };
const engineConfig = () => ({
  serviceHome,
  socketDirectory: sockDir,
  cliConfigFile: cliConfig,
  tofuBinary: tofu,
  workingDirectory: privateWork,
  moduleDirectory,
  versionsFile: path.join(moduleDirectory, 'main.tf'),
  token: secrets.cloudflareToken,
});
const stateDirectory = path.dirname(hostLockFile);
// Independent evidence of the real resources. In this probe the real resources are the local terraform_data objects, so
// the observation is read from the State that actually describes them; against Cloudflare an observer supplies it.
const harnessTarget = { accountId: 'probe-account', zoneId: 'probe-zone' };
const observationFrom = (state, absent = []) => ({ target: harnessTarget, existing: Object.fromEntries(stateResourceIds(state)), absent });
const observeReal = (absent = []) => {
  const pulled = tf(['state', 'pull']).out.trim();
  return observationFrom(pulled === '' ? { resources: [] } : JSON.parse(pulled), absent);
};
const engine = (options = {}) =>
  withHostLock(stateDirectory, lock =>
    changeInfrastructure(lock, engineConfig(), {
      contract: engineContract,
      approvedTarget: harnessTarget,
      observe: options.observe ?? (async () => observeReal(options.allow?.create ?? [])),
      confirm: async () => true,
      ...options,
    }),
  );
const attempt = async promise => {
  try {
    return { result: await promise };
  } catch (error) {
    return { error };
  }
};
// Wait for a fault-injection gate, failing at once (with the reason) if the engine run ended before reaching it.
const gateReached = (run, name) =>
  Promise.race([
    waitFor(`${name} gate reached`, () => existsSync(path.join(flags, `${name}.reached`))),
    run.then(outcome => {
      throw new Error(`engine run ended before ${name}: ${outcome.error?.message ?? outcome.result?.status}`);
    }),
  ]);
// flock(1) forks: the process to fault-inject is the tofu child (argv[0]), never a wrapper.
const pidOf = needle =>
  readdirSync('/proc')
    .filter(name => /^\d+$/.test(name))
    .find(pid => {
      try {
        const argv = readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0');
        return argv[0] === tofu && argv.includes(needle);
      } catch {
        return false;
      }
    });
function tfBackground(args, gate, { hostLock = false } = {}) {
  const full = gate ? [...args, '-var', `gate=${gate}`] : args;
  const [cmd, cmdArgs] = hostLock ? ['flock', ['-xnF', hostLockFile, tofu, ...full]] : [tofu, full];
  const child = spawn(cmd, cmdArgs, {
    cwd: work,
    env: { PATH: process.env.PATH, HOME: root, ...tfEnv() },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', chunk => {
    out += chunk;
  });
  child.stderr.on('data', chunk => {
    out += chunk;
  });
  const done = new Promise(resolve =>
    child.on('close', (code, signal) => {
      transcript.push(strip(out));
      resolve({ code, signal, out: strip(out) });
    }),
  );
  const reached = async () => {
    const observation = new AbortController();
    try {
      return await Promise.race([
        waitFor(`${gate} reached`, () => existsSync(path.join(flags, `${gate}.reached`)), WAIT_MS, observation.signal),
        done.then(result => {
          throw new Error(`apply exited (${result.code ?? result.signal}) before ${gate}: ${flat(result.out).slice(-500)}`);
        }),
      ]);
    } finally {
      observation.abort();
    }
  };
  const release = () => writeFileSync(path.join(flags, `${gate}.release`), '');
  return { child, done, reached, release };
}
const advisoryLocks = () => Number(admin('tofu_state', "select count(*) from pg_locks where locktype='advisory'").out.trim());
async function bounded(operation, label) {
  const { promise, reject } = Promise.withResolvers();
  using _timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), WAIT_MS);
  return await Promise.race([operation, promise]);
}

async function main() {
  for (const dir of [sockDir, work, flags, path.dirname(hostLockFile)]) mkdirSync(dir, { recursive: true });
  mkdirSync(credentialDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(hostLockFile, '', { mode: 0o600 }); // lifecycle.mjs creates the host lock owner-only
  writeFileSync(path.join(root, 'pw'), secrets.admin, { mode: 0o600 });
  const tofuVersion = run(tofu, ['version']).out.split('\n')[0];
  const canonicalHba = 'local all all scram-sha-256\nhost all all all scram-sha-256\n';

  // Cluster lifecycle per mode. Every caller waits for observed readiness, never for a delay.
  const ready = () => waitFor('PostgreSQL ready over the Unix socket', () => admin('postgres', 'select 1').out.trim() === '1');
  let version;
  let startPg;
  let stopPg;
  let crashRestart;
  if (mode === 'embedded') {
    const init = pg('initdb', [
      '-D',
      dataDir,
      '-U',
      'postgres',
      '--auth-local=scram-sha-256',
      '--auth-host=reject',
      `--pwfile=${path.join(root, 'pw')}`,
      '-E',
      'UTF8',
      '--locale=C',
    ]);
    writeFileSync(
      path.join(dataDir, 'postgresql.conf'),
      `\nlisten_addresses = ''\nunix_socket_directories = '${sockDir}'\npassword_encryption = scram-sha-256\n`,
      { flag: 'a' },
    );
    writeFileSync(path.join(dataDir, 'pg_hba.conf'), 'local all all scram-sha-256\n');
    const logFile = path.join(root, 'pg.log');
    version = pg('postgres', ['--version']).out.trim();
    startPg = async () => {
      pg('pg_ctl', ['-D', dataDir, '-l', logFile, '-w', 'start']);
      await ready();
    };
    stopPg = () => pg('pg_ctl', ['-D', dataDir, '-m', 'fast', '-w', 'stop']);
    crashRestart = async () => {
      pg('pg_ctl', ['-D', dataDir, '-l', logFile, '-m', 'immediate', '-w', 'restart']);
      await ready();
    };
    await startPg();
    check('pg.cluster-start', init.code === 0 && admin('postgres', 'select 1').out.trim() === '1', version);
  } else {
    const quadlet = readFileSync(new URL('../../../deploy/quadlet/codexia-db.container', import.meta.url), 'utf8');
    const image = process.env.PG_IMAGE ?? parsePostgresImage(quadlet);
    if (podman(['image', 'exists', image]).code !== 0) check('podman.pull-pinned-image', podman(['pull', '-q', image]).code === 0, image);
    const hba = path.join(root, 'pg_hba.conf');
    writeFileSync(hba, canonicalHba, { mode: 0o644 });
    chmodSync(sockDir, 0o755);
    const own = podman(['unshare', 'chown', '999:999', sockDir]);
    const idCheck = podman(['unshare', 'stat', '-c', '%u:%g:%a', sockDir]);
    check(
      'podman.socket-dir-mapped-to-container-uid',
      own.code === 0 && idCheck.out.trim() === '999:999:755',
      `socket directory seen inside the user namespace as ${idCheck.out.trim()} (production requires 999:999:755)`,
    );
    podman(['volume', 'create', names.volume]);
    podman(['secret', 'create', names.secret, path.join(root, 'pw')]);
    const runArgs = readOnly => [
      'run',
      '-d',
      '--name',
      names.container,
      '--network',
      'none',
      ...(readOnly ? ['--read-only'] : []),
      '--security-opt',
      'no-new-privileges',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,noexec,size=64m',
      '--tmpfs',
      '/run/postgresql:rw,nosuid,nodev,noexec,size=16m',
      '-v',
      `${names.volume}:/var/lib/postgresql`,
      '-v',
      `${sockDir}:/run/codexia-backup-postgresql:rw,z`,
      '-v',
      `${hba}:/run/codexia-backup-pg_hba.conf:ro,z`,
      '--secret',
      `${names.secret},type=mount,target=/run/secrets/admin-password`,
      '-e',
      'POSTGRES_DB=codexia',
      '-e',
      'POSTGRES_USER=codexia_admin',
      '-e',
      'POSTGRES_PASSWORD_FILE=/run/secrets/admin-password',
      '-e',
      'PGDATA=/var/lib/postgresql/18/docker',
      image,
      'postgres',
      '-c',
      'unix_socket_directories=/var/run/postgresql,/run/codexia-backup-postgresql',
      '-c',
      'hba_file=/run/codexia-backup-pg_hba.conf',
    ];
    let started = podman(runArgs(true));
    if (started.code === 0) {
      record('podman.read-only-root', 'VERIFIED', 'the container runs with a read-only root filesystem as in the Quadlet unit');
    } else if (/read-only file system/i.test(started.out)) {
      record(
        'podman.read-only-root',
        'BLOCKED',
        `this runtime cannot create the secret mountpoint on a read-only root (${flat(started.out).slice(-160)}); retried with a writable root`,
      );
      podman(['rm', '-f', names.container]);
      started = podman(runArgs(false));
    }
    check(
      'podman.container-start',
      started.code === 0,
      `${image} under rootless ${podman(['--version']).out.trim()}${podmanRuntime.length ? ` with runtime ${podmanRuntime[1]}` : ''}`,
    );
    startPg = async () => {
      podman(['start', names.container]);
      await ready();
    };
    stopPg = () => podman(['stop', '-t', '30', names.container]);
    crashRestart = async () => {
      podman(['kill', '--signal', 'KILL', names.container]);
      await startPg();
    };
    // On first start the image entrypoint runs a temporary server that already answers on the host-visible socket
    // directory; readiness must therefore wait for the end of initialisation, then for the permanent server.
    const earlyAnswer = await Promise.race([
      ready().then(() => true),
      waitFor('init completion', () => /init process complete/.test(podman(['logs', names.container]).out)).then(() => false),
    ]);
    await waitFor('init completion', () => /init process complete/.test(podman(['logs', names.container]).out));
    await waitFor('permanent server accepting connections', () =>
      /ready to accept connections/.test(podman(['logs', names.container]).out.split('init process complete')[1] ?? ''),
    );
    await ready();
    if (earlyAnswer)
      observations.push(
        'the temporary initialisation server answered on the host-visible Unix socket before the permanent server started: readiness checks must wait for initialisation to finish, not just for a successful connection',
      );
    version = podman(['exec', names.container, 'postgres', '--version']).out.trim();
    check('podman.no-published-port', podman(['port', names.container]).out.trim() === '', 'no host port is published for the container');
  }
  const listeners = readFileSync('/proc/net/tcp', 'utf8')
    .split('\n')
    .filter(line => /:1538\s/.test(line) && /\s0A\s/.test(line));
  check('pg.no-host-tcp-listener', listeners.length === 0, 'no host socket is listening on TCP 5432');
  if (mode === 'embedded')
    check(
      'pg.no-tcp-listener',
      admin('postgres', 'show listen_addresses').out.trim() === '',
      'listen_addresses is empty; only the Unix socket exists',
    );
  const nonScram = admin('postgres', "select count(*) from pg_hba_file_rules where auth_method <> 'scram-sha-256'");
  check('pg.scram-only', nonScram.out.trim() === '0', `pg_hba_file_rules rules with a non-SCRAM method: ${flat(nonScram.out)}`);
  const whoami = admin('postgres', 'select current_user');
  check(
    'pg.host-user-connects-over-socket',
    whoami.out.trim() === adminUser,
    `the unprivileged host user authenticates by SCRAM over the Unix socket as ${flat(whoami.out)}`,
  );

  // Product-side roles as production creates them (init script, auth-runtime, backup logins), before the State backend exists.
  admin('postgres', `create role codexia login password '${secrets.app}'`);
  if (mode === 'embedded') admin('postgres', 'create database codexia owner codexia');
  else admin('postgres', 'alter database codexia owner to codexia');
  admin(
    'codexia',
    'revoke all on schema public from public; grant all on schema public to codexia; create table public.manuscripts(id int); insert into public.manuscripts values (1)',
  );
  admin(
    'postgres',
    `create role codexia_auth_runtime login password '${secrets.app}'; grant connect on database codexia to codexia_auth_runtime`,
  );
  admin(
    'postgres',
    `create role codexia_backup_api nologin; create role codexia_backup_executor nologin; create role codexia_backup_api_login login password '${secrets.app}' in role codexia_backup_api; create role codexia_backup_executor_login login password '${secrets.app}' in role codexia_backup_executor`,
  );
  admin('postgres', `create role intruder login password '${secrets.app}'`);
  const intruderBefore = psql('intruder', secrets.app, 'codexia', 'select 1');
  check(
    'pg.default-public-connect-reaches-product-db',
    intruderBefore.code === 0,
    'before the State backend is provisioned, any role reaches the product database through the default PUBLIC CONNECT privilege',
  );

  // Shipped Ansible artifacts: credential files by the helper, then the idempotent SQL. Run twice.
  const helper = path.join(repoRoot, 'deploy/ansible/state-backend-files.py');
  const ensured = run('python3', ['-I', helper, 'ensure', credentialDirectory]);
  check(
    'ansible.helper-creates-owner-only-credentials',
    ensured.code === 0 &&
      /^CREATED state\.passphrase state\.pgpass$/m.test(ensured.out) &&
      run('python3', ['-I', helper, 'ensure', credentialDirectory]).out.trim() === 'UNCHANGED',
    'the Ansible helper creates the PGPASSFILE and passphrase once and never rotates them',
  );
  // The helper's `password` output is read directly (not through run()) so the harness transcript never holds it.
  secrets.state = spawnSync('python3', ['-I', helper, 'password', credentialDirectory], { encoding: 'utf8' }).stdout;
  check(
    'ansible.helper-password-equals-pgpass',
    readFileSync(pgpassFile, 'utf8') === `*:*:tofu_state:${stateRole}:${secrets.state}\n`,
    'the password handed to the SQL step is the one in the PGPASSFILE',
  );
  passphrase = readFileSync(passphraseFile, 'utf8');
  const sqlFile = path.join(repoRoot, 'deploy/ansible/provision-state-database.sql');
  const provision = () =>
    run(psqlBin, ['-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-h', sockDir, '-U', adminUser, '-d', 'postgres', '-f', sqlFile], {
      env: { PGPASSWORD: secrets.admin, PG_STATE_PASSWORD: secrets.state },
    });
  const firstProvision = provision();
  check(
    'ansible.sql-converges',
    firstProvision.code === 0 && /(?:^|\n)STATE_BACKEND_CHANGED(?:\n|$)/u.test(firstProvision.out),
    flat(firstProvision.out).slice(-200) || 'the State database, role and schema were created',
  );
  const secondProvision = provision();
  check(
    'ansible.sql-idempotent',
    secondProvision.code === 0 && /(?:^|\n)STATE_BACKEND_UNCHANGED(?:\n|$)/u.test(secondProvision.out),
    flat(secondProvision.out).slice(-200) || 'a second run succeeds and changes nothing that matters',
  );
  // A stray explicit grant (not only the PUBLIC default) must not survive a re-run.
  admin('tofu_state', 'grant usage on schema tofu to intruder');
  admin('postgres', 'grant connect on database tofu_state to intruder, codexia_backup_api, codexia');
  check(
    'pg.stray-explicit-grant-reaches-state-db-before-reconverge',
    psql('intruder', secrets.app, 'tofu_state', 'select 1').code === 0,
    'an explicit CONNECT grant to another role opens the State database',
  );
  const reconverged = provision();
  check(
    'ansible.sql-revokes-stray-explicit-grants',
    reconverged.code === 0 &&
      /(?:^|\n)STATE_BACKEND_CHANGED(?:\n|$)/u.test(reconverged.out) &&
      ['intruder', 'codexia_backup_api_login', 'codexia'].every(role =>
        /permission denied for database/.test(psql(role, secrets.app, 'tofu_state', 'select 1').out),
      ) &&
      admin(
        'tofu_state',
        "select count(*) from pg_namespace n cross join lateral aclexplode(n.nspacl) a where n.nspname in ('tofu','public') and a.grantee <> n.nspowner and a.grantee <> 0",
      ).out.trim() === '0',
    'a re-run revokes explicit CONNECT and schema grants held by any role other than the owner',
  );
  const withoutPassword = run(
    psqlBin,
    ['-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-h', sockDir, '-U', adminUser, '-d', 'postgres', '-f', sqlFile],
    { env: { PGPASSWORD: secrets.admin } },
  );
  check(
    'ansible.sql-requires-password-variable',
    withoutPassword.code !== 0 && /PG_STATE_PASSWORD is required/.test(withoutPassword.out),
    'without PG_STATE_PASSWORD the SQL stops before changing anything',
  );
  const attributes = admin(
    'postgres',
    "select concat(rolcanlogin::int, rolsuper::int, rolcreatedb::int, rolcreaterole::int, rolreplication::int, rolbypassrls::int, rolinherit::int) from pg_roles where rolname='codexia_state'",
  ).out.trim();
  const memberships = admin(
    'postgres',
    "select count(*) from pg_auth_members m join pg_roles r on r.oid in (m.roleid, m.member) where r.rolname='codexia_state'",
  ).out.trim();
  check(
    'ansible.state-role-unprivileged',
    attributes === '1000000' && memberships === '0',
    `codexia_state attributes (login,super,createdb,createrole,repl,bypassrls,inherit)=${attributes}, memberships=${memberships}`,
  );
  const owner = admin(
    'tofu_state',
    "select pg_get_userbyid(datdba) || '|' || (select pg_get_userbyid(nspowner) from pg_namespace where nspname='tofu') from pg_database where datname='tofu_state'",
  ).out.trim();
  check('ansible.state-database-and-schema-owned-by-state-role', owner === `${stateRole}|${stateRole}`, `database|schema owner = ${owner}`);
  check(
    'pg.state-role-logs-in-with-pgpassfile',
    run(psqlBin, ['-X', '-qAtw', '-h', sockDir, '-U', stateRole, '-d', 'tofu_state', '-c', 'select current_user'], {
      env: { PGPASSFILE: pgpassFile },
    }).out.trim() === stateRole,
    'the State role authenticates by SCRAM over the Unix socket using only the owner-only PGPASSFILE',
  );
  const denied = (user, password, db) => /permission denied for database/.test(psql(user, password, db, 'select 1').out);
  check('pg.state-role-cannot-reach-product-db', denied(stateRole, secrets.state, 'codexia'), 'codexia_state -> codexia refused');
  check(
    'pg.state-role-cannot-read-product-data',
    psql(stateRole, secrets.state, 'postgres', 'select count(*) from public.manuscripts').code !== 0,
    'no product relation is reachable from the State role in the maintenance database',
  );
  const roleChecks = [
    ['codexia', 'application'],
    ['codexia_auth_runtime', 'auth runtime'],
  ].map(([role, label]) => [role, label, psql(role, secrets.app, 'tofu_state', 'select 1')]);
  check(
    'pg.product-roles-cannot-reach-state-db',
    roleChecks.every(([, , r]) => /permission denied for database/.test(r.out)),
    `refused for ${roleChecks.map(([, label]) => label).join(', ')}`,
  );
  check(
    'pg.backup-logins-cannot-reach-state-db',
    ['codexia_backup_api_login', 'codexia_backup_executor_login'].every(role =>
      /permission denied for database/.test(psql(role, secrets.app, 'tofu_state', 'select 1').out),
    ),
    'backup logins -> tofu_state refused',
  );
  check(
    'pg.product-roles-keep-product-access',
    ['codexia', 'codexia_auth_runtime', 'codexia_backup_api_login', 'codexia_backup_executor_login'].every(
      role => psql(role, secrets.app, 'codexia', 'select 1').code === 0,
    ),
    'application, auth runtime and both backup logins (via their group roles) still connect to the product database',
  );
  check(
    'pg.unrelated-role-cannot-reach-product-db-after-revoke',
    denied('intruder', secrets.app, 'codexia') && denied('intruder', secrets.app, 'tofu_state'),
    'a role without an explicit grant reaches neither database after the REVOKE from PUBLIC',
  );
  check(
    'pg.wrong-password-rejected',
    /password authentication failed/.test(psql(stateRole, 'wrong', 'tofu_state', 'select 1').out),
    'bad SCRAM password refused',
  );

  // Positive control for the residue scan: a known plaintext marker in an unrelated database must be findable.
  admin('postgres', 'create database control');
  admin('control', `create table c(v text); insert into c values ('${controlMarker}')`);
  admin('postgres', 'checkpoint');

  // A-3/A-4: first State write is already encrypted (fresh database); password via PGPASSFILE, key via file().
  const moduleHcl = hcl('v1');
  writeFileSync(path.join(work, 'main.tf'), moduleHcl);
  // Match the installed package's directory layout. The signed module is readable but not writable by OpenTofu.
  mkdirSync(moduleDirectory, { recursive: true });
  mkdirSync(contractDirectory, { recursive: true });
  writeFileSync(path.join(contractDirectory, 'fixture-contract.json'), '{}', { mode: 0o444 });
  writeFileSync(path.join(moduleDirectory, 'main.tf'), moduleHcl, { mode: 0o444 });
  const lockSource = readFileSync(path.join(repoRoot, 'deploy/opentofu/cloudflare/.terraform.lock.hcl'));
  writeFileSync(path.join(moduleDirectory, '.terraform.lock.hcl'), lockSource, { mode: 0o444 });
  chmodSync(moduleDirectory, 0o555);
  const initRun = tf(['init', '-input=false']);
  check('tofu.backend-init', initRun.code === 0 && /pg/.test(initRun.out), tofuVersion);
  const first = tfBackground(['apply', '-auto-approve', '-input=false'], 'first');
  await first.reached();
  const procEnv = readFileSync(`/proc/${first.child.pid}/environ`, 'latin1');
  const procCmd = readFileSync(`/proc/${first.child.pid}/cmdline`, 'latin1');
  const exposed = [passphrase, secrets.state, marker].some(s => procEnv.includes(s) || procCmd.includes(s));
  check(
    'enc.no-secret-in-argv-or-environment',
    !exposed,
    'running tofu process: passphrase, DB password and sensitive input absent from /proc argv and environ (only the PGPASSFILE path is in the environment)',
  );
  first.release();
  const firstResult = await bounded(first.done, 'first apply');
  check('tofu.apply-first', firstResult.code === 0, 'first apply with encryption enabled from the first State write');
  check('tofu.rerun-noop', tf(['plan', '-detailed-exitcode', '-input=false']).code === 0, 'plan -detailed-exitcode exits 0');
  const stored = admin('tofu_state', 'select data from tofu.states').out;
  check(
    'enc.first-write-encrypted',
    stored.includes('"encrypted_data"') &&
      !stored.includes(marker) &&
      admin('tofu_state', 'select count(*) from tofu.states').out.trim() === '1',
    'the only State row holds encrypted_data and no plaintext marker',
  );
  const planFile = path.join(work, 'p.plan');
  const planRun = tf(['plan', '-input=false', '-var', 'n=enc2', `-out=${planFile}`]);
  check(
    'enc.plan-file-encrypted',
    planRun.code === 0 &&
      readFileSync(planFile, 'utf8').slice(0, 400).includes('key_provider.pbkdf2.state') &&
      !readFileSync(planFile, 'latin1').includes(marker),
    'saved plan carries encryption meta and no plaintext marker',
  );
  rmSync(planFile);
  await verifyCloudflareConfiguration();

  // Key failure modes with the standard provider.
  writeFileSync(passphraseFile, wrongPassphrase);
  const wrong = tf(['plan', '-input=false']);
  check(
    'enc.wrong-key-fails-closed',
    wrong.code !== 0 && /decryption failed/.test(wrong.out),
    'wrong passphrase: decryption failed, State untouched',
  );
  writeFileSync(passphraseFile, passphrase);
  const realWithKey = observeReal();
  renameSync(passphraseFile, `${passphraseFile}.away`);
  const keyMissing = await attempt(engine({ variables: { n: 'lock1' }, observe: async () => realWithKey }));
  renameSync(`${passphraseFile}.away`, passphraseFile);
  check(
    'engine.missing-key-stops-before-opentofu',
    /missing|owner-only/.test(keyMissing.error?.message ?? ''),
    'a missing passphrase file is detected by the engine before OpenTofu starts (no panic, no State access)',
  );
  const missingFile = path.join(root, 'absent.passphrase');
  const lost = tf(['plan', '-input=false'], { TF_VAR_state_passphrase_file: missingFile });
  const crashed = /OPENTOFU CRASH/.test(lost.out);
  check(
    'enc.lost-key-fails-closed',
    lost.code !== 0 && (crashed || /no file exists/.test(flat(lost.out))),
    `passphrase file absent: non-zero exit before any State access (${crashed ? 'this OpenTofu version panics' : 'clean configuration error'})`,
  );
  if (crashed)
    observations.push(
      'a missing passphrase file makes this OpenTofu version panic ("not a string") instead of reporting a configuration error: fail-closed, but Bootstrap must check the file (existence, owner, mode) before starting tofu',
    );
  const bareDir = path.join(root, 'bare');
  mkdirSync(bareDir, { recursive: true });
  writeFileSync(
    path.join(bareDir, 'main.tf'),
    `terraform {\n  backend "pg" {\n    conn_str    = "${connStr}"\n    schema_name = "tofu"\n  }\n}\nresource "terraform_data" "a" { input = "x" }\n`,
  );
  const bareEnv = { ...tfEnv(), TF_DATA_DIR: path.join(bareDir, '.d') };
  run(tofu, ['init', '-input=false'], { cwd: bareDir, env: bareEnv });
  const bare = run(tofu, ['plan', '-input=false'], { cwd: bareDir, env: bareEnv });
  check(
    'enc.no-config-cannot-read-encrypted-state',
    bare.code !== 0 && /encrypted and can not be read/.test(flat(bare.out)),
    'a working directory without encryption configuration refuses the encrypted State',
  );
  observations.push(
    'OpenTofu does not check the passphrase file owner or mode (0600 here, created by the Ansible helper): Bootstrap must verify the helper-created owner-only files before running tofu',
  );

  // A-3 lock: host lock (flock -xn, as the deployment flow uses) first, then the State advisory lock.
  const holder = tfBackground(['apply', '-auto-approve', '-input=false', '-var', 'n=lock1'], 'lock', { hostLock: true });
  await holder.reached();
  await waitFor('advisory lock held', () => advisoryLocks() === 1);
  const hostContender = run('flock', ['-xn', hostLockFile, tofu, 'apply', '-auto-approve', '-input=false', '-var', 'n=lock2'], {
    cwd: work,
    env: tfEnv(),
  });
  check(
    'lock.host-lock-stops-contender-before-state',
    hostContender.code === 1 && advisoryLocks() === 1,
    `a second operator is refused by the host lock (exit ${hostContender.code}) without reaching OpenTofu; the State advisory lock count stays ${advisoryLocks()}`,
  );
  const second = tf(['apply', '-auto-approve', '-input=false', '-var', 'n=lock2']);
  check(
    'lock.state-lock-backstops-host-lock-bypass',
    second.code !== 0 && /already locked/.test(second.out),
    'an apply that bypasses the host lock is still refused by the State lock: Workspace is already locked',
  );
  holder.release();
  const holderResult = await bounded(holder.done, 'lock holder');
  check(
    'lock.holder-completes',
    holderResult.code === 0,
    'the apply holding host lock then State lock finished successfully after release',
  );
  const doomed = tfBackground(['apply', '-auto-approve', '-input=false', '-var', 'n=kill1'], 'kill', { hostLock: true });
  await doomed.reached();
  doomed.child.kill('SIGKILL');
  const killed = await bounded(doomed.done, 'killed apply');
  check('lock.killed-process-exited', killed.signal === 'SIGKILL', 'apply terminated by SIGKILL at the provisioner');
  await waitFor('advisory lock released', () => advisoryLocks() === 0);
  const hostHeldByOrphan = run('flock', ['-xn', hostLockFile, 'true']).code !== 0;
  writeFileSync(path.join(flags, 'kill.release'), '');
  await waitFor('host lock released after the orphaned provisioner exits', () => run('flock', ['-xn', hostLockFile, 'true']).code === 0);
  check(
    'lock.sigkill-releases-lock',
    true,
    'the State advisory lock was released at once; the host lock was released once the orphaned provisioner child exited',
  );
  if (hostHeldByOrphan)
    observations.push(
      'after SIGKILL of tofu the host lock stayed held by the orphaned provisioner child that inherited its descriptor until that child exited: recovery must wait for or terminate such children before re-acquiring the host lock',
    );
  check('lock.resume-after-sigkill', tf(['plan', '-input=false', '-var', 'n=kill1']).code === 0, 'plan works after abnormal termination');

  // Common deployment engine on the same real components (PostgreSQL, OpenTofu, flock): the canonical change path.
  const noop = await attempt(engine({ variables: { n: 'lock1' } }));
  check(
    'engine.noop-change-reobserved',
    noop.result?.status === 'NOOP' && hostLockFree(stateDirectory),
    'a converged State yields NOOP through init, State check, saved Plan and no apply; the host lock is released',
  );
  let observedWhileLocked = null;
  await attempt(
    engine({
      variables: { n: 'lock1' },
      observe: async () => {
        observedWhileLocked = !hostLockFree(stateDirectory);
        return observeReal();
      },
    }),
  );
  check(
    'engine.observation-taken-under-the-host-lock',
    observedWhileLocked === true,
    'the real-resource observation is taken inside the transaction while the host lock is held',
  );
  const otherAccount = await attempt(engine({ variables: { n: 'lock1', account_id: 'another-account' } }));
  check(
    'engine.hcl-identity-bound-to-approved-target',
    /differs from the approved target/.test(otherAccount.error?.message ?? ''),
    'a variable naming another Account or Zone than the approved one is refused before OpenTofu starts',
  );
  const gateAddress = name => `terraform_data.g["${name}"]`;
  const engineApply = attempt(engine({ variables: { n: 'lock1', egate: 'eng1' }, allow: { create: [gateAddress('eng1')] } }));
  await gateReached(engineApply, 'eng1');
  const enginePid = pidOf('apply');
  const engEnv = enginePid ? readFileSync(`/proc/${enginePid}/environ`, 'latin1').split('\0') : [];
  const engCmd = enginePid ? readFileSync(`/proc/${enginePid}/cmdline`, 'latin1') : '';
  const allowed = [
    'CLOUDFLARE_API_TOKEN',
    'HOME',
    'PATH',
    'PGPASSFILE',
    'PG_CONN_STR',
    'TF_CLI_CONFIG_FILE',
    'TF_DATA_DIR',
    'TF_IN_AUTOMATION',
    'TF_VAR_state_passphrase_file',
    'TF_VAR_contract_directory',
  ];
  const envNames = engEnv.filter(Boolean).map(entry => entry.split('=')[0]);
  check(
    'engine.closed-environment-and-clean-argv',
    Boolean(enginePid) &&
      envNames.every(name => allowed.includes(name)) &&
      envNames.includes('CLOUDFLARE_API_TOKEN') &&
      engEnv.includes(`TF_VAR_contract_directory=${contractDirectory}`) &&
      realpathSync(`/proc/${enginePid}/cwd`) === privateWork &&
      ![secrets.cloudflareToken, secrets.state, secrets.admin, passphrase, marker].some(value => engCmd.includes(value)) &&
      !engEnv.some(entry => [secrets.state, secrets.admin, passphrase].some(value => entry.includes(value))),
    `running tofu sees only [${envNames.join(', ')}]; argv holds no token, password or passphrase; the passphrase and DB password are absent from its environment`,
  );
  const advisoryBefore = advisoryLocks();
  const intruder = await attempt(engine({ variables: { n: 'lock1', egate: 'eng1,eng2' }, allow: { create: [gateAddress('eng2')] } }));
  const noTransactionStep = !existsSync(path.join(flags, 'eng2.reached'));
  check(
    'engine.transaction-spans-plan-and-apply-against-contenders',
    /host lock/.test(intruder.error?.message ?? '') && noTransactionStep && advisoryBefore === 1 && advisoryLocks() === 1,
    `while one transaction sits between its saved Plan and the end of apply, a second change is refused before OpenTofu starts (State advisory locks stay ${advisoryLocks()})`,
  );
  writeFileSync(path.join(flags, 'eng1.release'), '');
  const engineDone = await bounded(engineApply, 'engine apply');
  check(
    'engine.apply-completes-reobserves-and-releases',
    engineDone.result?.status === 'APPLIED' && hostLockFree(stateDirectory),
    'the same saved Plan was applied, the re-observation was a no-op and the host lock was released',
  );
  const unapproved = await attempt(engine({ variables: { n: 'lock1', egate: 'eng1,eng5' } }));
  check(
    'engine.plan-guard-cannot-be-bypassed',
    unapproved.error instanceof PlanStopped &&
      unapproved.error.result.violations.some(v => v.code === 'unattested-create') &&
      !existsSync(path.join(flags, 'eng5.reached')),
    'a create without the explicit per-address approval is stopped by the ownership guard and nothing is applied',
  );
  const foreign = await attempt(
    engine({
      variables: { n: 'lock1', egate: 'eng1,eng5' },
      allow: { create: [gateAddress('eng5')] },
      contract: { resources: { 'terraform_data.a': {}, 'terraform_data.b': {} } },
    }),
  );
  check(
    'engine.unowned-resource-stopped',
    foreign.error instanceof PlanStopped && foreign.error.result.violations.some(v => v.code === 'unmanaged-resource'),
    'a resource outside the import contract is never applied',
  );
  const outsider = acquireHostLock(stateDirectory);
  const heldElsewhere = await attempt(engine({ variables: { n: 'lock1', egate: 'eng1,eng3' }, allow: { create: [gateAddress('eng3')] } }));
  outsider.release();
  check(
    'engine.no-mutation-before-host-lock',
    /host lock/.test(heldElsewhere.error?.message ?? '') && !existsSync(path.join(flags, 'eng3.reached')) && advisoryLocks() === 0,
    'with the host lock held elsewhere the engine never started OpenTofu: no provisioner ran and no State lock was taken',
  );
  const killedRun = attempt(engine({ variables: { n: 'lock1', egate: 'eng1,eng4' }, allow: { create: [gateAddress('eng4')] } }));
  await gateReached(killedRun, 'eng4');
  process.kill(Number(pidOf('apply')), 'SIGKILL');
  const killedResult = await bounded(killedRun, 'killed engine run');
  await waitFor('advisory lock released after SIGKILL', () => advisoryLocks() === 0);
  const orphanHolds = !hostLockFree(stateDirectory);
  const whileOrphan = await attempt(engine({ variables: { n: 'lock1' } }));
  writeFileSync(path.join(flags, 'eng4.release'), '');
  const released = await waitForHostLockRelease(stateDirectory, { timeoutMs: WAIT_MS });
  const resumed = await attempt(engine({ variables: { n: 'lock1', egate: 'eng1,eng4' }, allow: { create: [gateAddress('eng4')] } }));
  check(
    'engine.sigkill-orphan-keeps-host-lock-then-safe-resume',
    Boolean(killedResult.error) &&
      orphanHolds &&
      /host lock/.test(whileOrphan.error?.message ?? '') &&
      released &&
      ['APPLIED', 'NOOP'].includes(resumed.result?.status),
    `after SIGKILL the orphaned provisioner kept the host lock (engine runs refused); once it exited the lock was observed free and a fresh transaction re-observed and finished (${resumed.result?.status ?? resumed.error?.message})`,
  );
  // A-3 restart: PostgreSQL crash-restart while an apply holds both locks.
  const survivor = tfBackground(['apply', '-auto-approve', '-input=false', '-var', 'n=rs1'], 'restart', { hostLock: true });
  await survivor.reached();
  await waitFor('advisory lock held before restart', () => advisoryLocks() === 1);
  await crashRestart();
  const lockAfterRestart = advisoryLocks();
  const hostAfterRestart = run('flock', ['-xn', hostLockFile, 'true']);
  const bareAfterRestart = tf(['plan', '-input=false', '-var', 'n=rs1']);
  const restartContender = await attempt(engine({ variables: { n: 'rs1' } }));
  check(
    'engine.host-lock-protects-after-state-restart',
    lockAfterRestart === 0 && /host lock/.test(restartContender.error?.message ?? ''),
    'after the PostgreSQL crash-restart the State lock is gone but the engine still refuses a concurrent change through the host lock',
  );
  check(
    'lock.host-lock-survives-state-restart',
    hostAfterRestart.code === 1,
    `after the PostgreSQL crash-restart the host lock is still held by the running apply (flock exit ${hostAfterRestart.code})`,
  );
  check(
    'lock.state-lock-lost-after-restart',
    lockAfterRestart === 0 && !/already locked/.test(bareAfterRestart.out),
    `the State advisory lock is gone (${lockAfterRestart} held) and a bare plan acquired the State lock while the apply was still running: the host lock is the only remaining guard`,
  );
  survivor.release();
  const survived = await bounded(survivor.done, 'restarted apply');
  const afterRestart = tf(['plan', '-detailed-exitcode', '-input=false', '-var', 'n=rs1']);
  record(
    'pg.restart-during-apply',
    survived.code === 0 && afterRestart.code === 0 && lockAfterRestart === 0 ? 'PARTIAL' : 'FAILED',
    `lock held before restart; ${lockAfterRestart} advisory locks after it; apply exit=${survived.code}; post-restart plan exit=${afterRestart.code}. The apply continued without its State lock, so State-lock exclusion for the rest of that run is not guaranteed`,
  );

  // A-3/A-4 backend loss mid-apply: local errored.tfstate, encrypted; recovery only under safety conditions.
  const loss = attempt(engine({ variables: { n: 'rs1', egate: 'loss' }, allow: { create: [gateAddress('loss')] } }));
  await gateReached(loss, 'loss');
  stopPg();
  writeFileSync(path.join(flags, 'loss.release'), '');
  const lossResult = await bounded(loss, 'apply after backend loss');
  const errored = path.join(privateWork, 'errored.tfstate');
  const packageUnchanged = () =>
    readFileSync(path.join(moduleDirectory, 'main.tf'), 'utf8') === moduleHcl &&
    readFileSync(path.join(moduleDirectory, '.terraform.lock.hcl')).equals(lockSource) &&
    readdirSync(moduleDirectory).sort().join(',') === '.terraform.lock.hcl,main.tf' &&
    realpathSync(path.join(privateWork, 'main.tf')) === path.join(moduleDirectory, 'main.tf') &&
    realpathSync(path.join(privateWork, '.terraform.lock.hcl')) === path.join(moduleDirectory, '.terraform.lock.hcl') &&
    (statSync(privateWork).mode & 0o777) === 0o700;
  check(
    'engine.loss-keeps-package-immutable',
    packageUnchanged(),
    'the engine ran in the private workspace, not the package; signed HCL and provider lock are unchanged',
  );
  // Open once and read through the descriptor: no check-then-use window on the fallback file.
  let erroredBytes = null;
  let erroredMode = 0;
  try {
    const fd = openSync(errored, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      erroredMode = fstatSync(fd).mode & 0o777;
      erroredBytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* absent: reported by the check below */
  }
  check(
    'loss.local-state-written',
    lossResult.error instanceof ErroredStateRetained && erroredBytes !== null && !existsSync(path.join(work, 'errored.tfstate')),
    'backend stopped at the provisioner; errored.tfstate left in the working directory',
  );
  await startPg();
  if (erroredBytes !== null) {
    const erroredText = erroredBytes.toString('utf8');
    check(
      'loss.local-state-encrypted',
      erroredText.includes('encrypted_data') && !erroredText.includes(marker),
      'local fallback state is encrypted',
    );
    observations.push(`errored.tfstate mode ${erroredMode.toString(8)} in the working directory: Bootstrap must secure and remove it`);
    const recoverDir = path.join(root, 'recover');
    mkdirSync(recoverDir);
    writeFileSync(path.join(recoverDir, 'terraform.tfstate'), erroredBytes);
    writeFileSync(
      path.join(recoverDir, 'main.tf'),
      `terraform {\n${encryptionBlock}}\nvariable "state_passphrase_file" { type = string }\n`,
    );
    const recoverEnv = { TF_DATA_DIR: path.join(recoverDir, '.d'), TF_VAR_state_passphrase_file: passphraseFile };
    run(tofu, ['init', '-input=false'], { cwd: recoverDir, env: recoverEnv });
    const pull = run(tofu, ['state', 'pull'], { cwd: recoverDir, env: recoverEnv });
    const local = JSON.parse(pull.out);
    const remote = JSON.parse(tf(['state', 'pull']).out);
    const consistent = local.lineage === remote.lineage && local.serial > remote.serial;
    check(
      'recover.preconditions-observable',
      pull.code === 0 && Number.isInteger(local.serial) && Number.isInteger(remote.serial),
      `local lineage/serial and remote lineage/serial are readable (local ${local.serial} > remote ${remote.serial}, same lineage: ${local.lineage === remote.lineage})`,
    );
    const engineErrored = await attempt(engine({ variables: { n: 'loss1' } }));
    check(
      'engine.errored-state-stops-changes-and-is-secured',
      engineErrored.error instanceof ErroredStateRetained && (statSync(errored).mode & 0o777) === 0o600,
      'with errored.tfstate present the engine refuses further changes before OpenTofu starts and has set the file to owner-only',
    );
    const wrongIdentity = await attempt(
      withHostLock(stateDirectory, lock =>
        recoverErroredState(lock, engineConfig(), {
          confirm: async () => true,
          expectedIdentity: { stateDatabase: 'other', workingDirectory: privateWork },
          approvedTarget: harnessTarget,
          observation: observationFrom(local),
        }),
      ),
    );
    check(
      'engine.errored-state-identity-mismatch-not-pushed',
      /identity/.test(wrongIdentity.error?.message ?? '') && existsSync(errored),
      'a retained State for a different State database or working directory is refused and kept',
    );
    const direct = tf(['state', 'push', errored]);
    check(
      'recover.encrypted-file-not-pushable-directly',
      direct.code !== 0 && /encrypted and can not be read/.test(flat(direct.out)),
      `direct push of the encrypted fallback file with the encryption configuration present: exit ${direct.code} (${direct.out.replace(/\s+/g, ' ').slice(0, 160)})`,
    );
    const tamper = change => {
      const file = path.join(recoverDir, 'tampered.json');
      writeFileSync(file, JSON.stringify({ ...local, ...change }), { mode: 0o600 });
      const r = tf(['state', 'push', file]);
      rmSync(file);
      return r;
    };
    const otherLineage = tamper({ lineage: '00000000-0000-0000-0000-000000000000' });
    check(
      'recover.lineage-mismatch-refused',
      otherLineage.code !== 0 && /lineage/i.test(otherLineage.out),
      'push of a different lineage is refused without -force',
    );
    const olderSerial = tamper({ serial: remote.serial - 1 });
    check(
      'recover.older-serial-refused',
      olderSerial.code !== 0 && /serial/i.test(olderSerial.out),
      'push of an older serial over newer remote State is refused without -force',
    );
    const wrongResources = observationFrom(local);
    for (const key of Object.keys(wrongResources.existing)) {
      wrongResources.existing[key] = 'a-different-real-resource';
      break;
    }
    const unboundRecovery = await attempt(
      withHostLock(stateDirectory, lock =>
        recoverErroredState(lock, engineConfig(), {
          confirm: async () => true,
          expectedIdentity: { stateDatabase: 'tofu_state', workingDirectory: realpathSync(privateWork) },
          approvedTarget: harnessTarget,
          observation: wrongResources,
        }),
      ),
    );
    check(
      'engine.errored-state-not-pushed-for-different-real-resources',
      /not the observed resource/.test(unboundRecovery.error?.message ?? '') && existsSync(errored),
      'a retained State that does not describe the observed real resources (id mismatch) is refused and kept, even with matching lineage, serial and local identity',
    );
    const missing = observationFrom(local);
    const removed = Object.keys(missing.existing)[0];
    delete missing.existing[removed];
    missing.absent.push(removed);
    const absentResource = await attempt(
      withHostLock(stateDirectory, lock =>
        recoverErroredState(lock, engineConfig(), {
          expectedIdentity: { stateDatabase: 'tofu_state', workingDirectory: realpathSync(privateWork) },
          approvedTarget: harnessTarget,
          observation: missing,
          confirm: () => {
            throw new Error('must not ask approval');
          },
        }),
      ),
    );
    check(
      'engine.errored-state-refuses-a-now-absent-resource',
      /no longer exists/.test(absentResource.error?.message ?? '') && existsSync(errored),
      'a positively absent resource does not justify re-adopting a stale retained ID',
    );
    const otherTarget = await attempt(
      withHostLock(stateDirectory, lock =>
        recoverErroredState(lock, engineConfig(), {
          confirm: async () => true,
          expectedIdentity: { stateDatabase: 'tofu_state', workingDirectory: realpathSync(privateWork) },
          approvedTarget: harnessTarget,
          observation: { ...observationFrom(local), target: { accountId: 'other', zoneId: 'probe-zone' } },
        }),
      ),
    );
    check(
      'engine.errored-state-not-pushed-for-different-account',
      /approved target/.test(otherTarget.error?.message ?? '') && existsSync(errored),
      'an observation of a different Account/Zone than the approved one stops the recovery before any push',
    );
    const recovered = await attempt(
      withHostLock(stateDirectory, lock =>
        recoverErroredState(lock, engineConfig(), {
          confirm: async () => true,
          expectedIdentity: { stateDatabase: 'tofu_state', workingDirectory: realpathSync(privateWork) },
          approvedTarget: harnessTarget,
          observation: observationFrom(local),
        }),
      ),
    );
    // The previous process could have stopped between the remote commit and unlink. Replay only the local residue.
    if (recovered.result?.status === 'RECOVERED_REVIEW_REQUIRED') {
      writeFileSync(errored, erroredBytes, { mode: 0o600 });
      const before = JSON.parse(tf(['state', 'pull']).out);
      const reconciled = await withHostLock(stateDirectory, lock =>
        recoverErroredState(lock, engineConfig(), {
          confirm: async binding => binding.decision === 'already-stored',
          expectedIdentity: { stateDatabase: 'tofu_state', workingDirectory: realpathSync(privateWork) },
          approvedTarget: harnessTarget,
          observation: observationFrom(local),
        }),
      );
      check(
        'engine.reconcile-uncertain-state-push-without-a-second-write',
        reconciled.status === 'RECOVERED_REVIEW_REQUIRED' &&
          !existsSync(errored) &&
          JSON.parse(tf(['state', 'pull']).out).serial === before.serial,
        'previous remote effect is verified without another push; retained state is released only on proof',
      );
    }
    const afterRecovery = await attempt(engine({ variables: { n: 'rs1', egate: 'loss' } }));
    check(
      'engine.recover-pull-push-when-lineage-serial-identity-agree',
      consistent &&
        recovered.result?.status === 'RECOVERED_REVIEW_REQUIRED' &&
        !existsSync(errored) &&
        packageUnchanged() &&
        ['NOOP', 'APPLIED'].includes(afterRecovery.result?.status),
      `the retained State was pushed only because lineage and identity matched and its serial was newer; the follow-up reviewed change returned ${afterRecovery.result?.status ?? afterRecovery.error?.message}`,
    );
  }
  rmSync(errored, { force: true });

  // State DB loss: fails closed; an empty re-created DB would duplicate, so observation and import must precede apply.
  const realBeforeLoss = observeReal();
  admin('postgres', 'drop database tofu_state');
  const missing = tf(['plan', '-input=false', '-var', 'n=loss1']);
  check('state.db-missing-fails-closed', missing.code !== 0 && /does not exist/.test(missing.out), 'no automatic database creation');
  const engineMissing = await attempt(engine({ variables: { n: 'loss1' }, observe: async () => realBeforeLoss }));
  check(
    'engine.state-db-missing-fails-closed',
    /State is unreadable|initialisation failed/.test(engineMissing.error?.message ?? ''),
    'the engine stops on the missing State database and creates nothing',
  );
  const reprovision = provision();
  check(
    'state.reprovision-recreates-empty-state-db',
    reprovision.code === 0,
    'the Ansible SQL recreates the dropped State database, role grant and schema; the State is empty',
  );
  const empty = tf(['plan', '-input=false', '-var', 'n=loss1']);
  check(
    'state.empty-db-plans-duplicate-creates',
    /Plan: [1-9]\d* to add/.test(empty.out),
    'empty State DB plans to add existing resources: observation and import must precede apply',
  );
  const emptyState = await attempt(engine({ variables: { n: 'loss1' }, observe: async () => realBeforeLoss }));
  check(
    'engine.empty-state-needs-observed-import',
    /import/.test(emptyState.error?.message ?? ''),
    'an empty State stops before any plan or apply until existing resources are observed and imported',
  );
  const importedButUnattested = await attempt(
    engine({ variables: { n: 'loss1' }, observe: async () => ({ target: harnessTarget, existing: {}, absent: [] }) }),
  );
  check(
    'engine.empty-state-creates-need-attested-absence',
    importedButUnattested.error instanceof PlanStopped &&
      importedButUnattested.error.result.violations.some(v => v.code === 'unattested-create'),
    'even after an import claim, creates from an empty State are stopped unless absence was observed and approved per address',
  );

  // Residue: key, passwords and the sensitive marker, with a positive control proving the scan can see plaintext.
  admin('postgres', 'checkpoint');
  const found = { secret: [], marker: [], control: [] };
  const scan = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scan(p);
        continue;
      }
      if (!entry.isFile() || [passphraseFile, pgpassFile, path.join(root, 'pw'), path.join(root, 'flags')].includes(p)) continue;
      let text;
      try {
        text = readFileSync(p, 'latin1');
      } catch (error) {
        if (error.code === 'EACCES') continue;
        throw error;
      } // owned by the container's mapped UID: covered by the podman unshare scan
      for (const value of [passphrase, wrongPassphrase, ...Object.values(secrets)])
        if (text.includes(value)) found.secret.push(path.relative(root, p));
      if (text.includes(marker) && path.basename(p) !== 'main.tf') found.marker.push(path.relative(root, p));
      if (text.includes(controlMarker)) found.control.push(path.relative(root, p));
    }
  };
  scan(root);
  if (mode === 'podman') {
    const mount = podman(['volume', 'inspect', '--format', '{{.Mountpoint}}', names.volume]).out.trim();
    const volumeHas = value => podman(['unshare', 'grep', '-rlF', '--', value, mount]).code === 0;
    for (const value of [passphrase, wrongPassphrase, ...Object.values(secrets)]) if (volumeHas(value)) found.secret.push('podman volume');
    if (volumeHas(marker)) found.marker.push('podman volume');
    if (volumeHas(controlMarker)) found.control.push('podman volume');
    const logs = podman(['logs', names.container]).out;
    if ([passphrase, wrongPassphrase, ...Object.values(secrets)].some(value => logs.includes(value))) found.secret.push('podman logs');
    const inspect = podman(['inspect', names.container]).out;
    check(
      'podman.secret-not-in-container-config',
      ![secrets.admin, secrets.state, secrets.app].some(value => inspect.includes(value)),
      'the admin password is mounted as a file: it does not appear in podman inspect (environment or arguments)',
    );
  }
  check(
    'residue.scan-positive-control',
    found.control.length > 0,
    `plaintext control marker found in ${found.control[0] ?? 'nothing'}: the scan can detect plaintext in PostgreSQL files`,
  );
  check(
    'residue.no-passphrase-or-password-in-files',
    found.secret.length === 0,
    found.secret.length ? found.secret.join(', ') : 'no passphrase or role/admin password in work, data-dir or log files',
  );
  check(
    'residue.no-plaintext-marker-in-state-wal-cache',
    found.marker.length === 0,
    found.marker.length ? found.marker.join(', ') : 'sensitive marker absent from data files, WAL, .tfdata cache, errored.tfstate and logs',
  );
  const output = transcript.join('\n');
  const leakedInOutput = Object.entries({ passphrase, wrongPassphrase, ...secrets })
    .filter(([, value]) => value && output.includes(value))
    .map(([name]) => name);
  check(
    'residue.no-secret-in-cli-output',
    leakedInOutput.length === 0,
    leakedInOutput.length
      ? `secret values present in command output: ${leakedInOutput.join(', ')}`
      : 'no passphrase, password or API token in any command output',
  );
  if (output.includes(marker))
    observations.push(
      'a sensitive input echoed via terraform_data.output appeared in plan output: CLI redaction depends on provider sensitive flags, so Bootstrap must treat tofu output as secret-bearing',
    );

  stopPg();
  return { mode, postgres: version, opentofu: tofuVersion };
}

// The shipped Cloudflare HCL against the real `pg` backend: provider lock honoured, formatting/validation, a create-only
// plan over every optional resource, dependency edges, ownership boundary (plan-guard) and secret handling. Cloudflare is
// never contacted: a plan that only creates resources makes no API call. Import/Secret behaviour on real accounts is Phase F.
async function verifyCloudflareConfiguration() {
  const source = path.join(repoRoot, 'deploy/opentofu/cloudflare');
  const dir = path.join(root, 'cloudflare');
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(source)) if (/\.(tf|hcl)$/.test(name)) copyFileSync(path.join(source, name), path.join(dir, name));
  const lockBefore = readFileSync(path.join(dir, '.terraform.lock.hcl'), 'utf8');
  const probes = JSON.parse(readFileSync(path.join(repoRoot, 'deploy/cloudflare/identity-probes.json'), 'utf8'));
  const protocols = JSON.parse(readFileSync(path.join(repoRoot, 'deploy/cloudflare/public-protocol-paths.json'), 'utf8'));
  const uiRoutes = JSON.parse(readFileSync(path.join(repoRoot, 'deploy/cloudflare/ui-routes.json'), 'utf8'));
  const variables = {
    account_id: '0123456789abcdef0123456789abcdef',
    zone_id: 'fedcba9876543210fedcba9876543210',
    repository_id: 1234567,
    team_name: 'example-team',
    product_hostname: 'codexia.example.test',
    management_hostname: 'ssh.example.test',
    author_policy_id: '00000000-0000-4000-8000-000000000001',
    public_protocol_enabled: true,
    service_token_purposes: ['probe', 'ssh_bootstrap', 'ssh_production'],
    contract_directory: path.join(repoRoot, 'deploy/cloudflare'),
  };
  writeFileSync(path.join(dir, 'acceptance.auto.tfvars.json'), JSON.stringify(variables));
  const env = (extra = {}) => tfEnv({ TF_DATA_DIR: path.join(dir, '.tfdata'), CLOUDFLARE_API_TOKEN: secrets.cloudflareToken, ...extra });
  const tfc = (args, extra) => run(tofu, args, { cwd: dir, env: env(extra) });

  const fmt = tfc(['fmt', '-check', '-diff']);
  check('hcl.format', fmt.code === 0, 'tofu fmt -check reports no differences');
  const init = tfc(['init', '-input=false', '-lockfile=readonly']);
  check(
    'hcl.init-honours-provider-lock',
    init.code === 0 &&
      readFileSync(path.join(dir, '.terraform.lock.hcl'), 'utf8') === lockBefore &&
      init.out.includes(`Installed cloudflare/cloudflare v${supply.cloudflareProvider.version}`),
    `init with -lockfile=readonly installed cloudflare/cloudflare v${supply.cloudflareProvider.version} from the filesystem mirror against the committed lock and left it unchanged`,
  );
  const validate = tfc(['validate']);
  check(
    'hcl.validate-matches-provider-schema',
    validate.code === 0,
    'tofu validate accepts every resource and nested attribute against the pinned Provider schema',
  );
  const mirrorRoot = /path\s*=\s*"([^"]+)"/.exec(readFileSync(cliConfig, 'utf8'))?.[1];
  const tamperedMirror = path.join(root, 'tampered-mirror');
  const zip = readdirSync(path.join(mirrorRoot, 'registry.opentofu.org/cloudflare/cloudflare')).find(n => n.endsWith('.zip'));
  mkdirSync(path.join(tamperedMirror, 'registry.opentofu.org/cloudflare/cloudflare'), { recursive: true });
  const tamperedZip = Buffer.from(readFileSync(path.join(mirrorRoot, 'registry.opentofu.org/cloudflare/cloudflare', zip)));
  tamperedZip[Math.floor(tamperedZip.length / 2)] ^= 0xff;
  writeFileSync(path.join(tamperedMirror, 'registry.opentofu.org/cloudflare/cloudflare', zip), tamperedZip);
  const badConfig = path.join(root, 'tampered.tfrc');
  writeFileSync(badConfig, readFileSync(cliConfig, 'utf8').replace(mirrorRoot, tamperedMirror));
  const badDir = path.join(root, 'cloudflare-tampered');
  mkdirSync(badDir, { recursive: true });
  for (const name of readdirSync(dir)) if (/\.(tf|hcl|json)$/.test(name)) copyFileSync(path.join(dir, name), path.join(badDir, name));
  const tampered = run(tofu, ['init', '-input=false', '-lockfile=readonly'], {
    cwd: badDir,
    env: env({ TF_CLI_CONFIG_FILE: badConfig, TF_DATA_DIR: path.join(badDir, '.tfdata') }),
  });
  check(
    'hcl.tampered-provider-refused-by-lock',
    tampered.code !== 0 && /checksum|hash|verif/i.test(flat(tampered.out)),
    `a Provider package that differs from the committed lock is refused (${flat(tampered.out).slice(-160)})`,
  );

  check(
    'tofu.workspace-created',
    tfc(['workspace', 'new', 'cfplan']).code === 0,
    'a separate State row (workspace) for the Cloudflare plan check',
  );
  const planFile = path.join(dir, 'cloudflare.plan');
  const plan = tfc(['plan', '-input=false', `-out=${planFile}`], { TF_WORKSPACE: 'cfplan' });
  check(
    'hcl.plan-over-real-pg-backend',
    plan.code === 0 && /Plan: \d+ to add, 0 to change, 0 to destroy/.test(plan.out),
    flat(plan.out.split('\n').find(l => /^Plan:/.test(l)) ?? plan.out).slice(0, 200),
  );
  const planText = readFileSync(planFile, 'latin1');
  check(
    'enc.cloudflare-plan-encrypted',
    planText.includes('key_provider.pbkdf2.state') &&
      !planText.includes(variables.account_id) &&
      !planText.includes(secrets.cloudflareToken),
    'the saved Cloudflare plan is encrypted: identifiers and the API token are not readable in it',
  );
  const shown = tfc(['show', '-json', planFile], { TF_WORKSPACE: 'cfplan' });
  const json = JSON.parse(shown.out);
  const changes = json.resource_changes.filter(c => c.mode === 'managed');
  const base = a => a.replace(/\[[^\]]*\]$/, '');
  const expected =
    1 + 1 + 2 + 1 + 3 + (1 + Object.keys(probes).length + 1 + 1) + 2 + 1 + (uiRoutes.routes.length + uiRoutes.originRoutes.length);
  check(
    'hcl.plan-creates-exactly-the-declared-resources',
    changes.length === expected && changes.every(c => c.change.actions.join() === 'create'),
    `${changes.length} managed resources, all create (expected ${expected} from the declared inputs and contract JSON)`,
  );
  const contract = JSON.parse(readFileSync(path.join(source, 'import-contract.json'), 'utf8'));
  const planned = new Set(changes.map(c => base(c.address)));
  check(
    'import-contract.covers-every-resource',
    [...planned].sort().join() ===
      Object.keys(contract.resources)
        .filter(address => !contract.resources[address].retired)
        .sort()
        .join(),
    `plan addresses ${planned.size} = contract entries ${Object.keys(contract.resources).length}`,
  );
  const types = new Set(changes.map(c => c.type));
  check(
    'boundary.only-declared-resource-types',
    [...types].every(t =>
      [
        'cloudflare_zero_trust_tunnel_cloudflared',
        'cloudflare_zero_trust_tunnel_cloudflared_config',
        'cloudflare_dns_record',
        'cloudflare_zero_trust_access_tag',
        'cloudflare_zero_trust_access_service_token',
        'cloudflare_zero_trust_access_policy',
        'cloudflare_zero_trust_access_application',
        'cloudflare_worker',
        'cloudflare_workers_route',
      ].includes(t),
    ),
    `types: ${[...types].join(', ')} (no WAF, zone setting, IdP, Worker version or deployment)`,
  );
  const policies = changes.filter(c => c.type === 'cloudflare_zero_trust_access_policy');
  check(
    'boundary.shared-policy-only-associated',
    policies.every(c => c.change.after.name.startsWith(`Codexia`) && c.change.after.id === undefined) &&
      changes
        .filter(
          c =>
            c.type === 'cloudflare_zero_trust_access_application' && !c.address.includes('management') && !c.address.includes('.native['),
        )
        .every(c => JSON.stringify(c.change.after.policies).includes(variables.author_policy_id)),
    'the shared author policy appears only inside application policy links; no policy resource uses its id or a shared name',
  );
  const product = changes.find(c => c.address === 'cloudflare_zero_trust_access_application.product').change.after;
  check(
    'boundary.public-protocol-is-a-product-path-override',
    JSON.stringify(product.destinations?.[0]?.overrides?.map(o => `${o.behavior} ${o.path_pattern}`).sort()) ===
      JSON.stringify(
        Object.values(protocols)
          .filter(p => p.nativeAccess !== 'standalone')
          .map(p => `public ${p.path}`)
          .sort(),
      ),
    'only parent protocol paths appear as product public overrides',
  );
  const native = changes.find(c => c.address === 'cloudflare_zero_trust_access_application.native[0]').change.after;
  const nativePaths = Object.values(protocols).filter(p => p.nativeAccess === 'standalone');
  check(
    'boundary.native-application-only-admits-declared-paths',
    native.type === 'self_hosted' &&
      native.app_launcher_visible === false &&
      native.tags?.includes(`codexia-${variables.repository_id}`) &&
      native.destinations?.every(d => d.type === 'public' && !d.overrides?.length) &&
      JSON.stringify(native.destinations?.map(d => d.uri).sort()) ===
        JSON.stringify(nativePaths.map(p => `${variables.product_hostname}${p.path}`).sort()) &&
      native.policies?.length === 1 &&
      native.policies[0].name === 'Native API' &&
      native.policies[0].decision === 'bypass' &&
      native.policies[0].precedence === 1 &&
      native.policies[0].include?.length === 1 &&
      Object.keys(native.policies[0].include[0])
        .filter(key => native.policies[0].include[0][key] != null)
        .join() === 'everyone' &&
      !native.policies[0].require?.length &&
      !native.policies[0].exclude?.length,
    'the dedicated native application has exactly the six declared destinations and a single application-owned Everyone Bypass',
  );
  const ingress = changes.find(c => c.address === 'cloudflare_zero_trust_tunnel_cloudflared_config.codexia').change.after.config.ingress;
  check(
    'boundary.tunnel-public-rules-match-protocol-contract',
    JSON.stringify(
      ingress
        .filter(rule => rule.hostname === variables.product_hostname && rule.origin_request?.access == null)
        .map(rule => rule.path)
        .sort(),
    ) ===
      JSON.stringify(
        Object.values(protocols)
          .filter(p => p.tunnelPath !== null)
          .map(p => p.tunnelPath)
          .sort(),
      ) &&
      Object.values(probes).every(probe =>
        ingress.some(rule => rule.path === probe.tunnelPath && rule.origin_request?.access?.required === true),
      ) &&
      ingress.some(
        rule => rule.hostname === variables.product_hostname && rule.path == null && rule.origin_request?.access?.required === true,
      ) &&
      ingress.some(rule => rule.hostname === variables.management_hostname && rule.origin_request?.access?.required === true),
    'only declared protocol ingress bypasses Access; probe, product catch-all and management remain Access-required',
  );
  const worker = changes.find(c => c.type === 'cloudflare_worker').change.after;
  check(
    'boundary.worker-is-empty-and-private',
    worker.subdomain.enabled === false && worker.subdomain.previews_enabled === false && !('content' in worker) && !('assets' in worker),
    'the Worker resource carries no code or assets and keeps workers.dev and previews off; Version/Deployment stay with the deployment process',
  );

  const guardRun = (...args) =>
    run('node', [path.join(repoRoot, 'scripts/infrastructure/opentofu/plan-guard.mjs'), ...args], { input: shown.out });
  const refused = guardRun();
  check(
    'guard.lost-state-plan-refused',
    refused.code === 3 &&
      JSON.parse(refused.out).violations.every(v => v.code === 'unattested-create') &&
      JSON.parse(refused.out).violations.length === changes.length,
    'a plan that would create every resource (State lost) is refused until absence is attested per address',
  );
  const attested = guardRun('--allow-create', changes.map(c => c.address).join(','));
  check(
    'guard.attested-first-install-passes',
    attested.code === 0 && JSON.parse(attested.out).verdict === 'PASS',
    'the same plan passes when every address is attested absent (first install)',
  );

  const graph = tfc(['graph'], { TF_WORKSPACE: 'cfplan' }).out;
  const edges = [...graph.matchAll(/"\[root\] ([^"]+?)(?: \(expand\))?" -> "\[root\] ([^"]+?)(?: \(expand\))?"/g)].map(m => [m[1], m[2]]);
  const direct = new Map();
  for (const [a, b] of edges) direct.set(a, [...(direct.get(a) ?? []), b]);
  const depends = (from, to) => {
    const seen = new Set();
    const queue = [...direct.keys()].filter(k => k.startsWith(from));
    while (queue.length) {
      const node = queue.pop();
      if (seen.has(node)) continue;
      seen.add(node);
      if (node.startsWith(to)) return true;
      queue.push(...(direct.get(node) ?? []));
    }
    return false;
  };
  const need = [
    ['cloudflare_zero_trust_tunnel_cloudflared_config.codexia', 'cloudflare_zero_trust_tunnel_cloudflared.codexia'],
    ['cloudflare_zero_trust_tunnel_cloudflared_config.codexia', 'cloudflare_zero_trust_access_application.product'],
    ['cloudflare_zero_trust_tunnel_cloudflared_config.codexia', 'cloudflare_zero_trust_access_application.native'],
    ['cloudflare_zero_trust_access_application.native', 'cloudflare_zero_trust_access_application.product'],
    ['cloudflare_zero_trust_tunnel_cloudflared_config.codexia', 'cloudflare_zero_trust_access_application.probe'],
    ['cloudflare_zero_trust_tunnel_cloudflared_config.codexia', 'cloudflare_zero_trust_access_application.management'],
    ['cloudflare_zero_trust_access_application.probe', 'cloudflare_zero_trust_access_policy.probe'],
    ['cloudflare_zero_trust_access_application.management', 'cloudflare_zero_trust_access_policy.ssh'],
    ['cloudflare_zero_trust_access_application.product', 'cloudflare_zero_trust_access_tag.codexia'],
    ['cloudflare_dns_record.product', 'cloudflare_zero_trust_tunnel_cloudflared.codexia'],
    ['cloudflare_dns_record.product', 'cloudflare_zero_trust_tunnel_cloudflared_config.codexia'],
    ['cloudflare_dns_record.product', 'cloudflare_workers_route.codexia'],
    ['cloudflare_dns_record.management', 'cloudflare_zero_trust_tunnel_cloudflared_config.codexia'],
    ['cloudflare_workers_route.codexia', 'cloudflare_worker.frontend'],
  ];
  const missing = need.filter(([a, b]) => !depends(a, b));
  check(
    'hcl.dependency-edges',
    missing.length === 0,
    missing.length
      ? `missing ${missing.map(m => m.join(' -> ')).join('; ')}`
      : `${need.length} required (transitive) dependencies present: policies/tag/tunnel before applications, applications before ingress, ingress and Worker routes before DNS`,
  );

  tfc(['workspace', 'select', 'default']);
  check('tofu.workspace-removed', tfc(['workspace', 'delete', 'cfplan']).code === 0, 'the temporary State row is removed');
}

let exit = 0;
try {
  const versions = await main();
  const failed = results.filter(r => r.status === 'FAILED');
  process.stdout.write(
    `${JSON.stringify({ versions, results, observations, summary: { total: results.length, failed: failed.length } }, null, 2)}\n`,
  );
  exit = failed.length ? 1 : 0;
} catch (error) {
  process.stderr.write(`probe error: ${error.message}\n`);
  exit = 3;
} finally {
  if (existsSync(moduleDirectory)) chmodSync(moduleDirectory, 0o700);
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
