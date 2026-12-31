// Secret convergence on the rootless service identity. Podman remains the secret store; this module only admits,
// verifies and creates the fixed Codexia secret names. Secret values never enter argv or progress/error output.
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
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

const inspect = async (execute, name, env) => {
  const { stdout } = await execute('podman', ['secret', 'inspect', '--showsecret', name], { env });
  let records;
  try {
    records = JSON.parse(stdout);
  } catch {
    throw new HostFailure('A protected Podman secret could not be decoded');
  }
  check(
    records.length === 1 && records[0]?.Spec?.Name === name && typeof records[0]?.SecretData === 'string',
    'A protected Podman secret has an unexpected identity',
  );
  return records[0].SecretData;
};

/**
 * `podman secret create NAME -` rejects Node's child stdin (a socket, not a FIFO) with exit 125, so the value travels in
 * the child's own environment. It never enters argv, progress or error output.
 */
export const createSecret = (execute, name, value, env) =>
  execute('podman', ['secret', 'create', '--env', name, 'CODEXIA_SECRET_VALUE'], { env: { ...env, CODEXIA_SECRET_VALUE: value } });

const podmanExists = async (execute, kind, name, env) =>
  (await execute('podman', [kind, 'exists', name], { env, allow: [0, 1] })).code === 0;

async function ensurePrivateDirectory(path, uid, mode) {
  await mkdir(path, { recursive: true, mode });
  const info = await lstat(path);
  const allowedModes = mode === 0o755 ? [0o700, 0o755] : [mode];
  check(info.isDirectory() && info.uid === uid && allowedModes.includes(info.mode & 0o777), 'The protected credential directory is unsafe');
}

function validateBaseValues(values) {
  check(values && baseNames.every(name => typeof values[name] === 'string'), 'Approved protected secret inputs are incomplete');
  for (const name of baseNames) {
    const value = values[name];
    check(value.length <= 8192 && /^[!-~]+\n?$/u.test(value), 'A protected secret input is invalid');
  }
  for (const name of baseNames) check(/^[A-Fa-f0-9]{64}\n?$/u.test(values[name]), 'A database credential is invalid');
  check(
    values[baseNames[0]].trim() !== values[baseNames[1]].trim(),
    'PostgreSQL administrator and application credentials must be distinct',
  );
}

async function runtimeExists(execute, env) {
  // Podman commands share the rootless libpod database lock. Keep each CLI process sequential.
  for (const [kind, names] of [
    ['volume', ['codexia-postgres', 'codexia-data']],
    ['container', ['codexia-db', 'codexia-api']],
  ]) {
    for (const name of names) if (await podmanExists(execute, kind, name, env)) return true;
  }
  return false;
}

async function convergePodmanSecrets({ values, env, execute, allowFresh }) {
  const names = baseNames;
  validateBaseValues(values);
  // Secret existence checks must not race each other against Podman's rootless storage lock.
  const existing = new Set();
  for (const name of names) {
    step(`Check ${name} identity`);
    if (await podmanExists(execute, 'secret', name, env)) existing.add(name);
  }
  const missing = names.filter(name => !existing.has(name));
  if (missing.length && (await runtimeExists(execute, env)))
    throw new HostFailure('Existing application data or runtime with a missing secret requires independent recovery');
  if (missing.length && !allowFresh) throw new HostFailure('Missing credentials require explicit fresh installation approval');
  // Compare every existing value before creating any missing value. A partially matching set is never rotated.
  for (const name of names) {
    if (existing.has(name)) {
      const current = await inspect(execute, name, env);
      check(current === values[name], 'An existing Podman secret differs from its protected input; implicit rotation is forbidden');
    }
  }
  for (const name of missing) {
    step(`Create ${name} from the approved input`);
    await createSecret(execute, name, values[name], env);
  }
  for (const name of names)
    check((await inspect(execute, name, env)) === values[name], 'A created Podman secret failed identity verification');
  return missing.length > 0;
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
  const env = {
    ...service(user),
    ...targetEnvironment(target),
    ...lockEnvironment(lockHolderPid, lockVerifier.pathname),
  };
  const localDirectory = join(user.homedir, '.local');
  const helperDirectory = join(localDirectory, 'bin');
  const helper = join(helperDirectory, 'codexia-bootstrap-secrets');
  const stateDirectory = join(user.homedir, '.local/state/codexia-deploy');
  step('Validate admitted Podman secret identities');
  // The reviewed helper is copied atomically by the same service account; no bootstrap secret is placed in a file.
  await ensurePrivateDirectory(localDirectory, user.uid, 0o755);
  await ensurePrivateDirectory(helperDirectory, user.uid, 0o700);
  await ensurePrivateDirectory(join(localDirectory, 'state'), user.uid, 0o700);
  await ensurePrivateDirectory(stateDirectory, user.uid, 0o700);
  await installProtectedFile(helper, await readFile(helperSource), 0o700, user.uid);
  const payload = JSON.stringify({ host: hostId, hashes: secretHashes });
  const result = await execute(helper, [payload, installing ? 'install' : 'adopt'], { env });
  check(['INITIALIZED', 'VERIFIED'].includes(result.stdout), 'Managed bootstrap secret convergence did not return a verified result');
  return { changed: result.stdout === 'INITIALIZED', stateDirectory };
}

/** Explicit operator supplied base credentials. Input values are read and admitted by the controller, then sent over stdin. */
export async function convergeBaseSecrets({ target, inputs, approved, lockHolderPid = null }, { execute = run, user = userInfo() } = {}) {
  check(approved === true, 'Base secret convergence requires explicit approval');
  const env = { ...service(user), ...targetEnvironment(target), ...lockEnvironment(lockHolderPid, lockVerifier.pathname) };
  step('Verify existing base Podman secrets');
  const changed = await convergePodmanSecrets({ values: inputs, env, execute, allowFresh: true });
  return { changed, verified: baseNames.length };
}

export const secretNames = Object.freeze({ base: baseNames, auth: authNames });
