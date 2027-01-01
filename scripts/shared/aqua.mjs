// Fixed external CLI acquisition. aqua owns download, verification, extraction and version cache.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const AQUA_BOOTSTRAP_REMEDY = 'Complete the approved Bootstrap APT update before acquiring external CLI tools';
const execute = promisify(execFile);
const aquaFailure = (code, message) => Object.assign(new Error(message), { code });
const configuration = fileURLToPath(new URL('../../deploy/tools/aqua.yaml', import.meta.url));
const configurationDirectory = dirname(configuration);
const config = JSON.parse(readFileSync(configuration, 'utf8'));
const locks = JSON.parse(readFileSync(join(configurationDirectory, 'aqua-checksums.json'), 'utf8')).checksums;
const bootstrap = JSON.parse(readFileSync(join(configurationDirectory, 'bootstrap-pin.json'), 'utf8'));
const registry = config.registries[0];
const registryId = `registries/github_content/github.com/aquaproj/aqua-registry/${registry.ref}/registry.yaml`;
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const github = 'https://github.com';
const normalizeArch = arch => (arch === 'x64' ? 'amd64' : arch);
const normalizeOS = os => (os === 'win32' ? 'windows' : os);
const nodeArch = arch => (arch === 'amd64' ? 'x64' : arch);
const nodeOS = os => (os === 'windows' ? 'win32' : os);
const canonicalName = name => (name === 'age-keygen' ? 'age' : name);
const lockDigest = id => {
  const entry = locks.find(item => item.id === id);
  if (entry?.algorithm !== 'sha256' || !/^[a-f0-9]{64}$/i.test(entry.checksum)) {
    throw new Error(`Missing locked SHA-256: ${id}`);
  }
  return entry.checksum.toLowerCase();
};

function declaration(name) {
  const matches = config.packages.filter(entry => entry.name.split('@')[0].split('/').at(-1) === canonicalName(name));
  if (matches.length !== 1) throw new Error(`Undeclared aqua tool: ${name}`);
  const [repository, tag] = matches[0].name.split('@');
  return { repository, tag, version: tag.replace(/^v/u, '') };
}

export function aquaToolArchives(name) {
  const { repository, tag, version } = declaration(name);
  const prefix = `github_release/github.com/${repository}/${tag}/`;
  return locks
    .filter(item => item.id.startsWith(prefix))
    .map(item => {
      const asset = item.id.slice(prefix.length);
      const match = /(?:-|_)(linux|darwin|windows)(?:-|_)(amd64|arm64)(?:[.-]|$)/u.exec(asset);
      if (!match) throw new Error(`Unrecognized aqua platform in ${asset}`);
      return {
        version,
        archiveSha256: lockDigest(item.id),
        url: `${github}/${repository}/releases/download/${tag}/${asset}`,
        platform: nodeOS(match[1]),
        arch: nodeArch(match[2]),
      };
    });
}

export function aquaToolIdentity(name, { platform = process.platform, arch = process.arch } = {}) {
  const identities = aquaToolArchives(name).filter(item => item.platform === nodeOS(platform) && item.arch === nodeArch(arch));
  if (identities.length !== 1) throw new Error(`No unique locked aqua asset for ${name} on ${platform}/${arch}`);
  return identities[0];
}

async function privateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw aquaFailure('AQUA_CACHE_UNSAFE', `Unsafe aqua directory: ${directory}`);
  }
}

export async function prepareAquaBootstrap(rootDirectory) {
  if (!isAbsolute(rootDirectory)) throw aquaFailure('AQUA_CACHE_UNSAFE', 'Aqua cache must be an absolute private directory');
  await privateDirectory(rootDirectory);
  const os = normalizeOS(process.platform);
  const arch = normalizeArch(process.arch);
  const checksum = bootstrap.assets[`${os}-${arch}`];
  if (!checksum) throw aquaFailure('AQUA_BOOTSTRAP_PIN_MISSING', 'No locked aqua bootstrap for this platform');
  const executable = os === 'windows' ? 'aqua.exe' : 'aqua';
  const asset = `aqua_${os}_${arch}.${os === 'windows' ? 'zip' : 'tar.gz'}`;
  const destinationDirectory = join(rootDirectory, `bootstrap-${bootstrap.version}`);
  const binary = join(destinationDirectory, executable);
  const present = await lstat(binary).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!present) {
    const stage = await mkdtemp(join(rootDirectory, '.bootstrap-'));
    try {
      const response = await fetch(`${github}/aquaproj/aqua/releases/download/${bootstrap.version}/${asset}`, {
        signal: AbortSignal.timeout(120000),
      });
      if (!response.ok) throw aquaFailure(`AQUA_BOOTSTRAP_HTTP_${response.status}`, 'Could not retrieve pinned aqua');
      const archive = Buffer.from(await response.arrayBuffer());
      if (sha256(archive) !== checksum) throw aquaFailure('AQUA_BOOTSTRAP_CHECKSUM_MISMATCH', 'Pinned aqua checksum mismatch');
      const archivePath = join(stage, asset);
      await writeFile(archivePath, archive, { mode: 0o600, flag: 'wx' });
      const tar =
        os === 'windows' ? join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:/Windows', 'System32/tar.exe') : '/usr/bin/tar';
      await execute(tar, [...(os === 'windows' ? [] : ['--no-same-owner']), '-xf', archivePath, '-C', stage, executable]);
      await rm(archivePath);
      await chmod(join(stage, executable), 0o755);
      try {
        await rename(stage, destinationDirectory);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
    } finally {
      await rm(stage, { force: true, recursive: true });
    }
  }
  const info = await lstat(binary);
  if (!info.isFile() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))) {
    throw aquaFailure('AQUA_BOOTSTRAP_UNSAFE', 'Unsafe aqua bootstrap executable');
  }
  return binary;
}

// Host operations always use the single signed Bootstrap APT installation. Disposable fixtures stage
// the same pinned executable at this root-owned path before invoking the host program.
async function hostAqua(rootDirectory) {
  const packageRoot = '/usr/lib/codexia-bootstrap';
  const binaryDirectory = join(packageRoot, 'bin');
  const executable = join(binaryDirectory, 'aqua');
  const unavailable = reason =>
    Object.assign(new Error(AQUA_BOOTSTRAP_REMEDY), {
      code: 'AQUA_BOOTSTRAP_REQUIRED',
      reason,
    });
  for (const directory of [packageRoot, binaryDirectory]) {
    const metadata = await lstat(directory).catch(() => {
      throw unavailable('PACKAGE_DIRECTORY_UNAVAILABLE');
    });
    if (!metadata.isDirectory() || metadata.uid !== 0 || metadata.gid !== 0 || (metadata.mode & 0o022) !== 0) {
      throw unavailable('PACKAGE_DIRECTORY_UNSAFE');
    }
  }
  const info = await lstat(executable).catch(() => {
    throw unavailable('EXECUTABLE_UNAVAILABLE');
  });
  if (!info.isFile() || info.uid !== 0 || info.gid !== 0 || (info.mode & 0o777) !== 0o755) {
    throw unavailable('EXECUTABLE_UNSAFE');
  }
  // Match the explicit private acquisition context, rather than inheriting a remote controller's cwd.
  const { stdout } = await execute(executable, ['--version'], {
    cwd: rootDirectory,
    env: { PATH: '/usr/bin:/bin', HOME: rootDirectory },
    timeout: 10000,
  }).catch(() => {
    throw unavailable('VERSION_EXECUTION_FAILED');
  });
  if (stdout.trim() !== `aqua version ${bootstrap.version.replace(/^v/u, '')}`) {
    throw unavailable('VERSION_PIN_MISMATCH');
  }
  return executable;
}

function within(root, path) {
  const location = relative(root, path);
  return Boolean(location && !isAbsolute(location) && location !== '..' && !location.startsWith(`..${sep}`));
}

async function normalizePackageExecutable(binary, name) {
  const unsafe = reason =>
    Object.assign(aquaFailure('AQUA_PACKAGE_EXECUTABLE_UNSAFE', `Unsafe aqua executable: ${name}`), { reason, tool: name });
  const validate = info => {
    if (!info.isFile()) throw unsafe('TYPE_UNSAFE');
    if (process.getuid && info.uid !== process.getuid()) throw unsafe('OWNER_MISMATCH');
  };
  if (!process.getuid) {
    validate(await lstat(binary));
    return;
  }

  // Open first, then validate and normalize the same descriptor. A private cache may inherit
  // a default ACL that overrides umask during extraction.
  const file = await open(binary, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw unsafe('EXECUTABLE_OPEN_FAILED');
  });
  try {
    const current = await file.stat();
    validate(current);
    if ((current.mode & 0o022) !== 0) {
      await file.chmod(current.mode & 0o777 & ~0o022).catch(() => {
        throw unsafe('MODE_NORMALIZATION_FAILED');
      });
    }
    const normalized = await file.stat();
    validate(normalized);
    if ((normalized.mode & 0o022) !== 0) throw unsafe('MODE_UNSAFE');
    const resolved = await lstat(binary);
    if (resolved.dev !== normalized.dev || resolved.ino !== normalized.ino) throw unsafe('FILE_CHANGED');
    validate(resolved);
    if ((resolved.mode & 0o022) !== 0) throw unsafe('MODE_UNSAFE');
  } finally {
    await file.close();
  }
}

export async function prepareAquaTools({ names, rootDirectory, platform = { os: process.platform, arch: process.arch }, host = false }) {
  if (!isAbsolute(rootDirectory)) throw new Error('Aqua cache must be an absolute private directory');
  if (!config.checksum.enabled || !config.checksum.require_checksum) throw new Error('Aqua checksum enforcement is required');
  lockDigest(registryId);
  const os = normalizeOS(platform.os);
  const arch = normalizeArch(platform.arch);
  for (const name of names) aquaToolIdentity(name, { platform: os, arch });
  await privateDirectory(rootDirectory);
  const registryCache = join(rootDirectory, registryId);
  const previousRegistry = await readFile(registryCache).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (previousRegistry && sha256(previousRegistry) !== lockDigest(registryId))
    throw aquaFailure('AQUA_REGISTRY_CHECKSUM_MISMATCH', 'Cached aqua registry checksum mismatch');
  const aqua = await (host ? hostAqua(rootDirectory) : prepareAquaBootstrap(rootDirectory));
  // Explicit cwd, configuration and private cache: never use ambient aqua config or proxies.
  const env = {
    ...Object.fromEntries(
      ['PATH', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'GH_TOKEN', 'GITHUB_TOKEN']
        .filter(key => process.env[key])
        .map(key => [key, process.env[key]]),
    ),
    HOME: rootDirectory,
    USERPROFILE: rootDirectory,
    AQUA_ROOT_DIR: rootDirectory,
    AQUA_GOOS: os,
    AQUA_GOARCH: arch,
    AQUA_ENFORCE_CHECKSUM: 'true',
    AQUA_ENFORCE_REQUIRE_CHECKSUM: 'true',
  };
  const options = { cwd: rootDirectory, env, timeout: 300000, maxBuffer: 8 * 1024 * 1024 };
  if (os === normalizeOS(process.platform) && arch === normalizeArch(process.arch)) {
    await execute(aqua, ['--config', configuration, 'install', ...new Set(names.map(name => declaration(name).repository))], options);
  } else {
    // Cross-target acquisition must not execute the target-platform proxy or tool.
    const stage = await mkdtemp(join(rootDirectory, '.cross-'));
    try {
      await execute(aqua, ['--config', configuration, 'cp', '-o', stage, ...names], options);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  const tools = {};
  const cache = await realpath(rootDirectory);
  for (const name of names) {
    const { stdout } = await execute(aqua, ['--config', configuration, 'which', name], options);
    const binary = stdout.trim();
    const { repository, tag } = declaration(name);
    const asset = aquaToolIdentity(name, { platform: os, arch }).url.split('/').at(-1);
    const expected = join(rootDirectory, 'pkgs', 'github_release', 'github.com', repository, tag, asset);
    const packageDirectory = await realpath(expected);
    if (!isAbsolute(binary) || !within(cache, packageDirectory) || !within(packageDirectory, await realpath(binary))) {
      throw aquaFailure('AQUA_PACKAGE_PATH_UNSAFE', `aqua did not resolve the locked package: ${name}`);
    }
    await normalizePackageExecutable(binary, name);
    tools[name] = binary;
  }
  return tools;
}
