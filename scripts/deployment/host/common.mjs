// Shared primitives of the programs that run on the deployment target (locally, or staged over the pinned SSH).
// Command output never leaves through an error: only the fixed messages authored here are reported.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

export class HostFailure extends Error {}

export function check(condition, message) {
  if (!condition) throw new HostFailure(message);
}

export const step = name => process.stderr.write(`CODEXIA_STEP ${name}\n`);

/** Fixed executable and argument array, no shell. `allow: null` returns every exit code to the caller. */
export function run(file, args, { env = process.env, input, allow = [0], timeout = 0 } = {}) {
  const cwd = env.HOME ?? undefined;
  if (input !== undefined) {
    const completed = spawnSync(file, args, {
      env,
      cwd,
      input,
      encoding: 'utf8',
      timeout,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (completed.error) throw new HostFailure(`${basename(file)} could not start (${completed.error.code ?? 'spawn failed'})`);
    const result = {
      code: completed.status,
      signal: completed.signal,
      stdout: (completed.stdout ?? '').trim(),
      stderr: completed.stderr ?? '',
    };
    if (allow === null ? result.signal === null : allow.includes(result.code)) return Promise.resolve(result);
    return Promise.reject(new HostFailure(`${basename(file)} ${args[0] ?? ''} failed (${result.signal ?? `exit ${result.code}`})`));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], timeout });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', part => stdout.push(part));
    child.stderr.on('data', part => stderr.push(part));
    child.on('error', error => reject(new HostFailure(`${basename(file)} could not start (${error.code})`)));
    child.on('close', (code, signal) => {
      const result = { code, stdout: Buffer.concat(stdout).toString('utf8').trim(), stderr: Buffer.concat(stderr).toString('utf8') };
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

/** Atomic replacement of a fixed helper only when its current path is a private regular file owned by this identity. */
export async function installProtectedFile(destination, content, mode, uid = process.getuid()) {
  const current = await statOf(destination);
  if (current) {
    check(current.isFile() && current.uid === uid && (current.mode & 0o777) === mode, 'A protected helper path has unsafe owner, type or mode');
    if (Buffer.from(content).equals(await readFile(destination))) return false;
  }
  const temporary = `${destination}.${randomUUID()}.new`;
  let descriptor;
  try {
    descriptor = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    await descriptor.writeFile(content);
    await descriptor.sync();
    await descriptor.close();
    descriptor = undefined;
    await rename(temporary, destination);
    const parent = await open(dirname(destination), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    if (descriptor) await descriptor.close();
    await rm(temporary, { force: true });
  }
  return true;
}
