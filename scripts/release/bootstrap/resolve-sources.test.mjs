import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { resolveBootstrapSources, SourceResolutionError } from './resolve-sources.mjs';

const context = { repository: 'yohn-jp/codexia', repositoryId: 7, ownerId: 9 };
const repo = { id: 7, full_name: context.repository, owner: { id: 9 } };
const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function history() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sources-'));
  roots.push(dir);
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
  };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  git('init', '-q', '-b', 'main');
  const commit = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
    git('add', '-A');
    git('commit', '-q', '-m', text);
    return git('rev-parse', 'HEAD').trim();
  };
  commit('docs/readme.md', 'base');
  const frontend = commit('app/src/main.tsx', 'frontend inputs');
  const backend = commit('packages/api/src/server.ts', 'backend inputs');
  return { git, commit, frontend, backend };
}

const run = (id, sha, workflow, extra = {}) => ({
  id,
  path: `.github/workflows/${workflow}`,
  event: 'workflow_run',
  head_branch: 'main',
  head_sha: sha,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'success',
  created_at: `2026-12-0${(id % 9) + 1}T00:00:00Z`,
  repository: repo,
  head_repository: repo,
  ...extra,
});
const artifact = (id, sha, runId, extra = {}) => ({
  id,
  name: `codexia-frontend-${sha}-attempt-1`,
  expired: false,
  digest: `sha256:${'d'.repeat(64)}`,
  created_at: '2026-12-01T00:00:00Z',
  workflow_run: { id: runId, head_sha: sha, repository_id: 7, head_repository_id: 7 },
  ...extra,
});

function port({ backend = [], frontend = [], verify = [], jobs = {}, attemptJobs = {}, artifacts = {}, releases = [] }) {
  const bindJobs = (id, values) =>
    values.map(job => ({
      run_id: id,
      head_sha: [...backend, ...frontend].find(run => run.id === id)?.head_sha,
      status: 'completed',
      started_at: '2026-12-01T00:00:00Z',
      completed_at: '2026-12-01T01:00:00Z',
      ...job,
    }));
  return {
    runs: async (workflow, sha) =>
      ({ 'backend-release.yml': backend, 'frontend-release.yml': frontend, 'verify.yml': verify })[workflow].filter(
        candidate => candidate.head_sha === sha,
      ),
    jobs: async id => bindJobs(id, jobs[id] ?? []),
    attemptJobs: async (id, attempt) => bindJobs(id, attemptJobs[id]?.[attempt] ?? []),
    artifacts: async id => artifacts[id] ?? [],
    releases: async () => releases,
  };
}
const published = id => ({ [id]: [{ name: 'Publish immutable GHCR image', conclusion: 'success' }] });
const built = id => ({ [id]: [{ name: 'Build and verify UI assets', conclusion: 'success', run_attempt: 1 }] });
const certificate = (runId, sourceSha) => ({
  tag_name: `backend-v0.1.${runId}`,
  draft: false,
  immutable: true,
  assets: [
    {
      id: 30,
      name: `codexia-backend-deployment-certificate-${sourceSha}-run-${runId}.json`,
      state: 'uploaded',
      digest: `sha256:${'d'.repeat(64)}`,
      size: 1,
    },
  ],
});

test('the certified producers of those sources are found without any manual ID', async () => {
  const h = history();
  h.commit('docs/more.md', 'docs');
  const main = h.commit('.github/workflows/ci.yml', 'ci');
  const github = port({
    backend: [run(11, main, 'backend-release.yml')],
    frontend: [run(21, main, 'frontend-release.yml')],
    jobs: { ...published(11), ...built(21) },
    releases: [certificate(11, h.backend)],
    artifacts: {
      21: [artifact(31, h.frontend, 21, { workflow_run: artifact(31, main, 21).workflow_run })],
    },
  });
  const result = await resolveBootstrapSources({ main, git: h.git, github, context });
  assert.deepEqual(result, {
    backendSource: h.backend,
    frontendSource: h.frontend,
    backendPublisherRunId: 11,
    frontendArtifactId: 31,
    frontendRunId: 21,
    frontendAttempt: 1,
    frontendDigest: 'd'.repeat(64),
  });
});

test('a batched main push uses the actual producers after both component input changes', async () => {
  const h = history();
  // One main ref update lands both component-changing commits and this unrelated final commit.
  const source = h.commit('docs/batch.md', 'batch ends here');
  const main = h.commit('docs/later.md', 'no further product change');
  const github = port({
    backend: [run(11, source, 'backend-release.yml')],
    frontend: [run(21, source, 'frontend-release.yml')],
    jobs: { ...published(11), ...built(21) },
    releases: [certificate(11, source)],
    artifacts: { 21: [artifact(31, source, 21)] },
  });
  const resolve = (main, ids = {}) => resolveBootstrapSources({ main, git: h.git, github, context, ...ids });
  const selected = await resolve(main);
  assert.deepEqual(selected, {
    backendSource: source,
    frontendSource: source,
    backendPublisherRunId: 11,
    frontendArtifactId: 31,
    frontendRunId: 21,
    frontendAttempt: 1,
    frontendDigest: 'd'.repeat(64),
  });
  assert.deepEqual(await resolve(main, { backendPublisherRunId: 11, frontendArtifactId: 31 }), selected);
  const superseded = h.commit('packages/api/src/server.ts', 'new backend inputs');
  await assert.rejects(resolve(superseded), { code: 'PRODUCER_NOT_FOUND' });
});

test('a revert recovers the newest usable certification of identical component inputs', async () => {
  const h = history();
  const differentFrontend = h.commit('app/src/main.tsx', 'temporary frontend');
  const differentBackend = h.commit('packages/api/src/server.ts', 'temporary backend');
  const equivalentFrontend = h.commit('app/src/main.tsx', 'frontend inputs');
  const equivalent = h.commit('packages/api/src/server.ts', 'backend inputs');
  h.commit('app/src/main.tsx', 'another temporary frontend');
  h.commit('packages/api/src/server.ts', 'another temporary backend');
  h.commit('app/src/main.tsx', 'frontend inputs');
  const main = h.commit('packages/api/src/server.ts', 'backend inputs');

  const github = port({
    backend: [run(11, h.backend, 'backend-release.yml'), run(12, equivalent, 'backend-release.yml')],
    frontend: [run(21, h.backend, 'frontend-release.yml'), run(22, equivalent, 'frontend-release.yml')],
    jobs: { ...published(11), ...published(12), ...built(21), ...built(22) },
    releases: [certificate(11, h.backend), certificate(12, equivalent)],
    artifacts: {
      21: [artifact(31, h.frontend, 21, { workflow_run: artifact(31, h.backend, 21).workflow_run })],
      22: [artifact(32, equivalent, 22, { expired: true })],
    },
  });
  const queried = [];
  const runIds = [];
  const artifactRuns = [];
  const jobs = github.jobs;
  github.jobs = async id => {
    runIds.push(id);
    return jobs(id);
  };
  const artifacts = github.artifacts;
  github.artifacts = async id => {
    artifactRuns.push(id);
    return artifacts(id);
  };
  const runs = github.runs;
  github.runs = async (workflow, sha) => {
    queried.push([workflow, sha]);
    return runs(workflow, sha);
  };
  const result = await resolveBootstrapSources({ main, git: h.git, github, context });
  assert.equal(result.backendSource, equivalent, 'the newest independently current Backend is selected');
  assert.equal(result.backendPublisherRunId, 12);
  assert.equal(result.frontendSource, h.frontend, 'expired newer equivalent Frontend does not hide older valid evidence');
  assert.equal(result.frontendArtifactId, 31);
  assert.equal(new Set(queried.map(pair => JSON.stringify(pair))).size, queried.length, 'a workflow/SHA inventory is queried only once');
  assert.equal(new Set(runIds).size, runIds.length, 'a producer job inventory is queried only once');
  assert.equal(new Set(artifactRuns).size, artifactRuns.length, 'an artifact inventory is queried only once');
  assert.ok(!queried.some(([workflow, sha]) => workflow === 'frontend-release.yml' && [differentFrontend, differentBackend].includes(sha)));
  assert.ok(!queried.some(([workflow, sha]) => workflow === 'backend-release.yml' && [differentBackend, equivalentFrontend].includes(sha)));
});

test('a missing, skipped, expired, foreign or other-source producer is refused with the step that recovers it', async () => {
  const h = history();
  const main = h.commit('docs/more.md', 'docs');
  const verify = [run(99, h.backend, 'verify.yml', { event: 'push' })];
  const refused = (github, message) =>
    assert.rejects(
      resolveBootstrapSources({ main, git: h.git, github, context }),
      error => error instanceof SourceResolutionError && error.code === 'PRODUCER_NOT_FOUND' && message.test(error.message),
    );
  await refused(port({ verify }), /backend-release\.yml の完了を確認/u);
  await refused(port({}), /Verify run が見つからない/u);
  // The gate skipped the publication job: this run certified nothing.
  await refused(
    port({
      backend: [run(11, h.backend, 'backend-release.yml')],
      jobs: { 11: [{ name: 'Publish immutable GHCR image', conclusion: 'skipped' }] },
      verify,
    }),
    /Backend source/u,
  );
  const common = {
    backend: [run(11, h.backend, 'backend-release.yml')],
    jobs: { ...published(11), ...built(21) },
    releases: [certificate(11, h.backend)],
    verify,
  };
  const frontendRun = (extra = {}) => [run(21, h.frontend, 'frontend-release.yml', extra)];
  await refused(
    port({
      ...common,
      frontend: frontendRun(),
      artifacts: { 21: [artifact(31, h.frontend, 21, { name: `codexia-frontend-${h.frontend}-attempt-1000000` })] },
    }),
    /Frontend source/u,
  );
  await refused(
    port({ ...common, frontend: frontendRun(), artifacts: { 21: [artifact(31, h.frontend, 21, { expired: true })] } }),
    /Frontend source/u,
  );
  await refused(port({ ...common, frontend: frontendRun(), artifacts: { 21: [artifact(31, h.backend, 21)] } }), /Frontend source/u);
  await refused(
    port({
      ...common,
      frontend: frontendRun({ repository: { ...repo, id: 8 } }),
      artifacts: { 21: [artifact(31, h.frontend, 21)] },
    }),
    /Frontend source/u,
  );
  await refused(
    port({
      ...common,
      frontend: frontendRun({ path: '.github/workflows/other.yml' }),
      artifacts: { 21: [artifact(31, h.frontend, 21)] },
    }),
    /Frontend source/u,
  );
  await refused(
    port({
      ...common,
      frontend: frontendRun({ status: 'in_progress', conclusion: null }),
      artifacts: { 21: [artifact(31, h.frontend, 21)] },
    }),
    /Frontend source/u,
  );
  await refused(
    port({
      ...common,
      frontend: frontendRun(),
      artifacts: { 21: [artifact(31, h.frontend, 21, { digest: 'md5:x' })] },
    }),
    /Frontend source/u,
  );
  await refused(
    port({
      ...common,
      frontend: frontendRun(),
      artifacts: {
        21: [artifact(31, h.frontend, 21, { workflow_run: { id: 21, head_sha: h.frontend, repository_id: 8, head_repository_id: 7 } })],
      },
    }),
    /Frontend source/u,
  );
});

test('a certified Frontend archive stays usable when a later production job of its run failed', async () => {
  const h = history();
  const main = h.commit('docs/more.md', 'docs');
  const resolved = await resolveBootstrapSources({
    main,
    git: h.git,
    context,
    github: port({
      backend: [run(11, h.backend, 'backend-release.yml')],
      frontend: [run(21, h.frontend, 'frontend-release.yml', { conclusion: 'failure' })],
      jobs: { ...published(11), ...built(21) },
      releases: [certificate(11, h.backend)],
      artifacts: { 21: [artifact(31, h.frontend, 21)] },
    }),
  });
  assert.equal(resolved.frontendArtifactId, 31);
});

test('Frontend artifact must come from the successful build attempt, not a failed earlier attempt', async () => {
  const h = history();
  const main = h.commit('docs/more.md', 'docs');
  const failedAttempt = artifact(31, h.frontend, 21);
  const succeededAttempt = artifact(32, h.frontend, 21, {
    name: `codexia-frontend-${h.frontend}-attempt-2`,
    created_at: '2026-12-02T00:00:00Z',
  });
  const outsideWindow = { ...succeededAttempt, id: 33, created_at: '2026-12-03T00:00:00Z' };
  const successfulBuild = {
    name: 'Build and verify UI assets',
    conclusion: 'success',
    run_attempt: 2,
    started_at: '2026-12-02T00:00:00Z',
    completed_at: '2026-12-02T01:00:00Z',
  };
  // GitHub can report carried-over successful build as current attempt 3,
  // despite the actual execution belonging to attempt 2.
  const carriedBuild = { ...successfulBuild, run_attempt: 3 };
  const github = port({
    backend: [run(11, h.backend, 'backend-release.yml')],
    frontend: [run(21, h.frontend, 'frontend-release.yml', { run_attempt: 3 })],
    jobs: { ...published(11), 21: [carriedBuild] },
    attemptJobs: { 21: { 1: [{ ...successfulBuild, conclusion: 'failure', run_attempt: 1 }], 2: [successfulBuild], 3: [carriedBuild] } },
    releases: [certificate(11, h.backend)],
    artifacts: { 21: [failedAttempt, succeededAttempt, outsideWindow] },
  });
  const input = { main, git: h.git, github, context };
  assert.equal((await resolveBootstrapSources(input)).frontendArtifactId, 32);
  await assert.rejects(resolveBootstrapSources({ ...input, frontendArtifactId: 31 }), { code: 'PRODUCER_MISMATCH' });
  await assert.rejects(resolveBootstrapSources({ ...input, frontendArtifactId: 33 }), { code: 'PRODUCER_MISMATCH' });
});

test('an explicit override must be a valid candidate of the selected source, never a free choice', async () => {
  const h = history();
  const main = h.commit('docs/more.md', 'docs');
  const github = port({
    backend: [run(11, h.backend, 'backend-release.yml')],
    frontend: [run(21, h.frontend, 'frontend-release.yml')],
    jobs: { ...published(11), ...built(21) },
    releases: [certificate(11, h.backend)],
    artifacts: { 21: [artifact(31, h.frontend, 21)] },
  });
  const ok = await resolveBootstrapSources({ main, git: h.git, github, context, backendPublisherRunId: 11, frontendArtifactId: 31 });
  assert.equal(ok.frontendArtifactId, 31);
  await assert.rejects(
    resolveBootstrapSources({ main, git: h.git, github, context, backendPublisherRunId: 12 }),
    error => error.code === 'PRODUCER_MISMATCH',
  );
  await assert.rejects(
    resolveBootstrapSources({ main, git: h.git, github, context, frontendArtifactId: 32 }),
    error => error.code === 'PRODUCER_MISMATCH',
  );
});
