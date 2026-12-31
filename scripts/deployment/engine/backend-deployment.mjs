// One Backend deployment, the same for the local Bootstrap, the protected SSH handoff and the disposable fixture:
// the target program admits and applies the certified image, then the (still Ansible-owned) backup runtime follows.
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
  followBackup,
}) {
  const result = await runHostProgram({
    operation: 'deploy',
    request: { target, variables, lockHolderPid },
    connection,
    env,
    targetEnvironment,
    onProgress,
  });
  if (followsBackupRelease(variables, result)) await followBackup();
  return result;
}
