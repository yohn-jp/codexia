import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { productionClosure } from './runtime-package-closure.mjs';

test('runtime dependency audit follows the same transitive symlinks as Node', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codexia-runtime-closure-'));
  const nodeModules = path.join(root, 'node_modules');
  const store = path.join(nodeModules, '.pnpm');
  const packageRoot = async (storeName, name) => path.join(store, storeName, 'node_modules', ...name.split('/'));
  const makePackage = async (storeName, name, dependencies = {}, files = {}) => {
    const directory = await packageRoot(storeName, name);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0', dependencies }));
    for (const [relative, value] of Object.entries(files)) {
      const filename = path.join(directory, relative);
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, value);
    }
    return directory;
  };
  const linkPackage = async (directory, dependencyName, target) => {
    const link = path.join(directory, 'node_modules', ...dependencyName.split('/'));
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(target, link, 'dir');
  };
  const rootLink = async (dependencyName, target) => {
    const link = path.join(nodeModules, ...dependencyName.split('/'));
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(target, link, 'dir');
  };

  try {
    const api = await makePackage(
      '@codexia+api@1.0.0',
      '@codexia/api',
      { 'runtime-leaf': '1.0.0' },
      {
        'index.js': 'module.exports = require("runtime-leaf");',
      },
    );
    const leaf = await makePackage(
      'runtime-leaf@1.0.0',
      'runtime-leaf',
      { 'runtime-deep': '1.0.0' },
      {
        'index.js': 'module.exports = require("runtime-deep");',
      },
    );
    const deep = await makePackage(
      'runtime-deep@1.0.0',
      'runtime-deep',
      {},
      {
        'index.js': 'module.exports = "production dependency reached";',
      },
    );
    const excluded = await makePackage('onnxruntime-node@1.0.0', 'onnxruntime-node', {}, { 'native.node': 'excluded-by-selection' });
    await rootLink('@codexia/api', api);
    await rootLink('runtime-leaf', leaf);
    await linkPackage(leaf, 'runtime-deep', deep);
    await rootLink('onnxruntime-node', excluded);
    await mkdir(path.join(store, 'node_modules'), { recursive: true });
    await linkPackage(path.join(store), 'runtime-leaf', leaf);
    await linkPackage(path.join(store), 'runtime-deep', deep);
    await linkPackage(path.join(store), 'onnxruntime-node', excluded);

    const expected = await productionClosure([path.join(nodeModules, '@codexia/api')]);
    assert.deepEqual(new Set([...expected.values()].map(({ name }) => name)), new Set(['@codexia/api', 'runtime-leaf', 'runtime-deep']));
    const requireFromApplication = createRequire(path.join(root, 'application.cjs'));
    assert.equal(requireFromApplication('@codexia/api'), 'production dependency reached');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
