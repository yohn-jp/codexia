import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const generator = fileURLToPath(new URL('./profile-build.mjs', import.meta.url));

test('Core profile generation and deployed-closure verification exclude optional module packages', async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-profile-core-'));
  const output = path.join(temporary, 'generated');
  const deploy = path.join(temporary, 'deploy');
  await mkdir(path.join(deploy, 'node_modules'), { recursive: true });
  try {
    const result = spawnSync(process.execPath, [generator, '--profile', 'core', '--out', output, '--verify-deploy', deploy], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const metadata = JSON.parse(await readFile(path.join(output, 'module-manifests.json'), 'utf8'));
    assert.deepEqual(metadata.modules, []);
    const server = await import(pathToFileURL(path.join(output, 'server.mjs')).href);
    const browser = await import(pathToFileURL(path.join(output, 'browser.mjs')).href);
    assert.equal(server.profile, 'core');
    assert.equal(browser.profile, 'core');
    assert.deepEqual(Object.keys(server.moduleLoaders), []);
    assert.deepEqual(Object.keys(browser.moduleBrowserLoaders), []);
    assert.ok(Object.isFrozen(server.moduleLoaders));
    assert.ok(Object.isFrozen(browser.moduleBrowserLoaders));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('deployed-closure verification follows pnpm package symlinks and checks their built imports', async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-profile-symlink-'));
  const output = path.join(temporary, 'generated');
  const deploy = path.join(temporary, 'deploy');
  const nodeModules = path.join(deploy, 'node_modules');
  const storePackage = path.join(deploy, 'store', 'module-runtime');
  try {
    await mkdir(path.join(nodeModules, '@codexia'), { recursive: true });
    await mkdir(storePackage, { recursive: true });
    await writeFile(path.join(storePackage, 'package.json'), JSON.stringify({ name: '@codexia/module-runtime' }));
    const entry = path.join(storePackage, 'index.mjs');
    await writeFile(entry, 'export {};\n');
    await symlink(storePackage, path.join(nodeModules, '@codexia', 'module-runtime'), 'dir');
    const run = () =>
      spawnSync(process.execPath, [generator, '--profile', 'core', '--out', output, '--verify-deploy', deploy], {
        cwd: root,
        encoding: 'utf8',
      });
    assert.equal(run().status, 0);
    await writeFile(entry, 'import "@codexia/module-story";\n');
    assert.notEqual(run().status, 0);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('deployed-closure verification counts an installed module package reached through a symlink', async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'codexia-profile-package-link-'));
  const output = path.join(temporary, 'generated');
  const deploy = path.join(temporary, 'deploy');
  const linkedPackage = path.join(deploy, 'store', 'module-story');
  try {
    await mkdir(path.join(deploy, 'node_modules', '@codexia'), { recursive: true });
    await mkdir(linkedPackage, { recursive: true });
    await writeFile(path.join(linkedPackage, 'package.json'), JSON.stringify({ name: '@codexia/module-story' }));
    const run = () =>
      spawnSync(process.execPath, [generator, '--profile', 'core', '--out', output, '--verify-deploy', deploy], {
        cwd: root,
        encoding: 'utf8',
      });
    assert.equal(run().status, 0);
    await symlink(linkedPackage, path.join(deploy, 'node_modules', '@codexia', 'module-story'), 'dir');
    assert.notEqual(run().status, 0);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
