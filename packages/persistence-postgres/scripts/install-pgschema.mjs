import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const toolchain = JSON.parse(await readFile(path.join(root, 'schema/toolchain.json'), 'utf8'));
// pgschema has no Windows build; Windows runs the pinned Linux binary in a container (src/pgschema-container.ts).
const asset = toolchain.assets[`${process.platform === 'win32' ? 'linux' : process.platform}-${process.arch}`];
if (!asset) throw new Error('pgschema requires a supported Linux/macOS/Windows build host');
const dir = path.join(root, 'bin');
const binary = path.join(dir, 'pgschema');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
await mkdir(dir, { recursive: true });
const installed = await readFile(binary).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
});
if (installed && hash(installed) === asset.sha256) {
  await chmod(binary, 0o755);
} else {
  const response = await fetch(asset.url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Pinned pgschema release download failed: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash(bytes) !== asset.sha256) throw new Error('Pinned pgschema release checksum mismatch');
  const temporary = path.join(dir, `.pgschema-${randomUUID()}`);
  try {
    await writeFile(temporary, bytes, { mode: 0o755, flag: 'wx' });
    await rename(temporary, binary);
  } finally {
    await rm(temporary, { force: true });
  }
}
