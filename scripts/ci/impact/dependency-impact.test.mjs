import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { compareDependencyInputs, readDependencyImpact } from './dependency-impact.mjs';
import { assertExactDependencyImpact, createVerificationPlan } from './plan.mjs';

const sha = 'a'.repeat(40);
const base = 'b'.repeat(40);

function lockfile({
  appRuntime = '1.0.0',
  appDev = '1.0.0',
  apiRuntime = '1.0.0',
  transitive = '1.0.0',
  root = '1.0.0',
  toolchain = '12.0.0',
  settings = 'true',
} = {}) {
  return `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: ${toolchain}
        version: ${toolchain}

packages:

  pnpm@${toolchain}:
    resolution: {integrity: sha512-tool}

snapshots:

  pnpm@${toolchain}: {}

---
lockfileVersion: '9.0'

settings:
  autoInstallPeers: ${settings}

overrides:
  leaf: ${transitive}

importers:

  .:
    devDependencies:
      tool:
        specifier: ${root}
        version: ${root}

  app:
    dependencies:
      ui:
        specifier: ${appRuntime}
        version: ${appRuntime}
    devDependencies:
      bundler:
        specifier: ${appDev}
        version: ${appDev}

  packages/api:
    dependencies:
      server:
        specifier: ${apiRuntime}
        version: ${apiRuntime}
      '@codexia/contracts':
        specifier: workspace:*
        version: link:../contracts

  packages/contracts: {}

  scripts/ci/evidence:
    dependencies:
      yaml:
        specifier: 2.0.0
        version: 2.0.0

packages:

  tool@${root}:
    resolution: {integrity: sha512-tool-${root}}

  ui@${appRuntime}:
    resolution: {integrity: sha512-ui-${appRuntime}}

  bundler@${appDev}:
    resolution: {integrity: sha512-bundler-${appDev}}

  server@${apiRuntime}:
    resolution: {integrity: sha512-server-${apiRuntime}}

  leaf@${transitive}:
    resolution: {integrity: sha512-leaf-${transitive}}

  yaml@2.0.0:
    resolution: {integrity: sha512-yaml}

snapshots:

  tool@${root}: {}

  ui@${appRuntime}:
    dependencies:
      leaf: ${transitive}

  bundler@${appDev}: {}

  server@${apiRuntime}: {}

  leaf@${transitive}: {}

  yaml@2.0.0: {}
`;
}

const manifest = (extra = {}) =>
  JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { build: 'tsc' }, dependencies: { ui: '1.0.0' }, ...extra });

function compare(files, before, after) {
  const read = (revision, file) => (revision === 'before' ? before : after)[file] ?? null;
  return compareDependencyInputs({ files, read });
}

const lockChange = (beforeOptions, afterOptions) =>
  compare(['pnpm-lock.yaml'], { 'pnpm-lock.yaml': lockfile(beforeOptions) }, { 'pnpm-lock.yaml': lockfile(afterOptions) });

test('lockfile comparison separates runtime, development and transitive closure changes per workspace', () => {
  assert.deepEqual(lockChange({}, { appRuntime: '1.1.0' })?.workspaces, { app: 'runtime' });
  assert.deepEqual(lockChange({}, { appDev: '1.1.0' })?.workspaces, { app: 'development' });
  assert.deepEqual(lockChange({}, { apiRuntime: '1.1.0' })?.workspaces, { api: 'runtime' });
  // A transitive package reached only through the app runtime closure changes that importer without any manifest edit.
  assert.deepEqual(lockChange({}, { transitive: '1.0.1' })?.workspaces, { app: 'runtime' });
  assert.deepEqual(lockChange({}, {})?.workspaces, {});
});

test('toolchain, root, settings and unknown importer changes are not narrowed', () => {
  for (const after of [{ root: '1.1.0' }, { toolchain: '12.1.0' }, { settings: 'false' }]) {
    assert.equal(lockChange({}, after), null);
  }
  const unknown = lockfile().replace(
    'yaml@2.0.0:\n    resolution: {integrity: sha512-yaml}',
    'yaml@2.0.0:\n    resolution: {integrity: sha512-other}',
  );
  assert.equal(compare(['pnpm-lock.yaml'], { 'pnpm-lock.yaml': lockfile() }, { 'pnpm-lock.yaml': unknown }), null);
});

test('unparseable, unresolved and missing inputs fall back to the full plan', () => {
  const broken = lockfile().replace('leaf@1.0.0: {}', 'missing-leaf@1.0.0: {}');
  assert.equal(compare(['pnpm-lock.yaml'], { 'pnpm-lock.yaml': lockfile() }, { 'pnpm-lock.yaml': broken }), null);
  assert.equal(compare(['pnpm-lock.yaml'], { 'pnpm-lock.yaml': lockfile() }, { 'pnpm-lock.yaml': 'not: [valid' }), null);
  assert.equal(compare(['pnpm-lock.yaml'], { 'pnpm-lock.yaml': lockfile() }, {}), null);
  assert.equal(compare(['package.json'], {}, {}), null);
});

test('manifest and workspace file changes are explained only when they alter dependency declarations', () => {
  const lock = { 'pnpm-lock.yaml': lockfile() };
  const bumped = { 'pnpm-lock.yaml': lockfile({ appRuntime: '1.1.0' }) };
  const files = ['app/package.json', 'pnpm-lock.yaml'];
  const declared = compare(
    files,
    { ...lock, 'app/package.json': manifest() },
    { ...bumped, 'app/package.json': manifest({ dependencies: { ui: '1.1.0' } }) },
  );
  assert.deepEqual(declared, { explained: files, workspaces: { app: 'runtime' } });
  // Scripts or other manifest fields are executable inputs, not dependency declarations.
  assert.equal(
    compare(
      files,
      { ...lock, 'app/package.json': manifest() },
      { ...bumped, 'app/package.json': manifest({ scripts: { build: 'vite' } }) },
    ),
    null,
  );
  assert.equal(
    compare(['app/package.json'], { 'app/package.json': manifest() }, { 'app/package.json': manifest({ dependencies: { ui: '1.1.0' } }) }),
    null,
  );
  const workspaceFile = text => ({ 'pnpm-workspace.yaml': text });
  const catalog = version => `packages:\n  - app\ncatalog:\n  x: 1\ncatalogs:\n  production:\n    ui: ${version}\n`;
  assert.deepEqual(
    compare(
      ['pnpm-lock.yaml', 'pnpm-workspace.yaml'],
      { ...lock, ...workspaceFile(catalog('1.0.0')) },
      { ...bumped, ...workspaceFile(catalog('1.1.0')) },
    )?.workspaces,
    { app: 'runtime' },
  );
  assert.equal(
    compare(
      ['pnpm-lock.yaml', 'pnpm-workspace.yaml'],
      { ...lock, ...workspaceFile(catalog('1.0.0')) },
      { ...bumped, ...workspaceFile(catalog('1.1.0').replace('app', 'app\n  - other')) },
    ),
    null,
  );
});

function plan(dependencyImpact, files = dependencyImpact.explained) {
  return createVerificationPlan({ files, event: 'pull_request', sha, base, dependencyImpact });
}

test('plan selection follows workspace and profile closures instead of treating the lockfile as global', () => {
  const app = plan({ explained: ['pnpm-lock.yaml'], workspaces: { app: 'runtime' } });
  assert.equal(app.mode, 'affected');
  assert.ok(app.tasks.includes('unit-app') && app.tasks.includes('build-core') && app.tasks.includes('browser-full-core'));
  assert.ok(!app.tasks.includes('swift-linux') && !app.tasks.includes('unit-api') && !app.tasks.includes('db-contract'));
  assert.equal(app.full_model_oci, true);

  const appTool = plan({ explained: ['pnpm-lock.yaml'], workspaces: { app: 'development' } });
  assert.equal(appTool.full_model_oci, false);
  assert.ok(!appTool.tasks.includes('oci-core') && !appTool.tasks.includes('oci-full'));

  // A package packaged only by the Full profile selects Full image proof and leaves Core untouched.
  const nlp = plan({ explained: ['pnpm-lock.yaml'], workspaces: { nlp: 'runtime' } });
  assert.ok(nlp.tasks.includes('oci-full') && nlp.tasks.includes('build-full') && nlp.tasks.includes('unit-nlp'));
  assert.ok(!nlp.tasks.includes('oci-core') && !nlp.tasks.includes('build-core') && !nlp.tasks.includes('browser-core-core'));
  assert.ok(!nlp.tasks.includes('unit-app') && !nlp.tasks.includes('swift-linux'));

  const api = plan({ explained: ['packages/api/package.json', 'pnpm-lock.yaml'], workspaces: { api: 'runtime' } });
  assert.ok(
    ['oci-core', 'oci-full', 'db-contract', 'http-conformance', 'requirements-trace', 'unit-root'].every(task => api.tasks.includes(task)),
  );

  const generator = plan({ explained: ['pnpm-lock.yaml'], workspaces: { 'http-contract': 'development' } });
  assert.ok(['swift-linux', 'unit-api', 'unit-app', 'oci-core', 'browser-core-core'].every(task => generator.tasks.includes(task)));

  const unreachable = plan({ explained: ['pnpm-lock.yaml'], workspaces: {} });
  assert.deepEqual(unreachable.tasks, ['coverage']);
  assert.equal(unreachable.full_model_oci, false);
});

test('other changed files and unproven claims keep the conservative scope', () => {
  const impact = { explained: ['pnpm-lock.yaml'], workspaces: { app: 'development' } };
  assert.equal(plan(impact, ['pnpm-lock.yaml', 'tsconfig.base.json']).mode, 'full');
  assert.equal(createVerificationPlan({ files: ['pnpm-lock.yaml'], event: 'pull_request', sha, base }).mode, 'full');
  for (const event of ['push', 'merge_group', 'workflow_dispatch']) {
    assert.throws(
      () => createVerificationPlan({ files: ['pnpm-lock.yaml'], event, sha, base, dependencyImpact: impact }),
      /dependency impact/u,
    );
  }
  assert.throws(() => plan({ explained: ['package.json'], workspaces: {} }, ['package.json']), /dependency impact/u);
  assert.throws(() => plan({ explained: ['pnpm-lock.yaml'], workspaces: { unknown: 'runtime' } }), /dependency impact/u);
  assert.throws(() => plan({ explained: ['pnpm-lock.yaml'], workspaces: { app: 'runtime' } }, ['docs/README.md']), /dependency impact/u);
});

test('certification recomputes the claim from the exact Git merge-base and candidate', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'codexia-dependency-impact-'));
  try {
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
    const commit = lock => {
      writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), lock);
      git('add', '.');
      git('commit', '-q', '-m', 'fixture');
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    mkdirSync(path.join(cwd, 'app'));
    const mergeBase = commit(lockfile());
    const head = commit(lockfile({ appRuntime: '1.1.0' }));
    const input = { event: 'pull_request', base: mergeBase, sha: head, files: ['pnpm-lock.yaml'], cwd };
    const claim = readDependencyImpact(input);
    assert.deepEqual(claim, { explained: ['pnpm-lock.yaml'], workspaces: { app: 'runtime' } });
    const exact = createVerificationPlan({ ...input, dependencyImpact: claim });
    assert.doesNotThrow(() => assertExactDependencyImpact(exact, input));
    const forged = createVerificationPlan({
      ...input,
      dependencyImpact: { explained: ['pnpm-lock.yaml'], workspaces: { app: 'development' } },
    });
    assert.throws(() => assertExactDependencyImpact(forged, input), /exact source/u);
    assert.throws(() => assertExactDependencyImpact(exact, { ...input, sha: mergeBase }), /exact source/u);
    assert.equal(readDependencyImpact({ ...input, event: 'push' }), null);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('disposable app lifecycle follows the packaged backend closure for dependency-only pull requests', async () => {
  const { lifecycleRequired } = await import('./lifecycle-scope.mjs');
  const { profileWorkspaces } = await import('./plan.mjs');
  const paths = ['pnpm-lock.yaml', 'packages/*/package.json', 'packages/api/src/server.ts', '!packages/**/*.test.*'];
  const packaged = new Set([...profileWorkspaces('core'), ...profileWorkspaces('full')]);
  const input = (files, workspaces) => ({ files, dependencyImpact: { explained: files, workspaces }, paths, packaged });
  assert.equal(lifecycleRequired(input(['pnpm-lock.yaml'], { app: 'runtime' })), false);
  assert.equal(lifecycleRequired(input(['pnpm-lock.yaml'], { api: 'development' })), false);
  assert.equal(lifecycleRequired(input(['pnpm-lock.yaml'], {})), false);
  assert.equal(lifecycleRequired(input(['pnpm-lock.yaml'], { api: 'runtime' })), true);
  assert.equal(lifecycleRequired(input(['pnpm-lock.yaml'], { nlp: 'runtime' })), true);
  assert.equal(lifecycleRequired(input(['pnpm-lock.yaml'], { 'http-contract': 'development' })), true);
  const mixed = {
    files: ['pnpm-lock.yaml', 'packages/api/src/server.ts'],
    dependencyImpact: { explained: ['pnpm-lock.yaml'], workspaces: { app: 'runtime' } },
    paths,
    packaged,
  };
  assert.equal(lifecycleRequired(mixed), true);
  assert.equal(lifecycleRequired({ ...mixed, dependencyImpact: null }), true);
  assert.equal(lifecycleRequired({ ...mixed, files: null }), true);
});
