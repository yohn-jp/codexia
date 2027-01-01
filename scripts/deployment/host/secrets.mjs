// Secret convergence on the rootless service identity. Podman remains the secret store; the existing credential helper
// owns creation and inspection while Node admits inputs and sequences work.
import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import {
  baseEnvironment,
  check,
  installProtectedFile,
  lockEnvironment,
  privateDirectory,
  run,
  sharedDirectory,
  step,
  targetEnvironment,
  userEnvironment,
} from './common.mjs';

// Podman rejects Node's socket stdin for secret creation. Only its child environment carries the value.
export function createPodmanSecret(name, value, { execute = run, env }) {
  return execute('podman', ['secret', 'create', '--env', name, 'CODEXIA_SECRET_VALUE'], {
    env: { ...env, CODEXIA_SECRET_VALUE: value },
  });
}

const baseNames = ['codexia-postgres-admin-password', 'codexia-postgres-app-password'];
const authNames = ['codexia-auth-database-url', 'codexia-auth-secret', 'codexia-oauth-introspection-client-secret'];
const helperSource = new URL('../../../deploy/ansible/managed-bootstrap-secrets.py', import.meta.url);
const lockVerifier = new URL('../../../deploy/ansible/host-lock-held.py', import.meta.url);

const isServiceUser = user =>
  user.username === 'codexia' || (process.env.CODEXIA_DISPOSABLE_HOST === 'base-integration' && user.username === 'codexia-phase-b-test');
const service = user => {
  check(isServiceUser(user) && user.uid > 0, 'Secret operations require the rootless codexia identity');
  return {
    ...baseEnvironment(),
    ...userEnvironment({ username: user.username, shell: user.shell, home: user.homedir, uid: user.uid }),
  };
};

function validateBaseValues(values) {
  check(
    values &&
      typeof values === 'object' &&
      !Array.isArray(values) &&
      Object.keys(values).length === baseNames.length &&
      baseNames.every(name => typeof values[name] === 'string'),
    'Approved protected secret inputs are incomplete',
  );
  for (const name of baseNames) check(/^[A-Fa-f0-9]{64}\n?$/u.test(values[name]), 'A database credential is invalid');
  check(
    values[baseNames[0]].trim() !== values[baseNames[1]].trim(),
    'PostgreSQL administrator and application credentials must be distinct',
  );
}

async function prepareSecretHelper(user, target, lockHolderPid) {
  const env = { ...service(user), ...targetEnvironment(target), ...lockEnvironment(lockHolderPid, lockVerifier.pathname) };
  const localDirectory = join(user.homedir, '.local');
  const helperDirectory = join(localDirectory, 'bin');
  const helper = join(helperDirectory, 'codexia-bootstrap-secrets');
  const stateDirectory = join(user.homedir, '.local/state/codexia-deploy');
  for (const shared of [localDirectory, helperDirectory, join(localDirectory, 'state')]) await sharedDirectory(shared, user);
  await privateDirectory(stateDirectory, user.uid);
  await installProtectedFile(helper, await readFile(helperSource), 0o700, user.uid);
  return { helper, env, stateDirectory };
}

async function importExplicitSecrets({ target, values, kind, lockHolderPid, execute, user }) {
  const { helper, env } = await prepareSecretHelper(user, target, lockHolderPid);
  step(`Verify approved ${kind} Podman secret identities`);
  const result = await execute(helper, [`import-${kind}`], { env, input: JSON.stringify({ approved: true, values }) });
  const prefix = kind.toUpperCase();
  check(
    [`${prefix}_SECRETS_INITIALIZED`, `${prefix}_SECRETS_VERIFIED`].includes(result.stdout),
    `The existing ${kind} credential helper did not verify the approved secret identities`,
  );
  return result.stdout === `${prefix}_SECRETS_INITIALIZED`;
}

/** Managed first-install identities are generated/verified by the existing Python credential helper. */
export async function convergeManagedSecrets(
  { target, hostId, secretHashes, installing, lockHolderPid = null },
  { execute = run, user = userInfo() } = {},
) {
  check(typeof hostId === 'string' && /^[a-f0-9]{64}$/u.test(hostId), 'The admitted bootstrap host identity is invalid');
  check(
    secretHashes && typeof secretHashes === 'object' && !Array.isArray(secretHashes),
    'The admitted Podman secret identities are invalid',
  );
  check(
    Object.entries(secretHashes).every(
      ([name, hash]) => [...baseNames, ...authNames].includes(name) && typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash),
    ),
    'The admitted Podman secret identities are invalid',
  );
  check(typeof installing === 'boolean', 'Fresh-install authorization is missing');
  step('Validate admitted Podman secret identities');
  const { helper, env, stateDirectory } = await prepareSecretHelper(user, target, lockHolderPid);
  const payload = JSON.stringify({ host: hostId, hashes: secretHashes });
  const result = await execute(helper, [payload, installing ? 'install' : 'adopt'], { env });
  check(['INITIALIZED', 'VERIFIED'].includes(result.stdout), 'Managed bootstrap secret convergence did not return a verified result');
  return { changed: result.stdout === 'INITIALIZED', stateDirectory };
}

/** Explicit operator supplied base credentials. Input values are read and admitted by the controller, then sent over stdin. */
export async function convergeBaseSecrets({ target, inputs, approved, lockHolderPid = null }, { execute = run, user = userInfo() } = {}) {
  check(approved === true, 'Base secret convergence requires explicit approval');
  validateBaseValues(inputs);
  const changed = await importExplicitSecrets({ target, values: inputs, kind: 'base', lockHolderPid, execute, user });
  return { changed, verified: baseNames.length };
}

export async function convergeAuthSecrets({ target, inputs, lockHolderPid = null }, { execute = run, user = userInfo() } = {}) {
  check(
    inputs &&
      typeof inputs === 'object' &&
      !Array.isArray(inputs) &&
      Object.keys(inputs).length === authNames.length &&
      authNames.every(name => typeof inputs[name] === 'string'),
    'Approved Auth secret inputs are incomplete',
  );
  const changed = await importExplicitSecrets({ target, values: inputs, kind: 'auth', lockHolderPid, execute, user });
  return { changed, verified: authNames.length };
}

export const secretNames = Object.freeze({ base: baseNames, auth: authNames });
