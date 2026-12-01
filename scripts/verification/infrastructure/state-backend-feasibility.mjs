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
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const keyProvider = fileURLToPath(new URL('./tofu-external-key-provider.mjs', import.meta.url));
const pgBin = process.env.POSTGRES_BIN_DIR;
const tofu = process.env.TOFU_BIN;
const psqlBin = process.env.PSQL_BIN || 'psql';
if (!pgBin || !tofu) { process.stderr.write('POSTGRES_BIN_DIR and TOFU_BIN are required\n'); process.exit(2); }
if (process.getuid?.() === 0) { process.stderr.write('refusing to run as root\n'); process.exit(2); }

const root = mkdtempSync(path.join(tmpdir(), 'codexia-state-feasibility-'));
const dataDir = path.join(root, 'data');
const sockDir = path.join(root, 'sock');
const work = path.join(root, 'work');
const keyPath = path.join(root, 'state.key');
const wrongKeyPath = path.join(root, 'state.wrong.key');
const secrets = { admin: randomBytes(12).toString('hex'), app: randomBytes(12).toString('hex'), state: randomBytes(12).toString('hex') };
const marker = `MARKER-${randomBytes(12).toString('hex')}`;
const keyHex = randomBytes(32).toString('hex');
const wrongHex = randomBytes(32).toString('hex');
const strip = (text) => text.replace(/\u001b\[[0-9;]*m/g, '');
const results = [];
const observations = [];
const transcript = [];

function record(id, status, evidence) { results.push({ id, status, evidence }); }
function check(id, condition, evidence) { record(id, condition ? 'VERIFIED' : 'FAILED', evidence); return condition; }

function run(cmd, args, { env = {}, cwd = root, input } = {}) {
  const result = spawnSync(cmd, args, { cwd, input, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH ?? '', ...env } });
  const out = strip(`${result.stdout ?? ''}${result.stderr ?? ''}`);
  transcript.push(out);
  return { code: result.status, out };
}
const pg = (name, args) => run(path.join(pgBin, name), args);
function psql(user, password, db, sql) {
  return run(psqlBin, ['-qAt', '-v', 'ON_ERROR_STOP=1', '-h', sockDir, '-U', user, '-d', db, '-c', sql], { env: { PGPASSWORD: password } });
}
const admin = (db, sql) => psql('postgres', secrets.admin, db, sql);

const connStr = `postgres://tfstate@/tofu_state?host=${sockDir}&sslmode=disable`;
function hcl(n) {
  return `terraform {
  backend "pg" {
    conn_str    = "${connStr}"
    schema_name = "tofu"
  }
}
variable "n" { default = "v1" }
variable "marker" {
  default   = "${marker}"
  sensitive = true
}
resource "terraform_data" "a" {
  triggers_replace = var.n
  input            = var.marker
}
resource "terraform_data" "b" {
  triggers_replace = terraform_data.a.id
  provisioner "local-exec" { command = "sleep \${var.sleep}" }
}
variable "sleep" { default = 0 }
`.replace('v1', n);
}
function encryption(key, migrate) {
  const fallback = migrate ? `
  fallback {
    method = method.unencrypted.u
  }` : '';
  return `${migrate ? 'method "unencrypted" "u" {}\n' : ''}key_provider "external" "k" {
  command = ["${process.execPath}", "${keyProvider}", "${key}"]
}
method "aes_gcm" "m" {
  keys = key_provider.external.k
}
state {
  method = method.aes_gcm.m${fallback}
}
plan {
  method = method.aes_gcm.m${fallback}
}
`;
}
function tofuEnv({ key = keyPath, migrate = false, noEncryption = false, password = secrets.state } = {}) {
  const env = { PGPASSWORD: password, TF_IN_AUTOMATION: '1', TF_DATA_DIR: path.join(work, '.tfdata') };
  if (!noEncryption) env.TF_ENCRYPTION = encryption(key, migrate);
  return env;
}
const tf = (args, options) => run(tofu, args, { cwd: work, env: tofuEnv(options) });
function tfBackground(args, options) {
  const child = spawn(tofu, args, { cwd: work, env: { PATH: process.env.PATH, HOME: root, ...tofuEnv(options) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  const done = new Promise((resolve) => child.on('close', (code, signal) => { transcript.push(strip(out)); resolve({ code, signal, out: strip(out) }); }));
  return { child, done };
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const advisoryLocks = () => admin('tofu_state', "select count(*) from pg_locks where locktype='advisory'").out.trim();

async function main() {
  mkdirSync(sockDir, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(path.join(root, 'pw'), secrets.admin, { mode: 0o600 });
  writeFileSync(keyPath, keyHex, { mode: 0o600 });
  writeFileSync(wrongKeyPath, wrongHex, { mode: 0o600 });
  const version = pg('postgres', ['--version']).out.trim();
  const tofuVersion = run(tofu, ['version']).out.split('\n')[0];

  // A-3 cluster: Unix socket only, SCRAM only.
  const init = pg('initdb', ['-D', dataDir, '-U', 'postgres', '--auth-local=scram-sha-256', '--auth-host=reject', `--pwfile=${path.join(root, 'pw')}`, '-E', 'UTF8', '--locale=C']);
  writeFileSync(path.join(dataDir, 'postgresql.conf'), `\nlisten_addresses = ''\nunix_socket_directories = '${sockDir}'\npassword_encryption = scram-sha-256\n`, { flag: 'a' });
  writeFileSync(path.join(dataDir, 'pg_hba.conf'), 'local all all scram-sha-256\n');
  const logFile = path.join(root, 'pg.log');
  const start = () => pg('pg_ctl', ['-D', dataDir, '-l', logFile, '-w', 'start']);
  const stop = (mode = 'fast') => pg('pg_ctl', ['-D', dataDir, '-m', mode, '-w', 'stop']);
  check('pg.cluster-start', init.code === 0 && start().code === 0, version);
  check('pg.no-tcp-listener', admin('postgres', 'show listen_addresses').out.trim() === '', 'listen_addresses is empty; only the Unix socket exists');
  check('pg.scram-only', admin('postgres', "select count(*) from pg_hba_file_rules where auth_method <> 'scram-sha-256'").out.trim() === '0', 'pg_hba_file_rules has only scram-sha-256');

  admin('postgres', `create role app login password '${secrets.app}'; create role tfstate login password '${secrets.state}';`);
  for (const [db, role] of [['codexia', 'app'], ['tofu_state', 'tfstate']]) {
    admin('postgres', `create database ${db} owner ${role}`);
    admin('postgres', `revoke connect on database ${db} from public`);
    admin('postgres', `grant connect on database ${db} to ${role}`);
  }
  admin('codexia', 'revoke all on schema public from public; create table manuscripts(id int); insert into manuscripts values (1)');
  admin('tofu_state', 'revoke all on schema public from public; create schema tofu authorization tfstate');
  check('pg.state-role-cannot-reach-app-db', /permission denied for database/.test(psql('tfstate', secrets.state, 'codexia', 'select 1').out), 'tfstate -> codexia refused');
  check('pg.app-role-cannot-reach-state-db', /permission denied for database/.test(psql('app', secrets.app, 'tofu_state', 'select 1').out), 'app -> tofu_state refused');
  check('pg.wrong-password-rejected', /password authentication failed/.test(psql('tfstate', 'wrong', 'tofu_state', 'select 1').out), 'bad SCRAM password refused');

  // A-3 backend: init, apply, no-op. Unencrypted baseline first.
  writeFileSync(path.join(work, 'main.tf'), hcl('v1'));
  const initRun = tf(['init', '-input=false'], { noEncryption: true });
  check('tofu.backend-init', initRun.code === 0 && /pg/.test(initRun.out), tofuVersion);
  const apply = tf(['apply', '-auto-approve', '-input=false'], { noEncryption: true });
  check('tofu.apply-first', apply.code === 0, 'apply succeeded against the pg backend');
  check('tofu.rerun-noop', tf(['plan', '-detailed-exitcode', '-input=false'], { noEncryption: true }).code === 0, 'plan -detailed-exitcode exits 0');
  check('tofu.state-in-dedicated-db', admin('tofu_state', 'select count(*) from tofu.states').out.trim() === '1', 'one state row in tofu_state.tofu.states');

  // A-4 encryption: migrate plaintext -> AES-GCM, key from an owner-only file via the external provider.
  const migrate = tf(['apply', '-auto-approve', '-input=false', '-var', 'n=enc1'], { migrate: true });
  check('enc.migrate-plain-to-encrypted', migrate.code === 0, 'fallback to unencrypted used only for the migration run');
  const stored = admin('tofu_state', 'select data from tofu.states').out;
  check('enc.state-at-rest-encrypted', stored.includes('"encrypted_data"') && !stored.includes(marker), 'state row holds encrypted_data and no plaintext marker');
  check('enc.noop-with-key', tf(['plan', '-detailed-exitcode', '-input=false', '-var', 'n=enc1']).code === 0, 'correct key: no changes');
  const wrong = tf(['plan', '-input=false', '-var', 'n=enc1'], { key: wrongKeyPath });
  check('enc.wrong-key-fails-closed', wrong.code !== 0 && /decryption failed/.test(wrong.out), 'wrong key: decryption failed, state untouched');
  const lost = tf(['plan', '-input=false', '-var', 'n=enc1'], { key: path.join(root, 'nokey') });
  check('enc.lost-key-fails-closed', lost.code !== 0 && /Unable to fetch encryption key data/.test(lost.out), 'missing key file: key provider error');
  chmodSync(wrongKeyPath, 0o644);
  const loose = tf(['plan', '-input=false', '-var', 'n=enc1'], { key: wrongKeyPath });
  check('enc.loose-key-permissions-rejected', loose.code !== 0 && /Unable to fetch encryption key data/.test(loose.out), 'group/other-readable key file refused by the provider');
  chmodSync(wrongKeyPath, 0o600);
  const plain = tf(['plan', '-input=false', '-var', 'n=enc1'], { noEncryption: true });
  check('enc.no-config-cannot-read-encrypted-state', plain.code !== 0 && /encrypted and can not be read/.test(plain.out), 'missing encryption config refuses encrypted state');
  const planFile = path.join(work, 'p.plan');
  const planRun = tf(['plan', '-input=false', '-var', 'n=enc2', `-out=${planFile}`]);
  if (planRun.code !== 0) throw new Error(`plan -out failed: ${planRun.out.slice(0, 600)}`);
  const planHead = readFileSync(planFile, 'utf8').slice(0, 400);
  check('enc.plan-file-encrypted', planHead.includes('key_provider.external.k') && !readFileSync(planFile, 'latin1').includes(marker), 'saved plan carries encryption meta and no plaintext marker');
  rmSync(planFile);

  // A-3 lock: concurrent apply is excluded; SIGKILL releases the session-scoped advisory lock.
  const first = tfBackground(['apply', '-auto-approve', '-input=false', '-var', 'n=lock1', '-var', 'sleep=10']);
  await sleep(5000);
  const duringLocks = advisoryLocks();
  const second = tf(['apply', '-auto-approve', '-input=false', '-var', 'n=lock2']);
  check('lock.advisory-held-during-apply', duringLocks === '1', `advisory locks during apply: ${duringLocks}`);
  check('lock.concurrent-apply-rejected', second.code !== 0 && /already locked/.test(second.out), 'second apply refused: Workspace is already locked');
  await first.done;
  const killed = tfBackground(['apply', '-auto-approve', '-input=false', '-var', 'n=kill1', '-var', 'sleep=10']);
  await sleep(5000);
  killed.child.kill('SIGKILL');
  await killed.done;
  await sleep(1000);
  check('lock.sigkill-releases-lock', advisoryLocks() === '0', 'no advisory lock after SIGKILL');
  check('lock.resume-after-sigkill', tf(['plan', '-input=false', '-var', 'n=kill1']).code === 0, 'plan works after abnormal termination');

  // A-3 restart: immediate PostgreSQL restart during apply.
  const restart = tfBackground(['apply', '-auto-approve', '-input=false', '-var', 'n=rs1', '-var', 'sleep=10']);
  await sleep(5000);
  pg('pg_ctl', ['-D', dataDir, '-l', logFile, '-m', 'immediate', '-w', 'restart']);
  const restarted = await restart.done;
  const after = tf(['plan', '-detailed-exitcode', '-input=false', '-var', 'n=rs1', '-var', 'sleep=10']);
  record('pg.restart-during-apply', restarted.code === 0 && after.code === 0 ? 'PARTIAL' : 'FAILED',
    `apply exit=${restarted.code}; post-restart plan exit=${after.code}. The session advisory lock is lost on restart, so exclusion is not guaranteed for the rest of that run`);

  // A-3/A-4 backend loss mid-apply: local errored.tfstate, encrypted, recoverable.
  rmSync(path.join(work, 'errored.tfstate'), { force: true });
  const loss = tfBackground(['apply', '-auto-approve', '-input=false', '-var', 'n=loss1', '-var', 'sleep=10']);
  await sleep(5000);
  stop('fast');
  const lossResult = await loss.done;
  const errored = path.join(work, 'errored.tfstate');
  check('loss.local-state-written', lossResult.code !== 0 && existsSync(errored), 'errored.tfstate left in the working directory');
  if (existsSync(errored)) {
    const erroredText = readFileSync(errored, 'utf8');
    check('loss.local-state-encrypted', erroredText.includes('encrypted_data') && !erroredText.includes(marker), 'local fallback state is encrypted');
    observations.push(`errored.tfstate mode ${(statSync(errored).mode & 0o777).toString(8)} in the working directory: Bootstrap must secure and remove it`);
  }
  start();
  const recoverDir = path.join(root, 'recover');
  mkdirSync(recoverDir);
  if (existsSync(errored)) {
    writeFileSync(path.join(recoverDir, 'terraform.tfstate'), readFileSync(errored));
    const pushDirect = tf(['state', 'push', errored]);
    const pull = run(tofu, ['state', 'pull'], { cwd: recoverDir, env: { TF_ENCRYPTION: encryption(keyPath, false), TF_DATA_DIR: path.join(recoverDir, '.d') } });
    const plainJson = path.join(recoverDir, 'plain.json');
    writeFileSync(plainJson, pull.out, { mode: 0o600 });
    const push = tf(['state', 'push', plainJson]);
    rmSync(plainJson, { force: true });
    check('loss.recover-via-pull-push', pull.code === 0 && push.code === 0, `state push of the encrypted file directly: exit ${pushDirect.code} (${/encrypted and can not be read/.test(pushDirect.out) ? 'refused' : 'accepted'}); decrypt with state pull in a local dir then push succeeds`);
  }

  // A-4/B state loss: DB missing fails closed; an empty recreated DB would duplicate, so import-before-apply is mandatory.
  admin('postgres', 'drop database tofu_state');
  const missing = tf(['plan', '-input=false', '-var', 'n=loss1']);
  check('state.db-missing-fails-closed', missing.code !== 0 && /does not exist/.test(missing.out), 'no automatic database creation');
  admin('postgres', 'create database tofu_state owner tfstate');
  admin('postgres', 'revoke connect on database tofu_state from public');
  admin('postgres', 'grant connect on database tofu_state to tfstate');
  admin('tofu_state', 'create schema tofu authorization tfstate');
  const empty = tf(['plan', '-input=false', '-var', 'n=loss1']);
  check('state.empty-db-plans-duplicate-creates', /Plan: [1-9]\d* to add/.test(empty.out), 'empty State DB plans to add existing resources: observation and import must precede apply');

  // Secret residue and key hygiene.
  const leaks = [];
  const scan = (dir) => { for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { scan(p); continue; }
    if (!entry.isFile()) continue;
    if (p === keyPath || p === wrongKeyPath || p === path.join(root, 'pw')) continue;
    const text = readFileSync(p, 'latin1');
    for (const [name, value] of [['key', keyHex], ['wrong-key', wrongHex], ...Object.entries(secrets), ['marker', marker]]) {
      if (text.includes(value) && !(path.basename(p) === 'main.tf' && name === 'marker')) leaks.push(`${name}:${path.relative(root, p)}`);
    }
  } };
  scan(root);
  const secretLeaks = leaks.filter((l) => !l.startsWith('marker:'));
  const markerLeaks = leaks.filter((l) => l.startsWith('marker:'));
  check('residue.no-key-or-password-in-files', secretLeaks.length === 0, secretLeaks.length ? secretLeaks.join(', ') : 'no encryption key, role password or admin password in the work, data-dir or log files');
  if (markerLeaks.length) observations.push(`the plaintext baseline phase of this probe left the sensitive marker in PostgreSQL files (${markerLeaks.join(', ')}): the real Bootstrap must enable encryption before the first State write so no plaintext State reaches WAL`);
  const output = transcript.join('\n');
  check('residue.no-key-or-password-in-cli-output', ![keyHex, wrongHex, ...Object.values(secrets)].some((s) => output.includes(s)), 'no key or password in any command output');
  if (output.includes(marker)) observations.push('a sensitive input echoed via terraform_data.output appeared in plan output: CLI redaction depends on provider sensitive flags, so Bootstrap must treat tofu output as secret-bearing');
  const environLeak = tf(['version']).out.includes(secrets.state);
  check('residue.password-not-in-tofu-config-cache', !readFileSync(path.join(work, '.tfdata', 'terraform.tfstate'), 'utf8').includes(secrets.state), `.tfdata backend cache holds only the password-less connection string (version output leak: ${environLeak})`);

  stop('fast');
  return { postgres: version, opentofu: tofuVersion };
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
  pg('pg_ctl', ['-D', dataDir, '-m', 'immediate', 'stop']);
  rmSync(root, { recursive: true, force: true });
}
process.exit(exit);
