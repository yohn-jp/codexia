import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { testFilePattern } from '../impact/contract.mjs';

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function listFiles(root, ...args) {
  return execFileSync('git', ['-c', `safe.directory=${path.resolve(root)}`, 'ls-files', '-z', ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);
}

// Tracked tests always count, including force-added files in ignored directories.
// Local untracked inputs follow Git's ignore rules, including the scripts/build exception.
export async function discoverTestSources(root) {
  const files = listFiles(root, '--cached', '--others', '--exclude-standard')
    .filter(file => testFilePattern.test(file))
    .sort();
  for (const file of files) {
    if (!(await lstat(path.join(root, file))).isFile()) throw new Error(`Expected a regular test source: ${file}`);
  }
  return files;
}

// Filter the Git index (also available in a sparse checkout). A force-added
// generated file must invalidate a reused coverage proof as well as a fresh run.
export function trackedHttpOutputs(root) {
  const swiftRoot = 'ios/CodexiaTransport/Sources/CodexiaAPI/';
  const outputs = [
    'packages/http-contract/openapi/codexia.openapi.yaml',
    'packages/api/src/generated/http-contract.json',
    'app/src/generated/http/',
    'app/src/generated/auth-methods/',
    `${swiftRoot}Generated/`,
    ...[
      'Client',
      'Types',
      'Types+Operations',
      'Types+Components',
      ...['Headers', 'Parameters', 'RequestBodies', 'Responses', 'Schemas'].map(type => `Types+Components+${type}`),
    ].map(name => `${swiftRoot + name}.swift`),
  ];
  return listFiles(root, '--', ...outputs);
}

export async function discoverWorkspacePaths(root) {
  const workspaces = ['app'];
  for (const area of ['packages', 'modules']) {
    const entries = await readdir(path.join(root, area), { withFileTypes: true });
    for (const entry of entries.filter(candidate => candidate.isDirectory())) {
      const packageEntries = await readdir(path.join(root, area, entry.name));
      if (packageEntries.includes('package.json')) workspaces.push(`${area}/${entry.name}`);
    }
  }
  return workspaces.sort();
}

/** Build a conservative report-only closure for the static full-plan coverage task. */
export async function captureCoverageInputClosure({ root, runtime, invocation, workflowJob }) {
  const sourcePaths = [
    'scripts/ci/execution/workspace.mjs',
    'scripts/ci/impact/contract.mjs',
    'scripts/ci/biome/policy-inputs.mjs',
    'scripts/ci/execution/parallel.mjs',
    'scripts/ci/impact/plan.mjs',
    'scripts/ci/impact/workspace-graph.mjs',
    'scripts/ci/execution/group.mjs',
    'scripts/ci/evidence/profile-artifact.mjs',
    'scripts/ci/evidence/download-artifacts.mjs',
    'scripts/deployment/bootstrap/config-identity.mjs',
    'scripts/github/archive.mjs',
    'scripts/github/octokit.mjs',
    'scripts/github/paginate-actions.mjs',
    'scripts/github/repository.mjs',
    'scripts/github/transfer.mjs',
    'scripts/ci/evidence/stage-receipt.mjs',
    'scripts/ci/evidence/job-name.mjs',
    'scripts/ci/evidence/producer-artifact.mjs',
    'scripts/ci/evidence/artifact-selection.mjs',
    'scripts/ci/browser/fixture.mjs',
    'scripts/ci/browser/image-digests.mjs',
    'scripts/ci/evidence/input-proof.mjs',
    'scripts/ci/evidence/task-inputs.mjs',
    'scripts/strictdoc/inputs.mjs',
    'scripts/ci/evidence/coverage-inputs.mjs',
    'scripts/ci/repowise-coverage/coverage-contract.mjs',
    'scripts/ci/repowise-coverage/write-shard.mjs',
    'scripts/ci/repowise-coverage/collect.mjs',
    'scripts/ci/repowise-coverage/lcov.mjs',
    'scripts/ci/repowise-coverage/v8.mjs',
    '.github/workflows/verify.yml',
    '.github/workflows/verify-profile.yml',
  ];
  const workspaceDirectories = await discoverWorkspacePaths(root);
  const manifestPaths = [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'scripts/ci/package.json',
    'scripts/deployment/package.json',
    'scripts/github/package.json',
    'scripts/ci/repowise-coverage/package.json',
    'scripts/ci/repowise-coverage/pnpm-lock.yaml',
    ...workspaceDirectories.map(directory => `${directory}/package.json`),
  ];
  const fileDigests = async paths =>
    Promise.all(
      [...new Set(paths)].sort().map(async relativePath => {
        const bytes = await readFile(path.join(root, relativePath));
        return [relativePath, createHash('sha256').update(bytes).digest('hex')];
      }),
    );
  const closure = {
    source: digest({ files: await fileDigests(sourcePaths), trackedHttpOutputs: trackedHttpOutputs(root) }),
    tests: digest(await fileDigests(await discoverTestSources(root))),
    dependencies: digest(await fileDigests(manifestPaths)),
    environment: digest({ cwd: root, platform: runtime.platform, arch: runtime.arch }),
    toolchain: digest({
      nodeVersion: runtime.nodeVersion,
      execPath: runtime.execPath,
      imageOS: runtime.imageOS ?? null,
      imageVersion: runtime.imageVersion ?? null,
    }),
    recipe: digest({ invocation, workflowJob, mode: 'static-coverage' }),
    producers: digest({ prerequisites: [], workspaceDirectories }),
  };
  return closure;
}

export function coverageInputProof({ closure, sourceSha, planDigest, workflowRunId, workflowAttempt, workflowJob, runtime }) {
  return {
    format: 'codexia-ci-task-input-proof/v2',
    task: 'coverage',
    mode: 'static-coverage',
    status: 'passed',
    sourceSha,
    planDigest,
    workflowRunId,
    workflowAttempt,
    workflowJob,
    runtime,
    inputClosure: closure,
  };
}

export function coverageInvocation(executable) {
  return { executable, arguments: ['scripts/ci/execution/workspace.mjs', 'coverage'], environmentKeys: [] };
}

export function coverageRuntime(env = process.env) {
  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    execPath: process.execPath,
    cwd: process.cwd(),
    imageOS: env.ImageOS ?? null,
    imageVersion: env.ImageVersion ?? null,
  };
}
