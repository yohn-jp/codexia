import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installBackupTools } from './backup-tools.mjs';
import { downloadPinnedAsset, HostFailure } from './common.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

test('shared pinned-asset download rejects network failures, unsafe redirects, and oversized responses', async () => {
  const bytes = Buffer.from('pinned asset');
  const url = 'https://github.com/example/tool/releases/download/v1.2.3/tool.zip';
  const expected = hash(bytes);
  await assert.rejects(
    downloadPinnedAsset(url, expected, { maxBytes: 100, fetchAsset: async () => Promise.reject(new Error('network unavailable')) }),
    HostFailure,
  );
  await assert.rejects(
    downloadPinnedAsset(url, expected, {
      maxBytes: 100,
      fetchAsset: async () => ({ ok: true, url: 'https://untrusted.invalid/tool.zip', arrayBuffer: async () => bytes }),
    }),
    HostFailure,
  );
  await assert.rejects(
    downloadPinnedAsset(url, expected, {
      maxBytes: 5,
      fetchAsset: async () => ({ ok: true, url, arrayBuffer: async () => bytes }),
    }),
    HostFailure,
  );
});

const declaration = (versionRestic = '0.20.0', versionRclone = '1.76.1', archives = {}) => ({
  restic: {
    version: versionRestic,
    url: 'https://github.com/restic/restic/releases/download/v0.20.0/restic_0.20.0_linux_amd64.bz2',
    sha256: hash(archives.restic ?? Buffer.from('restic archive')),
    archive: 'restic_0.20.0_linux_amd64.bz2',
    format: 'bz2',
    entrypoint: null,
  },
  rclone: {
    version: versionRclone,
    url: 'https://github.com/rclone/rclone/releases/download/v1.76.1/rclone-v1.76.1-linux-amd64.zip',
    sha256: hash(archives.rclone ?? Buffer.from('rclone archive')),
    archive: 'rclone-v1.76.1-linux-amd64.zip',
    format: 'zip',
    entrypoint: 'rclone-v1.76.1-linux-amd64/rclone',
  },
});

async function directories(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-backup-tools-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const backup = path.join(home, '.local/share/codexia-backup');
  const bin = path.join(home, '.local/bin');
  await mkdir(backup, { recursive: true, mode: 0o700 });
  await mkdir(bin, { recursive: true, mode: 0o700 });
  return { home, backup, bin };
}

test('valid installed releases cause no downloads, extraction, or file writes', async t => {
  const { home, bin } = await directories(t);
  await writeFile(path.join(bin, 'restic'), 'restic-current', { mode: 0o755 });
  await writeFile(path.join(bin, 'rclone'), 'rclone-current', { mode: 0o755 });
  await chmod(path.join(bin, 'restic'), 0o755);
  await chmod(path.join(bin, 'rclone'), 0o755);
  let invocations = 0;
  const result = await installBackupTools(
    { home },
    {
      execute: async file => {
        invocations += 1;
        return { stdout: file.endsWith('/restic') ? 'restic 0.20.0 compiled with go1.25' : 'rclone v1.76.1\n' };
      },
      fetchAsset: async () => assert.fail('A valid installed release must not be downloaded'),
    },
  );
  assert.deepEqual(result, { changed: false });
  assert.equal(invocations, 2);
  assert.equal(await readFile(path.join(bin, 'restic'), 'utf8'), 'restic-current');
  assert.equal(await readFile(path.join(bin, 'rclone'), 'utf8'), 'rclone-current');
});

test('missing tools download verified archives, extract standard formats, and install validated binaries', async t => {
  const { home, backup, bin } = await directories(t);
  const archives = { restic: Buffer.from('restic archive'), rclone: Buffer.from('rclone archive') };
  const executables = { restic: Buffer.from('restic binary'), rclone: Buffer.from('rclone binary') };
  const tools = declaration('0.20.0', '1.76.1', archives);
  const downloaded = [];
  const extracted = [];
  const execute = async (program, args, options = {}) => {
    if (program === '/usr/bin/bzip2') {
      assert.deepEqual(args, ['-dc']);
      assert.deepEqual(options.input, archives.restic);
      extracted.push('restic');
      return { stdout: executables.restic };
    }
    if (program === '/usr/bin/unzip') {
      assert.deepEqual(args, ['-p', path.join(backup, tools.rclone.archive), tools.rclone.entrypoint]);
      extracted.push('rclone');
      return { stdout: executables.rclone };
    }
    const binary = await readFile(program);
    const name = binary.equals(executables.restic) ? 'restic' : binary.equals(executables.rclone) ? 'rclone' : null;
    return {
      stdout: name === 'restic' ? 'restic 0.20.0 compiled with go1.25' : name === 'rclone' ? 'rclone v1.76.1\n' : 'unknown',
    };
  };
  const result = await installBackupTools(
    { home },
    {
      execute,
      loadDeclarations: async () => tools,
      fetchAsset: async url => {
        const name = url.includes('/restic/') ? 'restic' : 'rclone';
        downloaded.push(name);
        const bytes = archives[name];
        return { ok: true, url, arrayBuffer: async () => bytes };
      },
    },
  );
  assert.deepEqual(result, { changed: true });
  assert.deepEqual(downloaded, ['restic', 'rclone']);
  assert.deepEqual(extracted, ['restic', 'rclone']);
  for (const name of ['restic', 'rclone']) {
    assert.deepEqual(await readFile(path.join(bin, name)), executables[name]);
    assert.equal((await (await import('node:fs/promises')).stat(path.join(bin, name))).mode & 0o777, 0o755);
    assert.deepEqual(await readFile(path.join(backup, tools[name].archive)), archives[name]);
  }
});

test('a correct installed tool and a checksum-valid cached archive satisfy only the missing tool', async t => {
  const { home, backup, bin } = await directories(t);
  await writeFile(path.join(bin, 'restic'), 'restic-current', { mode: 0o755 });
  await chmod(path.join(bin, 'restic'), 0o755);
  const archives = { restic: Buffer.from('restic archive'), rclone: Buffer.from('cached rclone archive') };
  const executables = { rclone: Buffer.from('rclone binary') };
  const tools = declaration('0.20.0', '1.76.1', archives);
  const cachedPath = path.join(backup, tools.rclone.archive);
  await writeFile(cachedPath, archives.rclone, { mode: 0o600 });
  await chmod(cachedPath, 0o600);
  const extracted = [];
  const result = await installBackupTools(
    { home },
    {
      loadDeclarations: async () => tools,
      fetchAsset: async () => assert.fail('A checksum-valid cached archive must not be downloaded'),
      execute: async (program, args) => {
        if (program === '/usr/bin/unzip') {
          assert.deepEqual(args, ['-p', cachedPath, tools.rclone.entrypoint]);
          extracted.push('rclone');
          return { stdout: executables.rclone };
        }
        if (program === '/usr/bin/bzip2') assert.fail('The installed Restic binary must not be extracted');
        const binary = await readFile(program);
        if (binary.equals(Buffer.from('restic-current'))) return { stdout: 'restic 0.20.0 compiled with go1.25' };
        if (binary.equals(executables.rclone)) return { stdout: 'rclone v1.76.1\n' };
        return { stdout: 'unknown' };
      },
    },
  );
  assert.deepEqual(result, { changed: true });
  assert.deepEqual(extracted, ['rclone']);
  assert.deepEqual(await readFile(path.join(bin, 'rclone')), executables.rclone);
  assert.equal(await readFile(path.join(bin, 'restic'), 'utf8'), 'restic-current');
});

test('a checksum failure leaves an existing binary intact and reports failure', async t => {
  const { home, bin } = await directories(t);
  await writeFile(path.join(bin, 'restic'), 'outdated-restic', { mode: 0o755 });
  await assert.rejects(
    installBackupTools(
      { home },
      {
        loadDeclarations: async () => declaration(),
        execute: async file => ({ stdout: file.endsWith('/restic') ? 'restic 0.19.0 compiled with go1.25' : 'rclone v1.76.1\n' }),
        fetchAsset: async url => ({ ok: true, url, arrayBuffer: async () => Buffer.from('unexpected archive') }),
      },
    ),
    HostFailure,
  );
  assert.equal(await readFile(path.join(bin, 'restic'), 'utf8'), 'outdated-restic');
});

test('an extracted binary with the wrong version cannot replace an existing executable', async t => {
  const { home, bin } = await directories(t);
  await writeFile(path.join(bin, 'restic'), 'previous-restic', { mode: 0o755 });
  await chmod(path.join(bin, 'restic'), 0o755);
  const archives = { restic: Buffer.from('restic archive'), rclone: Buffer.from('rclone archive') };
  await assert.rejects(
    installBackupTools(
      { home },
      {
        loadDeclarations: async () => declaration('0.20.0', '1.76.1', archives),
        fetchAsset: async url => {
          const bytes = url.includes('/restic/') ? archives.restic : archives.rclone;
          return { ok: true, url, arrayBuffer: async () => bytes };
        },
        execute: async program => {
          if (program === '/usr/bin/bzip2') return { stdout: Buffer.from('candidate-restic') };
          return { stdout: 'restic 0.19.0 compiled with go1.25' };
        },
      },
    ),
    HostFailure,
  );
  assert.equal(await readFile(path.join(bin, 'restic'), 'utf8'), 'previous-restic');
});
