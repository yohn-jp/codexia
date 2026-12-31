// Follow the already committed Backend release for the opted-in rootless backup executor.
// The adapter and CI call this exact target operation; actual activation stays in the existing systemd/backup helpers.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { baseEnvironment, check, HostFailure, run, statOf, step, targetEnvironment, userEnvironment } from './common.mjs';

const asset = name => fileURLToPath(new URL(`../../../deploy/backup/${name}`, import.meta.url));
const stateDirectory = home => `${home}/.local/state/codexia-deploy`;
const backupRoot = home => `${home}/.local/share/codexia-backup`;
const digest = value => createHash('sha256').update(value).digest('hex');

export async function followBackupRelease(
  { target, profile = false, resumeEnabled = true, home = process.env.HOME } = {},
  { execute = run } = {},
) {
  const identity = targetEnvironment(target);
  check(process.getuid() === process.geteuid(), 'Backup release follow requires the rootless deployment identity');
  check(typeof home === 'string' && home.startsWith('/'), 'The rootless deployment home is unavailable');
  const state = stateDirectory(home);
  const current = await statOf(`${backupRoot(home)}/current`);
  // A selected release alone does not prove the runtime was built: the caller owns initial provisioning.
  if (!current) return { provisioningPending: true, changed: false };
  check(current.isSymbolicLink(), 'The selected backup runtime is not a canonical release symlink');

  const recordPath = `${state}/deployed-release.json`;
  const recordStat = await statOf(recordPath);
  check(
    recordStat?.isFile() && !recordStat.isSymbolicLink() && (recordStat.mode & 0o777) === 0o600 && recordStat.uid === process.getuid(),
    'The committed release record is missing or unsafe',
  );
  const recordBytes = await readFile(recordPath);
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
      record.image.startsWith(`${identity.CODEXIA_IMAGE_REPOSITORY}@sha256:`) &&
      record.identity?.format === 'codexia-backend-identity/v1' &&
      record.identity.profile === 'full' &&
      /^[a-f0-9]{40}$/u.test(record.identity.sourceSha ?? ''),
    'The committed release is not an admitted Full release for this deployment target',
  );
  const environment = { ...baseEnvironment(), ...userEnvironment({ home, uid: process.getuid() }) };
  // No unit yet is an interrupted construction. A disabled unit is one too until it has reported a heartbeat; the
  // provisioning playbook makes that distinction and leaves an executor that has run as the operator left it.
  const { stdout: enablement } = await execute(
    'systemctl',
    ['--user', 'show', 'codexia-backup-executor.service', '--property=UnitFileState', '--value'],
    { env: environment },
  );
  check(['', 'enabled', 'disabled', 'masked'].includes(enablement), 'Unrecognized backup executor enablement');
  if (enablement === '' || (resumeEnabled && enablement === 'disabled')) return { provisioningPending: true, changed: false };
  step('Verify the committed Backend release and selected backup executor');
  const result = await execute('bash', [asset('follow-release.sh')], {
    env: {
      ...environment,
      ...identity,
      BACKUP_IMAGE: record.image,
      BACKUP_RECORD_SHA: digest(recordBytes),
      BACKUP_RESUME_ENABLED: resumeEnabled ? 'true' : 'false',
      BACKUP_PROFILE: profile ? 'true' : 'false',
      BACKUP_EXTRACTOR: asset('backup-extract-runtime.sh'),
    },
  });
  return {
    provisioningPending: false,
    changed: result.stdout.split('\n').some(line => line === 'BACKUP_RELEASE_SELECTED' || line === 'BACKUP_EXECUTOR_RESUMED'),
  };
}
