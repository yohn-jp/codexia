// Install the approved Linux amd64 Restic and rclone releases for the rootless backup runtime.
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { check, HostFailure, installProtectedFile, privateDirectory, readProtectedFile, run, statOf } from './common.mjs';

const declarationPath = fileURLToPath(new URL('../../../deploy/backup/runtime-tools.json', import.meta.url));
const backupDirectory = home => `${home}/.local/share/codexia-backup`;
const executableDirectory = home => `${home}/.local/bin`;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const maxArchiveSize = 200 * 1024 * 1024;
const allowedDownloadHosts = new Set(['github.com', 'release-assets.githubusercontent.com']);

async function declarations() {
  let config;
  try {
    config = JSON.parse(await readFile(declarationPath, 'utf8'));
  } catch {
    throw new HostFailure('The backup runtime tool declaration is invalid');
  }
  check(
    config.format === 'codexia-backup-runtime-tools/v1' && config.platform === 'linux-amd64',
    'The backup runtime tool declaration is unsupported',
  );
  for (const name of ['restic', 'rclone']) {
    const tool = config.tools?.[name];
    let url;
    try {
      url = new URL(tool.url);
    } catch {
      throw new HostFailure('The backup runtime tool declaration is invalid');
    }
    check(
      /^\d+\.\d+\.\d+$/u.test(tool?.version ?? '') &&
        url.protocol === 'https:' &&
        url.hostname === 'github.com' &&
        url.pathname.includes(`/download/v${tool.version}/`) &&
        /^[a-f0-9]{64}$/u.test(tool.sha256) &&
        /^[a-zA-Z0-9._-]+$/u.test(tool.archive ?? '') &&
        ['bz2', 'zip'].includes(tool.format) &&
        (tool.entrypoint === null || (typeof tool.entrypoint === 'string' && !tool.entrypoint.startsWith('/'))),
      'The backup runtime tool declaration is invalid',
    );
  }
  check(config.tools.restic.format === 'bz2' && config.tools.restic.entrypoint === null, 'The Restic archive declaration is invalid');
  check(config.tools.rclone.format === 'zip' && config.tools.rclone.entrypoint, 'The rclone archive declaration is invalid');
  return config.tools;
}

async function fetchArchive(url, fetchAsset) {
  let response;
  try {
    response = await fetchAsset(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
  } catch {
    throw new HostFailure('Pinned backup tool download failed');
  }
  check(
    response.ok && response.url.startsWith('https://') && allowedDownloadHosts.has(new URL(response.url).hostname),
    'Pinned backup tool download failed',
  );
  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch {
    throw new HostFailure('Pinned backup tool download failed');
  }
  check(bytes.length > 0 && bytes.length <= maxArchiveSize, 'Pinned backup tool archive has an invalid size');
  return bytes;
}

async function archiveBytes(tool, archivePath, uid, fetchAsset) {
  const present = await statOf(archivePath);
  if (present) {
    check(present.isFile() && present.uid === uid && (present.mode & 0o777) === 0o600, 'A cached backup tool archive is not protected');
    const cached = await readProtectedFile(archivePath, uid, 0o600);
    if (hash(cached) === tool.sha256) return cached;
  }
  const downloaded = await fetchArchive(tool.url, fetchAsset);
  check(hash(downloaded) === tool.sha256, 'Pinned backup tool checksum differs');
  await installProtectedFile(archivePath, downloaded, 0o600, uid);
  return downloaded;
}

async function extractedBinary(name, tool, archive, execute) {
  let extracted;
  try {
    const args = tool.format === 'bz2' ? ['-dc'] : ['-p', archive.path, tool.entrypoint];
    const { stdout } = await execute(tool.format === 'bz2' ? 'bzip2' : 'unzip', args, {
      ...(tool.format === 'bz2' ? { input: archive.bytes } : {}),
      binary: true,
    });
    extracted = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  } catch {
    throw new HostFailure(`Pinned ${name} archive could not be extracted`);
  }
  check(extracted.length > 0, `Pinned ${name} archive did not contain an executable`);
  return extracted;
}

function versionMatches(name, version, output) {
  return name === 'restic' ? output.startsWith(`restic ${version} compiled with go`) : output.split('\n', 1)[0] === `rclone v${version}`;
}

async function installedVersion(name, destination, declaration, uid, execute) {
  const info = await statOf(destination);
  if (!info) return false;
  check(info.isFile() && info.uid === uid && (info.mode & 0o777) === 0o755, `The installed ${name} binary is not protected`);
  try {
    const { stdout } = await execute(destination, ['version']);
    return versionMatches(name, declaration.version, stdout);
  } catch {
    return false;
  }
}

/** Install missing or outdated pinned tools; a valid installed release needs no download or replacement. */
export async function installBackupTools(
  { home = process.env.HOME } = {},
  { execute = run, fetchAsset = fetch, loadDeclarations = declarations } = {},
) {
  check(typeof home === 'string' && home.startsWith('/'), 'The rootless deployment home is unavailable');
  check(process.platform === 'linux' && process.arch === 'x64', 'Pinned backup tools require Linux amd64');
  const uid = process.getuid();
  await privateDirectory(backupDirectory(home), uid);
  await privateDirectory(executableDirectory(home), uid);
  const tools = await loadDeclarations();
  let changed = false;
  for (const name of ['restic', 'rclone']) {
    const tool = tools[name];
    const destination = `${executableDirectory(home)}/${name}`;
    if (await installedVersion(name, destination, tool, uid, execute)) continue;
    const archivePath = `${backupDirectory(home)}/${tool.archive}`;
    const bytes = await archiveBytes(tool, archivePath, uid, fetchAsset);
    const executable = await extractedBinary(name, tool, { path: archivePath, bytes }, execute);
    const staged = `${executableDirectory(home)}/.${name}.${randomUUID()}`;
    try {
      await writeFile(staged, executable, { flag: 'wx', mode: 0o700 });
      const handle = await open(staged, 'r+');
      try {
        await handle.chmod(0o755);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const { stdout } = await execute(staged, ['version']);
      check(versionMatches(name, tool.version, stdout), `The extracted ${name} version differs from its pin`);
      await installProtectedFile(destination, executable, 0o755, uid);
      changed = true;
    } finally {
      await rm(staged, { force: true });
    }
  }
  return { changed };
}
