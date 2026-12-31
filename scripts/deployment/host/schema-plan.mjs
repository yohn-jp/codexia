// Candidate-only read-only planning from the live database directly to the current schema.
import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import {
  baseEnvironment,
  check,
  HostFailure,
  imagePattern,
  lockEnvironment,
  run,
  step,
  targetEnvironment,
  userEnvironment,
} from './common.mjs';

const ansibleAssets = new URL('../../../deploy/ansible/', import.meta.url);

export async function planSchema(
  { target, candidateImage, sourceAuth, lockHolderPid },
  { execute = run, user = userInfo(), assets = ansibleAssets } = {},
) {
  const identity = targetEnvironment(target);
  check(user.username === 'codexia', 'Schema planning requires the codexia service identity');
  check(
    imagePattern(identity.CODEXIA_IMAGE_REPOSITORY).test(candidateImage ?? ''),
    'Schema planning requires a reviewed immutable Full candidate',
  );
  step('Resolve the migration steps and print their digest');
  // The candidate's own helper plans what lifecycle.mjs later applies with it; planning installs nothing.
  const { stdout } = await execute(
    'bash',
    ['-s', '--', 'plan-maintenance', `${user.homedir}/.local/state/codexia-deploy/host.lock`, candidateImage],
    {
      input: await readFile(new URL('provision-auth-database.sh', assets)),
      env: {
        ...baseEnvironment(),
        ...userEnvironment({ home: user.homedir, uid: user.uid }),
        ...identity,
        CODEXIA_PLAN_AUTH_SETTINGS_SHA256: sourceAuth?.settingsSha256 ?? '',
        CODEXIA_PLAN_AUTH_CATALOG_SHA256: sourceAuth?.catalogSha256 ?? '',
        ...lockEnvironment(lockHolderPid, new URL('host-lock-held.py', assets).pathname),
      },
    },
  );
  try {
    return JSON.parse(stdout.split('\n').at(-1));
  } catch {
    throw new HostFailure('The schema planner returned no machine-readable plan');
  }
}
