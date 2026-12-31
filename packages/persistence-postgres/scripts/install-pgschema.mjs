import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { aquaToolIdentity, prepareAquaTools } from '../../../scripts/shared/aqua.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const workspace = fileURLToPath(new URL('../../../', import.meta.url));
// Native Windows has no pgschema distribution. Preview uses the Linux executable in PostgreSQL's container.
const container = process.argv.includes('--container');
const os = container ? 'linux' : process.platform;
if (os === 'win32') process.exit(0);
const arch = process.arch === 'x64' ? 'amd64' : process.arch;
const expectedHash = aquaToolIdentity('pgschema', { platform: os, arch }).archiveSha256;
// Backend image verification consumes the same raw executable checksum.
if (process.argv.includes('--checksum')) {
  console.log(expectedHash);
  process.exit(0);
}

const dir = path.join(root, 'bin');
const binary = path.join(dir, container ? 'pgschema-linux' : 'pgschema');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
await mkdir(dir, { recursive: true });
const installed = await readFile(binary).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
});
if (installed && hash(installed) === expectedHash) {
  await chmod(binary, 0o755);
} else {
  const tools = await prepareAquaTools({
    names: ['pgschema'],
    rootDirectory: path.join(workspace, 'node_modules/.cache/codexia-aqua'),
    platform: { os, arch },
  });
  const bytes = await readFile(tools.pgschema);
  // Unlike an archive, the pinned pgschema release asset is the executable itself.
  if (hash(bytes) !== expectedHash) throw new Error('Pinned pgschema release checksum mismatch');
  const temporary = path.join(dir, `.pgschema-${randomUUID()}`);
  try {
    await writeFile(temporary, bytes, { mode: 0o755, flag: 'wx' });
    await rename(temporary, binary);
  } finally {
    await rm(temporary, { force: true });
  }
}
