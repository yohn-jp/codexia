// Provision the operational journal and independently authenticated logins as the service identity.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  baseEnvironment,
  check,
  inspectProtectedFile,
  installNewFile,
  readProtectedFile,
  run,
  statOf,
  userEnvironment,
} from './common.mjs';
import { createPodmanSecret } from './secrets.mjs';

const asset = name => {
  check(name === basename(name) && name.endsWith('.sql'), 'Unexpected backup SQL asset');
  return fileURLToPath(new URL(`../../../deploy/backup/${name}`, import.meta.url));
};
const socket = home => `${home}/.local/share/codexia-backup-postgres/socket`;
const passwordPattern = /^[0-9a-f]{64}$/iu;
const apiRole = 'codexia_backup_api_login';
const executorRole = 'codexia_backup_executor_login';
const apiSecret = 'codexia-backup-api-database-url';

async function sql({ home, user, password, execute, env }, name, { prefix = '', suffix = '', transaction = false } = {}) {
  check(passwordPattern.test(password), 'The backup database password is invalid');
  return (
    await execute(
      'psql',
      [
        '-XqAtw',
        '-v',
        'ON_ERROR_STOP=1',
        '-h',
        socket(home),
        '-U',
        user,
        '-d',
        'codexia',
        ...(transaction ? ['--single-transaction', '-f', '-'] : []),
      ],
      {
        env: { ...env, PGPASSWORD: password },
        input: prefix + (await readFile(asset(name), 'utf8')) + suffix,
      },
    )
  ).stdout;
}

export function backupAdmin({
  home,
  adminPassword,
  execute = run,
  env = { ...baseEnvironment(), ...userEnvironment({ home, uid: process.getuid() }) },
}) {
  return (name, options) => sql({ home, user: 'codexia_admin', password: adminPassword, execute, env }, name, options);
}

export async function verifyBackupSocket({ home, admin }) {
  check((await statOf(`${socket(home)}/.s.PGSQL.5432`))?.isSocket(), 'PostgreSQL requires the canonical host Unix socket');
  check(
    (await admin('database-socket-policy.sql')) ===
      '/var/run/postgresql,/run/codexia-backup-postgresql|/run/codexia-backup-pg_hba.conf|true',
    'The PostgreSQL host socket policy is not recognized',
  );
}

// The enclosing locked host operation verifies the socket policy before preparing sealing keys.
export async function prepareBackupDatabase({ home, configDirectory, runtimeDirectory, adminPassword }, { execute = run } = {}) {
  const uid = process.getuid();
  const env = { ...baseEnvironment(), ...userEnvironment({ home, uid }) };
  const admin = backupAdmin({ home, adminPassword, execute, env });
  const [state, ...roles] = (await admin('database-state.sql')).split('\n');
  check(['absent', 'journal'].includes(state), 'An unrecognized backup schema requires operator reconciliation');
  const apiMissing = !roles.includes(apiRole);
  const executorMissing = !roles.includes(executorRole);
  const databaseEnv = `${configDirectory}/database.env`;
  const { code } = await execute('podman', ['secret', 'exists', apiSecret], { env, allow: [0, 1] });
  const executorExists = await inspectProtectedFile(databaseEnv, uid, 0o600);
  check(state !== 'absent' || (code === 1 && !executorExists), 'A backup database credential remains without its journal');
  check(code === 0 || apiMissing, 'Existing API login requires its original secret');
  check(executorExists || executorMissing, 'Existing executor login requires its original secret');

  const apiPassword =
    code === 0
      ? /^postgresql:\/\/codexia_backup_api_login:([0-9a-f]{64})@codexia-db:5432\/codexia$/u.exec(
          (await execute('podman', ['secret', 'inspect', '--showsecret', '--format', '{{.SecretData}}', apiSecret], { env })).stdout,
        )?.[1]
      : randomBytes(32).toString('hex');
  const executorPrefix = 'CODEXIA_BACKUP_EXECUTOR_DATABASE_URL=postgresql://codexia_backup_executor_login:';
  const executorSuffix = `@localhost/codexia?host=${encodeURIComponent(socket(home))}`;
  let executorPassword;
  if (executorExists) {
    const bytes = (await readProtectedFile(databaseEnv, uid, 0o600)).toString('utf8');
    check(bytes.startsWith(executorPrefix) && bytes.endsWith(`${executorSuffix}\n`), 'The executor database credential is invalid');
    executorPassword = bytes.slice(executorPrefix.length, -(executorSuffix.length + 1));
  } else executorPassword = randomBytes(32).toString('hex');
  check(
    passwordPattern.test(apiPassword ?? '') && /^[0-9a-f]{64}$/u.test(executorPassword) && apiPassword !== executorPassword,
    'The saved backup database credentials are not isolated',
  );

  await execute(
    `${runtimeDirectory}/bin/node`,
    [
      '--input-type=module',
      '-e',
      "const { convergeBackupSchema } = await import(process.env.BACKUP_PERSISTENCE); await convergeBackupSchema({host:process.env.DB_SOCKET,user:'codexia_admin',database:'codexia',password:process.env.PGPASSWORD});",
    ],
    {
      env: {
        ...env,
        BACKUP_PERSISTENCE: `${runtimeDirectory}/app/node_modules/@codexia/persistence-postgres/dist/index.js`,
        DB_SOCKET: socket(home),
        PGPASSWORD: adminPassword,
      },
    },
  );
  if (code === 1) {
    await createPodmanSecret(apiSecret, `postgresql://${apiRole}:${apiPassword}@codexia-db:5432/codexia`, { execute, env });
  }
  if (!executorExists) {
    await installNewFile(databaseEnv, `${executorPrefix}${executorPassword}${executorSuffix}\n`, 0o600, uid, process.getgid());
  }
  // The validated hex passwords travel only in stdin and env, never command arguments or returned evidence.
  await admin('prepare-console-roles.sql', {
    prefix: `\\set api_missing ${apiMissing}\n\\set executor_missing ${executorMissing}\n\\set api_password ${apiPassword}\n\\set executor_password ${executorPassword}\n`,
    suffix: await readFile(asset('verify-console-roles.sql'), 'utf8'),
    transaction: true,
  });
  for (const [user, password] of [
    [apiRole, apiPassword],
    [executorRole, executorPassword],
  ]) {
    check(
      (await sql({ home, user, password, execute, env }, 'database-login.sql')) === user,
      'The dedicated backup database login did not authenticate',
    );
  }
  return { changed: state === 'absent' || code === 1 || !executorExists || apiMissing || executorMissing };
}
