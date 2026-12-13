import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evidenceCheckoutInputs } from './evidence-checkout.mjs';

test('evidence checkout retains the complete test and workspace manifest inventory', () => {
  const files = [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'packages/api/package.json',
    'packages/api/src/server.ts',
    'packages/api/test/server.test.mjs',
    'packages/persistence-postgres/package.json',
    'packages/persistence-postgres/src/schema-source.ts',
    'packages/persistence-postgres/schema/001.sql',
    'modules/story/package.json',
    'modules/story/src/deep/example.spec.tsx',
    'app/package.json',
    'app/src/index.tsx',
    'app/src/application/navigation.test.ts',
    'tests/e2e/editor.spec.ts',
    'other/flow-acceptance.mjs',
    'profiles/core/package.json',
    'profiles/core.json',
    'scripts/ci/impact/plan.mjs',
    'scripts/ci/evidence/package.json',
    'deploy/quadlet/codexia-api.container',
    '.github/workflows/verify.yml',
    '.github/workflows/verify-profile.yml',
    'ios/Sources/App.swift',
    'docs/overview.md',
    '.agents/example.md',
  ];
  const selected = evidenceCheckoutInputs(files);
  assert.ok(selected);
  assert.deepEqual(
    selected.required,
    files
      .filter(
        file =>
          !['packages/api/src/server.ts', 'app/src/index.tsx', 'ios/Sources/App.swift', 'docs/overview.md', '.agents/example.md'].includes(
            file,
          ),
      )
      .sort(),
  );
});
test('unknown workspace directories and unsafe sparse literals require full checkout', () => {
  assert.equal(evidenceCheckoutInputs(['packages/new/src/index.ts']), null);
  assert.equal(evidenceCheckoutInputs(['modules/story/package.json', 'modules/story/src/file [1].test.ts']), null);
});

test('materialization binds the exact source before touching the checkout', async t => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { materializeEvidenceInputs } = await import('./evidence-checkout.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'codexia-evidence-checkout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'ci@example.test');
  git('config', 'user.name', 'CI');
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{}\n');
  await writeFile(path.join(root, 'scripts/a.mjs'), 'export {};\n');
  await writeFile(path.join(root, 'docs/guide.md'), 'guide\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'one');
  const first = git('rev-parse', 'HEAD');
  await writeFile(path.join(root, 'scripts/b.mjs'), 'export {};\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'two');
  const second = git('rev-parse', 'HEAD');
  const refuses = (sha, expected) =>
    assert.throws(
      () => materializeEvidenceInputs(root, sha),
      error => error.code === 'ERR_ASSERTION' && expected.test(error.message.split('\n')[0]),
    );
  for (const bad of [undefined, 'zz', first.toUpperCase(), first.slice(1)])
    refuses(bad, /^The input did not match the regular expression/u);
  refuses(first, /^Evidence checkout must use the exact source$/u);
  const result = materializeEvidenceInputs(root, second);
  assert.equal(result.sparse, true);
  assert.equal(result.tracked, 4);
  assert.equal(git('rev-parse', 'HEAD'), second);
  // A tracked workspace directory without a manifest forces the complete checkout.
  git('sparse-checkout', 'disable');
  await mkdir(path.join(root, 'packages/unknown'), { recursive: true });
  await writeFile(path.join(root, 'packages/unknown/index.ts'), 'export {};\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'three');
  const third = git('rev-parse', 'HEAD');
  const full = materializeEvidenceInputs(root, third);
  assert.equal(full.sparse, false);
  assert.equal(full.materialized, full.tracked);
});
