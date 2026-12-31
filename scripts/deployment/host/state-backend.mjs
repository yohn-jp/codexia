// OpenTofu State credentials stay owned by the existing helper; Node sequences its safe creation with the
// canonical SQL and verifies the database-role boundary over PostgreSQL's existing Unix socket.
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { databaseImage, verifyDatabaseContainer } from './db-container.mjs';
import {
  baseEnvironment,
  check,
  HostFailure,
  installProtectedFile,
  lockEnvironment,
  run,
  step,
  targetEnvironment,
  userEnvironment,
} from './common.mjs';

const root = new URL('../../../', import.meta.url);
const asset = name => new URL(name, root);
const helperSource = asset('deploy/ansible/state-backend-files.py');
const sqlSource = asset('deploy/ansible/provision-state-database.sql');
const lockVerifier = asset('deploy/ansible/host-lock-held.py');
const isServiceUser = user =>
  user.username === 'codexia' ||
  (process.env.CODEXIA_DISPOSABLE_HOST === 'base-integration' && user.username === 'codexia-phase-b-test');

async function privateDirectory(path, uid, modes) {
  await mkdir(path, { recursive: true, mode: modes[0] });
  const info = await lstat(path);
  check(info.isDirectory() && info.uid === uid && modes.includes(info.mode & 0o777), `Protected State directory ${basename(path)} has unsafe owner, type or mode`);
}

async function present(file, uid) {
  try {
    const info = await lstat(file);
    check(info.isFile() && info.uid === uid && (info.mode & 0o777) === 0o600 && info.nlink === 1, 'A State credential file has unsafe owner, type or mode');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function adminSecret(execute, env) {
  let records;
  try {
    records = JSON.parse((await execute('podman', ['secret', 'inspect', '--showsecret', 'codexia-postgres-admin-password'], { env })).stdout);
  } catch {
    throw new HostFailure('The PostgreSQL administrator secret is not verified');
  }
  const value = records?.[0]?.SecretData;
  check(records.length === 1 && records[0]?.Spec?.Name === 'codexia-postgres-admin-password' &&
    typeof value === 'string' && /^[A-Fa-f0-9]{64}\n?$/u.test(value), 'The PostgreSQL administrator secret is not verified');
  return value.trim();
}

async function query(execute, env, database, sql, options = {}) {
  return execute('psql', [
    '-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-h', `${env.HOME}/.local/share/codexia-backup-postgres/socket`,
    '-U', 'codexia_admin', '-d', database, '-c', sql,
  ], { env, timeout: 30_000, ...options });
}

export async function convergeStateBackend(
  { target, lockHolderPid = null },
  { execute = run, user = userInfo(), verifyDatabase = verifyDatabaseContainer } = {},
) {
  check(isServiceUser(user) && user.uid > 0, 'State backend requires the rootless codexia identity');
  const targetVars = targetEnvironment(target);
  const env = {
    ...baseEnvironment(), ...userEnvironment({ username: user.username, shell: user.shell, home: user.homedir, uid: user.uid }), ...targetVars,
    ...lockEnvironment(lockHolderPid, lockVerifier.pathname),
    CODEXIA_DB_IMAGE: databaseImage(await readFile(asset('deploy/quadlet/codexia-db.container'), 'utf8')),
  };
  const local = join(user.homedir, '.local');
  const bin = join(local, 'bin');
  const configHome = join(user.homedir, '.config');
  const config = join(configHome, 'codexia-opentofu');
  const helper = join(bin, 'codexia-state-credentials');
  const pgpass = join(config, 'state.pgpass');
  const passphrase = join(config, 'state.passphrase');
  await privateDirectory(local, user.uid, [0o700, 0o755]);
  await privateDirectory(bin, user.uid, [0o700]);
  await privateDirectory(configHome, user.uid, [0o700, 0o755]);
  await privateDirectory(config, user.uid, [0o700]);
  await installProtectedFile(helper, await readFile(helperSource), 0o700, user.uid);

  step('Verify canonical PostgreSQL and existing State credentials');
  try {
    verifyDatabase({ home: user.homedir, image: env.CODEXIA_DB_IMAGE, env });
  } catch {
    throw new HostFailure('The canonical PostgreSQL container or its secret identities are not verified');
  }
  const adminPassword = await adminSecret(execute, env);
  const adminEnv = { ...env, PGPASSWORD: adminPassword };
  const state = await query(execute, adminEnv, 'postgres',
    "SELECT (EXISTS (SELECT 1 FROM pg_roles WHERE rolname='codexia_state'))::text || '|' || (EXISTS (SELECT 1 FROM pg_database WHERE datname='tofu_state'))::text");
  check(['false|false', 'true|true'].includes(state.stdout), 'The OpenTofu State role and database have an incomplete identity');

  const hasPgpass = await present(pgpass, user.uid);
  const hasPassphrase = await present(passphrase, user.uid);
  if ((!hasPgpass || !hasPassphrase) && state.stdout !== 'false|false')
    throw new HostFailure('State credentials are missing beside an existing State role or database; independent recovery is required');

  const stateDir = config;
  if (hasPgpass && hasPassphrase) {
    await execute(helper, ['verify', stateDir], { env });
  } else {
    const ensured = await execute(helper, ['ensure', stateDir], { env, timeout: 30_000 });
    check(ensured.stdout === 'UNCHANGED' || /^CREATED(?: state\.passphrase)?(?: state\.pgpass)?$/u.test(ensured.stdout), 'State credential helper did not return a verified result');
  }
  const password = (await execute(helper, ['password', stateDir], { env })).stdout;
  check(/^[a-f0-9]{64}$/u.test(password), 'The State role credential is invalid');
  const sql = await readFile(sqlSource, 'utf8');
  const initialized = await execute('psql', [
    '-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-h', `${env.HOME}/.local/share/codexia-backup-postgres/socket`,
    '-U', 'codexia_admin', '-d', 'postgres',
  ], { env: { ...adminEnv, PG_STATE_PASSWORD: password }, input: sql, timeout: 30_000 });
  check(['STATE_BACKEND_CHANGED', 'STATE_BACKEND_UNCHANGED'].includes(initialized.stdout), 'OpenTofu State database convergence did not verify');

  const stateLogin = await execute('psql', [
    '-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-h', `${env.HOME}/.local/share/codexia-backup-postgres/socket`,
    '-U', 'codexia_state', '-d', 'tofu_state', '-c', "SELECT current_user || ':' || has_database_privilege(current_user, 'codexia', 'CONNECT')::text",
  ], { env: { ...env, PGPASSFILE: pgpass }, timeout: 30_000 });
  check(stateLogin.stdout === 'codexia_state:false', 'The State role login or product database isolation is invalid');

  const applicationLogin = await execute('psql', [
    '-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-h', `${env.HOME}/.local/share/codexia-backup-postgres/socket`,
    '-U', 'codexia', '-d', 'tofu_state', '-c', 'SELECT 1',
  ], { env: { ...env, PGPASSWORD: await applicationSecret(execute, env), LC_ALL: 'C' }, allow: [0, 2], timeout: 30_000 });
  check(applicationLogin.code !== 0 && applicationLogin.stderr.includes('permission denied for database'), 'The application role can access the OpenTofu State database');
  return { changed: initialized.stdout === 'STATE_BACKEND_CHANGED', verified: true };
}

async function applicationSecret(execute, env) {
  let records;
  try {
    records = JSON.parse((await execute('podman', ['secret', 'inspect', '--showsecret', 'codexia-postgres-app-password'], { env })).stdout);
  } catch {
    throw new HostFailure('The PostgreSQL application secret is not verified');
  }
  const value = records?.[0]?.SecretData;
  check(records.length === 1 && records[0]?.Spec?.Name === 'codexia-postgres-app-password' &&
    typeof value === 'string' && /^[A-Fa-f0-9]{64}\n?$/u.test(value), 'The PostgreSQL application secret is not verified');
  return value.trim();
}
