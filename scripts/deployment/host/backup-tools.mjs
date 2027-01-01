// Prepare approved rootless backup CLI binaries. The common aqua cache owns their bytes and versions.
import { randomUUID } from 'node:crypto';
import { lstat, readlink, rename, rm, symlink } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { aquaToolIdentity, prepareAquaTools } from '../../shared/aqua.mjs';
import { check, privateDirectory, run } from './common.mjs';

const names = ['restic', 'rclone'];

async function approvedLink(destination, cache, uid) {
  const info = await lstat(destination).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!info) return null;
  check(info.uid === uid, 'An existing backup executable has an unexpected owner');
  if (info.isFile()) {
    check((info.mode & 0o777) === 0o755, 'An existing backup executable has unsafe mode');
    return null;
  }
  check(info.isSymbolicLink(), 'An existing backup executable has an unexpected type');
  const target = await readlink(destination);
  const location = relative(cache, target);
  check(
    target.startsWith(cache + sep) && location && !location.startsWith('..'),
    'An existing backup tool points outside its managed cache',
  );
  return target;
}

/** Only publish after both fixed versions have been acquired and checked; failed acquisition leaves the active tools untouched. */
export async function installBackupTools({ home = process.env.HOME } = {}, { execute = run, prepare = prepareAquaTools } = {}) {
  check(typeof home === 'string' && home.startsWith('/'), 'The rootless deployment home is unavailable');
  check(process.platform === 'linux' && process.arch === 'x64', 'Pinned backup tools require Linux amd64');
  const uid = process.getuid();
  const backupDirectory = join(home, '.local/share/codexia-backup');
  const cache = join(backupDirectory, 'aqua');
  const bin = join(home, '.local/bin');
  await privateDirectory(bin, uid);
  await privateDirectory(backupDirectory, uid);
  await privateDirectory(cache, uid);
  const current = Object.fromEntries(await Promise.all(names.map(async name => [name, await approvedLink(join(bin, name), cache, uid)])));
  const tools = await prepare({ names, rootDirectory: cache, host: true });
  for (const name of names) {
    const { version } = aquaToolIdentity(name);
    const result = await execute(tools[name], ['version']);
    check(
      name === 'restic' ? result.stdout.startsWith(`restic ${version} `) : result.stdout.split('\n', 1)[0] === `rclone v${version}`,
      `The acquired ${name} version differs from its pin`,
    );
  }
  let changed = false;
  for (const name of names) {
    if (current[name] === tools[name]) continue;
    const destination = join(bin, name);
    const stage = `${destination}.${randomUUID()}.new`;
    try {
      await symlink(tools[name], stage);
      await rename(stage, destination);
    } finally {
      await rm(stage, { force: true });
    }
    changed = true;
  }
  return { changed };
}
