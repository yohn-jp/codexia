// Better Auth runtime preparation. The existing credential helper and packaged Full image own database identity and
// schema work; Node owns input admission, exact Podman secret identity, protected config placement and sequencing.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { baseEnvironment, check, HostFailure, lockEnvironment, run, step, targetEnvironment, userEnvironment } from './common.mjs';
import { databaseImage, verifyDatabaseContainer } from './db-container.mjs';
import { convergeAuthSecrets, secretNames } from './secrets.mjs';

const root = new URL('../../../', import.meta.url);
const asset = name => new URL(name, root);
const lockVerifier = asset('deploy/ansible/host-lock-held.py');
const authHelperSource = asset('deploy/ansible/provision-auth-database.sh');
const cleanTargetSource = asset('deploy/ansible/require-clean-api-target.mjs');
const recoverSource = asset('deploy/ansible/recover-passkey-owner.sh');
const string = (value, pattern) => typeof value === 'string' && pattern.test(value);
const secretNamesList = secretNames.auth;
const isServiceUser = user =>
  user.username === 'codexia' || (process.env.CODEXIA_DISPOSABLE_HOST === 'base-integration' && user.username === 'codexia-phase-b-test');

async function privateDirectory(path, uid, mode = 0o700) {
  await mkdir(path, { recursive: true, mode: Array.isArray(mode) ? mode[0] : mode });
  const info = await lstat(path);
  const allowedModes = Array.isArray(mode) ? mode : [mode];
  check(
    info.isDirectory() && info.uid === uid && allowedModes.includes(info.mode & 0o777),
    'A protected Auth directory has unsafe owner, type or mode',
  );
}

// The shared Google OAuth client for Drive sync is optional. Without it the Owner enters their own client.
const driveSecretName = 'codexia-drive-sync-google-client-secret';

function driveSyncClient(variables) {
  const id = variables.codexia_drive_sync_google_client_id;
  const secret = variables.codexia_drive_sync_google_client_secret;
  if (id === undefined && secret === undefined) return null;
  check(
    string(id, /^[!-~]{8,512}$/u) && string(secret, /^[!-~]{8,512}$/u),
    'Configure a registered Google TV and limited-input OAuth client ID and secret together',
  );
  return { id, secret };
}

async function installDriveSyncClient({ id, secret }, { execute, env, home, uid }) {
  const exists = (await execute('podman', ['secret', 'exists', driveSecretName], { env, allow: [0, 1] })).code === 0;
  if (exists) {
    const current = await execute('podman', ['secret', 'inspect', '--showsecret', '--format', '{{.SecretData}}', driveSecretName], { env });
    check(current.stdout === secret, 'The installed Drive sync client secret differs; rotate it under protected maintenance');
  } else {
    // `podman secret create NAME -` rejects Node's socket stdin, so the value travels in this child's environment only.
    await execute('podman', ['secret', 'create', '--env', driveSecretName, 'CODEXIA_SECRET_VALUE'], {
      env: { ...env, CODEXIA_SECRET_VALUE: secret },
    });
  }
  // Staged for the next API start; this operation never starts or restarts the API.
  const dropIn = join(home, '.config/containers/systemd/codexia-api.container.d');
  await privateDirectory(dropIn, uid);
  const content = `[Container]\nEnvironment=CODEXIA_DRIVE_SYNC_GOOGLE_CLIENT_ID=${id}\nSecret=${driveSecretName},type=env,target=CODEXIA_DRIVE_SYNC_GOOGLE_CLIENT_SECRET\n`;
  await installOwned(join(dropIn, '20-drive-sync-client.conf'), content, uid, 0o600);
}

async function readOwned(file, uid, mode) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ELOOP') throw new HostFailure('A protected Auth file is a symlink');
    throw new HostFailure('A protected Auth file cannot be opened');
  }
  try {
    const info = await handle.stat();
    check(info.isFile() && info.uid === uid && (info.mode & 0o777) === mode, 'A protected Auth file has unsafe owner, type or mode');
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function inspectOwned(file, uid, mode) {
  try {
    const info = await lstat(file);
    check(info.isFile() && info.uid === uid && (info.mode & 0o777) === mode, 'An existing Auth file has unsafe owner, type or mode');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function installOwned(file, content, uid, mode) {
  const exists = await inspectOwned(file, uid, mode);
  if (exists && (await readOwned(file, uid, mode)) === content) return false;
  const temporary = `${file}.${randomUUID()}`;
  let handle;
  try {
    handle = await open(temporary, 'wx', mode);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, file);
    const directory = await open(join(file, '..'), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    if (handle) await handle.close();
    await rm(temporary, { force: true });
  }
  return true;
}

function authSettings(variables, ownerSetup) {
  const origin = variables.codexia_public_origin;
  const introspectionId = variables.codexia_oauth_introspection_client_id;
  const clientIds = variables.codexia_oauth_owner_client_ids;
  check(string(origin, /^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?$/u), 'The public Auth origin is invalid');
  check(string(introspectionId, /^[a-zA-Z0-9._:/|+-]+$/u), 'The OAuth introspection client identity is invalid');
  check(string(clientIds, /^[a-zA-Z0-9._:/|+-]+(?:,[a-zA-Z0-9._:/|+-]+)*$/u), 'The OAuth owner client identities are invalid');
  check(
    variables.codexia_oidc_issuer === undefined &&
      variables.codexia_oidc_client_id === undefined &&
      variables.codexia_oidc_client_secret_file === undefined,
    'Retired operator-configured OIDC inputs are not accepted',
  );
  const settings = [`CODEXIA_PUBLIC_ORIGIN=${origin}`];
  if (variables.codexia_oidc_allowed_origins !== undefined) {
    const origins = variables.codexia_oidc_allowed_origins;
    check(
      Array.isArray(origins) && origins.every(value => string(value, /^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?$/u)),
      'An allowed OIDC origin is invalid',
    );
    check(new Set(origins).size === origins.length, 'Allowed OIDC origins must be unique');
    settings.push(`CODEXIA_OIDC_ALLOWED_ORIGINS=${origins.join(',')}`);
  }
  settings.push(`CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID=${introspectionId}`);
  if (!ownerSetup) {
    const subject = variables.codexia_oauth_owner_subject;
    check(string(subject, /^[a-zA-Z0-9._@:/|+-]+$/u), 'The registered Auth owner identity is invalid');
    settings.push(`CODEXIA_OAUTH_OWNER_SUBJECT=${subject}`);
  }
  const clients = clientIds.split(',');
  check(new Set(clients).size === clients.length && !clients.includes(introspectionId), 'OAuth client identities are not independent');
  settings.push(`CODEXIA_OAUTH_OWNER_CLIENT_IDS=${clientIds}`);
  if (variables.codexia_api_audience !== undefined) {
    check(variables.codexia_api_audience === `${origin}/api`, 'The API audience differs from the public origin');
    settings.push(`CODEXIA_API_AUDIENCE=${variables.codexia_api_audience}`);
  }
  return `${settings.join('\n')}\n`;
}

function authInputs(values, ownerSetup) {
  check(values && typeof values === 'object', 'Protected Auth inputs are missing');
  const url = values['codexia-auth-database-url'];
  check(string(url, /^[!-~]+$/u), 'The Auth database credential is invalid');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new HostFailure('The Auth database credential is invalid');
  }
  check(
    ['postgres:', 'postgresql:'].includes(parsed.protocol) &&
      parsed.username === 'codexia_auth_runtime' &&
      parsed.password.length > 0 &&
      parsed.hostname === 'codexia-db' &&
      parsed.port === '5432' &&
      parsed.pathname === '/codexia' &&
      !parsed.search &&
      !parsed.hash,
    'The Auth database credential does not identify the dedicated runtime role',
  );
  check(string(values['codexia-auth-secret'], /^[!-~]{32,}$/u), 'The Auth secret is invalid');
  check(
    string(values['codexia-oauth-introspection-client-secret'], /^[!-~]+$/u) &&
      values['codexia-oauth-introspection-client-secret'].length >= (ownerSetup ? 32 : 16),
    'The OAuth client secret is invalid',
  );
  for (const name of secretNamesList)
    check(typeof values[name] === 'string' && values[name].length <= 8192, 'Protected Auth inputs are incomplete');
  return { password: decodeURIComponent(parsed.password), values };
}

function expectedResume(value, image) {
  if (value === undefined) return null;
  check(
    value &&
      typeof value === 'object' &&
      value.image === image &&
      string(value.clusterId, /^[1-9][0-9]{0,19}$/u) &&
      string(value.databaseOid, /^[1-9][0-9]{0,9}$/u) &&
      (value.checkpoint === undefined || value.checkpoint === 'empty-auth-schema'),
    'The Auth resume binding is invalid',
  );
  return value;
}

async function removeRetired(path, uid) {
  try {
    const info = await lstat(path);
    check(info.isFile() && info.uid === uid, 'A retired Auth path has unsafe owner or type');
    await rm(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function prepareAuthRuntime(
  { target, variables, lockHolderPid = null, inputs = null },
  { execute = run, user = userInfo(), verifyDatabase = verifyDatabaseContainer } = {},
) {
  check(isServiceUser(user) && user.uid > 0, 'Auth runtime requires the rootless codexia identity');
  const v = variables ?? {};
  check(v.codexia_auth_runtime_approved === true, 'Auth runtime requires explicit approval');
  for (const name of [
    'codexia_auth_enrollment_files_dir',
    'codexia_auth_registration_pending',
    'codexia_auth_passkey_bootstrap_owner_id',
    'codexia_auth_passkey_bootstrap_owner_email',
    'codexia_auth_passkey_bootstrap_owner_name',
  ])
    check(v[name] === undefined, 'Retired Auth enrollment inputs are not accepted');
  const targetVars = targetEnvironment(target);
  const image = v.codexia_auth_bootstrap_image;
  const imagePattern = new RegExp(
    `^${targetVars.CODEXIA_IMAGE_REPOSITORY.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}@sha256:[a-f0-9]{64}$`,
    'u',
  );
  const fixture = ['base-integration', 'push-app-lifecycle'].includes(process.env.CODEXIA_DISPOSABLE_HOST);
  check(
    typeof image === 'string' && (imagePattern.test(image) || (fixture && /^sha256:[a-f0-9]{64}$/u.test(image))),
    'Auth initialization requires the admitted immutable Full image',
  );
  const driveClient = driveSyncClient(v);
  const ownerSetup = v.codexia_owner_setup_install_intent === true || v.codexia_owner_setup_approved === true;
  check(
    typeof (v.codexia_owner_setup_install_intent ?? false) === 'boolean' && typeof (v.codexia_owner_setup_approved ?? false) === 'boolean',
    'Owner setup intent is invalid',
  );
  check(v.codexia_owner_setup_approved !== true, 'Owner grant issuance is a separate approved operation');
  const initializationApproved = v.codexia_database_initialization_approved === true;
  const continuationApproved = v.codexia_auth_continuation_approved === true;
  const lockHolder = lockHolderPid === null ? '' : `${lockHolderPid}`;
  const privateAuthBeforeConnector =
    v.codexia_connector_deferred === true &&
    v.codexia_managed_bootstrap_secrets === true &&
    ownerSetup &&
    v.codexia_owner_setup_approved !== true &&
    /^[1-9][0-9]*$/u.test(lockHolder);
  check(
    !initializationApproved || string(image, /^.+@sha256:[a-f0-9]{64}$/u),
    'Database initialization requires an admitted immutable Full image',
  );
  const resume = expectedResume(v.codexia_expected_bootstrap_resume, image);
  check(!continuationApproved || resume, 'Auth continuation requires a verified bootstrap resume binding');
  check(!continuationApproved || ownerSetup, 'Auth continuation is limited to the admitted first-owner installation');
  if (ownerSetup) {
    check(
      !v.codexia_owner_setup_approved && (initializationApproved || continuationApproved || resume),
      'Owner setup requires approved fresh initialization or verified continuation',
    );
    check(
      v.codexia_auth_passkey_bootstrap_owner_id === undefined &&
        v.codexia_auth_passkey_bootstrap_owner_email === undefined &&
        v.codexia_auth_passkey_bootstrap_owner_name === undefined,
      'Owner identity must come from the protected owner registration flow',
    );
  }

  const env = {
    ...baseEnvironment(),
    ...userEnvironment({ username: user.username, shell: user.shell, home: user.homedir, uid: user.uid }),
    ...targetVars,
    ...lockEnvironment(lockHolderPid, lockVerifier.pathname),
    CODEXIA_IMAGE_REPOSITORY: targetVars.CODEXIA_IMAGE_REPOSITORY,
    CODEXIA_DB_IMAGE: databaseImage(await readFile(asset('deploy/quadlet/codexia-db.container'), 'utf8')),
    CODEXIA_TARGET_REPOSITORY: target.repository,
    CODEXIA_TARGET_REPOSITORY_ID: String(target.repositoryId),
    CODEXIA_TARGET_OWNER_ID: String(target.ownerId),
  };
  const home = user.homedir;
  const state = join(home, '.local/state/codexia-deploy');
  const bin = join(home, '.local/bin');
  const config = join(home, '.config/codexia-auth');
  await privateDirectory(join(home, '.local'), user.uid, [0o700, 0o755]);
  await privateDirectory(bin, user.uid);
  await privateDirectory(join(home, '.local/state'), user.uid);
  await privateDirectory(state, user.uid);
  await privateDirectory(join(home, '.config'), user.uid, [0o700, 0o755]);
  await privateDirectory(config, user.uid);

  const lockPath = join(state, 'host.lock');
  const cleanTarget = join(bin, 'codexia-require-clean-api-target');
  const helper = join(bin, 'codexia-auth-runtime-bootstrap');
  await installOwned(cleanTarget, await readFile(cleanTargetSource, 'utf8'), user.uid, 0o700);
  await installOwned(helper, await readFile(authHelperSource, 'utf8'), user.uid, 0o700);
  const runAuth = (operation, args = [], options = {}) => execute(helper, [operation, lockPath, ...args], { env, ...options });

  step('Verify the canonical PostgreSQL container and protected Auth inputs');
  try {
    verifyDatabase({ home, image: env.CODEXIA_DB_IMAGE, env });
  } catch {
    throw new HostFailure('The canonical PostgreSQL container or its secret identities are not verified');
  }
  const settings = authSettings(v, ownerSetup);
  let supplied = null;
  if (!v.codexia_managed_bootstrap_secrets) supplied = authInputs(inputs, ownerSetup);
  const dbState = JSON.parse((await runAuth('inspect', [image])).stdout);
  check(
    dbState &&
      typeof dbState.applicationConverged === 'boolean' &&
      typeof dbState.roleExists === 'boolean' &&
      typeof dbState.schemaExists === 'boolean',
    'The Auth database inspection returned an invalid state',
  );

  if (ownerSetup) {
    const promoted = await inspectOwned(join(state, 'owner-setup.promoted'), user.uid, 0o600);
    check(!promoted, 'The enrolled owner configuration cannot be replaced by Bootstrap');
    if (dbState.applicationConverged) {
      const intent = await inspectOwned(join(state, 'owner-setup.intent'), user.uid, 0o600);
      const installation = await inspectOwned(join(state, 'owner-setup.installation'), user.uid, 0o600);
      check(intent || installation, 'An initialized database without approved first-owner installation evidence is outside owner setup');
      if (dbState.schemaExists && !installation)
        check(resume?.checkpoint === 'empty-auth-schema', 'An existing Auth schema requires verified empty-auth resume evidence');
      if (!dbState.schemaExists) check(resume, 'An initialized application database without Auth schema requires verified resume evidence');
    }
  }
  if (resume) {
    const args = [resume.image, `${resume.clusterId}:${resume.databaseOid}`];
    if (resume.checkpoint === 'empty-auth-schema') args.push(resume.checkpoint);
    await runAuth('verify-bootstrap-resume', args, {
      env: { ...env, CODEXIA_PRIVATE_AUTH_BEFORE_CONNECTOR: privateAuthBeforeConnector ? '1' : '0' },
    });
  }
  check(
    !dbState.schemaExists || (dbState.schemaOwner === 'codexia_auth_runtime' && dbState.roleExists),
    'Existing Auth schema ownership requires independent recovery',
  );

  let existingSecretNames = [];
  if (supplied) {
    const current = [];
    // Podman commands share the rootless libpod database lock; do not probe secrets concurrently.
    for (const name of secretNamesList) {
      const exists = (await execute('podman', ['secret', 'exists', name], { env, allow: [0, 1] })).code === 0;
      current.push({ name, exists });
    }
    existingSecretNames = current.filter(item => item.exists).map(item => item.name);
    check(
      !dbState.schemaExists || existingSecretNames.length === secretNamesList.length,
      'Missing Auth secrets for an existing schema require independent recovery',
    );
    for (const name of existingSecretNames)
      check(
        (await (async () => {
          const result = await execute('podman', ['secret', 'inspect', '--showsecret', name], { env });
          return JSON.parse(result.stdout)[0]?.SecretData;
        })()) === supplied.values[name],
        'An existing Auth Podman secret differs from its protected input; implicit rotation is forbidden',
      );
  }
  const authPasswordB64 = supplied ? Buffer.from(supplied.password).toString('base64') : undefined;
  const passwordEnv = v.codexia_managed_bootstrap_secrets ? 'podman' : 'stdin';
  const passwordInput = supplied ? `${authPasswordB64}\n` : undefined;
  if (dbState.roleExists) {
    await runAuth('verify', [], { env: { ...env, CODEXIA_AUTH_PASSWORD_SOURCE: passwordEnv }, input: passwordInput });
    await runAuth('verify-permissions');
  }
  if (!dbState.applicationConverged) {
    check(initializationApproved, 'Initializing an empty application database requires separate approval');
    await runAuth('initialize-application', [image, ...(ownerSetup ? ['OWNER_SETUP'] : [])], {
      env: { ...env, CODEXIA_PRIVATE_AUTH_BEFORE_CONNECTOR: privateAuthBeforeConnector ? '1' : '0' },
    });
  }
  if (supplied) {
    await convergeAuthSecrets({ target, inputs: supplied.values, lockHolderPid }, { execute, user });
  }
  const convergeArgs = resume
    ? [resume.image, `${resume.clusterId}:${resume.databaseOid}`, ...(resume.checkpoint === 'empty-auth-schema' ? [resume.checkpoint] : [])]
    : [];
  await runAuth('converge', convergeArgs, {
    env: {
      ...env,
      CODEXIA_AUTH_PASSWORD_SOURCE: passwordEnv,
      CODEXIA_PRIVATE_AUTH_BEFORE_CONNECTOR: privateAuthBeforeConnector ? '1' : '0',
    },
    input: passwordInput,
  });

  const runtimeFile = join(config, 'runtime.env');
  if (ownerSetup && (await inspectOwned(runtimeFile, user.uid, 0o600))) {
    // Existing protected settings are the accepted initial installation state. Preserve them byte-for-byte.
    await readOwned(runtimeFile, user.uid, 0o600);
  } else {
    await installOwned(runtimeFile, settings, user.uid, 0o600);
  }
  if (driveClient) await installDriveSyncClient(driveClient, { execute, env, home, uid: user.uid });
  for (const name of ['codexia-register-auth', 'codexia-grant-passkey-owner', 'codexia-grant-passkey-recovery'])
    await removeRetired(join(bin, name), user.uid);
  for (const name of ['bootstrap.env', 'tls.crt', 'tls.key']) await removeRetired(join(config, name), user.uid);
  await installOwned(join(bin, 'codexia-recover-passkey'), await readFile(recoverSource, 'utf8'), user.uid, 0o700);
  step('Verify the dedicated Auth role, schema and protected runtime settings');
  return { verified: true, initializedApplication: !dbState.applicationConverged, ownerSetup, runtimeSettings: 'staged' };
}
