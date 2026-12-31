// Shared primitives of the programs that run on the deployment target (locally, or staged over the pinned SSH).
// Command output never leaves through an error: only the fixed messages authored here are reported.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

export class HostFailure extends Error {}

const pinnedAssetHosts = new Set(['github.com', 'release-assets.githubusercontent.com']);
const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

export function check(condition, message) {
  if (!condition) throw new HostFailure(message);
}

export function sha256Matches(bytes, expected) {
  return /^[a-f0-9]{64}$/u.test(expected ?? '') && sha256Hex(bytes) === expected;
}

/** Fetch one fixed HTTPS asset, bound its size and verify its declared digest before returning any bytes. */
export async function downloadPinnedAsset(url, expectedSha256, { fetchAsset = fetch, maxBytes } = {}) {
  let declared;
  try {
    declared = new URL(url);
  } catch {
    throw new HostFailure('Pinned asset declaration is invalid');
  }
  check(
    declared.protocol === 'https:' && pinnedAssetHosts.has(declared.hostname) && Number.isSafeInteger(maxBytes) && maxBytes > 0,
    'Pinned asset declaration is invalid',
  );
  check(/^[a-f0-9]{64}$/u.test(expectedSha256 ?? ''), 'Pinned asset checksum declaration is invalid');
  let response;
  try {
    response = await fetchAsset(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
  } catch {
    throw new HostFailure('Pinned asset download failed');
  }
  let finalUrl;
  try {
    finalUrl = new URL(response.url);
  } catch {
    throw new HostFailure('Pinned asset download failed');
  }
  check(response.ok && finalUrl.protocol === 'https:' && pinnedAssetHosts.has(finalUrl.hostname), 'Pinned asset download failed');
  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch {
    throw new HostFailure('Pinned asset download failed');
  }
  check(bytes.length > 0 && bytes.length <= maxBytes, 'Pinned asset has an invalid size');
  check(sha256Matches(bytes, expectedSha256), 'Pinned asset checksum differs');
  return bytes;
}

export const step = name => process.stderr.write(`CODEXIA_STEP ${name}\n`);

/** Fixed executable and argument array, no shell. `allow: null` returns every exit code to the caller. */
export function run(file, args, { env = process.env, input, allow = [0], timeout = 0, binary = false } = {}) {
  const cwd = env.HOME ?? undefined;
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], timeout });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', part => stdout.push(part));
    child.stderr.on('data', part => stderr.push(part));
    child.on('error', error => reject(new HostFailure(`${basename(file)} could not start (${error.code})`)));
    child.on('close', (code, signal) => {
      const output = Buffer.concat(stdout);
      const result = { code, stdout: binary ? output : output.toString('utf8').trim(), stderr: Buffer.concat(stderr).toString('utf8') };
      if (allow === null ? signal === null : allow.includes(code)) resolve(result);
      else reject(new HostFailure(`${basename(file)} ${args[0] ?? ''} failed (${signal ?? `exit ${code}`})`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export async function account(name, execute = run) {
  const { code, stdout } = await execute('getent', ['passwd', name], { allow: [0, 2] });
  if (code !== 0) return null;
  const fields = stdout.split(':');
  check(
    fields.length === 7 && fields[0] === name && Number(fields[2]) > 0 && fields[5].startsWith('/'),
    'The service account record is not canonical',
  );
  return { name, uid: Number(fields[2]), gid: Number(fields[3]), home: fields[5] };
}

export function imageRepository(repository) {
  const owner = /^([A-Za-z0-9-]+)\/codexia$/u.exec(repository ?? '')?.[1];
  return owner ? `ghcr.io/${owner.toLowerCase()}/codexia-backend` : '';
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
export const imagePattern = repository => new RegExp(`^${escapeRegExp(repository)}@sha256:[a-f0-9]{64}$`, 'u');

export function targetEnvironment(target) {
  check(
    imageRepository(target?.repository) && /^[1-9][0-9]*$/u.test(`${target.repositoryId}`) && /^[1-9][0-9]*$/u.test(`${target.ownerId}`),
    'The deployment target identity is invalid',
  );
  return {
    CODEXIA_TARGET_REPOSITORY: target.repository,
    CODEXIA_TARGET_REPOSITORY_ID: `${target.repositoryId}`,
    CODEXIA_TARGET_OWNER_ID: `${target.ownerId}`,
    CODEXIA_IMAGE_REPOSITORY: imageRepository(target.repository),
  };
}

const inherited = ['PATH', 'LANG', 'LC_ALL', 'CODEXIA_DISPOSABLE_HOST'];
export const baseEnvironment = (source = process.env) =>
  Object.fromEntries(inherited.filter(key => source[key] !== undefined).map(key => [key, source[key]]));

/** The rootless runtime environment of the service account's own user manager. */
export const userEnvironment = ({ username, shell, home, uid }) => ({
  ...(username ? { USER: username, LOGNAME: username } : {}),
  ...(shell ? { SHELL: shell } : {}),
  HOME: home,
  XDG_CONFIG_HOME: `${home}/.config`,
  XDG_DATA_HOME: `${home}/.local/share`,
  XDG_STATE_HOME: `${home}/.local/state`,
  XDG_RUNTIME_DIR: `/run/user/${uid}`,
  DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus`,
});

export const lockEnvironment = (holderPid, verifier) =>
  holderPid ? { CODEXIA_HOST_LOCK_HOLDER_PID: `${holderPid}`, CODEXIA_HOST_LOCK_VERIFIER: verifier } : {};

export const statOf = file =>
  lstat(file).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw new HostFailure(`${basename(file)} cannot be inspected (${error.code})`);
  });

export async function hostDirectory(file, { uid, gid, mode, create = false } = {}) {
  let info = await statOf(file);
  if (!info && create) {
    await mkdir(file, { mode: mode ?? 0o700, recursive: false });
    // The mode is part of the contract and must not depend on the caller's umask.
    const handle = await open(file, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (uid !== undefined) await handle.chown(uid, gid);
      await handle.chmod(mode ?? 0o700);
    } finally {
      await handle.close();
    }
    info = await lstat(file);
  }
  if (!info) return false;
  check(info.isDirectory(), `A host directory has an unexpected type: ${file}`);
  if (uid !== undefined) check(info.uid === uid && info.gid === gid, `A host directory has an unexpected owner: ${file}`);
  if (mode !== undefined) check((info.mode & 0o777) === mode, `A host directory has unexpected permissions: ${file}`);
  // Without a fixed mode, only others' write is refused: the owner check already limits group write to the service's own
  // primary group, and distribution umask 002 leaves such directories 0775.
  else check((info.mode & 0o002) === 0, `A host directory has unexpected permissions: ${file}`);
  return true;
}

/**
 * A parent directory the service account shares with other tools (`~/.local`, `~/.config`). Distribution umask 002
 * leaves these 0775 for the account's own primary group, so only others' or a foreign group's write is refused.
 */
export async function sharedDirectory(directory, { uid, gid }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  check(
    info.isDirectory() && info.uid === uid && (info.mode & 0o002) === 0 && ((info.mode & 0o020) === 0 || info.gid === gid),
    `A shared account directory has unsafe owner, type or mode: ${basename(directory)}`,
  );
}

export async function privateDirectory(path, uid) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  check(
    info.isDirectory() && info.uid === uid && (info.mode & 0o777) === 0o700,
    'A protected account directory has unsafe owner, type or mode',
  );
}

export async function readProtectedFile(file, uid, mode) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ELOOP') throw new HostFailure('A protected file is a symlink');
    throw new HostFailure('A protected file cannot be opened');
  }
  try {
    const info = await handle.stat();
    check(info.isFile() && info.uid === uid && (info.mode & 0o777) === mode, 'A protected file has unsafe owner, type or mode');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function inspectProtectedFile(file, uid, mode) {
  try {
    const info = await lstat(file);
    check(info.isFile() && info.uid === uid && (info.mode & 0o777) === mode, 'An existing protected file has unsafe owner, type or mode');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/** Atomic placement: an identical regular file with the same mode is left untouched. */
export async function installFile(destination, content, mode) {
  const bytes = Buffer.from(content);
  const current = await statOf(destination);
  if (current?.isFile() && (current.mode & 0o777) === mode && bytes.equals(await readFile(destination))) return false;
  const staged = `${destination}.${process.pid}.new`;
  await rm(staged, { force: true });
  await writeFile(staged, bytes, { flag: 'wx', mode });
  await rename(staged, destination);
  return true;
}

async function syncParent(destination) {
  const parent = await open(dirname(destination), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

/** Publish only if absent. Never replace an existing file, including one created during validation. */
export async function installNewFile(destination, content, mode, uid, gid, validate) {
  const temporary = `${destination}.${randomUUID()}.new`;
  const handle = await open(temporary, 'wx', mode);
  try {
    try {
      await handle.writeFile(content);
      await handle.chown(uid, gid);
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (validate) await validate(temporary);
    await link(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
  await syncParent(destination);
}

/** Atomic replacement of a fixed helper only when its current path is a private regular file owned by this identity. */
export async function installProtectedFile(destination, content, mode, uid = process.getuid(), validate) {
  if (await inspectProtectedFile(destination, uid, mode)) {
    if (!validate && Buffer.from(content).equals(await readProtectedFile(destination, uid, mode))) return false;
  }
  const temporary = `${destination}.${randomUUID()}.new`;
  let descriptor;
  try {
    descriptor = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    await descriptor.writeFile(content);
    await descriptor.chmod(mode);
    await descriptor.sync();
    await descriptor.close();
    descriptor = undefined;
    if (validate) await validate(temporary);
    await rename(temporary, destination);
    await syncParent(destination);
  } finally {
    if (descriptor) await descriptor.close();
    await rm(temporary, { force: true });
  }
  return true;
}
