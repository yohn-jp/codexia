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
    // An absent or incomplete runtime is finished by the existing provisioning transaction, not by release-follow.
    if (followed.provisioningPending && !followed.fenced) {
      await runHostProgram({
        operation: 'backup-runtime',
        request: {
          target,
          provision: true,
          dormant: true,
          profile: variables.codexia_lifecycle_fixture === true || variables.codexia_lifecycle_profile_backup === true,
        },
        connection,
        env,
        targetEnvironment,
        onProgress,
      });
    }
  }
  return result;
}
