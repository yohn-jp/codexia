// Converge the fixed host baseline and management connector through Ubuntu's native tools.
// Every operation is a fixed executable with an argument array; no Ansible or shell is involved.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, HostFailure, run, step } from './common.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const contract = JSON.parse(await fs.readFile(path.join(root, 'deploy/product-contract.json'), 'utf8'));
const connector = JSON.parse(await fs.readFile(path.join(root, 'deploy/connector.json'), 'utf8'));
const serviceUser = 'codexia';
const serviceUid = contract.serviceUid;
const serviceGid = contract.serviceGid;
const serviceHome = `/home/${serviceUser}`;
const lifecycleFixtureUid = 22001;
const lifecycleFixtureGid = 22001;
const packageMinimums = Object.freeze({ podman: '5.7', nodejs: '22' });
const hostPackages = Object.freeze([
  'podman',
  'nodejs',
  'uidmap',
  'netavark',
  'aardvark-dns',
  'passt',
  'slirp4netns',
  'fuse-overlayfs',
  'dbus-user-session',
  'age',
  'jq',
  'iproute2',
  'util-linux',
  'ca-certificates',
  'acl',
  'curl',
  'openssl',
  'postgresql-client',
]);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const sameBytes = (a, b) => Buffer.from(a).equals(Buffer.from(b));
const serviceStartPolicy = Buffer.from('#!/bin/sh\nexit 101\n');

async function openRegularFileNoFollow(file, description) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') throw new HostFailure(`${description} is linked`);
    throw error;
  }
  try {
    const info = await handle.stat();
    check(info.isFile(), `${description} is not a regular file`);
    return { info, bytes: await handle.readFile() };
  } finally {
    await handle.close();
  }
}

export function validateServiceIdentityRecords({ byName, byUid, groupByGid, uid = serviceUid, gid = serviceGid, home = serviceHome }) {
  check(byName !== null && byUid !== null && byName === byUid, 'Service UID/name is absent, occupied or mismatched');
  check(groupByGid !== null, 'Service GID is absent or occupied by an invalid group');
  const service = parsePasswd(byName, serviceUser, uid, home);
  const group = parseGroup(groupByGid, gid);
  check(group.name === serviceUser, 'Service primary group name differs from the product contract');
  check(service.gid === group.gid, 'Service account primary group differs from the product contract');
  return { service, group };
}

function parsePasswd(line, expectedName, expectedUid, expectedHome = serviceHome) {
  const fields = line.split(':');
  check(
    fields.length === 7 && fields[0] === expectedName && Number(fields[2]) === expectedUid,
    'Service account identity differs from the product contract',
  );
  check(
    Number.isSafeInteger(Number(fields[3])) && fields[5] === expectedHome,
    'Service account group or home differs from the product contract',
  );
  return { name: fields[0], uid: Number(fields[2]), gid: Number(fields[3]), home: fields[5] };
}

function parseGroup(line, expectedGid) {
  const fields = line.split(':');
  check(
    fields.length === 4 && /^[a-z_][a-z0-9_-]{0,31}$/u.test(fields[0]) && Number(fields[2]) === expectedGid,
    'Service primary group differs from the product contract',
  );
  return { name: fields[0], gid: Number(fields[2]) };
}

export function validateSubordinateRanges(text, user, uid, primaryId) {
  const ranges = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const fields = line.split(':');
    check(fields.length === 3 && fields[0] && fields.slice(1).every(value => /^[0-9]+$/u.test(value)), 'Malformed subordinate-ID entry');
    const [owner, startText, countText] = fields;
    const start = Number(startText);
    const count = Number(countText);
    check(
      Number.isSafeInteger(start) && Number.isSafeInteger(count) && start >= 0 && count >= 1 && start + count <= 2 ** 32 - 1,
      'Invalid subordinate-ID interval',
    );
    ranges.push({ owner, start, end: start + count });
  }
  const own = ranges.filter(row => row.owner === user || row.owner === String(uid));
  check(
    own.some(row => row.end - row.start >= 65536),
    'Service account lacks a contiguous 65536-ID mapping',
  );
  for (const mapping of own) {
    check(
      mapping.start >= 65536 && !(mapping.start <= primaryId && primaryId < mapping.end),
      'Service subordinate-ID mapping overlaps reserved or primary IDs',
    );
    check(
      !ranges.some(other => other !== mapping && mapping.start < other.end && other.start < mapping.end),
      'Service subordinate-ID mapping overlaps another mapping',
    );
  }
}

async function getent(database, key) {
  const result = await run('/usr/bin/getent', [database, String(key)], { allow: [0, 2] });
  return result.code === 0 ? result.stdout : null;
}

async function validateIdentity({ uid = serviceUid, gid = serviceGid, home: expectedHome = serviceHome } = {}) {
  check(
    Number.isSafeInteger(uid) &&
      uid >= 1000 &&
      uid < 65534 &&
      Number.isSafeInteger(gid) &&
      gid >= 1000 &&
      gid < 65534 &&
      expectedHome === serviceHome,
    'Service identity differs from the fixed host contract',
  );
  step('Validate Ubuntu platform, identity and rootless mappings');
  const osRelease = await fs.readFile('/etc/os-release', 'utf8');
  const values = Object.fromEntries(
    osRelease
      .split('\n')
      .map(line => /^([A-Z_]+)="?([^"\n]*)"?$/u.exec(line))
      .filter(Boolean)
      .map(match => [match[1], match[2]]),
  );
  check(values.ID === 'ubuntu' && values.VERSION_ID === '26.04' && os.arch() === 'x64', 'Unsupported host platform');
  check((await fs.stat('/run/systemd/system').catch(() => null))?.isDirectory(), 'systemd is required');
  check((await fs.stat('/sys/fs/cgroup/cgroup.controllers').catch(() => null))?.isFile(), 'cgroup v2 is required');

  const [byName, byUid, groupByName, groupByGid, subuid, subgid] = await Promise.all([
    getent('passwd', serviceUser),
    getent('passwd', uid),
    getent('group', serviceUser),
    getent('group', gid),
    fs.readFile('/etc/subuid', 'utf8'),
    fs.readFile('/etc/subgid', 'utf8'),
  ]);
  check(groupByName !== null && groupByName === groupByGid, 'Service primary group name/GID is occupied or mismatched');
  const { service, group } = validateServiceIdentityRecords({ byName, byUid, groupByGid, uid, gid, home: expectedHome });
  const home = await fs.lstat(service.home).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  check(
    home?.isDirectory() && !home.isSymbolicLink() && home.uid === service.uid && home.gid === group.gid && (home.mode & 0o777) === 0o700,
    'Service home is missing, linked, not private or not owned by the declared identity',
  );
  validateSubordinateRanges(subuid, service.name, service.uid, service.uid);
  validateSubordinateRanges(subgid, service.name, service.uid, service.gid);
  return { service, group };
}

async function installedPackages() {
  const result = await run('/usr/bin/dpkg-query', ['-W', `-f=\${binary:Package}\t\${Version}\t\${db:Status-Abbrev}\n`]);
  const packages = new Map();
  for (const line of result.stdout.split('\n')) {
    const [name, version, status] = line.split('\t');
    if (name && version && status?.startsWith('ii')) packages.set(name.split(':')[0], version);
  }
  return packages;
}

export async function withServiceStartsBlocked(file, operation) {
  let handle;
  try {
    handle = await fs.open(file, 'wx', 0o755);
  } catch (error) {
    if (error.code === 'EEXIST') throw new HostFailure('An existing policy-rc.d requires explicit maintenance; it was not changed');
    throw error;
  }
  const created = await handle.stat();
  let policyReady = false;
  try {
    await handle.writeFile(serviceStartPolicy);
    await handle.sync();
    await handle.chmod(0o755);
    policyReady = true;
    await handle.close();
    handle = null;
    return await operation();
  } finally {
    await handle?.close().catch(() => {});
    const current = await openRegularFileNoFollow(file, 'Temporary package service-start policy');
    if (current) {
      check(
        current.info.dev === created.dev && current.info.ino === created.ino,
        'Temporary package service-start policy changed; refusing to remove an unrecognized file',
      );
      if (policyReady) check(sameBytes(current.bytes, serviceStartPolicy), 'Temporary package service-start policy content changed');
      const latest = await fs.lstat(file).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
      check(latest?.dev === created.dev && latest?.ino === created.ino, 'Temporary package service-start policy changed before cleanup');
      await fs.unlink(file);
    }
  }
}

async function requireVersion(binary, minimum, prefix) {
  const result = await run(binary, ['--version']);
  const actual = result.stdout.match(prefix);
  check(
    actual && (await run('/usr/bin/dpkg', ['--compare-versions', actual[1], 'ge', minimum], { allow: [0, 1] })).code === 0,
    `${path.basename(binary)} is below the supported version`,
  );
}

async function convergePackages() {
  step('Inspect and install only missing host packages');
  let packages = await installedPackages();
  for (const [name, minimum] of Object.entries(packageMinimums)) {
    const version = packages.get(name);
    if (version)
      check(
        (await run('/usr/bin/dpkg', ['--compare-versions', version, 'ge', minimum], { allow: [0, 1] })).code === 0,
        `Installed ${name} is below the supported version`,
      );
  }
  const missing = hostPackages.filter(name => !packages.has(name));
  if (missing.length) {
    await run('/usr/bin/apt-get', ['-o', 'DPkg::Lock::Timeout=60', 'update'], { timeout: 600_000 });
    await withServiceStartsBlocked('/usr/sbin/policy-rc.d', () =>
      run(
        '/usr/bin/apt-get',
        ['-o', 'DPkg::Lock::Timeout=60', 'install', '--yes', '--no-install-recommends', '--no-remove', '--no-upgrade', '--', ...missing],
        {
          timeout: 900_000,
          env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', DEBIAN_FRONTEND: 'noninteractive', NEEDRESTART_MODE: 'l' },
        },
      ),
    );
    packages = await installedPackages();
  }
  check(
    hostPackages.every(name => packages.has(name)),
    'Required host packages remain missing after APT installation',
  );
  await requireVersion('/usr/bin/podman', '5.7.0', /^podman version ([0-9]+\.[0-9]+\.[0-9]+)/u);
  await requireVersion('/usr/bin/node', '22.0.0', /^v([0-9]+\.[0-9]+\.[0-9]+)/u);
  const quadlet = await fs.stat('/usr/lib/systemd/user-generators/podman-user-generator').catch(() => null);
  check(quadlet?.isFile() && (quadlet.mode & 0o111) !== 0, 'Rootless Quadlet generator is unavailable');
}

async function guardBeforeLinger(service) {
  const result = await run('/usr/bin/systemctl', ['is-active', `user@${service.uid}.service`], { allow: null });
  check([0, 3, 4].includes(result.code), 'Could not observe the service user manager before enabling linger');
  if (result.code === 0) return;
  for (const relative of ['.config/containers/systemd', '.config/systemd/user']) {
    const unitDirectory = path.join(service.home, relative);
    const observed = await fs.lstat(unitDirectory).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    check(!observed, 'Existing user units with an inactive user manager require explicit maintenance');
  }
}

async function convergeLinger(service) {
  step('Enable and verify systemd lingering without adopting existing user units');
  const existing = await run('/usr/bin/loginctl', ['show-user', service.name, '--property=Linger', '--value'], { allow: null });
  check(existing.code === 0 || existing.code === 1, 'Could not observe systemd linger state');
  if (existing.stdout.trim() !== 'yes') {
    await guardBeforeLinger(service);
    await run('/usr/bin/loginctl', ['enable-linger', service.name]);
  }
  const deadline = Date.now() + 20_000;
  while (true) {
    const active = await run('/usr/bin/systemctl', ['is-active', `user@${service.uid}.service`], { allow: null });
    if (active.code === 0 && active.stdout.trim() === 'active') break;
    check([3, 4].includes(active.code) && Date.now() < deadline, 'The service user manager did not become active');
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const verified = await run('/usr/bin/loginctl', ['show-user', service.name, '--property=Linger', '--value']);
  check(verified.stdout.trim() === 'yes', 'Systemd linger is not enabled');
  const env = {
    PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: service.home,
    USER: service.name,
    LOGNAME: service.name,
    XDG_CONFIG_HOME: `${service.home}/.config`,
    XDG_DATA_HOME: `${service.home}/.local/share`,
    XDG_STATE_HOME: `${service.home}/.local/state`,
    XDG_RUNTIME_DIR: `/run/user/${service.uid}`,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${service.uid}/bus`,
    LANG: 'C.UTF-8',
  };
  await run(
    '/usr/bin/setpriv',
    [`--reuid=${service.uid}`, `--regid=${service.gid}`, '--init-groups', '/usr/bin/systemctl', '--user', 'show', '--property=Version'],
    { env },
  );
}

function parsePublicKey(value) {
  check(
    typeof value === 'string' && /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( [^\r\n]+)?$/u.test(value),
    'Expected one OpenSSH Ed25519 deployment public key',
  );
  return value;
}

async function authorizedKey(service, input) {
  if (input === undefined) return;
  const key = parsePublicKey(input);
  await run('/usr/bin/ssh-keygen', ['-l', '-f', '-'], { input: `${key}\n` });
  const directory = path.join(service.home, '.ssh');
  let info = await fs.lstat(directory).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (!info) {
    await fs.mkdir(directory, { mode: 0o700 });
    await fs.chown(directory, service.uid, service.gid);
    info = await fs.lstat(directory);
  }
  check(
    info.isDirectory() && !info.isSymbolicLink() && info.uid === service.uid && info.gid === service.gid && (info.mode & 0o777) === 0o700,
    'Existing SSH directory is not the private service directory',
  );
  const file = path.join(directory, 'authorized_keys');
  const current = await openRegularFileNoFollow(file, 'Existing authorized_keys');
  check(
    !current || (current.info.uid === service.uid && current.info.gid === service.gid && (current.info.mode & 0o777) === 0o600),
    'Existing authorized_keys is not a protected regular service file',
  );
  const original = current ? current.bytes.toString('utf8') : '';
  const begin = '# BEGIN Codexia protected deployment key';
  const end = '# END Codexia protected deployment key';
  const begins = original.split('\n').filter(line => line === begin).length;
  const ends = original.split('\n').filter(line => line === end).length;
  check(begins === ends && begins <= 1, 'Existing managed SSH key block is ambiguous');
  const block = `${begin}\nrestrict ${key}\n${end}`;
  let next;
  if (begins === 0) next = `${original}${original && !original.endsWith('\n') ? '\n' : ''}${block}\n`;
  else {
    const start = original.indexOf(begin);
    const finish = original.indexOf(end, start) + end.length;
    check(finish >= end.length, 'Existing managed SSH key block is incomplete');
    next = `${original.slice(0, start)}${block}${original.slice(finish)}`;
  }
  if (next === original) return;
  const staged = path.join(directory, `.authorized_keys.${process.pid}.${randomUUID()}.new`);
  let created = false;
  try {
    const handle = await fs.open(staged, 'wx', 0o600);
    created = true;
    try {
      await handle.writeFile(next);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.chown(staged, service.uid, service.gid);
    if (current) {
      const latest = await fs.lstat(file).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
      check(
        latest?.dev === current.info.dev && latest?.ino === current.info.ino,
        'Existing authorized_keys changed during the protected update',
      );
      await fs.rename(staged, file);
    } else await fs.link(staged, file);
  } finally {
    if (created) await fs.rm(staged, { force: true });
  }
}

async function convergeHost(identity, deployPublicKey) {
  const { service } = await validateIdentity(identity);
  await guardBeforeLinger(service);
  await convergePackages();
  await authorizedKey(service, deployPublicKey);
  await convergeLinger(service);
  return { host: 'ready', service: { uid: service.uid, gid: service.gid, home: service.home } };
}

export async function configureHost({ deployPublicKey } = {}) {
  return convergeHost({ uid: serviceUid, gid: serviceGid, home: serviceHome }, deployPublicKey);
}

/** The app lifecycle fixture uses isolated IDs because GitHub's runner owns product UID 1001. */
export async function configureHostForLifecycleFixture({ deployPublicKey } = {}) {
  check(process.env.CODEXIA_DISPOSABLE_HOST === 'push-app-lifecycle', 'Lifecycle host setup requires its disposable-runner marker');
  return convergeHost({ uid: lifecycleFixtureUid, gid: lifecycleFixtureGid, home: serviceHome }, deployPublicKey);
}

async function protectedPath(file, kind) {
  const info = await fs.lstat(file).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (!info) return null;
  check(kind === 'directory' ? info.isDirectory() : info.isFile(), `Existing connector path has the wrong type: ${path.basename(file)}`);
  check(
    !info.isSymbolicLink() && info.uid === 0 && info.gid === 0 && !(info.mode & 0o022),
    `Existing connector path is not protected: ${path.basename(file)}`,
  );
  return info;
}

async function mkdirRoot(directory, mode) {
  const current = await protectedPath(directory, 'directory');
  if (current) {
    check((current.mode & 0o777) === mode, `Existing connector directory has an unexpected mode: ${path.basename(directory)}`);
    return;
  }
  await fs.mkdir(directory, { mode });
  await fs.chown(directory, 0, 0);
}

async function installNewFile(file, bytes, mode) {
  const temporary = `${path.dirname(file)}/.${path.basename(file)}.${process.pid}.${randomUUID()}.new`;
  const handle = await fs.open(temporary, 'wx', mode);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.chmod(temporary, mode);
  await fs.chown(temporary, 0, 0);
  try {
    await fs.link(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function downloadConnector() {
  const url = new URL(connector.url);
  const expectedUrl = `https://github.com/cloudflare/cloudflared/releases/download/${connector.version}/cloudflared-linux-amd64`;
  check(
    connector.format === 'codexia-connector/v1' &&
      /^\d+\.\d+\.\d+$/u.test(connector.version) &&
      connector.url === expectedUrl &&
      url.protocol === 'https:' &&
      url.hostname === 'github.com' &&
      /^[a-f0-9]{64}$/u.test(connector.sha256),
    'Pinned connector declaration is invalid',
  );
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
  check(
    response.ok &&
      response.url.startsWith('https://') &&
      ['github.com', 'release-assets.githubusercontent.com'].includes(new URL(response.url).hostname),
    'Pinned connector download failed',
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  check(bytes.length > 0 && bytes.length <= 150 * 1024 * 1024 && sha256(bytes) === connector.sha256, 'Pinned connector checksum differs');
  return bytes;
}

async function readyConnector() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const active = await run('/usr/bin/systemctl', ['is-active', 'codexia-cloudflared.service'], { allow: null });
    check(active.code === 0 && active.stdout.trim() === 'active', 'The management connector service is not active');
    const response = await fetch('http://127.0.0.1:2000/ready', { signal: AbortSignal.timeout(2_000) }).catch(() => null);
    if (response?.status === 200) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new HostFailure('The management connector readiness endpoint did not become ready');
}

/** Read-only connector contract used before Ansible's retained base-maintenance stage. */
export async function verifyConnector() {
  step('Verify the installed connector pin and readiness');
  const unitFile = path.join(root, 'deploy/systemd/codexia-cloudflared.service');
  const unit = await fs.readFile(unitFile);
  const unitTarget = '/etc/systemd/system/codexia-cloudflared.service';
  const binaryTarget = '/usr/bin/cloudflared';
  const unitInfo = await protectedPath(unitTarget, 'file');
  const binaryInfo = await protectedPath(binaryTarget, 'file');
  check(
    unitInfo && (unitInfo.mode & 0o777) === 0o644 && sameBytes(await fs.readFile(unitTarget), unit),
    'The installed connector unit differs from the canonical source',
  );
  check(
    binaryInfo && sha256(await fs.readFile(binaryTarget)) === connector.sha256,
    'The installed connector binary differs from the pinned release',
  );
  const version = await run(binaryTarget, ['version']);
  check(
    version.stdout.startsWith(`cloudflared version ${connector.version}( `) ||
      version.stdout.startsWith(`cloudflared version ${connector.version} `),
    'Installed connector version differs from the pin',
  );
  await readyConnector();
  return { connector: 'ready', version: connector.version, unitSha256: sha256(unit) };
}

export async function installConnector({ token } = {}) {
  check(
    typeof token === 'string' && token.length > 0 && token.length <= 4096 && /^[\x21-\x7e]+$/u.test(token),
    'The approved Tunnel credential is invalid',
  );
  step('Validate connector parents and existing files');
  for (const directory of ['/usr/bin', '/etc/systemd/system']) await protectedPath(directory, 'directory');
  if (!(await protectedPath('/etc/codexia', 'directory'))) await mkdirRoot('/etc/codexia', 0o755);
  const unitFile = path.join(root, 'deploy/systemd/codexia-cloudflared.service');
  const unit = await fs.readFile(unitFile);
  const unitTarget = '/etc/systemd/system/codexia-cloudflared.service';
  const binaryTarget = '/usr/bin/cloudflared';
  const credentialDirectory = '/etc/codexia/cloudflared';
  const tokenTarget = path.join(credentialDirectory, 'tunnel.token');
  const credentialDirectoryInfo = await protectedPath(credentialDirectory, 'directory');
  if (credentialDirectoryInfo)
    check((credentialDirectoryInfo.mode & 0o777) === 0o700, 'Existing connector credential directory is not private');
  const unitInfo = await protectedPath(unitTarget, 'file');
  if (unitInfo)
    check(
      (unitInfo.mode & 0o777) === 0o644 && sameBytes(await fs.readFile(unitTarget), unit),
      'Existing connector unit differs from the canonical source',
    );
  const binaryInfo = await protectedPath(binaryTarget, 'file');
  if (binaryInfo)
    check(sha256(await fs.readFile(binaryTarget)) === connector.sha256, 'Existing cloudflared binary differs from the pinned release');
  const tokenDigest = sha256(Buffer.from(token));
  const tokenInfo = await protectedPath(tokenTarget, 'file');
  if (tokenInfo)
    check(
      (tokenInfo.mode & 0o777) === 0o600 && sha256(await fs.readFile(tokenTarget)) === tokenDigest,
      'Existing Tunnel credential differs from approved State',
    );

  step('Install only missing certified connector files');
  if (!binaryInfo) await installNewFile(binaryTarget, await downloadConnector(), 0o755);
  if (!unitInfo) await installNewFile(unitTarget, unit, 0o644);
  await mkdirRoot(credentialDirectory, 0o700);
  if (!tokenInfo) await installNewFile(tokenTarget, Buffer.from(token), 0o600);
  const version = await run(binaryTarget, ['version']);
  check(
    version.stdout.startsWith(`cloudflared version ${connector.version}( `) ||
      version.stdout.startsWith(`cloudflared version ${connector.version} `),
    'Installed connector version differs from the pin',
  );
  step('Reload systemd and verify connector readiness');
  await run('/usr/bin/systemctl', ['daemon-reload']);
  await run('/usr/bin/systemctl', ['enable', '--now', 'codexia-cloudflared.service'], { timeout: 90_000 });
  return verifyConnector();
}

export const connectorPin = Object.freeze({
  version: connector.version,
  sha256: connector.sha256,
  unitSha256: sha256(await fs.readFile(path.join(root, 'deploy/systemd/codexia-cloudflared.service'))),
});
