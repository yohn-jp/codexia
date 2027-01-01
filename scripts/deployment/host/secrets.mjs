// Podman owns protected secret storage; this host operation owns admission, identity and no-rotation convergence.
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { withHostLock } from '../engine/lock.mjs';
import {
  baseEnvironment,
  check,
  HostFailure,
  inspectProtectedFile,
  installNewFile,
  lockEnvironment,
  privateDirectory,
  readProtectedFile,
  run,
  sharedDirectory,
  statOf,
  step,
  targetEnvironment,
  userEnvironment,
} from './common.mjs';

const [adminName, appName] = ['codexia-postgres-admin-password', 'codexia-postgres-app-password'];
const [authUrl, authSecret, introspectionSecret] = [
  'codexia-auth-database-url',
  'codexia-auth-secret',
  'codexia-oauth-introspection-client-secret',
];
const base = [adminName, appName];
const auth = [authUrl, authSecret, introspectionSecret];
const managed = [...base, ...auth];
export const secretNames = Object.freeze({ base, auth });
const lockVerifier = new URL('../../../deploy/ansible/host-lock-held.py', import.meta.url);
const hash = value => createHash('sha256').update(value).digest('hex');
const identityHash = id => hash(JSON.stringify(id));
const printable = value => typeof value === 'string' && value.length > 0 && !/[^!-~]/u.test(value);
const hex = value => typeof value === 'string' && value.length === 64 && /^[a-f0-9]{64}$/iu.test(value);
const receiptFile = state => join(state, 'bootstrap-secret-ids.json');
const sameIdentities = (left, right) =>
  left && right && Object.keys(left).length === Object.keys(right).length && Object.keys(left).every(name => left[name] === right[name]);

// Podman rejects Node's socket stdin for secret creation. Only its child environment carries the value.
export function createPodmanSecret(name, value, { execute = run, env }) {
  return execute('podman', ['secret', 'create', '--env', name, 'CODEXIA_SECRET_VALUE'], {
    env: { ...env, CODEXIA_SECRET_VALUE: value },
    timeout: 30_000,
  });
}

/** The observer and admission use the same metadata-only projection; no secret value or raw ID is returned. */
export async function secretIdentities({ execute = run, env } = {}) {
  const { code, stdout } = await execute('podman', ['secret', 'ls', '--format', '{{.Name}} {{.ID}}'], { env, timeout: 30_000 });
  check(code === 0, 'Could not verify Podman secret metadata');
  const hashes = {};
  for (const row of stdout ? stdout.split('\n') : []) {
    const fields = row.trim().split(/\s+/u);
    check(fields.length === 2 && fields.every(Boolean), 'Unexpected Podman secret metadata');
    const [name, id] = fields;
    if (managed.includes(name)) {
      check(!Object.hasOwn(hashes, name), 'Duplicate Podman secret identity');
      hashes[name] = identityHash(id);
    }
  }
  return hashes;
}

async function inspectSecret(name, { execute, env }) {
  let records;
  try {
    records = JSON.parse((await execute('podman', ['secret', 'inspect', '--showsecret', name], { env, timeout: 30_000 })).stdout);
  } catch {
    throw new HostFailure('Could not verify the protected Podman secret');
  }
  const [record] = Array.isArray(records) ? records : [];
  check(
    records?.length === 1 &&
      record?.Spec?.Name === name &&
      typeof record.ID === 'string' &&
      record.ID.length > 0 &&
      typeof record.SecretData === 'string',
    'Unexpected Podman secret identity',
  );
  return { hash: identityHash(record.ID), value: record.SecretData };
}

async function observeSecrets(names, hashes, options) {
  const observed = {};
  for (const name of names.filter(name => Object.hasOwn(hashes, name))) {
    const record = await inspectSecret(name, options);
    check(record.hash === hashes[name], 'Podman secret identity changed during observation');
    observed[name] = record;
  }
  return observed;
}

function authPassword(url) {
  let parsed;
  let password;
  try {
    parsed = new URL(url);
    password = decodeURIComponent(parsed.password);
  } catch {
    throw new HostFailure('The Auth database credential is invalid');
  }
  check(
    printable(url) &&
      /^postgres(?:ql)?:\/\/codexia_auth_runtime:.+@codexia-db:5432\/codexia$/u.test(url) &&
      ['postgres:', 'postgresql:'].includes(parsed.protocol) &&
      parsed.username === 'codexia_auth_runtime' &&
      parsed.hostname === 'codexia-db' &&
      parsed.port === '5432' &&
      parsed.pathname === '/codexia' &&
      !parsed.search &&
      !parsed.hash &&
      password.length > 0 &&
      !/[\p{C}\p{Z}]/u.test(password.replaceAll(' ', '')),
    'The Auth database credential does not identify the dedicated runtime role',
  );
  return password;
}

function validateInputs(values, names, installing = false, explicit = true) {
  check(
    values &&
      typeof values === 'object' &&
      !Array.isArray(values) &&
      Object.keys(values).length === names.length &&
      names.every(name => typeof values[name] === 'string' && (!explicit || values[name].length <= 8192)),
    'Approved protected secret inputs are incomplete',
  );
  const database = base.filter(name => names.includes(name)).map(name => values[name].replace(/\n$/u, ''));
  check(
    database.every(value => hex(value)),
    'A base database credential is invalid',
  );
  const password = names.includes(authUrl) ? authPassword(values[authUrl]) : null;
  check(
    new Set([...database, ...(password === null ? [] : [password])]).size === database.length + Number(password !== null),
    'Database credentials must be independent',
  );
  if (password !== null) {
    check(printable(values[authSecret]) && values[authSecret].length >= 32, 'The Auth secret is invalid');
    check(
      printable(values[introspectionSecret]) && values[introspectionSecret].length >= (installing ? 32 : 16),
      'The OAuth client secret is invalid',
    );
  }
  return password;
}

export function validateAuthInputs(values, installing = false) {
  return validateInputs(values, auth, installing);
}

const isServiceUser = user =>
  user.username === 'codexia' || (process.env.CODEXIA_DISPOSABLE_HOST === 'base-integration' && user.username === 'codexia-phase-b-test');

async function withSecretLock({ user, env, execute, lockHolderPid }, transaction) {
  check(isServiceUser(user) && user.uid > 0, 'Secret operations require the rootless codexia identity');
  const home = user.homedir;
  const state = join(home, '.local/state/codexia-deploy');
  for (const directory of ['.local', '.local/state']) await sharedDirectory(join(home, directory), user);
  await privateDirectory(state, user.uid);
  const lockPath = join(state, 'host.lock');
  const checkLock = async () => {
    check((await inspectProtectedFile(lockPath, user.uid, 0o600)) && (await statOf(lockPath)).nlink === 1, 'Unsafe deployment host lock');
  };
  if (lockHolderPid !== null) {
    check(/^[1-9][0-9]*$/u.test(`${lockHolderPid}`), 'Invalid deployment host lock holder');
    await checkLock();
    await execute('python3', [lockVerifier.pathname, lockPath, `${lockHolderPid}`], { env });
    return transaction({ state, execute, env, lockHolderPid });
  }
  return withHostLock(state, async lock => {
    await checkLock();
    return transaction({
      state,
      execute: (file, args, options) => execute(file, args, { ...options, lock }),
      env,
      lockHolderPid: process.pid,
    });
  });
}

function serviceEnvironment(user, target) {
  return {
    ...baseEnvironment(),
    ...userEnvironment({ username: user.username, shell: user.shell, home: user.homedir, uid: user.uid }),
    ...targetEnvironment(target),
  };
}

async function exists(kind, name, { execute, env }) {
  return (await execute('podman', [kind, 'exists', name], { env, allow: [0, 1], timeout: 30_000 })).code === 0;
}

async function requireFresh(home, state, options) {
  for (const file of [
    ...[
      'owner-setup.intent',
      'owner-setup.installation',
      'owner-setup.promoted',
      'owner-setup.grant',
      'owner-setup.grant.pending',
      'deployed-release.json',
    ].map(name => join(state, name)),
    ...[
      '.config/codexia-auth/runtime.env',
      '.config/containers/systemd/codexia-api.container',
      '.config/containers/systemd/default.target.wants/codexia-api.service',
    ].map(name => join(home, name)),
  ])
    check(!(await statOf(file)), 'Data, runtime or installation state with missing credentials requires independent recovery');
  for (const [kind, name] of [
    ['volume', 'codexia-postgres'],
    ['volume', 'codexia-data'],
    ['container', 'codexia-db'],
    ['container', 'codexia-api'],
  ]) {
    check(
      !(await exists(kind, name, options)),
      'Data, runtime or installation state with missing credentials requires independent recovery',
    );
  }
}

async function admitExplicit(values, names, options, required = false) {
  const hashes = await secretIdentities(options);
  const observed = await observeSecrets(names, hashes, options);
  check(
    !required || Object.keys(observed).length === names.length,
    'Missing Auth secrets for an existing schema require independent recovery',
  );
  for (const [name, record] of Object.entries(observed))
    check(record.value === values[name], 'Existing secret differs from its protected input; implicit rotation is forbidden');
  return { observed, hashes };
}

export async function verifyExplicitAuthSecrets(values, { execute = run, env, required = false }) {
  await admitExplicit(values, auth, { execute, env }, required);
}

async function convergeExplicit({ target, values, names, lockHolderPid, execute, user }) {
  const password = validateInputs(values, names);
  return withSecretLock({ user, env: serviceEnvironment(user, target), execute, lockHolderPid }, async options => {
    const { observed, hashes } = await admitExplicit(values, names, options);
    const missing = names.filter(name => !Object.hasOwn(observed, name));
    if (names === base && missing.length) await requireFresh(user.homedir, options.state, options);
    if (password !== null) {
      for (const record of Object.values(await observeSecrets(base, hashes, options)))
        check(
          record.value.replace(/\n$/u, '') !== password,
          'The Auth database credential must be independent from the base database credentials',
        );
    }
    for (const name of missing) await createPodmanSecret(name, values[name], options);
    for (const name of names) {
      const actual = await inspectSecret(name, options);
      check(
        actual.value === values[name] && (!observed[name] || actual.hash === observed[name].hash),
        'Podman did not retain the approved credential',
      );
    }
    return missing.length > 0;
  });
}

export async function convergeBaseSecrets({ target, inputs, approved, lockHolderPid = null }, { execute = run, user = userInfo() } = {}) {
  check(approved === true, 'Base secret convergence requires explicit approval');
  step('Verify approved base Podman secret identities');
  const changed = await convergeExplicit({ target, values: inputs, names: base, lockHolderPid, execute, user });
  return { changed, verified: base.length };
}

export async function convergeAuthSecrets({ target, inputs, lockHolderPid = null }, { execute = run, user = userInfo() } = {}) {
  step('Verify approved Auth Podman secret identities');
  const changed = await convergeExplicit({ target, values: inputs, names: auth, lockHolderPid, execute, user });
  return { changed, verified: auth.length };
}

async function recordedIdentities(state, uid) {
  return JSON.parse((await readProtectedFile(receiptFile(state), uid, 0o600)).toString('utf8'));
}

export async function convergeManagedSecrets(
  { target, hostId, secretHashes, installing, lockHolderPid = null },
  { execute = run, user = userInfo() } = {},
) {
  check(typeof hostId === 'string' && hex(hostId), 'Invalid admitted bootstrap host identity');
  check(
    secretHashes &&
      typeof secretHashes === 'object' &&
      !Array.isArray(secretHashes) &&
      Object.entries(secretHashes).every(([name, id]) => managed.includes(name) && typeof id === 'string' && hex(id)),
    'The admitted Podman secret identities are invalid',
  );
  check(typeof installing === 'boolean', 'Fresh-install authorization is missing');
  step('Validate admitted Podman secret identities');
  return withSecretLock({ user, env: serviceEnvironment(user, target), execute, lockHolderPid }, async options => {
    const { state, execute, env } = options;
    for (const name of [
      'deploy-transaction.json',
      'deploy-transaction.json.tmp',
      'deployed-release.json.tmp',
      'rollback-api.container',
      'rollback-release.json',
      'cutover-transaction.json',
      'backup-transaction',
    ])
      check(!(await statOf(join(state, name))), 'An existing deployment or backup transaction requires recovery');
    check(
      !(await exists('container', 'codexia-tunnel', options)) && !(await exists('secret', 'codexia-tunnel-token', options)),
      'The legacy rootless Tunnel requires owner-approved retirement',
    );
    const machine = (await readFile('/etc/machine-id', 'utf8')).trim();
    check(/^[a-f0-9]{32}$/u.test(machine) && hash(machine) === hostId, 'Admitted host identity changed');
    check(
      (await execute('podman', ['info', '--format', '{{.Host.Security.Rootless}}'], { env, timeout: 30_000 })).stdout === 'true',
      'Managed credentials require rootless Podman',
    );
    const ids = await secretIdentities(options);
    check(sameIdentities(ids, secretHashes), 'Podman secret identities changed since admission');
    const recorded = await inspectProtectedFile(receiptFile(state), user.uid, 0o600);
    if (recorded)
      check(
        Object.keys(ids).length === managed.length && sameIdentities(await recordedIdentities(state, user.uid), ids),
        'Recorded Podman secret identities require independent recovery',
      );
    const observed = await observeSecrets(managed, ids, options);
    const missing = managed.filter(name => !Object.hasOwn(observed, name));
    if (missing.length) {
      check(installing, 'Missing credentials require fresh installation approval');
      await requireFresh(user.homedir, state, options);
    }
    const values = Object.fromEntries(
      managed.map(name => {
        if (observed[name]) return [name, observed[name].value];
        const value = randomBytes(32).toString('hex');
        return [name, name === authUrl ? `postgresql://codexia_auth_runtime:${value}@codexia-db:5432/codexia` : value];
      }),
    );
    validateInputs(values, managed, installing, false);
    for (const name of missing) {
      await createPodmanSecret(name, values[name], options);
      const actual = await inspectSecret(name, options);
      check(actual.value === values[name], 'Podman did not retain the generated credential');
      ids[name] = actual.hash;
    }
    if (!recorded) await installNewFile(receiptFile(state), JSON.stringify(ids), 0o600, user.uid, user.gid);
    return { changed: !recorded, stateDirectory: state };
  });
}

/** The DB helper must consume the admitted managed password under the same lock that verified its identity. */
export async function withManagedAuthPassword({ user, env, execute, lockHolderPid }, transaction) {
  return withSecretLock({ user, env, execute, lockHolderPid }, async options => {
    const secret = await inspectSecret(authUrl, options);
    const ids = await recordedIdentities(options.state, user.uid);
    check(ids[authUrl] === secret.hash, 'Auth database credential changed after bootstrap');
    return transaction({
      execute: options.execute,
      env: { ...env, ...lockEnvironment(options.lockHolderPid, lockVerifier.pathname) },
      input: `${Buffer.from(authPassword(secret.value)).toString('base64')}\n`,
    });
  });
}
