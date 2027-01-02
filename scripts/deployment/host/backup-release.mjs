// Follow the already committed Backend release for the opted-in rootless backup executor.
// The adapter and CI call this exact target operation; actual activation stays in the existing systemd/backup helpers.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  baseEnvironment,
  check,
  HostFailure,
  imagePattern,
  installProtectedFile,
  privateDirectory,
  readProtectedFile,
  run,
  statOf,
  step,
  targetEnvironment,
  userEnvironment,
} from './common.mjs';

const asset = name => fileURLToPath(new URL(`../../../deploy/backup/${name}`, import.meta.url));
const stateDirectory = home => `${home}/.local/state/codexia-deploy`;
const backupRoot = home => `${home}/.local/share/codexia-backup`;
const digest = value => createHash('sha256').update(value).digest('hex');

export const backupEntrypoints = async () => JSON.parse(await readFile(asset('entrypoints.json'), 'utf8'));

/** First backend install and explicit Backup provisioning install exactly the same files. No enable/start here. */
export async function installBackupEntrypoints(home, definitions, execute, env) {
  const commands = `${home}/.local/bin`;
  const units = `${home}/.config/systemd/user`;
  await Promise.all([privateDirectory(commands, process.getuid()), privateDirectory(units, process.getuid())]);
  for (const [name, source] of Object.entries(definitions.commands))
    await installProtectedFile(`${commands}/${name}`, await readFile(asset(source)), 0o700);
  let changedUnit = false;
  for (const name of [...definitions.triggerUnits, ...definitions.oneshotUnits])
    if (await installProtectedFile(`${units}/${name}`, await readFile(asset(name)), 0o600)) changedUnit = true;
  if (changedUnit) await execute('systemctl', ['--user', 'daemon-reload'], { env });
}

/** A disabled executor is provisionable only if it never ran, not merely because an administrator stopped it. */
async function neverStarted(env, execute) {
  const { stdout: password } = await execute(
    'podman',
    ['secret', 'inspect', '--showsecret', '--format', '{{.SecretData}}', 'codexia-postgres-admin-password'],
    { env },
  );
  check(/^[a-f0-9]{64}$/iu.test(password), 'The PostgreSQL administrator credential is invalid');
  const { stdout: state } = await execute(
    'psql',
    [
      '-XqAtw',
      '-v',
      'ON_ERROR_STOP=1',
      '-h',
      `${env.HOME}/.local/share/codexia-backup-postgres/socket`,
      '-U',
      'codexia_admin',
      '-d',
      'codexia',
      '-f',
      asset('dormant-state.sql'),
    ],
    {
      env: { ...env, PGPASSWORD: password, PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=10000' },
    },
  );
  if (state === 't' || state === 'f') return state === 't';
  check(state === 'absent', 'The disabled backup executor database state is not recognized');
  const { code } = await execute('podman', ['secret', 'exists', 'codexia-backup-api-database-url'], { env, allow: [0, 1] });
  check(
    code === 1 && !(await statOf(`${env.HOME}/.config/codexia-backup/database.env`)),
    'A backup database credential remains without its journal',
  );
  return true;
}

export async function followBackupRelease(
  {
    target,
    profile = false,
    resumeEnabled = true,
    provision = false,
    inspectDormant = false,
    dormant = false,
    home = process.env.HOME,
  } = {},
  { execute = run } = {},
) {
  const identity = targetEnvironment(target);
  check(process.getuid() === process.geteuid(), 'Backup release follow requires the rootless deployment identity');
  check(typeof home === 'string' && home.startsWith('/'), 'The rootless deployment home is unavailable');
  check(
    typeof provision === 'boolean' &&
      typeof inspectDormant === 'boolean' &&
      typeof dormant === 'boolean' &&
      !(inspectDormant && provision) &&
      (!dormant || provision),
    'Backup runtime provisioning must be an explicit boolean',
  );
  const state = stateDirectory(home);
  const current = await statOf(`${backupRoot(home)}/current`);
  if (current) check(current.isSymbolicLink(), 'The selected backup runtime is not a canonical release symlink');
  const environment = { ...baseEnvironment(), ...userEnvironment({ home, uid: process.getuid() }) };
  const enablementOf = async unit => {
    const { stdout } = await execute('systemctl', ['--user', 'show', unit, '--property=UnitFileState', '--value'], { env: environment });
    check(['', 'enabled', 'disabled', 'masked'].includes(stdout), 'Unrecognized backup dispatch enablement');
    return stdout;
  };
  // An installed resident executor of an earlier release still carries the operator's choice until it is retired.
  const legacy = await enablementOf('codexia-backup-executor.service');
  const trigger = await enablementOf('codexia-backup-dispatch.path');
  const timer = await enablementOf('codexia-backup-dispatch.timer');
  const enablement = legacy || trigger;
  if ([legacy, trigger, timer].includes('masked'))
    return { selected: Boolean(current), provisioningPending: false, changed: false, fenced: true };
  check(legacy || trigger === timer, 'Backup trigger enablement differs; reconcile the operator fence before proceeding');
  const recordBytes = await readProtectedFile(`${state}/deployed-release.json`, process.getuid(), 0o600);
  let record;
  try {
    record = JSON.parse(recordBytes);
  } catch {
    throw new HostFailure('The committed release record is invalid');
  }
  check(
    record.format === 'codexia-push-deployment/v1' &&
      record.repository === target.repository &&
      record.repositoryId === target.repositoryId &&
      record.ownerId === target.ownerId &&
      typeof record.image === 'string' &&
      identity.CODEXIA_IMAGE_REPOSITORY &&
      imagePattern(identity.CODEXIA_IMAGE_REPOSITORY).test(record.image) &&
      record.identity?.format === 'codexia-backend-identity/v1' &&
      record.identity.profile === 'full' &&
      /^[a-f0-9]{40}$/u.test(record.identity.sourceSha ?? ''),
    'The committed release is not an admitted Full release for this deployment target',
  );
  if (inspectDormant || (!provision && (enablement !== 'enabled' || !current))) {
    if (enablement === 'enabled') check(current, 'An enabled backup executor has no selected release');
    const pending =
      record.recoveryOperationId == null && ['', 'disabled'].includes(enablement) && (await neverStarted(environment, execute));
    return { selected: Boolean(current), provisioningPending: pending, changed: false, fenced: false };
  }
  step('Verify the committed Backend release and selected backup executor');
  // The release switch below enables the dispatch units, so a provisioned host receives them first.
  if (current) await installBackupEntrypoints(home, await backupEntrypoints(), execute, environment);
  const result = await execute('bash', [asset('follow-release.sh')], {
    env: {
      ...environment,
      ...identity,
      BACKUP_IMAGE: record.image,
      BACKUP_RECORD_SHA: digest(recordBytes),
      BACKUP_RESUME_ENABLED: resumeEnabled ? 'true' : 'false',
      BACKUP_PROVISION: provision ? 'true' : 'false',
      BACKUP_DORMANT: dormant ? 'true' : 'false',
      BACKUP_DORMANT_SQL: asset('dormant-state.sql'),
      BACKUP_PROFILE: profile ? 'true' : 'false',
      BACKUP_EXTRACTOR: asset('backup-extract-runtime.sh'),
    },
  });
  const selectedRelease = await statOf(`${backupRoot(home)}/current`);
  check(!selectedRelease || selectedRelease.isSymbolicLink(), 'The selected backup runtime is not a canonical release symlink');
  const lines = result.stdout.split('\n');
  const fenced = lines.includes('BACKUP_EXECUTOR_FENCED');
  const changed = lines.some(line => line === 'BACKUP_RELEASE_SELECTED' || line === 'BACKUP_EXECUTOR_RESUMED');
  check(!changed || selectedRelease, 'The Backup helper reported a release selection without an installed runtime');
  if (provision && selectedRelease && !fenced) await installBackupEntrypoints(home, await backupEntrypoints(), execute, environment);
  return {
    selected: Boolean(selectedRelease),
    provisioningPending: false,
    changed: Boolean(selectedRelease && changed),
    fenced,
  };
}
