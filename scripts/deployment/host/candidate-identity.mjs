// Read one certified image's embedded identity without running the image.
import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, HostFailure, run } from './common.mjs';

export async function readCandidateIdentity(image, { execute = run, env = process.env } = {}) {
  // Admission precedes the deployment lock. Overlapping invocations never share a container or the copied pathname.
  const directory = await mkdtemp(join(tmpdir(), 'codexia-identity-'));
  try {
    const file = join(directory, 'identity.json');
    const created = await execute('podman', ['create', '--image-volume=ignore', '--entrypoint', '/bin/false', image], { env });
    const id = created.stdout;
    check(/^[0-9a-f]{64}$/u.test(id), 'Could not create the stopped candidate metadata container');
    try {
      await execute('podman', ['cp', `${id}:/app/update-identity.json`, file], { env });
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
        throw new HostFailure('Could not read the private candidate metadata file');
      });
      try {
        check((await handle.stat()).isFile(), 'The embedded candidate identity must be a regular file');
        return JSON.parse(await handle.readFile('utf8'));
      } finally {
        await handle.close();
      }
    } finally {
      await execute('podman', ['rm', '--force', id], { env });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
