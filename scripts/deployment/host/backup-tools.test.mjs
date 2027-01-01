import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { aquaToolIdentity } from '../../shared/aqua.mjs';
import { installBackupTools } from './backup-tools.mjs';

test('backup tool acquisition is atomic per executable, version checked, and converges without rewriting links', async t => {
  const home = await mkdtemp(join(os.tmpdir(), 'codexia-backup-tools-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, '.local/bin');
  await mkdir(bin, { recursive: true, mode: 0o700 });
  for (const name of ['restic', 'rclone']) await writeFile(join(bin, name), 'previous', { mode: 0o755 });
  const prepare = async ({ names, rootDirectory, host }) => {
    assert.equal(host, true);
    const result = {};
    for (const name of names) {
      result[name] = join(rootDirectory, name);
      await writeFile(result[name], name, { mode: 0o755 });
    }
    return result;
  };
  const execute = async file => {
    const name = await readFile(file, 'utf8');
    return {
      stdout: name === 'restic' ? `restic ${aquaToolIdentity(name).version} compiled with go` : `rclone v${aquaToolIdentity(name).version}`,
    };
  };
  await assert.rejects(
    installBackupTools(
      { home },
      {
        prepare: async () => {
          throw new Error('Acquisition failed');
        },
        execute,
      },
    ),
  );
  assert.equal(await readFile(join(bin, 'restic'), 'utf8'), 'previous');
  assert.equal(await readFile(join(bin, 'rclone'), 'utf8'), 'previous');
  await assert.rejects(installBackupTools({ home }, { prepare, execute: async () => ({ stdout: 'unexpected version' }) }));
  assert.equal(await readFile(join(bin, 'restic'), 'utf8'), 'previous');
  assert.deepEqual(await installBackupTools({ home }, { prepare, execute }), { changed: true });
  const before = await Promise.all(['restic', 'rclone'].map(name => readlink(join(bin, name))));
  assert.deepEqual(await installBackupTools({ home }, { prepare, execute }), { changed: false });
  assert.deepEqual(await Promise.all(['restic', 'rclone'].map(name => readlink(join(bin, name)))), before);
});
