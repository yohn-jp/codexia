// PostgreSQL, OpenTofu State and the closed API gate are converged from their canonical Quadlet, SQL and systemd
// assets. This program is deliberately an operation, not a second resource or migration manager.
import { createHash, randomUUID } from 'node:crypto';
import { chmod, chown, link, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { account, check, HostFailure, run, step, userEnvironment } from './common.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const postgresRoot = path.join(repositoryRoot, 'deploy/postgres');
const quadletNames = ['codexia.network', 'codexia-data.network', 'codexia-postgres.volume', 'codexia-data.volume', 'codexia-db.container'];
const gateNames = ['codexia-api.socket', 'codexia-api-gate.service'];
const socketHome = '.local/share/codexia-backup-postgres';
const stateHome = '.config/codexia-opentofu';
const hba = 'local all all scram-sha-256\nhost all all all scram-sha-256\n';
const databaseSecretNames = ['codexia-postgres-admin-password', 'codexia-postgres-app-password'];

function sameHash(content, expected) {
  return createHash('sha256').update(content).digest('hex') === expected;
}

async function createAtomic(destination, bytes, owner, group, mode) {
  const temporary = `${destination}.${process.pid}.${randomUUID()}.new`;
  const fd = await open(temporary, 'wx', mode);
  try {
    await fd.writeFile(bytes);
    await fd.chmod(mode);
    await fd.chown(owner, group);
    await fd.sync();
  } finally {
    await fd.close();
  }
  try {
    await link(temporary, destination);
    await unlink(temporary);
    const parent = await open(path.dirname(destination), 'r');
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } catch (error) {
    await unlink(temporary).catch(() => {});
    if (error.code === 'EEXIST') throw new HostFailure('A base runtime file appeared during safe installation');
    throw error;
  }
}

async function installValidatedSudoers(destination, contents) {
  const candidate = `${destination}.${process.pid}.${randomUUID()}.new`;
  await createAtomic(candidate, contents, 0, 0, 0o440);
  try {
    await run('/usr/sbin/visudo', ['-cf', candidate]);
    await link(candidate, destination);
    await unlink(candidate);
    const parent = await open(path.dirname(destination), 'r');
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } catch (error) {
    await unlink(candidate).catch(() => {});
    if (error.code === 'EEXIST') throw new HostFailure('The API gate sudoers policy appeared during safe installation');
    throw error;
  }
}

async function safeStat(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw new HostFailure(`A base runtime path cannot be inspected (${error.code})`);
  }
}

async function directory(file, { uid, gid, mode, create = false } = {}) {
  let info = await safeStat(file);
  if (!info && create) {
    await mkdir(file, { mode, recursive: false });
    if (uid !== undefined) await chown(file, uid, gid);
    if (mode !== undefined) await chmod(file, mode);
    info = await safeStat(file);
  }
  if (!info) return false;
  check(info.isDirectory() && !info.isSymbolicLink(), `A base runtime directory has an unexpected type: ${file}`);
  if (uid !== undefined) check(info.uid === uid && info.gid === gid, `A base runtime directory has an unexpected owner: ${file}`);
  if (mode !== undefined) check((info.mode & 0o777) === mode, `A base runtime directory has unexpected permissions: ${file}`);
  return true;
}

async function canonicalFile({ source, destination, owner, group, mode, create = true }) {
  const bytes = await readFile(source);
  const expected = createHash('sha256').update(bytes).digest('hex');
  const info = await safeStat(destination);
  if (info) {
    check(info.isFile() && !info.isSymbolicLink(), 'A canonical base runtime file is not a regular file');
    check(
      info.uid === owner && info.gid === group && (info.mode & 0o777) === mode,
      'A canonical base runtime file has unexpected ownership or permissions',
    );
    check(sameHash(await readFile(destination), expected), 'An existing canonical base runtime file has drifted');
    return false;
  }
  check(create, 'A required canonical base runtime file is missing');
  await createAtomic(destination, bytes, owner, group, mode);
  return true;
}

async function inspectDatabaseSecrets(service) {
  const result = await userRun(service, '/usr/bin/podman', ['secret', 'inspect', '--showsecret', ...databaseSecretNames]);
  let secrets;
  try {
    secrets = JSON.parse(result.stdout);
  } catch {
    throw new HostFailure('The PostgreSQL administrator or application secret is unavailable');
  }
  check(
    Array.isArray(secrets) &&
      secrets.length === databaseSecretNames.length &&
      secrets.every(secret => typeof secret.ID === 'string' && secret.ID.trim().length > 0) &&
      new Set(secrets.map(secret => secret.ID)).size === secrets.length &&
      databaseSecretNames.every(name => secrets.filter(secret => secret.Spec?.Name === name).length === 1),
    'The PostgreSQL administrator or application secret is unavailable',
  );
  const adminPassword = secrets.find(secret => secret.Spec.Name === databaseSecretNames[0])?.SecretData?.trim();
  const appPassword = secrets.find(secret => secret.Spec.Name === databaseSecretNames[1])?.SecretData?.trim();
  check(
    /^[a-fA-F0-9]{64}$/u.test(adminPassword ?? '') && /^[a-fA-F0-9]{64}$/u.test(appPassword ?? '') && adminPassword !== appPassword,
    'The PostgreSQL credentials are malformed or duplicated',
  );
  return { adminPassword, appPassword };
}

export function serviceInvocation(service, executable, args, envOverrides = {}) {
  const env = { ...userEnvironment(service), ...envOverrides };
  const allowed = new Set([
    ...Object.keys(userEnvironment(service)),
    'CODEXIA_DB_IMAGE',
    'CODEXIA_HOST_LOCK_HOLDER_PID',
    'CODEXIA_HOST_LOCK_VERIFIER',
    'CODEXIA_IMAGE_REPOSITORY',
    'CODEXIA_TARGET_OWNER_ID',
    'CODEXIA_TARGET_REPOSITORY',
    'CODEXIA_TARGET_REPOSITORY_ID',
    'LC_ALL',
    'PGPASSWORD',
    'PG_APP_PASSWORD',
    'PGPASSFILE',
    'PG_STATE_PASSWORD',
  ]);
  check(
    Object.entries(env).every(([key, value]) => allowed.has(key) && typeof value === 'string'),
    'A rootless service environment key is not approved',
  );
  const preserve = Object.keys(env)
    .filter(key => key !== 'HOME')
    .join(',');
  return {
    file: '/usr/bin/sudo',
    args: ['-n', '-H', `--preserve-env=${preserve}`, '-u', service.name, '--', executable, ...args],
    env,
  };
}

async function userRun(service, executable, args, options = {}) {
  const { env: envOverrides, ...runOptions } = options;
  const invocation = serviceInvocation(service, executable, args, envOverrides);
  return run(invocation.file, invocation.args, { ...runOptions, env: invocation.env });
}

async function verifyDatabaseContainer(service, databaseImage) {
  try {
    await userRun(service, process.execPath, ['--input-type=module', '-'], {
      input: await readFile(path.join(repositoryRoot, 'scripts/deployment/host/db-container.mjs'), 'utf8'),
      env: { ...userEnvironment(service), CODEXIA_DB_IMAGE: databaseImage },
    });
  } catch {
    throw new HostFailure('Database container has unexpected PGDATA, storage, network, port, or current secret identity configuration');
  }
}

async function preflightBase(service, request) {
  step('inspect existing PostgreSQL resources without changing them');
  // Match the old read-only first step: missing credentials must be found before a unit, volume or socket is changed.
  const secrets = await inspectDatabaseSecrets(service);
  const podman = (args, allow = [0]) => userRun(service, '/usr/bin/podman', args, { allow });
  const history = await podman(['volume', 'exists', 'codexia-history'], [0, 1]);
  check(history.code === 1, 'The old codexia-history volume is unproven data; no base resource may change');
  const networks = await Promise.all(['codexia', 'codexia-data'].map(name => podman(['network', 'exists', name], [0, 1])));
  for (let i = 0; i < networks.length; i += 1) {
    if (networks[i].code === 0) {
      const inspected = await podman([
        'network',
        'inspect',
        '--format',
        '{{.Name}}|{{.Driver}}|{{.Internal}}',
        i === 0 ? 'codexia' : 'codexia-data',
      ]);
      check(
        inspected.stdout === `${i === 0 ? 'codexia' : 'codexia-data'}|bridge|${i === 0 ? 'false' : 'true'}`,
        'An existing Codexia network has drifted',
      );
    }
  }
  const volumes = await Promise.all(['codexia-postgres', 'codexia-data'].map(name => podman(['volume', 'exists', name], [0, 1])));
  let layout = null;
  for (let i = 0; i < volumes.length; i += 1) {
    if (volumes[i].code === 0) {
      const inspected = await podman([
        'volume',
        'inspect',
        '--format',
        '{{.Name}}|{{.Mountpoint}}',
        i === 0 ? 'codexia-postgres' : 'codexia-data',
      ]);
      const [name, mountpoint] = inspected.stdout.split('|');
      check(
        name === (i === 0 ? 'codexia-postgres' : 'codexia-data') && path.isAbsolute(mountpoint),
        'An existing Codexia volume identity is invalid',
      );
      if (i === 0) {
        const volumeCheck = await run('/usr/bin/python3', ['-I', path.join(postgresRoot, 'check-volume.py'), mountpoint]);
        layout = JSON.parse(volumeCheck.stdout);
        check(['empty', 'ready'].includes(layout.state), 'Existing PostgreSQL volume data is not a canonical PostgreSQL 18 cluster');
      }
    }
  }
  const db = await podman(['container', 'exists', 'codexia-db'], [0, 1]);
  const serviceState = await userRun(service, '/usr/bin/systemctl', ['--user', 'is-active', 'codexia-db.service'], { allow: [0, 3, 4] });
  check(
    (db.code === 0 && serviceState.code === 0) || (db.code === 1 && serviceState.code !== 0),
    'The PostgreSQL container and generated systemd service disagree',
  );
  if (db.code === 0) {
    check(layout?.state === 'ready', 'An existing PostgreSQL container has no canonical data directory');
    await verifyDatabaseContainer(service, request.databaseImage);
  }
  const quadletDirectory = path.join(service.home, '.config/containers/systemd');
  for (const name of quadletNames) {
    const destination = path.join(quadletDirectory, name);
    const info = await safeStat(destination);
    if (!info) continue;
    check(info.isFile() && !info.isSymbolicLink(), 'An existing base Quadlet is not a regular file');
    check(
      info.uid === service.uid && info.gid === service.gid && (info.mode & 0o777) === 0o600,
      'An existing base Quadlet has unexpected ownership or permissions',
    );
    check(
      sameHash(
        await readFile(destination),
        createHash('sha256')
          .update(await readFile(path.join(repositoryRoot, 'deploy/quadlet', name)))
          .digest('hex'),
      ),
      'An existing base Quadlet has drifted',
    );
  }
  check(
    db.code !== 0 || (await safeStat(path.join(quadletDirectory, 'codexia-db.container')))?.isFile(),
    'The running PostgreSQL container has no canonical Quadlet source',
  );
  if (db.code === 1 && (volumes[0].code === 1 || layout?.state === 'empty'))
    check(request.databaseInitializationApproved === true, 'Explicit approval is required before PostgreSQL initializes a volume');
  if (request.connectorDeferred !== true) await verifyManagementConnector();
  return secrets;
}

function parseProperties(output) {
  return Object.fromEntries(
    output
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const split = line.indexOf('=');
        return split < 0 ? [line, ''] : [line.slice(0, split), line.slice(split + 1)];
      }),
  );
}

async function verifyManagementConnector() {
  await canonicalFile({
    source: path.join(repositoryRoot, 'deploy/systemd/codexia-cloudflared.service'),
    destination: '/etc/systemd/system/codexia-cloudflared.service',
    owner: 0,
    group: 0,
    mode: 0o644,
    create: false,
  }).catch(() => {
    throw new HostFailure('The management Tunnel unit is missing or differs from its canonical definition');
  });
  const connector = await run('/usr/bin/systemctl', ['is-active', 'codexia-cloudflared.service'], { allow: [0, 3, 4] });
  check(
    connector.code === 0 && connector.stdout === 'active',
    'The management Tunnel unit is missing or differs from its canonical definition',
  );
  const vars = await readFile(path.join(repositoryRoot, 'deploy/ansible/repository-vars.yml'), 'utf8');
  const pin =
    /^codexia_connector_binary_url: https:\/\/github\.com\/cloudflare\/cloudflared\/releases\/download\/([0-9.]+)\/cloudflared-linux-amd64$/mu.exec(
      vars,
    )?.[1];
  check(pin, 'The management Tunnel binary pin is unavailable');
  const version = await run('/usr/bin/cloudflared', ['version']);
  check(version.stdout.startsWith(`cloudflared version ${pin} `), 'The management Tunnel binary differs from its reviewed version');
  let ready = false;
  for (let attempt = 0; attempt < 12 && !ready; attempt += 1) {
    try {
      const response = await fetch('http://127.0.0.1:2000/ready', { signal: AbortSignal.timeout(5_000) });
      ready = response.status === 200;
      await response.body?.cancel();
    } catch {
      ready = false;
    }
    if (!ready && attempt < 11) await delay(5_000);
  }
  check(ready, 'The management Tunnel readiness endpoint did not return HTTP 200');
}

async function ensureOriginDirectory(service) {
  const mapping = await userRun(service, '/usr/bin/podman', ['unshare', 'cat', '/proc/self/uid_map']);
  const ranges = mapping.stdout
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const values = line.trim().split(/\s+/u).map(Number);
      return values.length === 3 && values.every(Number.isSafeInteger) ? values : null;
    })
    .filter(Boolean);
  const nodeRanges = ranges.filter(([inside, , count]) => inside <= 1000 && inside + count > 1000);
  check(nodeRanges.length === 1, 'The API origin socket UID mapping is ambiguous');
  const [inside, outside] = nodeRanges[0];
  const nodeUid = outside + 1000 - inside;
  const subuid = await readFile('/etc/subuid', 'utf8');
  const allowed = subuid
    .split('\n')
    .filter(Boolean)
    .some(line => {
      const [owner, startText, countText] = line.split(':');
      const start = Number(startText);
      const count = Number(countText);
      return (
        (owner === service.name || owner === String(service.uid)) &&
        Number.isSafeInteger(start) &&
        Number.isSafeInteger(count) &&
        nodeUid >= start &&
        nodeUid < start + count
      );
    });
  check(allowed && nodeUid >= 65_536 && nodeUid !== service.uid, 'The API must use a distinct subordinate UID');

  const origin = '/var/lib/codexia-origin';
  let info = await safeStat(origin);
  if (!info) {
    await mkdir(origin, { mode: 0o700 });
    info = await safeStat(origin);
  }
  check(
    info?.isDirectory() && !info.isSymbolicLink() && info.uid === 0 && (info.mode & 0o007) === 0,
    'The API origin socket directory is unsafe',
  );
  const group = await run('/usr/bin/getent', ['group', 'codexia-origin']);
  const fields = group.stdout.split(':');
  check(fields.length === 4 && fields[0] === 'codexia-origin' && /^[1-9][0-9]*$/u.test(fields[2]), 'The API origin group is unavailable');
  const groupId = Number(fields[2]);
  const expected = new Set([
    'user::rwx',
    `user:${nodeUid}:rwx`,
    `user:${service.uid}:r-x`,
    'group::---',
    `group:${groupId}:--x`,
    'mask::rwx',
    'other::---',
    'default:user::rw-',
    `default:user:${service.uid}:rw-`,
    'default:group::---',
    `default:group:${groupId}:rw-`,
    'default:mask::rw-',
    'default:other::---',
  ]);
  const current = await run('/usr/bin/getfacl', ['-cpn', origin]);
  const actual = new Set(current.stdout.split('\n').filter(Boolean));
  if (actual.size !== expected.size || [...expected].some(line => !actual.has(line))) {
    const acl = `u::rwx,u:${nodeUid}:rwx,u:${service.uid}:r-x,g::---,g:codexia-origin:--x,o::---,d:u::rw-,d:u:${service.uid}:rw-,d:g::---,d:g:codexia-origin:rw-,d:o::---`;
    await run('/usr/bin/setfacl', ['--set', acl, origin]);
  }
  const verified = new Set((await run('/usr/bin/getfacl', ['-cpn', origin])).stdout.split('\n').filter(Boolean));
  check(
    verified.size === expected.size && [...expected].every(line => verified.has(line)),
    'The API origin socket permissions are not canonical',
  );
}

async function gateSetup(service, _request) {
  step('validate the management connector and publication gate');
  const socketProxy = await safeStat('/usr/lib/systemd/systemd-socket-proxyd');
  check(socketProxy?.isFile() && (socketProxy.mode & 0o111) !== 0, 'The system socket proxy is unavailable');
  const api = await userRun(service, '/usr/bin/podman', ['container', 'exists', 'codexia-api'], { allow: [0, 1] });
  const apiUnit = await userRun(
    service,
    '/usr/bin/systemctl',
    ['--user', 'show', '--property=LoadState,ActiveState', 'codexia-api.service'],
    { allow: [0, 4] },
  );
  const apiProperties = parseProperties(apiUnit.stdout);
  const active = apiProperties.ActiveState === 'active';
  check((api.code === 0) === active, 'The existing API container and systemd unit disagree');

  const destinations = Object.fromEntries(gateNames.map(name => [name, `/usr/local/lib/systemd/system/${name}`]));
  const existing = {};
  for (const name of gateNames) existing[name] = await safeStat(destinations[name]);
  const helperPath = '/usr/local/sbin/codexia-api-gate';
  const helperInfo = await safeStat(helperPath);
  const sudoersPath = '/etc/sudoers.d/codexia-api-gate';
  const sudoersText = `${service.name} ALL=(root) NOPASSWD: /usr/local/sbin/codexia-api-gate open, /usr/local/sbin/codexia-api-gate close, /usr/local/sbin/codexia-api-gate status\n`;
  const sudoersInfo = await safeStat(sudoersPath);
  if (api.code === 0) {
    check(gateNames.every(name => existing[name]) && helperInfo && sudoersInfo, 'An existing API requires its canonical publication gate');
    for (const name of gateNames)
      await canonicalFile({
        source: path.join(repositoryRoot, 'deploy/systemd', name),
        destination: destinations[name],
        owner: 0,
        group: 0,
        mode: 0o644,
        create: false,
      });
    await canonicalFile({
      source: path.join(repositoryRoot, 'deploy/systemd/codexia-api-gate'),
      destination: helperPath,
      owner: 0,
      group: 0,
      mode: 0o755,
      create: false,
    });
    check(
      sudoersInfo.isFile() &&
        !sudoersInfo.isSymbolicLink() &&
        sudoersInfo.uid === 0 &&
        sudoersInfo.gid === 0 &&
        (sudoersInfo.mode & 0o777) === 0o440 &&
        (await readFile(sudoersPath, 'utf8')) === sudoersText,
      'The API gate sudoers policy is unsafe or drifted',
    );
    const existingGate = await run(helperPath, ['status'], { allow: [0, 1] });
    check(
      existingGate.code === 0 && ['open', 'closed'].includes(existingGate.stdout),
      'The existing API requires a canonical publication gate',
    );
  } else {
    const stateDirectory = path.join(service.home, '.local/state/codexia-deploy');
    for (const name of [
      'deploy-transaction.json',
      'deploy-transaction.json.tmp',
      'deployed-release.json',
      'deployed-release.json.tmp',
      'rollback-api.container',
      'rollback-release.json',
      'cutover-transaction.json',
      'backup-transaction',
      'owner-setup.intent',
    ])
      check(
        !(await safeStat(path.join(stateDirectory, name))),
        'Recorded deployment state requires its existing recovery path before API gate convergence',
      );
    check(
      apiProperties.ActiveState === 'inactive' && ['loaded', 'masked', 'not-found'].includes(apiProperties.LoadState),
      'The absent API unit state is ambiguous',
    );
    for (const name of gateNames)
      if (existing[name])
        await canonicalFile({
          source: path.join(repositoryRoot, 'deploy/systemd', name),
          destination: destinations[name],
          owner: 0,
          group: 0,
          mode: 0o644,
          create: false,
        });
    if (helperInfo)
      await canonicalFile({
        source: path.join(repositoryRoot, 'deploy/systemd/codexia-api-gate'),
        destination: helperPath,
        owner: 0,
        group: 0,
        mode: 0o755,
        create: false,
      });
    if (sudoersInfo)
      check(
        sudoersInfo.isFile() &&
          !sudoersInfo.isSymbolicLink() &&
          sudoersInfo.uid === 0 &&
          sudoersInfo.gid === 0 &&
          (sudoersInfo.mode & 0o777) === 0o440 &&
          (await readFile(sudoersPath, 'utf8')) === sudoersText,
        'The API gate sudoers policy is unsafe or drifted',
      );
  }

  for (const name of ['codexia-ingress', 'codexia-origin']) {
    const result = await run('/usr/bin/getent', ['group', name], { allow: [0, 2] });
    if (result.code === 2) await run('/usr/sbin/groupadd', ['--system', name]);
    else {
      const fields = result.stdout.split(':');
      check(fields.length === 4 && fields[0] === name && fields[3] === '', 'The publication service group is not reserved');
      const users = await run('/usr/bin/getent', ['passwd']);
      check(
        !users.stdout.split('\n').some(line => line.split(':')[3] === fields[2]),
        'The publication service group has an unrelated primary member',
      );
    }
  }
  await ensureOriginDirectory(service);

  const unitDirectory = '/usr/local/lib/systemd/system';
  await directory('/usr/local/lib', { uid: 0, gid: 0, mode: 0o755 });
  await directory('/usr/local/lib/systemd', { uid: 0, gid: 0, mode: 0o755, create: true });
  await directory(unitDirectory, { uid: 0, gid: 0, mode: 0o755, create: true });
  let changed = false;
  for (const name of gateNames) {
    changed =
      (await canonicalFile({
        source: path.join(repositoryRoot, 'deploy/systemd', name),
        destination: path.join(unitDirectory, name),
        owner: 0,
        group: 0,
        mode: 0o644,
      })) || changed;
  }
  changed =
    (await canonicalFile({
      source: path.join(repositoryRoot, 'deploy/systemd/codexia-api-gate'),
      destination: '/usr/local/sbin/codexia-api-gate',
      owner: 0,
      group: 0,
      mode: 0o755,
    })) || changed;
  if (!sudoersInfo) {
    await installValidatedSudoers(sudoersPath, sudoersText);
    changed = true;
  }
  if (changed) await run('/usr/bin/systemctl', ['daemon-reload']);
  const gateStatus = await run('/usr/local/sbin/codexia-api-gate', ['status'], { allow: [0, 1] });
  if (api.code === 0) {
    check(
      gateStatus.code === 0 && ['open', 'closed'].includes(gateStatus.stdout),
      'The existing API requires a canonical publication gate',
    );
  } else {
    const lockPath = path.join(service.home, '.local/state/codexia-deploy/host.lock');
    const lock = await safeStat(lockPath);
    check(
      lock?.isFile() && !lock.isSymbolicLink() && lock.uid === service.uid && (lock.mode & 0o777) === 0o600,
      'A fresh publication gate requires the canonical host lock',
    );
    if (gateStatus.code !== 0 || gateStatus.stdout !== 'closed') {
      const socketState = await run('/usr/bin/systemctl', ['show', '--property=ActiveState,UnitFileState', 'codexia-api.socket']);
      const proxyState = await run('/usr/bin/systemctl', ['show', '--property=ActiveState,UnitFileState', 'codexia-api-gate.service']);
      const socket = parseProperties(socketState.stdout);
      const proxy = parseProperties(proxyState.stdout);
      check(
        ['inactive', 'active'].includes(socket.ActiveState) && ['disabled', 'masked'].includes(socket.UnitFileState),
        'The API socket state is ambiguous',
      );
      check(
        ['inactive', 'active'].includes(proxy.ActiveState) && ['static', 'masked'].includes(proxy.UnitFileState),
        'The API gate service state is ambiguous',
      );
      const result = await run('/usr/local/sbin/codexia-api-gate', ['close']);
      check(result.code === 0, 'The API publication gate could not be closed');
    }
    const confirmed = await run('/usr/local/sbin/codexia-api-gate', ['status']);
    check(confirmed.stdout === 'closed', 'The API publication gate is not closed');
  }
  const finalStatus = await run('/usr/local/sbin/codexia-api-gate', ['status'], { allow: [0, 1] });
  if (api.code === 0)
    check(
      finalStatus.code === 0 && ['open', 'closed'].includes(finalStatus.stdout),
      'The existing API requires a canonical publication gate',
    );
  else check(finalStatus.code === 0 && finalStatus.stdout === 'closed', 'The API publication gate is not closed');
  return finalStatus.stdout;
}

async function databaseRuntime(service, request, { adminPassword, appPassword }) {
  step('verify PostgreSQL and the canonical Quadlets');
  const podman = (args, allow = [0]) => userRun(service, '/usr/bin/podman', args, { allow });
  const networkNames = ['codexia', 'codexia-data'];
  const volumes = ['codexia-postgres', 'codexia-data'];
  const networkPresence = await Promise.all(networkNames.map(name => podman(['network', 'exists', name], [0, 1])));
  const volumePresence = await Promise.all(volumes.map(name => podman(['volume', 'exists', name], [0, 1])));
  const dbPresence = await podman(['container', 'exists', 'codexia-db'], [0, 1]);
  const quadletDirectory = path.join(service.home, '.config/containers/systemd');
  await directory(path.join(service.home, '.config'), { uid: service.uid, gid: service.gid, mode: 0o700, create: true });
  await directory(path.join(service.home, '.config/containers'), { uid: service.uid, gid: service.gid, mode: 0o700, create: true });
  await directory(quadletDirectory, { uid: service.uid, gid: service.gid, mode: 0o700, create: true });
  const volume = volumePresence[0].code === 0 ? await podman(['volume', 'inspect', 'codexia-postgres']) : null;
  const volumeInfo = volume ? JSON.parse(volume.stdout)[0] : null;
  const pgdata = volumeInfo?.Mountpoint;
  check(!volumeInfo || (typeof pgdata === 'string' && path.isAbsolute(pgdata)), 'The PostgreSQL volume mountpoint is unknown');
  let layout = { state: 'empty' };
  if (volumeInfo) {
    const checkVolume = await run('/usr/bin/python3', ['-I', path.join(postgresRoot, 'check-volume.py'), pgdata]);
    layout = JSON.parse(checkVolume.stdout);
  }
  check(['empty', 'ready'].includes(layout.state), 'Existing PostgreSQL volume data is not a canonical PostgreSQL 18 cluster');
  if (dbPresence.code === 0) {
    check(layout.state === 'ready', 'An existing PostgreSQL container does not have a valid PostgreSQL 18 data directory');
    await verifyDatabaseContainer(service, request.databaseImage);
  }
  const initParent = '/etc/codexia';
  await directory(initParent, { uid: 0, gid: 0, mode: 0o755, create: true });
  const initDirectory = '/etc/codexia/postgres';
  await directory(initDirectory, { uid: service.uid, gid: 0, mode: 0o750, create: true });
  await canonicalFile({
    source: path.join(repositoryRoot, 'deploy/postgres/010-create-app-role.sh'),
    destination: path.join(initDirectory, '010-create-app-role.sh'),
    owner: service.uid,
    group: 0,
    mode: 0o555,
  });
  const socketRoot = path.join(service.home, socketHome);
  await directory(socketRoot, { uid: service.uid, gid: service.gid, mode: 0o700, create: true });
  const socketDirectory = path.join(socketRoot, 'socket');
  const socketExists = await directory(socketDirectory, { mode: 0o755 });
  if (!socketExists) {
    await directory(socketDirectory, { mode: 0o755, create: true });
    await userRun(service, '/usr/bin/podman', ['unshare', 'chown', '999:999', socketDirectory]);
  }
  const mappedSocket = await userRun(service, '/usr/bin/podman', ['unshare', 'stat', '-c', '%u:%g:%a', socketDirectory]);
  check(mappedSocket.stdout === '999:999:755', 'The PostgreSQL host socket UID mapping is invalid');
  const hbaPath = path.join(socketRoot, 'pg_hba.conf');
  const hbaInfo = await safeStat(hbaPath);
  if (!hbaInfo) {
    await createAtomic(hbaPath, hba, service.uid, service.gid, 0o644);
  } else {
    check(
      hbaInfo.isFile() &&
        !hbaInfo.isSymbolicLink() &&
        hbaInfo.uid === service.uid &&
        (hbaInfo.mode & 0o777) === 0o644 &&
        (await readFile(hbaPath, 'utf8')) === hba,
      'The PostgreSQL SCRAM socket policy has drifted',
    );
  }
  for (let i = 0; i < quadletNames.length; i += 1) {
    const destination = path.join(quadletDirectory, quadletNames[i]);
    await canonicalFile({
      source: path.join(repositoryRoot, 'deploy/quadlet', quadletNames[i]),
      destination,
      owner: service.uid,
      group: service.gid,
      mode: 0o600,
    });
  }
  // Resource creation and ordering remain owned by Quadlet and systemd.
  step('load PostgreSQL Quadlets and start missing resources');
  await userRun(service, '/usr/bin/systemctl', ['--user', 'daemon-reload']);
  for (const [index, name] of networkNames.entries())
    if (networkPresence[index].code === 1) await userRun(service, '/usr/bin/systemctl', ['--user', 'start', `${name}-network.service`]);
  for (const [index, name] of volumes.entries())
    if (volumePresence[index].code === 1) await userRun(service, '/usr/bin/systemctl', ['--user', 'start', `${name}-volume.service`]);
  if (dbPresence.code === 1) await userRun(service, '/usr/bin/systemctl', ['--user', 'start', 'codexia-db.service']);
  step('wait for PostgreSQL readiness');
  let postgresReady = false;
  const deadline = Date.now() + 120_000;
  while (!postgresReady && Date.now() < deadline) {
    const ready = await userRun(
      service,
      '/usr/bin/podman',
      ['exec', 'codexia-db', 'pg_isready', '-h', '127.0.0.1', '-U', 'codexia_admin', '-d', 'codexia'],
      { allow: [0, 1, 2] },
    );
    postgresReady = ready.code === 0;
    if (!postgresReady) await delay(500);
  }
  check(postgresReady, 'The PostgreSQL service did not become ready before the startup deadline');
  step('verify the PostgreSQL container and data layout');
  await verifyDatabaseContainer(service, request.databaseImage);
  const currentVolume = JSON.parse((await podman(['volume', 'inspect', 'codexia-postgres'])).stdout)[0];
  const afterStartLayout = JSON.parse(
    (await run('/usr/bin/python3', ['-I', path.join(postgresRoot, 'check-volume.py'), currentVolume.Mountpoint])).stdout,
  );
  check(
    afterStartLayout.state === 'ready' && afterStartLayout.version === '18',
    'Existing PostgreSQL volume data is not a canonical PostgreSQL 18 cluster',
  );
  const sql = `SELECT current_user || ':' || (SELECT rolsuper FROM pg_roles WHERE rolname=current_user)::text`;
  step('verify PostgreSQL administrator socket login');
  const adminLogin = await userRun(
    service,
    '/usr/bin/psql',
    ['-X', '-qAtw', '-h', path.join(socketRoot, 'socket'), '-U', 'codexia_admin', '-d', 'postgres', '-c', sql],
    {
      env: { ...userEnvironment(service), PGPASSWORD: adminPassword },
    },
  );
  check(adminLogin.stdout === 'codexia_admin:true', 'The PostgreSQL administrator login is not canonical');
  step('verify the application role state');
  const appCatalog = await userRun(
    service,
    '/usr/bin/psql',
    [
      '-X',
      '-qAtw',
      '-h',
      path.join(socketRoot, 'socket'),
      '-U',
      'codexia_admin',
      '-d',
      'codexia',
      '-c',
      "SELECT (EXISTS (SELECT FROM pg_roles WHERE rolname='codexia'))::text || '|' || COALESCE((SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='codexia'), '') || '|' || (SELECT count(*) FROM (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast' AND c.relkind IN ('r','p','v','m','S','f') UNION ALL SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast' UNION ALL SELECT t.oid FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast' AND t.typelem=0) AS application_objects)::text",
    ],
    {
      env: { ...userEnvironment(service), PGPASSWORD: adminPassword },
    },
  );
  const [rolePresent, databaseOwner, objectCount] = appCatalog.stdout.split('|');
  if (rolePresent === 'false') {
    check(
      request.databaseInitializationApproved === true && databaseOwner === 'codexia_admin' && objectCount === '0',
      'Missing application role is recoverable only for an explicitly approved empty PostgreSQL database',
    );
    step('recover the explicitly approved empty application role');
    await userRun(
      service,
      '/usr/bin/psql',
      ['-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-h', path.join(socketRoot, 'socket'), '-U', 'codexia_admin', '-d', 'postgres'],
      {
        input: await readFile(path.join(postgresRoot, 'recover-app-role.sql'), 'utf8'),
        env: { ...userEnvironment(service), PGPASSWORD: adminPassword, PG_APP_PASSWORD: appPassword },
      },
    );
  } else {
    check(rolePresent === 'true', 'The application database role state is unknown');
  }
  step('verify PostgreSQL application socket login');
  const appLogin = await userRun(
    service,
    '/usr/bin/psql',
    ['-X', '-qAtw', '-h', path.join(socketRoot, 'socket'), '-U', 'codexia', '-d', 'codexia', '-c', 'SELECT current_user'],
    {
      env: { ...userEnvironment(service), PGPASSWORD: appPassword },
    },
  );
  check(appLogin.stdout === 'codexia', 'The application PostgreSQL login could not be verified');
  return { socketRoot, layout, dbPresence, networkPresence, volumePresence, adminPassword, appPassword };
}

async function stateBackend(service, socketRoot, adminPassword, appPassword) {
  step('converge the OpenTofu State backend');
  const helper = path.join(postgresRoot, 'state-backend-files.py');
  const directoryPath = path.join(service.home, stateHome);
  await directory(directoryPath, { uid: service.uid, gid: service.gid, mode: 0o700, create: true });
  const python = '/usr/bin/python3';
  const state = args => userRun(service, python, ['-I', helper, ...args]);
  const files = await state(['ensure', directoryPath]);
  check(files.stdout === 'UNCHANGED' || files.stdout.startsWith('CREATED'), 'State credentials could not be safely prepared');
  const password = await state(['password', directoryPath]);
  check(/^[a-f0-9]{64}$/u.test(password.stdout), 'The State role password file is malformed');
  const sql = await readFile(path.join(postgresRoot, 'provision-state-database.sql'), 'utf8');
  const result = await userRun(
    service,
    '/usr/bin/psql',
    ['-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-h', path.join(socketRoot, 'socket'), '-U', 'codexia_admin', '-d', 'postgres'],
    {
      input: sql,
      env: { ...userEnvironment(service), PGPASSWORD: adminPassword, PG_STATE_PASSWORD: password.stdout },
    },
  );
  check(
    ['STATE_BACKEND_CHANGED', 'STATE_BACKEND_UNCHANGED'].includes(result.stdout),
    'The State backend SQL did not return its canonical result',
  );
  const login = await userRun(
    service,
    '/usr/bin/psql',
    [
      '-X',
      '-qAtw',
      '-h',
      path.join(socketRoot, 'socket'),
      '-U',
      'codexia_state',
      '-d',
      'tofu_state',
      '-c',
      "SELECT current_user || ':' || has_database_privilege(current_user, 'codexia', 'CONNECT')::text",
    ],
    {
      env: { ...userEnvironment(service), PGPASSFILE: path.join(directoryPath, 'state.pgpass') },
    },
  );
  check(login.stdout === 'codexia_state:false', 'The State role cannot be verified or has product CONNECT access');
  const app = await userRun(
    service,
    '/usr/bin/psql',
    ['-X', '-qAtw', '-h', path.join(socketRoot, 'socket'), '-U', 'codexia', '-d', 'tofu_state', '-c', 'SELECT 1'],
    {
      allow: [0, 2],
      env: { ...userEnvironment(service), PGPASSWORD: appPassword, LC_ALL: 'C' },
    },
  );
  check(
    app.code !== 0 && app.stderr.includes('permission denied for database'),
    'The product role was not specifically denied CONNECT to the State database',
  );
  try {
    await userRun(
      service,
      '/usr/bin/psql',
      ['-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-h', `${socketRoot}/socket`, '-U', 'codexia_admin', '-d', 'codexia'],
      {
        input: await readFile(path.join(postgresRoot, 'verify-roles.sql'), 'utf8'),
        env: { ...userEnvironment(service), PGPASSWORD: adminPassword },
      },
    );
  } catch {
    throw new HostFailure('The PostgreSQL administrator and application role contract failed');
  }
}

function validateRequest(request) {
  check(
    request && typeof request === 'object' && request.baseRuntimeApproved === true,
    'Base runtime convergence requires the existing approved bootstrap operation',
  );
  check(typeof request.databaseInitializationApproved === 'boolean', 'The database initialization approval is missing');
  check(typeof request.connectorDeferred === 'boolean', 'The management Tunnel verification decision is missing');
  check(
    Number.isSafeInteger(request.hostLockHolderPid) && request.hostLockHolderPid > 1,
    'Base runtime convergence requires the existing deployment host lock',
  );
  check(
    typeof request.databaseImage === 'string' && /postgres:18\.[0-9]+-bookworm@sha256:[a-f0-9]{64}$/u.test(request.databaseImage),
    'The repository PostgreSQL image pin is invalid',
  );
  if (request.expectedAbsentDatabase !== null && request.expectedAbsentDatabase !== undefined) {
    check(
      request.databaseInitializationApproved === true && request.authRuntimeApproved === true && request.ownerSetupInstallIntent === true,
      'Missing application database recovery requires the existing approved R4 installation plan',
    );
    check(
      /^(?:absent|[1-9][0-9]{0,19})$/u.test(String(request.expectedAbsentDatabase)),
      'The approved PostgreSQL cluster identity is invalid',
    );
    check(
      request.target &&
        /^[A-Za-z0-9-]+\/codexia$/u.test(request.target.repository ?? '') &&
        /^[1-9][0-9]*$/u.test(String(request.target.repositoryId)) &&
        /^[1-9][0-9]*$/u.test(String(request.target.ownerId)),
      'The approved repository identity is missing',
    );
  }
}

async function convergeForService(request, service) {
  const lockPath = path.join(service.home, '.local/state/codexia-deploy/host.lock');
  await run('/usr/bin/python3', [
    '-I',
    path.join(repositoryRoot, 'deploy/ansible/host-lock-held.py'),
    lockPath,
    String(request.hostLockHolderPid),
  ]);
  const secrets = await preflightBase(service, request);
  await gateSetup(service, request);
  if (request.expectedAbsentDatabase !== null && request.expectedAbsentDatabase !== undefined) {
    await userRun(
      service,
      '/usr/bin/python3',
      ['-I', path.join(postgresRoot, 'reset-absent-app-database.py'), String(request.expectedAbsentDatabase)],
      {
        env: {
          ...userEnvironment(service),
          CODEXIA_TARGET_REPOSITORY: request.target.repository,
          CODEXIA_TARGET_REPOSITORY_ID: String(request.target.repositoryId),
          CODEXIA_TARGET_OWNER_ID: String(request.target.ownerId),
          CODEXIA_IMAGE_REPOSITORY: `ghcr.io/${request.target.repository.split('/')[0].toLowerCase()}/codexia-backend`,
          CODEXIA_HOST_LOCK_HOLDER_PID: String(request.hostLockHolderPid),
          CODEXIA_HOST_LOCK_VERIFIER: path.join(repositoryRoot, 'deploy/ansible/host-lock-held.py'),
        },
      },
    );
  }
  const database = await databaseRuntime(service, request, secrets);
  await stateBackend(service, database.socketRoot, database.adminPassword, database.appPassword);
  const gate = await run('/usr/local/sbin/codexia-api-gate', ['status'], { allow: [0, 1] });
  check(gate.code === 0 && ['open', 'closed'].includes(gate.stdout), 'The existing API requires a canonical publication gate');
  if (request.expectedAbsentDatabase !== null && request.expectedAbsentDatabase !== undefined)
    check(gate.stdout === 'closed', 'The API publication gate is not closed');
  return { outcome: 'BASE_RUNTIME_VERIFIED', state: 'ready', gate: gate.stdout, postgres: 'ready', stateBackend: 'ready' };
}

export async function convergeBaseRuntime(request) {
  check(process.getuid?.() === 0, 'Base runtime convergence requires the existing approved R4 privilege lease');
  validateRequest(request);
  const service = await account('codexia');
  check(service, 'The rootless service account is absent');
  const contract = JSON.parse(await readFile(path.join(repositoryRoot, 'deploy/product-contract.json'), 'utf8'));
  check(
    service.uid === contract.serviceUid && service.gid === contract.serviceGid && service.home === '/home/codexia',
    'The rootless service account differs from the product contract',
  );
  return convergeForService(request, service);
}

/** Test-only identity injection for disposable integration hosts; production enters only through convergeBaseRuntime. */
export async function convergeBaseRuntimeForFixture(request, fixtureUser) {
  check(process.getuid?.() === 0, 'Base runtime fixture requires root inside an isolated test runner');
  check(
    process.env.GITHUB_ACTIONS === 'true' && ['base-integration', 'push-app-lifecycle'].includes(process.env.CODEXIA_DISPOSABLE_HOST),
    'Base runtime fixture identity is available only to the isolated deployment CI jobs',
  );
  check(
    typeof fixtureUser === 'string' && fixtureUser === process.env.CODEXIA_SERVICE_USER,
    'The base runtime fixture identity is not explicit',
  );
  validateRequest(request);
  const service = await account(fixtureUser);
  check(service && service.home === `/home/${fixtureUser}`, 'The disposable rootless service account is absent or noncanonical');
  return convergeForService(request, service);
}
