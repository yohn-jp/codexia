// The Owner transition is owned by owner-setup.sh. This operation supplies the already admitted identity and
// checkpoint and invokes that fixed helper as the rootless service user; it does not implement auth or grant logic.

import { lstat, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseEnvironment, check, HostFailure, installProtectedFile, run, targetEnvironment, userEnvironment } from './common.mjs';

const digest = /^[a-f0-9]{64}$/u;
const origin = /^https:\/\/[^/]+$/u;
const client = /^[a-zA-Z0-9._:/|+-]+$/u;
const operations = new Set(['initialize', 'owner-setup', 'owner-setup-resume', 'prepare-activation']);

export async function stageOwnerSetupUnit({ home, image, accessTeam, accessAudience, user }) {
  const config = join(home, '.config/codexia-auth');
  const configInfo = await lstat(config).catch(error => {
    throw new HostFailure(`The Owner setup configuration cannot be inspected (${error.code})`);
  });
  check(
    configInfo.isDirectory() && !configInfo.isSymbolicLink() && configInfo.uid === user.uid && (configInfo.mode & 0o777) === 0o700,
    'The Owner setup configuration is not private to the service identity',
  );
  const source = await readFile(new URL('../../../deploy/ansible/owner-setup.container.j2', import.meta.url), 'utf8');
  const accessTemplate =
    /\{% if codexia_owner_setup_access_team is defined %\}\r?\nEnvironment=CODEXIA_OWNER_SETUP_ACCESS_TEAM=\{\{ codexia_owner_setup_access_team \}\}\r?\nEnvironment=CODEXIA_OWNER_SETUP_ACCESS_AUD=\{\{ codexia_owner_setup_access_aud \}\}\r?\n\{% endif %\}\r?\n/u;
  check(accessTemplate.test(source), 'The Owner setup unit template has changed unexpectedly');
  const rendered = source
    .replace(
      accessTemplate,
      accessTeam
        ? `Environment=CODEXIA_OWNER_SETUP_ACCESS_TEAM=${accessTeam}\nEnvironment=CODEXIA_OWNER_SETUP_ACCESS_AUD=${accessAudience}\n`
        : '',
    )
    .replaceAll('{{ codexia_auth_bootstrap_image }}', image)
    .replaceAll('{{ home }}', home);
  check(!/\{\{|\{%/u.test(rendered), 'The Owner setup unit template contains an unresolved value');
  const destination = join(config, 'owner-setup.container');
  const current = await lstat(destination).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw new HostFailure(`The Owner setup unit cannot be inspected (${error.code})`);
  });
  check(
    !current || (current.isFile() && !current.isSymbolicLink() && current.uid === user.uid && (current.mode & 0o777) === 0o600),
    'The staged Owner setup unit is not private to the service identity',
  );
  if (!current || accessTeam) await installProtectedFile(destination, rendered, 0o600, user.uid);
}

export async function runOwnerSetup(request, { execute = run, user = userInfo() } = {}) {
  check(user.username === 'codexia', 'Owner setup requires the rootless codexia identity');
  check(request && typeof request === 'object' && operations.has(request.operation), 'The Owner operation is not recognized');
  const { target, image } = request;
  const lockHolderValue = request.lockHolderPid ?? null;
  const lockHolderPid = lockHolderValue === '' ? null : typeof lockHolderValue === 'string' ? Number(lockHolderValue) : lockHolderValue;
  check(
    request.privateAuthBeforeConnector === undefined || typeof request.privateAuthBeforeConnector === 'boolean',
    'The Owner connector ordering is invalid',
  );
  const identity = targetEnvironment(target);
  check(
    /^ghcr\.io\/[a-z0-9-]+\/codexia-backend@sha256:[a-f0-9]{64}$/u.test(image ?? ''),
    'Owner setup requires the admitted immutable Full image',
  );
  check(lockHolderPid === null || (Number.isSafeInteger(lockHolderPid) && lockHolderPid > 0), 'The Owner lock holder is invalid');

  const env = {
    ...baseEnvironment(),
    ...userEnvironment({ home: user.homedir, uid: user.uid }),
    ...identity,
    CODEXIA_HOST_LOCK_HOLDER_PID: lockHolderPid === null ? '' : `${lockHolderPid}`,
    CODEXIA_HOST_LOCK_VERIFIER: fileURLToPath(new URL('../../../deploy/ansible/host-lock-held.py', import.meta.url)),
    CODEXIA_PRIVATE_AUTH_BEFORE_CONNECTOR: request.privateAuthBeforeConnector === true ? '1' : '0',
  };
  if (request.operation !== 'initialize') {
    check(
      origin.test(request.expectedOrigin ?? '') && client.test(request.expectedIosClientId ?? ''),
      'The approved Owner frontend identity is invalid',
    );
    check(digest.test(request.expectedSecretSetSha256 ?? ''), 'The approved Owner secret identity is invalid');
    check(request.expectedCheckpoint && typeof request.expectedCheckpoint === 'object', 'The approved Owner checkpoint is missing');
    env.CODEXIA_OWNER_SETUP_EXPECTED_ORIGIN = request.expectedOrigin;
    env.CODEXIA_OWNER_SETUP_EXPECTED_IOS_CLIENT_ID = request.expectedIosClientId;
    env.CODEXIA_OWNER_SETUP_EXPECTED_SECRET_SET_SHA256 = request.expectedSecretSetSha256;
    env.CODEXIA_OWNER_SETUP_EXPECTED_CHECKPOINT = JSON.stringify(request.expectedCheckpoint);
  } else {
    const expectedOrigin = request.expectedOrigin ?? '';
    const expectedIosClientId = request.expectedIosClientId ?? '';
    check(
      (!expectedOrigin && !expectedIosClientId) || (origin.test(expectedOrigin) && client.test(expectedIosClientId)),
      'The approved Owner frontend identity is invalid',
    );
    env.CODEXIA_OWNER_SETUP_EXPECTED_ORIGIN = expectedOrigin;
    env.CODEXIA_OWNER_SETUP_EXPECTED_IOS_CLIENT_ID = expectedIosClientId;
  }
  if (request.operation === 'owner-setup') {
    check(/^[a-z0-9][a-z0-9-]{0,61}$/u.test(request.accessTeam ?? ''), 'The approved Owner Access team is invalid');
    check(
      digest.test(request.accessAudience ?? '') && digest.test(request.grantDigest ?? ''),
      'The approved Owner grant binding is invalid',
    );
    await stageOwnerSetupUnit({
      home: user.homedir,
      image,
      accessTeam: request.accessTeam,
      accessAudience: request.accessAudience,
      user,
    });
    env.CODEXIA_OWNER_SETUP_DIGEST = request.grantDigest;
  }

  let args = {
    initialize: ['--initialize', image],
    'owner-setup': ['--converge', image, 'NEW_APPROVED'],
    'owner-setup-resume': ['--converge', image, 'OBSERVE_ONLY'],
    'prepare-activation': ['--prepare-activation', image],
  }[request.operation];
  if (request.operation === 'initialize' && request.resumeBootstrap !== undefined && request.resumeBootstrap !== null) {
    check(
      typeof request.resumeBootstrap === 'string' && /^[1-9][0-9]{0,19}:[1-9][0-9]{0,9}$/u.test(request.resumeBootstrap),
      'The approved Owner bootstrap checkpoint is invalid',
    );
    args = [...args, '--resume-bootstrap', request.resumeBootstrap];
  }

  const helper = `${user.homedir}/.local/bin/codexia-owner-setup`;
  const result = await execute(helper, args, { env, timeout: 120_000 });
  if (result.code !== 0) throw new HostFailure('The existing Owner setup helper rejected the admitted operation');
  return { completed: true, output: result.stdout };
}
