// One Backend deployment, the same for the local Bootstrap, the protected SSH handoff and the disposable fixture.
import { runHostProgram } from './host-program.mjs';

/** When the committed release still has to reach the managed backup executor. */
export const followsBackupRelease = (variables, result) =>
  result.outcome !== 'HELD_FOR_FRONTEND' &&
  variables.codexia_expected_recovery_activation === undefined &&
  (variables.codexia_initial_install_approved === true || (result.apiPresent && result.backupRuntimeSelected));

export async function deployBackendRelease({
  target,
  variables,
  lockHolderPid = null,
  connection,
  env,
  targetEnvironment,
  onProgress = null,
  provisionAbsentBackupRuntime = null,
}) {
  const result = await runHostProgram({
    operation: 'deploy',
    request: { target, variables, lockHolderPid },
    connection,
    env,
    targetEnvironment,
    onProgress,
  });
  if (followsBackupRelease(variables, result)) {
    const followed = await runHostProgram({
      operation: 'backup-release',
      request: { target, profile: variables.codexia_lifecycle_profile_backup === true || variables.codexia_lifecycle_fixture === true },
      connection,
      env,
      targetEnvironment,
      onProgress,
    });
    // A fresh install has no selected executor yet; that is an initial provisioning responsibility, not release-follow.
    if (!followed.selected && !followed.fenced && variables.codexia_initial_install_approved === true) await provisionAbsentBackupRuntime?.();
  }
  return result;
}
