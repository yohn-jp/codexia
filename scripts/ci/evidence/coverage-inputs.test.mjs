import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { captureCoverageInputClosure, coverageInputProof, coverageInvocation, coverageRuntime, trackedHttpOutputs } from './coverage-inputs.mjs';
import { selectEquivalentTaskProofs } from './input-proof.mjs';

const identity = { sourceSha: 'a'.repeat(40), planDigest: 'b'.repeat(64), workflowRunId: 42, workflowAttempt: 1 };
function taskProof(inputClosure) {
  return { task: 'coverage', status: 'passed', ...identity, workflowJob: 'types', inputClosure };
}

test('coverage closure changes when a declared test input changes and is stable otherwise', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codexia-coverage-closure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  await cp(new URL('../../', import.meta.url), path.join(root, 'scripts'), { recursive: true });
  for (const directory of ['app', 'packages/core', 'packages/api', 'packages/http-contract', 'modules/story', '.github/workflows']) {
    await mkdir(path.join(root, directory), { recursive: true });
  }
  for (const file of ['.github/workflows/verify.yml', '.github/workflows/verify-profile.yml', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
    'app/package.json', 'packages/core/package.json', 'packages/api/package.json', 'packages/http-contract/package.json', 'modules/story/package.json']) {
    await cp(new URL(`../../../${file}`, import.meta.url), path.join(root, file));
  }
  await writeFile(path.join(root, 'packages/core/core.spec.ts'), 'export {};\n');
  const input = { root, runtime: { platform: 'linux', arch: 'x64', nodeVersion: 'v24.22.3', execPath: '/usr/bin/node', imageOS: 'ubuntu24', imageVersion: '20261115.1' },
    invocation: { executable: '/usr/bin/node', arguments: ['scripts/ci/execution/workspace.mjs', 'coverage'], environmentKeys: [] }, workflowJob: 'types_tests' };
  const original = await captureCoverageInputClosure(input);
  const adjacentDirectory = path.join(root, 'packages/adjacent');
  await mkdir(adjacentDirectory);
  await writeFile(path.join(adjacentDirectory, 'README.md'), 'An adjunct without a package manifest\n');
  assert.deepEqual(await captureCoverageInputClosure(input), original,
    'manifestless directories do not change workspace coverage');
  const adjacentManifest = path.join(adjacentDirectory, 'package.json');
  await writeFile(adjacentManifest, '{"name":"fixture-adjacent"}\n');
  const additionalWorkspace = await captureCoverageInputClosure(input);
  assert.notEqual(additionalWorkspace.dependencies, original.dependencies,
    'a new workspace manifest invalidates coverage proof');
  assert.notEqual(additionalWorkspace.producers, original.producers,
    'the discovered workspace inventory participates in coverage proof');
  await rm(adjacentManifest);
  const swift = 'ios/CodexiaTransport/Sources/CodexiaAPI/';
  const outputs = [
    'app/src/generated/auth-methods/client.ts', 'app/src/generated/http/schemas/works.ts',
    'packages/api/src/generated/http-contract.json', 'packages/http-contract/openapi/codexia.openapi.yaml',
    swift + 'Generated/Client.swift', swift + 'Types+Components+Schemas.swift',
  ];
  const handWritten = ['app/src/generated/browser-modules.ts', swift + 'PackageAnchor.swift'];
  for (const file of [...outputs, ...handWritten]) {
    await mkdir(path.join(root, path.dirname(file)), { recursive: true });
    await writeFile(path.join(root, file), 'fixture\n');
  }
  execFileSync('git', ['add', '--', ...handWritten], { cwd: root });
  assert.deepEqual(trackedHttpOutputs(root), []);
  execFileSync('git', ['add', '-f', '--', ...outputs], { cwd: root });
  assert.deepEqual(trackedHttpOutputs(root).sort(), outputs.sort());
  const tracked = await captureCoverageInputClosure(input);
  assert.notEqual(tracked.source, original.source, 'forced tracking must invalidate reused coverage');
  execFileSync('git', ['rm', '--cached', '--', ...outputs], { cwd: root });
  await mkdir(path.join(root, 'packages/core/dist'));
  await writeFile(path.join(root, 'packages/core/dist/generated.test.js'), 'generated output\n');
  const generated = await captureCoverageInputClosure(input);
  assert.deepEqual(generated, original, 'generated tests do not alter source coverage');
  assert.deepEqual(selectEquivalentTaskProofs({ tasks: ['coverage'], baseline: [taskProof(original)], candidate: [taskProof(generated)],
    baselineIdentity: identity, candidateIdentity: identity }), ['coverage']);
  await writeFile(path.join(root, 'packages/core/core.spec.ts'), 'changed test source\n');
  const changedTest = await captureCoverageInputClosure(input);
  assert.notEqual(changedTest.tests, original.tests, 'changed declared test input must invalidate coverage proof');
  assert.equal(changedTest.recipe, original.recipe, 'test contents do not change the declared task recipe');
  assert.deepEqual(selectEquivalentTaskProofs({ tasks: ['coverage'], baseline: [taskProof(original)], candidate: [taskProof(changedTest)],
    baselineIdentity: identity, candidateIdentity: identity }), [], 'changed declared input must refuse proof reuse');
  await writeFile(path.join(root, 'scripts/ci/execution/workspace.mjs'), 'changed coverage implementation\n');
  const changedSource = await captureCoverageInputClosure(input);
  assert.notEqual(changedSource.source, changedTest.source, 'changed coverage implementation must invalidate coverage proof');
  await writeFile(path.join(root, 'scripts/ci/evidence/task-inputs.mjs'), 'changed proof input classification\n');
  const changedClassification = await captureCoverageInputClosure(input);
  assert.notEqual(changedClassification.source, changedSource.source, 'changed proof input classification must invalidate coverage proof');
  await writeFile(path.join(root, 'scripts/ci/browser/image-digests.mjs'), 'changed runtime image identity\n');
  const changedImageIdentity = await captureCoverageInputClosure(input);
  assert.notEqual(changedImageIdentity.source, changedClassification.source,
    'changing a runtime/proof image digest must invalidate the coverage input proof');
  assert.deepEqual(selectEquivalentTaskProofs({ tasks: ['coverage'], baseline: [taskProof(changedClassification)], candidate: [taskProof(changedImageIdentity)],
    baselineIdentity: identity, candidateIdentity: identity }), [],
    'coverage proof must refuse reuse after browser image identity changes');
  await writeFile(path.join(root, 'pnpm-lock.yaml'), 'changed dependency lock\n');
  const changedDependencies = await captureCoverageInputClosure(input);
  assert.notEqual(changedDependencies.dependencies, changedImageIdentity.dependencies, 'changed lockfile must invalidate coverage proof');
  await writeFile(path.join(root, 'scripts/ci/evidence/package.json'), '{"dependencies":{"@zip.js/zip.js":"2.25.1"}}\n');
  const changedArtifactManifest = await captureCoverageInputClosure(input);
  assert.notEqual(changedArtifactManifest.dependencies, changedDependencies.dependencies,
    'changing the artifact parser package must invalidate coverage proof');
  await writeFile(path.join(root, 'scripts/ci/evidence/download-artifacts.mjs'), 'changed artifact parser\n');
  const changedArtifactParser = await captureCoverageInputClosure(input);
  assert.notEqual(changedArtifactParser.source, changedArtifactManifest.source,
    'changing the artifact parser implementation must invalidate coverage proof');
  await writeFile(path.join(root, '.github/workflows/verify-profile.yml'), 'changed profile DAG\n');
  const changedProfileWorkflow = await captureCoverageInputClosure(input);
  assert.notEqual(changedProfileWorkflow.source, changedArtifactParser.source,
    'changing the reusable profile workflow must invalidate coverage proof');
});

async function coverageFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codexia-coverage-closure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  await cp(new URL('../../', import.meta.url), path.join(root, 'scripts'), { recursive: true });
  for (const directory of ['app', 'packages/core', 'modules/story', '.github/workflows'])
    await mkdir(path.join(root, directory), { recursive: true });
  for (const file of ['.github/workflows/verify.yml', '.github/workflows/verify-profile.yml', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
    'app/package.json', 'packages/core/package.json', 'modules/story/package.json'])
    await cp(new URL(`../../../${file}`, import.meta.url), path.join(root, file));
  const runtime = { platform: 'linux', arch: 'x64', nodeVersion: 'v24.22.3', execPath: '/usr/bin/node', imageOS: 'ubuntu24', imageVersion: '20261115.1' };
  const invocation = { executable: '/usr/bin/node', arguments: ['scripts/ci/execution/workspace.mjs', 'coverage'], environmentKeys: [] };
  return { root, input: { root, runtime, invocation, workflowJob: 'types_tests' } };
}

test('every declared coverage source and manifest input invalidates only its own digest', async t => {
  const { root, input } = await coverageFixture(t);
  const original = await captureCoverageInputClosure(input);
  const sources = ['scripts/ci/execution/workspace.mjs', 'scripts/ci/impact/contract.mjs', 'scripts/ci/execution/parallel.mjs',
    'scripts/ci/impact/plan.mjs', 'scripts/ci/impact/workspace-graph.mjs', 'scripts/ci/execution/group.mjs', 'scripts/ci/evidence/profile-artifact.mjs',
    'scripts/ci/evidence/download-artifacts.mjs', 'scripts/ci/evidence/stage-receipt.mjs', 'scripts/ci/evidence/job-name.mjs',
    'scripts/ci/evidence/producer-artifact.mjs', 'scripts/ci/evidence/artifact-selection.mjs', 'scripts/ci/browser/fixture.mjs',
    'scripts/ci/browser/image-digests.mjs', 'scripts/ci/evidence/input-proof.mjs', 'scripts/ci/evidence/task-inputs.mjs',
    'scripts/ci/evidence/coverage-inputs.mjs', 'scripts/ci/repowise-coverage/coverage-contract.mjs', 'scripts/ci/repowise-coverage/write-shard.mjs',
    'scripts/ci/repowise-coverage/collect.mjs', 'scripts/ci/repowise-coverage/lcov.mjs', 'scripts/ci/repowise-coverage/v8.mjs',
    'scripts/ci/repowise-coverage/remap.integration.mjs', '.github/workflows/verify.yml', '.github/workflows/verify-profile.yml'];
  const manifests = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'scripts/ci/evidence/package.json',
    'scripts/ci/repowise-coverage/package.json', 'scripts/ci/repowise-coverage/pnpm-lock.yaml',
    'app/package.json', 'packages/core/package.json', 'modules/story/package.json'];
  const changed = async (file, digest) => {
    const target = path.join(root, file);
    const before = await readFile(target).catch(() => null);
    await writeFile(target, 'changed ' + file + '\n');
    try {
      const closure = await captureCoverageInputClosure(input);
      for (const key of Object.keys(original)) {
        if (key === digest) assert.notEqual(closure[key], original[key], `${file} must change ${key}`);
        else assert.equal(closure[key], original[key], `${file} must not change ${key}`);
      }
    } finally {
      if (before === null) await rm(target); else await writeFile(target, before);
    }
  };
  for (const file of sources) await changed(file, 'source');
  for (const file of manifests) await changed(file, 'dependencies');
  assert.deepEqual(await captureCoverageInputClosure(input), original);
});

test('coverage closure binds runtime, invocation and workflow job through their own digests', async t => {
  const { input } = await coverageFixture(t);
  const original = await captureCoverageInputClosure(input);
  const vary = async (patch, changedKeys) => {
    const closure = await captureCoverageInputClosure({ ...input, ...patch });
    for (const key of Object.keys(original))
      assert.equal(closure[key] !== original[key], changedKeys.includes(key), `${JSON.stringify(patch)} / ${key}`);
  };
  const { runtime, invocation } = input;
  await vary({ runtime: { ...runtime, platform: 'darwin' } }, ['environment']);
  await vary({ runtime: { ...runtime, arch: 'arm64' } }, ['environment']);
  await vary({ runtime: { ...runtime, nodeVersion: 'v24.22.4' } }, ['toolchain']);
  await vary({ runtime: { ...runtime, execPath: '/opt/node' } }, ['toolchain']);
  await vary({ runtime: { ...runtime, imageOS: 'ubuntu22' } }, ['toolchain']);
  await vary({ runtime: { ...runtime, imageVersion: '1' } }, ['toolchain']);
  await vary({ runtime: { ...runtime, imageOS: undefined } }, ['toolchain']);
  await vary({ invocation: { ...invocation, arguments: ['other'] } }, ['recipe']);
  await vary({ workflowJob: 'other_job' }, ['recipe']);
});

test('coverage proof, invocation and runtime helpers keep their exact identity shape', () => {
  const closure = { source: 'a' };
  const base = { closure, sourceSha: 'a'.repeat(40), planDigest: 'b'.repeat(64), workflowRunId: 1, workflowAttempt: 2, workflowJob: 'types_tests', runtime: { platform: 'linux' } };
  const proof = coverageInputProof(base);
  assert.deepEqual(proof, { format: 'codexia-ci-task-input-proof/v2', task: 'coverage', mode: 'static-coverage', status: 'passed',
    sourceSha: base.sourceSha, planDigest: base.planDigest, workflowRunId: 1, workflowAttempt: 2, workflowJob: 'types_tests', runtime: { platform: 'linux' }, inputClosure: closure });
  assert.equal('reusedFrom' in proof, false);
  assert.deepEqual(coverageInputProof({ ...base, reusedFrom: { runId: 9 } }).reusedFrom, { runId: 9 });
  assert.deepEqual(coverageInvocation('/usr/bin/node'), { executable: '/usr/bin/node', arguments: ['scripts/ci/execution/workspace.mjs', 'coverage'], environmentKeys: [] });
  assert.deepEqual(coverageRuntime({ ImageOS: 'ubuntu24', ImageVersion: '1' }),
    { platform: process.platform, arch: process.arch, nodeVersion: process.version, execPath: process.execPath, cwd: process.cwd(), imageOS: 'ubuntu24', imageVersion: '1' });
  assert.equal(coverageRuntime({}).imageOS, null);
  assert.equal(coverageRuntime({}).imageVersion, null);
});
