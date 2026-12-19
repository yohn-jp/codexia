import { chmodSync } from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import type { Server } from 'node:http';
import { createConnection, type Socket } from 'node:net';
import { isAbsolute } from 'node:path';

const origins = new WeakMap<Socket, URL>();

export function publicationOrigin(socket: Socket) {
  return origins.get(socket);
}

// A killed container can leave its socket inode on the host. Never replace a
// live listener, a symlink, or a socket not owned by the API user.
export async function preparePublication(server: Server, path: string, publicOrigin: string) {
  const origin = new URL(publicOrigin);
  if (!isAbsolute(path) || Buffer.byteLength(path) > 107 || origin.protocol !== 'https:' || origin.origin !== publicOrigin)
    throw new Error('Publication requires an absolute Unix socket path and a canonical HTTPS origin');
  const entry = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (entry) {
    if (!entry.isSocket() || entry.uid !== process.getuid?.()) throw new Error('Unsafe publication socket');
    await new Promise<void>((resolve, reject) => {
      const probe = createConnection(path);
      probe.setTimeout(1500, () => probe.destroy(new Error('Publication socket probe timed out')));
      probe.once('connect', () => probe.destroy(new Error('Publication socket already in use')));
      probe.once('error', (error: NodeJS.ErrnoException) => (error.code === 'ECONNREFUSED' ? resolve() : reject(error)));
    });
    const current = await lstat(path);
    if (entry.ino !== current.ino || entry.dev !== current.dev) throw new Error('Publication socket changed');
    await unlink(path);
  }
  // The managed connector terminates HTTPS upstream. Never derive the scheme
  // from a client-supplied forwarding header on this listener.
  server.prependListener('connection', socket => origins.set(socket, origin));
  // libuv applies the process umask even when the directory has a default ACL.
  // Restore the named ACL entries' write mask without granting access to others.
  server.prependOnceListener('listening', () => chmodSync(path, 0o660));
  return { path };
}
