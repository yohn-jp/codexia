// OpenTofu State backend, part of the PostgreSQL base operation (`base-runtime.mjs` is its only caller). The existing
// helper owns the credential files and the canonical SQL owns the database, role and schema; this module sequences them
// as the rootless service identity and verifies the database-role boundary over PostgreSQL's existing Unix socket.
import { chown, lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, step } from './common.mjs';

const postgresAsset = name => fileURLToPath(new URL(`../../../deploy/postgres/${name}`, import.meta.url));
const helper = postgresAsset('state-backend-files.py');
const identity =
  "SELECT (EXISTS (SELECT 1 FROM pg_roles WHERE rolname='codexia_state'))::text || '|' || (EXISTS (SELECT 1 FROM pg_database WHERE datname='tofu_state'))::text";

async function statOrNull(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function privateDirectory(directory, { uid, gid }) {
  if (!(await statOrNull(directory))) {
    await mkdir(directory, { mode: 0o700 });
    await chown(directory, uid, gid);
  }
  const info = await lstat(directory);
  check(
    info.isDirectory() && info.uid === uid && (info.mode & 0o777) === 0o700,
    `Protected State directory ${path.basename(directory)} has unsafe owner, type or mode`,
  );
}

async function present(file, uid) {
  const info = await statOrNull(file);
  if (!info) return false;
  check(
    info.isFile() && info.uid === uid && (info.mode & 0o777) === 0o600 && info.nlink === 1,
    'A State credential file has unsafe owner, type or mode',
  );
  return true;
}

/**
 * `userRun(executable, args, { env, input, allow })` runs a fixed command as the service identity; `env` only adds the
 * credential variables of that one command.
 */
export async function convergeStateBackend({ home, uid, gid, socket, adminPassword, appPassword }, { userRun }) {
  step('converge the OpenTofu State backend');
  const directory = path.join(home, '.config/codexia-opentofu');
  await privateDirectory(directory, { uid, gid });
  const psql = (user, database, args, options) =>
    userRun('/usr/bin/psql', ['-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-h', socket, '-U', user, '-d', database, ...args], options);
  const admin = { PGPASSWORD: adminPassword };

  const existing = (await psql('codexia_admin', 'postgres', ['-c', identity], { env: admin })).stdout;
  check(['false|false', 'true|true'].includes(existing), 'The OpenTofu State role and database have an incomplete identity');
  const complete =
    (await present(path.join(directory, 'state.pgpass'), uid)) && (await present(path.join(directory, 'state.passphrase'), uid));
  // A new passphrase beside an existing State database would silently lose the encrypted State.
  check(
    complete || existing === 'false|false',
    'State credentials are missing beside an existing State role or database; independent recovery is required',
  );

  const credentials = operation => userRun('/usr/bin/python3', ['-I', helper, operation, directory], {});
  if (complete) await credentials('verify');
  else {
    const ensured = await credentials('ensure');
    check(/^CREATED(?: state\.passphrase)?(?: state\.pgpass)?$/u.test(ensured.stdout), 'State credentials could not be safely prepared');
  }
  const password = (await credentials('password')).stdout;
  check(/^[a-f0-9]{64}$/u.test(password), 'The State role password file is malformed');

  const provisioned = await psql('codexia_admin', 'postgres', [], {
    input: await readFile(postgresAsset('provision-state-database.sql'), 'utf8'),
    env: { ...admin, PG_STATE_PASSWORD: password },
  });
  check(
    ['STATE_BACKEND_CHANGED', 'STATE_BACKEND_UNCHANGED'].includes(provisioned.stdout),
    'The State backend SQL did not return its canonical result',
  );

  const login = await psql(
    'codexia_state',
    'tofu_state',
    ['-c', "SELECT current_user || ':' || has_database_privilege(current_user, 'codexia', 'CONNECT')::text"],
    {
      env: { PGPASSFILE: path.join(directory, 'state.pgpass') },
    },
  );
  check(login.stdout === 'codexia_state:false', 'The State role cannot be verified or has product CONNECT access');
  const application = await psql('codexia', 'tofu_state', ['-c', 'SELECT 1'], {
    env: { PGPASSWORD: appPassword, LC_ALL: 'C' },
    allow: [0, 2],
  });
  check(
    application.code !== 0 && application.stderr.includes('permission denied for database'),
    'The product role was not specifically denied CONNECT to the State database',
  );
  return { changed: provisioned.stdout === 'STATE_BACKEND_CHANGED' };
}
