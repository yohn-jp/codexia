// Read-only classification of the canonical PostgreSQL volume layout.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

const major = '18';
const empty = { state: 'empty' };
const mismatch = reason => ({ state: 'mismatch', reason });
const entries = directory => new Map(readdirSync(directory, { withFileTypes: true }).map(entry => [entry.name, entry]));
const unexpected = (listing, allowed) => [...listing.keys()].some(name => !allowed.includes(name));
const stat = path => lstatSync(path, { throwIfNoEntry: false });

export function inspectVolume(root) {
  try {
    // The Podman mountpoint is absolute; normalize only non-parent path segments before lstat.
    if (!isAbsolute(root) || root.split('/').includes('..')) return mismatch('invalid-volume-mountpoint');
    root = resolve(root);
    if (!stat(root)?.isDirectory()) return mismatch('invalid-volume-mountpoint');
    const top = entries(root);
    if (unexpected(top, [major, 'lost+found'])) return mismatch('unexpected-volume-layout');
    const majorEntry = top.get(major);
    if (!majorEntry) return empty;
    if (majorEntry.isSymbolicLink()) return mismatch('symlinked-postgres-major-directory');
    if (!majorEntry.isDirectory()) return mismatch('invalid-postgres-major-directory');

    const majorDirectory = join(root, major);
    const middle = entries(majorDirectory);
    if (unexpected(middle, ['docker'])) return mismatch('unexpected-volume-layout');
    const pgdataEntry = middle.get('docker');
    if (!pgdataEntry) return empty;
    if (pgdataEntry.isSymbolicLink()) return mismatch('symlinked-pgdata');
    if (!pgdataEntry.isDirectory()) return mismatch('invalid-pgdata');

    const pgdata = join(majorDirectory, 'docker');
    const children = entries(pgdata);
    if (children.size === 0) return empty;
    if (!children.get('PG_VERSION')?.isFile()) return mismatch('missing-pg-version');
    const fd = openSync(join(pgdata, 'PG_VERSION'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let version;
    try {
      if (!fstatSync(fd).isFile()) return mismatch('missing-pg-version');
      const bytes = readFileSync(fd);
      if (bytes.some(value => value > 0x7f)) return mismatch('unreadable-volume');
      version = bytes.toString('ascii').trim();
    } finally {
      closeSync(fd);
    }
    if (version !== major) return { ...mismatch('postgres-major-version'), version };
    for (const directory of ['base', 'global', 'pg_wal']) {
      if (!stat(join(pgdata, directory))?.isDirectory()) return mismatch(`missing-core-directory-${directory}`);
    }
    if (!stat(join(pgdata, 'global', 'pg_control'))?.isFile()) return mismatch('missing-pg-control');
    return { state: 'ready', version };
  } catch {
    return mismatch('unreadable-volume');
  }
}

// The same source is executed in Podman's rootless user namespace with stdin; no writable staged helper.
if (process.argv[1] === '-') {
  if (process.argv.length !== 3) process.exitCode = 2;
  else console.log(JSON.stringify(inspectVolume(process.argv[2])));
}
