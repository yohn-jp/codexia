import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLAYWRIGHT_IMAGE_DIGESTS } from '../browser/image-digests.mjs';
import { BROWSER_SHARDS, PROFILES, WORKSPACES } from '../impact/contract.mjs';
import { createVerificationPlan } from '../impact/plan.mjs';
import {
  captureTaskInputSource,
  isRequirementsTraceInput,
  isTaskInputDocument,
  readImmutableTaskSource,
  taskInvocation,
  taskWorkflowJob,
} from './task-inputs.mjs';

function captureTaskInputClosure({ root, sha, task, runtime }) {
  return captureTaskInputSource({ root, sha, runtime })(task);
}

async function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codexia-task-inputs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, 'init', '-q');
  await git(root, 'config', 'user.email', 'ci@example.test');
  await git(root, 'config', 'user.name', 'CI');
  await mkdir(path.join(root, 'scripts/ci/execution'), { recursive: true });
  await mkdir(path.join(root, 'scripts/ci/impact'), { recursive: true });
  await mkdir(path.join(root, 'scripts/ci/browser'), { recursive: true });
  await mkdir(path.join(root, 'scripts/ci/biome'), { recursive: true });
  await mkdir(path.join(root, 'scripts/ci/biome/plugins'), { recursive: true });
  await mkdir(path.join(root, 'scripts/build'), { recursive: true });
  await mkdir(path.join(root, 'tests/e2e'), { recursive: true });
  await mkdir(path.join(root, 'scripts/architecture'), { recursive: true });
  await mkdir(path.join(root, '.github/workflows'), { recursive: true });
  for (const file of [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'scripts/ci/execution/group.mjs',
    'scripts/ci/impact/contract.mjs',
    'scripts/ci/execution/workspace.mjs',
    '.github/workflows/verify.yml',
    'scripts/ci/evidence/package.json',
    'scripts/architecture/package.json',
    'scripts/architecture/pnpm-workspace.yaml',
    'scripts/architecture/pnpm-lock.yaml',
    'scripts/architecture/verify.mjs',
    'packages/core/package.json',
    'packages/core/src/index.ts',
    'packages/core/index.test.mjs',
    'app/package.json',
    'app/src/api.ts',
    'docs/README.md',
  ]) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    const content =
      file === 'package.json'
        ? JSON.stringify({ packageManager: 'pnpm@12.21.0' })
        : file.endsWith('/package.json')
          ? JSON.stringify({ name: '@codexia/core', dependencies: {} })
          : file.endsWith('pnpm-workspace.yaml')
            ? 'packages:\n  - .\n'
            : `${file}\n`;
    await writeFile(target, content);
  }
  await mkdir(path.join(root, 'deploy/quadlet'), { recursive: true });
  await cp(
    new URL('../../../deploy/quadlet/codexia-db.container', import.meta.url),
    path.join(root, 'deploy/quadlet/codexia-db.container'),
  );
  await git(root, 'add', '.');
  await git(root, 'commit', '-qm', 'fixture');
  return root;
}

const runtime = {
  platform: 'linux',
  arch: 'x64',
  nodeVersion: 'v24.22.3',
  execPath: '/opt/node/bin/node',
  cwd: '/home/runner/work/codexia/codexia',
  imageOS: 'ubuntu24',
  imageVersion: '20261122.1',
};

test('task input closure is stable for an unchanged tree and ignores only impact-excluded documentation', async t => {
  const root = await fixture(t);
  const input = { root, sha: await git(root, 'rev-parse', 'HEAD'), task: 'unit-core', runtime };
  const first = captureTaskInputClosure(input);
  assert.deepEqual(captureTaskInputClosure(input), first);
  await writeFile(path.join(root, 'docs/README.md'), 'documentation changed\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-qm', 'docs only');
  const docsOnly = captureTaskInputClosure({ ...input, sha: await git(root, 'rev-parse', 'HEAD') });
  assert.deepEqual(docsOnly, first, 'documentation excluded by the canonical impact rules does not change task inputs');
});

test('task input closure binds source, test, dependency, environment, toolchain, recipe, and producer inputs', async t => {
  const root = await fixture(t);
  const sha = await git(root, 'rev-parse', 'HEAD');
  const input = { root, sha, task: 'unit-core', runtime };
  const original = captureTaskInputClosure(input);
  for (const [file, nextSha, dimension] of [
    ['packages/core/src/index.ts', 'source change\n', 'source'],
    ['packages/core/index.test.mjs', 'test change\n', 'tests'],
    ['packages/core/package.json', 'dependency change\n', 'dependencies'],
    ['scripts/ci/evidence/package.json', 'CI evidence dependency change\n', 'dependencies'],
    ['scripts/architecture/pnpm-lock.yaml', 'isolated architecture dependency change\n', 'dependencies'],
  ]) {
    await writeFile(path.join(root, file), nextSha);
    await git(root, 'add', '.');
    await git(root, 'commit', '-qm', `change ${dimension}`);
    const changed = captureTaskInputClosure({ ...input, sha: await git(root, 'rev-parse', 'HEAD') });
    assert.notEqual(changed[dimension], original[dimension], `${dimension} change must invalidate the proof`);
    await git(root, 'reset', '--hard', sha);
  }
  const changedRuntime = captureTaskInputClosure({ ...input, runtime: { ...runtime, imageVersion: '20261123.1' } });
  assert.notEqual(changedRuntime.environment, original.environment);
  assert.notEqual(changedRuntime.toolchain, original.toolchain);
  const changedRecipe = captureTaskInputClosure({ ...input, task: 'unit-app' });
  assert.notEqual(changedRecipe.recipe, original.recipe);
  assert.notEqual(changedRecipe.producers, original.producers);
});

test('a historical task closure uses package manager and PostgreSQL pins from its requested Git tree', async t => {
  const root = await fixture(t);
  const input = { root, sha: await git(root, 'rev-parse', 'HEAD'), task: 'unit-core', runtime };
  const historical = captureTaskInputClosure(input);
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.22.0' }));
  await git(root, 'add', 'package.json');
  await git(root, 'commit', '-qm', 'new toolchain');
  assert.deepEqual(captureTaskInputClosure(input), historical);
  const current = captureTaskInputClosure({ ...input, sha: await git(root, 'rev-parse', 'HEAD') });
  assert.notEqual(current.toolchain, historical.toolchain);
  const quadlet = path.join(root, 'deploy/quadlet/codexia-db.container');
  const original = await readFile(quadlet, 'utf8');
  await writeFile(quadlet, original.replace(/^Image=.*$/mu, `Image=docker.io/library/postgres:18.7-bookworm@sha256:${'1'.repeat(64)}`));
  await git(root, 'add', 'deploy/quadlet/codexia-db.container');
  await git(root, 'commit', '-qm', 'new PostgreSQL pin');
  assert.deepEqual(captureTaskInputClosure(input), historical);
  const updated = captureTaskInputClosure({ ...input, sha: await git(root, 'rev-parse', 'HEAD') });
  assert.notEqual(updated.producers, current.producers);
});

test('a deployment document checked by root tests is included in the task source closure', async t => {
  const root = await fixture(t);
  const input = { root, sha: await git(root, 'rev-parse', 'HEAD'), task: 'unit-root', runtime };
  const original = captureTaskInputClosure(input);
  await mkdir(path.join(root, 'docs/deployment'), { recursive: true });
  await writeFile(path.join(root, 'docs/deployment/IOS-CLIENT.sdoc'), 'asserted deployment contract\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-qm', 'add executable documentation input');
  const added = captureTaskInputClosure({ ...input, sha: await git(root, 'rev-parse', 'HEAD') });
  assert.notEqual(added.source, original.source);
});

test('design authority changes invalidate the trace proof source without changing unrelated task input', async t => {
  const root = await fixture(t);
  const before = { root, sha: await git(root, 'rev-parse', 'HEAD'), runtime };
  await mkdir(path.join(root, 'docs/design'), { recursive: true });
  await writeFile(path.join(root, 'docs/design/INTERACTION-CONTRACT.sdoc'), '# Interaction authority\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-qm', 'change UI trace authority');
  const after = { ...before, sha: await git(root, 'rev-parse', 'HEAD') };
  for (const task of ['requirements-trace', 'unit-core']) {
    const first = captureTaskInputClosure({ ...before, task });
    const second = captureTaskInputClosure({ ...after, task });
    assert.equal(first.source === second.source, task === 'unit-core', task);
  }
});

test('task proof identities distinguish shared Git inputs from actual invocation inputs', async t => {
  const root = await fixture(t);
  const sha = await git(root, 'rev-parse', 'HEAD');
  const capture = captureTaskInputSource({ root, sha, runtime });
  const core = capture('unit-core');
  const app = capture('unit-app');
  const browser = capture('browser-full-ui-v1');

  // All tasks bind the same immutable source tree; task-specific execution must
  // still have a different recipe, environment or producer identity.
  for (const field of ['source', 'tests', 'dependencies', 'toolchain']) {
    assert.equal(core[field], app[field], field);
    assert.equal(browser[field], app[field], field);
  }
  assert.notEqual(core.recipe, app.recipe);
  assert.notEqual(browser.recipe, app.recipe);
  assert.notEqual(browser.environment, app.environment);
  assert.notEqual(browser.producers, app.producers);

  const canonical = taskInvocation('unit-app', runtime.execPath);
  assert.equal(Array.isArray(canonical), false);
  const misconfigured = capture('unit-app', {
    ...canonical,
    arguments: [...canonical.arguments, '--skip-tests'],
    environmentKeys: [...canonical.environmentKeys, 'ADDED_RUNTIME_INPUT'],
  });
  assert.notEqual(misconfigured.recipe, app.recipe, 'Changed execution must not reuse a certified recipe');
  for (const field of ['source', 'tests', 'dependencies', 'environment', 'toolchain', 'producers']) {
    assert.equal(misconfigured[field], app[field], field);
  }
  assert.throws(() => capture('unit-does-not-exist'), /exactly one verification group/u);
});

test('uncommitted worktree changes cannot influence proof for a pinned Git SHA', async t => {
  const root = await fixture(t);
  const sha = await git(root, 'rev-parse', 'HEAD');
  const original = captureTaskInputClosure({ root, sha, task: 'unit-core', runtime });
  await writeFile(path.join(root, 'packages/core/src/index.ts'), 'local uncommitted source mutation\\n');
  assert.deepEqual(captureTaskInputClosure({ root, sha, task: 'unit-core', runtime }), original);
  await git(root, 'add', 'packages/core/src/index.ts');
  await git(root, 'commit', '-qm', 'commit changed source');
  const committed = captureTaskInputClosure({ root, sha: await git(root, 'rev-parse', 'HEAD'), task: 'unit-core', runtime });
  assert.notEqual(committed.source, original.source, 'Commit content must change source proof');
  for (const field of ['tests', 'dependencies', 'environment', 'toolchain', 'recipe', 'producers']) {
    assert.equal(committed[field], original[field], field);
  }
});

test('browser input proofs bind the Chromium image for every lane', async t => {
  const root = await fixture(t);
  const sha = await git(root, 'rev-parse', 'HEAD');
  const mutatedRoot = await mkdtemp(path.join(os.tmpdir(), 'codexia-browser-image-proof-'));
  const mutatedScripts = path.join(mutatedRoot, 'scripts/ci/evidence');
  await mkdir(mutatedScripts, { recursive: true });
  await mkdir(path.join(mutatedRoot, 'scripts/ci/impact'), { recursive: true });
  await mkdir(path.join(mutatedRoot, 'scripts/ci/browser'), { recursive: true });
  t.after(() => rm(mutatedRoot, { recursive: true, force: true }));
  await cp(new URL('task-inputs.mjs', import.meta.url), path.join(mutatedScripts, 'task-inputs.mjs'));
  await cp(new URL('../impact/contract.mjs', import.meta.url), path.join(mutatedRoot, 'scripts/ci/impact/contract.mjs'));
  await cp(new URL('../impact/workspace-graph.mjs', import.meta.url), path.join(mutatedRoot, 'scripts/ci/impact/workspace-graph.mjs'));
  await cp(new URL('../browser/image-digests.mjs', import.meta.url), path.join(mutatedRoot, 'scripts/ci/browser/image-digests.mjs'));
  const toolchainDirectory = path.join(mutatedRoot, 'packages/persistence-postgres/tests/db-contract');
  await mkdir(toolchainDirectory, { recursive: true });
  await cp(
    new URL('../../../packages/persistence-postgres/tests/db-contract/toolchain.json', import.meta.url),
    path.join(toolchainDirectory, 'toolchain.json'),
  );
  const digestsFile = path.join(mutatedRoot, 'scripts/ci/browser/image-digests.mjs');
  const digests = await readFile(digestsFile, 'utf8');
  await writeFile(digestsFile, digests.replace(PLAYWRIGHT_IMAGE_DIGESTS.chromium, `sha256:${'f'.repeat(64)}`));
  await mkdir(path.join(mutatedRoot, 'scripts/shared'), { recursive: true });
  await cp(new URL('../../shared/postgres-image.mjs', import.meta.url), path.join(mutatedRoot, 'scripts/shared/postgres-image.mjs'));
  await cp(new URL('../../shared/aqua.mjs', import.meta.url), path.join(mutatedRoot, 'scripts/shared/aqua.mjs'));
  await mkdir(path.join(mutatedRoot, 'deploy'), { recursive: true });
  await cp(new URL('../../../deploy/tools/', import.meta.url), path.join(mutatedRoot, 'deploy/tools'), { recursive: true });
  await mkdir(path.join(mutatedRoot, 'scripts/architecture'), { recursive: true });
  await cp(new URL('../../architecture/constants.mjs', import.meta.url), path.join(mutatedRoot, 'scripts/architecture/constants.mjs'));
  await mkdir(path.join(mutatedRoot, 'scripts/strictdoc'), { recursive: true });
  await cp(
    new URL('../../strictdoc/test-source-path.mjs', import.meta.url),
    path.join(mutatedRoot, 'scripts/strictdoc/test-source-path.mjs'),
  );
  await cp(new URL('../../strictdoc/inputs.mjs', import.meta.url), path.join(mutatedRoot, 'scripts/strictdoc/inputs.mjs'));
  const { captureTaskInputSource: captureWithChangedChromiumImage } = await import(
    pathToFileURL(path.join(mutatedScripts, 'task-inputs.mjs')).href
  );
  const inputs = { root, sha, runtime };
  const original = captureTaskInputSource(inputs);
  const changed = captureWithChangedChromiumImage(inputs);
  for (const profile of ['full']) {
    for (const shard of ['ui-v1', 'core', 'oauth-web', 'auth-recovery', 'passkey-bootstrap']) {
      const task = `browser-${profile}-${shard}`;
      assert.notEqual(changed(task).environment, original(task).environment, `${task} runs in the changed Chromium image`);
    }
  }
});

test('Only the dedicated Passkey shards bind the acceptance opt-in', () => {
  for (const profile of PROFILES) {
    for (const { id } of BROWSER_SHARDS) {
      const task = `browser-${profile}-${id}`;
      const invocation = taskInvocation(task);
      assert.equal(invocation.environmentKeys.includes('CODEXIA_PASSKEY_ACCEPTANCE'), id === 'passkey-bootstrap', task);
    }
  }
});

test('database contract proof records its isolated PG18/pgTAP/tbls/age verification command', async t => {
  const root = await fixture(t);
  const sha = await git(root, 'rev-parse', 'HEAD');
  assert.deepEqual(taskInvocation('db-contract', runtime.execPath), {
    executable: 'pnpm',
    arguments: ['--filter', '@codexia/persistence-postgres', 'run', 'test:db-contract'],
    environmentKeys: ['CODEXIA_CI_REPORT_DIR'],
  });
  const closure = captureTaskInputClosure({ root, sha, task: 'db-contract', runtime });
  assert.notEqual(closure.producers, captureTaskInputClosure({ root, sha, task: 'unit-core', runtime }).producers);
});

test('architecture G5 proof binds its isolated tool lock, immutable image, invocation, and nested report location', async t => {
  const root = await fixture(t);
  const sha = await git(root, 'rev-parse', 'HEAD');
  const capture = captureTaskInputSource({ root, sha, runtime });
  const closure = capture('architecture-g5');
  assert.equal(taskWorkflowJob('architecture-g5'), 'unit');
  assert.deepEqual(taskInvocation('architecture-g5', runtime.execPath), [
    {
      executable: 'pnpm',
      arguments: ['--dir', 'scripts/architecture', 'install', '--frozen-lockfile', '--ignore-scripts', '--prefer-offline'],
      environmentKeys: [],
    },
    {
      executable: 'docker',
      arguments: ['pull', 'docker.io/threagile/threagile@sha256:abb9eccb111a2059c4876759a24245db02ad295b1608d3a4634ec250f38d9640'],
      environmentKeys: [],
    },
    {
      executable: runtime.execPath,
      arguments: ['scripts/architecture/verify.mjs'],
      environmentKeys: ['CODEXIA_ARCHITECTURE_EVIDENCE_DIR'],
    },
  ]);
  assert.notEqual(closure.recipe, capture('unit-core').recipe);
  assert.notEqual(closure.producers, capture('unit-core').producers);
  const expectedEnvironment = {
    CI: 'true',
    NODE_ENV: 'workflow-default',
    TZ: 'workflow-default',
    LANG: 'runner-default',
    LC_ALL: 'runner-default',
    CODEXIA_TEST_DATABASE_URL: 'postgres://codexia:codexia@127.0.0.1:5432/codexia_test',
    CODEXIA_AUTH_TEST_DATABASE_URL: 'postgres://codexia:codexia@127.0.0.1:5432/codexia_auth_test',
    CODEXIA_AUTH_TEST_DISPOSABLE: '1',
    CODEXIA_ARCHITECTURE_EVIDENCE_DIR: '<CODEXIA_CI_REPORT_DIR>/architecture',
  };
  const expectedEnvironmentIdentity = {
    runtime: { platform: runtime.platform, arch: runtime.arch, imageOS: runtime.imageOS, imageVersion: runtime.imageVersion },
    env: expectedEnvironment,
  };
  assert.equal(closure.environment, createHash('sha256').update(JSON.stringify(expectedEnvironmentIdentity)).digest('hex'));
});

test('Swift private preparation overlaps G5, workspace writes and Go remain ordered after either failure', async t => {
  const root = await fixture(t);
  const assets = await mkdtemp(path.join(os.tmpdir(), 'codexia-architecture-runner-'));
  t.after(() => rm(assets, { recursive: true, force: true }));
  const bin = path.join(assets, 'bin');
  const tools = path.join(assets, 'toolchain/usr/bin');
  for (const directory of [bin, tools, 'scripts/ios', 'scripts/shared', 'ios/CodexiaTransport']) {
    await mkdir(path.resolve(root, directory), { recursive: true });
  }
  const shell = (file, body) => writeFile(file, `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  for (const name of ['pnpm', 'docker', 'findmnt']) await shell(path.join(bin, name), 'exit 0');
  await shell(
    path.join(tools, 'swift'),
    `if [ "$1" = --version ]; then
    touch "$STATE/prepared"
    [ "$FAIL" != swift ] || exit 71
    printf '%s\\n' 'Swift version 6.3.2 (swift-6.3.2-RELEASE)' 'Target: x86_64-unknown-linux-gnu'
  else
    test -f "$STATE/g5-finished"
    if kill -0 "$(cat "$STATE/g5-pid")" 2>/dev/null; then exit 73; fi
    if [ "$1" = test ]; then echo "$3" >> "$STATE/tested"; fi
  fi`,
  );
  await writeFile(
    path.join(root, 'scripts/ios/swift-linux-toolchain.json'),
    JSON.stringify({
      version: '6.3.2',
      versionLine: 'Swift version 6.3.2 (swift-6.3.2-RELEASE)',
      squashfs: { reference: `ghcr.io/example/swift@sha256:${'a'.repeat(64)}`, sha256: 'b'.repeat(64) },
    }),
  );
  await cp(new URL('../../ios/verify-linux-swift.sh', import.meta.url), path.join(root, 'scripts/ios/verify-linux-swift.sh'));
  await shell(path.join(root, 'scripts/ios/test-fixture.sh'), 'echo fixture >>"$STATE/tested"');
  await shell(path.join(root, 'scripts/shared/python-env.sh'), 'mkdir -p "$3/bin"');
  await shell(path.join(root, 'ios/CodexiaTransport/generate.sh'), 'test -f "$STATE/g5-finished"');
  await writeFile(
    path.join(root, 'scripts/architecture/verify.mjs'),
    `import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    const state = process.env.STATE;
    writeFileSync(state + '/g5-pid', String(process.pid));
    if (process.env.CODEXIA_CI_CONCURRENCY === '1') {
      if (existsSync(state + '/prepared')) throw new Error('Swift overlapped serial execution');
    } else {
      for (let i = 0; i < 200 && !existsSync(state + '/prepared'); i++) await setTimeout(10);
      if (!existsSync(state + '/prepared')) throw new Error('Swift did not start private preparation during G5');
    }
    writeFileSync(state + '/g5-finished', '');
    if (process.env.FAIL === 'g5') process.exitCode = 72;
  `,
  );
  await git(root, 'add', '.');
  await git(root, 'commit', '-qm', 'architecture overlap fixture');
  const sha = await git(root, 'rev-parse', 'HEAD');
  const planFile = path.join(assets, 'plan.json');
  await writeFile(planFile, JSON.stringify(createVerificationPlan({ event: 'push', files: null, sha })));
  const runner = fileURLToPath(new URL('../execution/group.mjs', import.meta.url));
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GITHUB_|CODEXIA_CI_|NODE_TEST_)/u.test(key)));
  for (const mode of ['overlap', 'g5', 'swift', 'serial']) {
    const state = path.join(assets, mode);
    await mkdir(state);
    await symlink(path.join(assets, 'toolchain'), path.join(state, 'swift-mounted'));
    const env = {
      ...baseEnv,
      PATH: bin + path.delimiter + process.env.PATH,
      STATE: state,
      FAIL: mode,
      RUNNER_TEMP: state,
      CODEXIA_CI_PLAN_PATH: planFile,
      CODEXIA_CI_REPORT_DIR: state,
      CODEXIA_CI_CONCURRENCY: mode === 'serial' ? '1' : '2',
    };
    const result = spawnSync(process.execPath, [runner, 'unit-architecture'], { cwd: root, env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.status, ['g5', 'swift'].includes(mode) ? 1 : 0, `${mode}: ${result.stdout}${result.stderr}`);
    const { results } = JSON.parse(await readFile(path.join(state, 'report.json'), 'utf8'));
    assert.deepEqual(
      results.map(({ task, status }) => [task, status]),
      [
        ['architecture-g5', mode === 'g5' ? 'failed' : 'passed'],
        ['swift-linux', mode === 'swift' ? 'failed' : 'passed'],
      ],
    );
    assert.deepEqual(results[1].invocations, [taskInvocation('swift-linux')]);
    if (mode !== 'swift')
      assert.equal(
        await readFile(path.join(state, 'tested'), 'utf8'),
        'ios/CodexiaTransport\nios/CodexiaEditor\nios/CodexiaAppCore\nfixture\n',
      );
    assert.equal(await git(root, 'status', '--porcelain'), '');
  }
  // Standalone verification never reads stdin. A CI process losing its parent fails closed.
  await symlink(path.join(assets, 'toolchain'), path.join(assets, 'swift-mounted'));
  const env = {
    ...baseEnv,
    PATH: bin + path.delimiter + process.env.PATH,
    STATE: path.join(assets, 'serial'),
    FAIL: '',
    RUNNER_TEMP: assets,
  };
  for (const [args, input, status] of [
    [[], '', 0],
    [['--wait-for-workspace'], '', 1],
    [['--wait-for-workspace'], 'wrong\n', 1],
  ]) {
    const result = spawnSync('bash', ['scripts/ios/verify-linux-swift.sh', ...args], { cwd: root, env, input, timeout: 3000 });
    assert.equal(result.status, status);
  }
});

test('affected requirements trace receives the exact source and isolated task environment', async t => {
  const root = await fixture(t);
  const sourceRoot = path.resolve(import.meta.dirname, '../../..');
  const archive = execFileSync('git', ['archive', 'HEAD'], { cwd: sourceRoot, maxBuffer: 100 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', root], { input: archive });
  await rm(path.join(root, 'packages/core/index.test.mjs'));
  await symlink(path.join(sourceRoot, 'node_modules'), path.join(root, 'node_modules'));
  await symlink(path.join(sourceRoot, 'packages/core/node_modules'), path.join(root, 'packages/core/node_modules'));
  await symlink(path.join(sourceRoot, 'scripts/ci/evidence/node_modules'), path.join(root, 'scripts/ci/evidence/node_modules'));
  await symlink(path.join(sourceRoot, 'scripts/github/node_modules'), path.join(root, 'scripts/github/node_modules'));
  const trace = path.join(root, 'scripts/strictdoc/verify.mjs');
  await writeFile(
    trace,
    `import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
const { CODEXIA_CI_REPORT_DIR: report, CODEXIA_CI_SOURCE_SHA: source,
  CODEXIA_CI_TASK: task, STRICTDOC_BIN: tool } = process.env;
await mkdir(report, { recursive: true });
await writeFile(path.join(report, 'observed.json'), JSON.stringify({ report, source, task, tool, cwd: process.cwd(), node: process.execPath }));
`,
  );
  await git(root, 'add', '-A');
  await git(root, 'commit', '-qm', 'fixture baseline');
  const base = await git(root, 'rev-parse', 'HEAD');
  await writeFile(trace, `${await readFile(trace, 'utf8')}// affected requirements trace\n`);
  await git(root, 'add', 'scripts/strictdoc/verify.mjs');
  await git(root, 'commit', '-qm', 'affected trace');
  const sha = await git(root, 'rev-parse', 'HEAD');
  const plan = createVerificationPlan({ files: ['scripts/strictdoc/verify.mjs'], event: 'pull_request', sha, base });
  assert.deepEqual(plan.groups, ['biome', 'types-tests', 'types-trace']);
  assert.ok(plan.tasks.includes('coverage') && plan.tasks.includes('requirements-trace'));
  const planPath = path.join(root, 'plan.json');
  const report = path.join(root, 'reports');
  const tool = path.join(root, 'isolated-strictdoc');
  await writeFile(planPath, JSON.stringify(plan));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith('GITHUB_') && !key.startsWith('CODEXIA_CI_') && !key.startsWith('NODE_TEST_') && key !== 'STRICTDOC_BIN',
    ),
  );
  Object.assign(env, {
    CODEXIA_CI_PLAN_PATH: planPath,
    CODEXIA_CI_REPORT_DIR: report,
    CODEXIA_CI_SOURCE_SHA: 'f'.repeat(40),
    CODEXIA_CI_TASK: 'wrong-task',
    STRICTDOC_BIN: tool,
  });
  execFileSync(process.execPath, ['scripts/ci/execution/group.mjs', 'types-trace'], {
    cwd: root,
    env,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  const observed = JSON.parse(await readFile(path.join(report, 'requirements-trace/observed.json'), 'utf8'));
  assert.deepEqual(observed, {
    report: path.join(report, 'requirements-trace'),
    source: sha,
    task: 'requirements-trace',
    tool,
    cwd: root,
    node: process.execPath,
  });
  const result = JSON.parse(await readFile(path.join(report, 'report.json'), 'utf8'));
  const traceResult = result.results.find(item => item.task === 'requirements-trace');
  assert.deepEqual(
    traceResult.invocations,
    [taskInvocation('requirements-trace', process.execPath)],
    'Observed execution must match the certified task recipe',
  );
  assert.deepEqual(Object.fromEntries(result.results.map(({ task, status }) => [task, status])), { 'requirements-trace': 'passed' });
});

test('specification authority and native iOS and IaC sources select the existing trace proof', () => {
  for (const file of ['docs/architecture/DOCUMENTATION-AUTHORITY.sdoc', 'docs/verification/SPECIFICATION-TOOLING-ACCEPTANCE.sdoc']) {
    assert.ok(isRequirementsTraceInput(file), file);
    assert.equal(isTaskInputDocument(file, 'requirements-trace'), true, file);
  }
  for (const file of [
    'ios/CodexiaApp/Sources/CodexiaApp.swift',
    'deploy/cloudflare/ui-routes.json',
    'deploy/cloudflare/public-protocol-paths.json',
    'scripts/deployment/host/backup-runtime.mjs',
    'scripts/deployment/host/backup-database.mjs',
    'deploy/ansible/host-lock-held.py',
    'deploy/product-contract.json',
    'deploy/tools/aqua.yaml',
    'deploy/tools/aqua-checksums.json',
    'deploy/tools/bootstrap-pin.json',
    'scripts/shared/aqua.mjs',
    'deploy/postgres/010-create-app-role.sh',
    'deploy/postgres/check-volume.mjs',
    'deploy/postgres/provision-state-database.sql',
    'deploy/postgres/recover-app-role.sql',
    'deploy/postgres/reset-absent-app-database.py',
    'deploy/postgres/state-backend-files.py',
    'deploy/postgres/verify-roles.sql',
    'deploy/quadlet/codexia-db.container',
    'deploy/quadlet/codexia-postgres.volume',
    'deploy/quadlet/codexia.network',
    'deploy/quadlet/codexia-data.network',
    'deploy/quadlet/codexia-data.volume',
    'deploy/systemd/codexia-api-gate',
    'deploy/systemd/codexia-api-gate.service',
    'deploy/systemd/codexia-api.socket',
    'deploy/systemd/codexia-cloudflared.service',
    'scripts/deployment/engine/host-program.mjs',
    'scripts/deployment/engine/ports.mjs',
    'scripts/deployment/host/base-runtime.mjs',
    'scripts/deployment/host/configure.mjs',
    'scripts/deployment/host/auth-runtime.mjs',
    'scripts/deployment/host/secrets.mjs',
    'scripts/deployment/host/state-backend.mjs',
    'scripts/deployment/host/db-container.mjs',
    'scripts/deployment/host/main.mjs',
    'scripts/deployment/host/observe.mjs',
    'scripts/deployment/local/bootstrap.mjs',
    'scripts/deployment/local/environment.mjs',
    'scripts/deployment/local/operator.mjs',
    'scripts/deployment/local/operator-protocol.mjs',
    'scripts/deployment/local/operator-uninstall.mjs',
    'scripts/deployment/host/root-operation.mjs',
    'scripts/deployment/package/build-deb.mjs',
    'packages/http-contract/src/routes-core.tsp',
    'packages/http-contract/src/fastify-schema.mjs',
    'packages/http-contract/scripts/generate-openapi.mjs',
    'packages/http-contract/scripts/generated-file.mjs',
    'packages/http-contract/tspconfig.yaml',
    'pnpm-lock.yaml',
    'packages/api/src/http-contributions.ts',
    'packages/api/package.json',
    'modules/mcp/package.json',
    'modules/publishing/package.json',
  ])
    assert.equal(isRequirementsTraceInput(file), true, file);
});

const firstLine = error => error.message.split('\n')[0];
const rejectsWithReason = (fn, reason) =>
  assert.throws(fn, error => {
    assert.equal(error.code, 'ERR_ASSERTION');
    assert.equal(firstLine(error), reason);
    return true;
  });

test('task invocation and source capture reject each malformed request with its own reason', async t => {
  for (const task of ['', undefined, null, 7, {}]) rejectsWithReason(() => taskInvocation(task), 'Task name is required');

  const root = await fixture(t);
  const sha = await git(root, 'rev-parse', 'HEAD');
  for (const bad of [undefined, sha.toUpperCase(), sha.slice(1), `${sha}0`])
    rejectsWithReason(() => captureTaskInputSource({ root, sha: bad, runtime }), 'Invalid task proof source SHA');
  for (const bad of [undefined, null, 'linux'])
    rejectsWithReason(() => captureTaskInputSource({ root, sha, runtime: bad }), 'Task proof runtime is required');

  // A root package.json that is absent or not a regular file cannot anchor a proof.
  const manifestOid = await git(root, 'rev-parse', 'HEAD:package.json');
  await git(root, 'read-tree', 'HEAD');
  await git(root, 'update-index', '--force-remove', 'package.json');
  const withoutManifest = await git(root, 'commit-tree', await git(root, 'write-tree'), '-m', 'x');
  rejectsWithReason(
    () => captureTaskInputSource({ root, sha: withoutManifest, runtime }),
    'Task proof requires a regular root package.json',
  );
  await git(root, 'update-index', '--add', '--cacheinfo', `120000,${manifestOid},package.json`);
  const symlinkManifest = await git(root, 'commit-tree', await git(root, 'write-tree'), '-m', 'x');
  rejectsWithReason(
    () => captureTaskInputSource({ root, sha: symlinkManifest, runtime }),
    'Task proof requires a regular root package.json',
  );
  await git(root, 'update-index', '--force-remove', 'package.json');
  await git(root, 'update-index', '--add', '--cacheinfo', `100755,${manifestOid},package.json`);
  const executableManifest = await git(root, 'commit-tree', await git(root, 'write-tree'), '-m', 'x');
  assert.equal(typeof captureTaskInputSource({ root, sha: executableManifest, runtime }), 'function');

  // Submodule entries are not blobs and cannot be fingerprinted from the tree.
  await git(root, 'update-index', '--add', '--cacheinfo', `100644,${manifestOid},package.json`);
  await git(root, 'update-index', '--add', '--cacheinfo', `160000,${sha},vendor/submodule`);
  const withSubmodule = await git(root, 'commit-tree', await git(root, 'write-tree'), '-m', 'x');
  rejectsWithReason(
    () => captureTaskInputSource({ root, sha: withSubmodule, runtime }),
    'Unsupported task input object type for vendor/submodule',
  );
});

test('a shared immutable Git source yields the same closures and rejects another root or SHA', async t => {
  const root = await fixture(t);
  const sha = await git(root, 'rev-parse', 'HEAD');
  const source = readImmutableTaskSource({ root, sha });
  for (const task of ['unit-core', 'unit-app', 'requirements-trace']) {
    assert.deepEqual(
      captureTaskInputSource({ root, sha, runtime, source })(task),
      captureTaskInputSource({ root, sha, runtime })(task),
      task,
    );
  }
  const other = { ...runtime, nodeVersion: 'v0.0.0', arch: 'other' };
  assert.notEqual(
    captureTaskInputSource({ root, sha, runtime: other, source })('unit-core').toolchain,
    captureTaskInputSource({ root, sha, runtime, source })('unit-core').toolchain,
  );
  const second = await git(root, 'commit-tree', 'HEAD^{tree}', '-m', 'second');
  rejectsWithReason(
    () => captureTaskInputSource({ root, sha: second, runtime, source }),
    'Task input source belongs to another root or SHA',
  );
  assert.ok(Object.isFrozen(source) && Object.isFrozen(source.tree));
});

// A tree that carries every Workspace manifest, so the exact Workspace graph (not the
// conservative whole-source closure) is resolvable from Git objects.
async function completeWorkspaceCommit(root, extra = {}) {
  await git(root, 'read-tree', 'HEAD');
  for (const { id, path: dir } of WORKSPACES) {
    const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: root,
      input: JSON.stringify({ name: `@fixture/${id}` }),
      encoding: 'utf8',
    }).trim();
    await git(root, 'update-index', '--add', '--cacheinfo', `100644,${oid},${dir}/package.json`);
  }
  for (const [file, [mode, oid, ...flags]] of Object.entries(extra)) {
    await git(root, 'update-index', '--add', ...flags, '--cacheinfo', `${mode},${oid},${file}`);
  }
  return git(root, 'commit-tree', await git(root, 'write-tree', '--missing-ok'), '-m', 'workspaces');
}

test('unreadable Workspace manifests degrade the exact graph to the conservative closure while a missing root manifest fails', async t => {
  const root = await fixture(t);
  const conservative = captureTaskInputSource({ root, sha: await git(root, 'rev-parse', 'HEAD'), runtime })('unit-app');
  const complete = await completeWorkspaceCommit(root);
  const exact = captureTaskInputSource({ root, sha: complete, runtime })('unit-app');
  assert.notEqual(exact.producers, conservative.producers, 'a complete Workspace set must resolve the exact graph');

  const invalid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: '{', encoding: 'utf8' }).trim();
  const cases = {
    'missing object': await completeWorkspaceCommit(root, { 'app/package.json': ['100644', '1'.repeat(40), '--info-only'] }),
    'invalid JSON': await completeWorkspaceCommit(root, { 'app/package.json': ['100644', invalid] }),
    'not a regular file': await completeWorkspaceCommit(root, { 'app/package.json': ['120000', invalid] }),
  };
  for (const [name, sha] of Object.entries(cases)) {
    assert.equal(captureTaskInputSource({ root, sha, runtime })('unit-app').producers, conservative.producers, name);
  }
  const missingRoot = await completeWorkspaceCommit(root, { 'package.json': ['100644', '2'.repeat(40), '--info-only'] });
  assert.throws(() => captureTaskInputSource({ root, sha: missingRoot, runtime }), /Missing root manifest object/u);
});

test('a corrupt Git batch response for the Workspace manifests fails closed instead of falling back', async t => {
  const root = await fixture(t);
  const sha = await completeWorkspaceCommit(root);
  // The first batch (root manifest) is genuine; only the Workspace batch is corrupted.
  assert.equal(typeof captureTaskInputSource({ root, sha, runtime }), 'function');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const shim = await mkdtemp(path.join(os.tmpdir(), 'codexia-git-shim-'));
  t.after(() => rm(shim, { recursive: true, force: true }));
  const counter = path.join(shim, 'batches');
  const corrupt = { truncated: 'head -c -1', surplus: 'cat; printf "x\\n"', wrongHeader: "sed 's/ blob / tree /'" };
  const original = process.env.PATH;
  t.after(() => {
    process.env.PATH = original;
  });
  for (const [name, filter] of Object.entries(corrupt)) {
    await writeFile(counter, '');
    await writeFile(
      path.join(shim, 'git'),
      `#!/bin/sh\ncase " $* " in *" --batch "*) echo x >> '${counter}'; if [ "$(wc -l < '${counter}')" -gt 1 ]; then ${realGit} "$@" | { ${filter}; }; else exec ${realGit} "$@"; fi ;; *) exec ${realGit} "$@" ;; esac\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${shim}:${original}`;
    assert.throws(() => captureTaskInputSource({ root, sha, runtime }), /Git batch response/u, name);
    assert.equal((await readFile(counter, 'utf8')).split('\n').length - 1, 2, `${name}: the Workspace batch was reached`);
  }
});
