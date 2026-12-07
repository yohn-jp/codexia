import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { SourceResolutionError, newestComponentSource, resolveBootstrapSources, selectComponentSources } from './resolve-sources.mjs';

const context = { repository: 'yohn-jp/codexia', repositoryId: 7, ownerId: 9 };
const repo = { id: 7, full_name: context.repository, owner: { id: 9 } };
const roots = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

function history() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sources-'));
  roots.push(dir);
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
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

const run = (id, sha, workflow, extra = {}) => ({ id, path: `.github/workflows/${workflow}`, event: 'workflow_run', head_branch: 'main', head_sha: sha,
  status: 'completed', conclusion: 'success', created_at: `2026-12-0${id % 9 + 1}T00:00:00Z`, repository: repo, head_repository: repo, ...extra });
const artifact = (id, sha, runId, extra = {}) => ({ id, name: `codexia-frontend-${sha}-attempt-1`, expired: false, digest: `sha256:${'d'.repeat(64)}`, created_at: '2026-12-01T00:00:00Z',
  workflow_run: { id: runId, head_sha: sha, repository_id: 7, head_repository_id: 7 }, ...extra });

function port({ backend = [], frontend = [], verify = [], jobs = {}, artifacts = {} }) {
  return {
    runs: async workflow => ({ 'backend-release.yml': backend, 'frontend-release.yml': frontend, 'verify.yml': verify })[workflow],
    jobs: async id => jobs[id] ?? [],
    artifacts: async id => artifacts[id] ?? [],
  };
}
const published = id => ({ [id]: [{ name: 'Publish immutable GHCR image', conclusion: 'success' }] });
const built = id => ({ [id]: [{ name: 'Build and verify UI assets', conclusion: 'success' }] });

test('docs/CI-only commits do not move the component sources: they stay the newest commits that changed their inputs', () => {
  const h = history();
  h.commit('docs/more.md', 'docs');
  const main = h.commit('.github/workflows/ci.yml', 'ci');
  assert.equal(newestComponentSource('backend', main, h.git), h.backend);
  assert.equal(newestComponentSource('frontend', main, h.git), h.frontend);
  assert.deepEqual(selectComponentSources({ main, git: h.git }), { backendSource: h.backend, frontendSource: h.frontend });
  const newer = h.commit('packages/api/src/more.ts', 'newer backend');
  assert.deepEqual(selectComponentSources({ main: newer, git: h.git }), { backendSource: newer, frontendSource: h.frontend });
});

test('the certified producers of those sources are found without any manual ID', async () => {
  const h = history();
  const main = h.commit('docs/more.md', 'docs');
  const github = port({ backend: [run(11, h.backend, 'backend-release.yml')], frontend: [run(21, h.frontend, 'frontend-release.yml')],
    jobs: { ...published(11), ...built(21) }, artifacts: { 21: [artifact(31, h.frontend, 21)] } });
  const result = await resolveBootstrapSources({ main, git: h.git, github, context });
  assert.deepEqual(result, { backendSource: h.backend, frontendSource: h.frontend, backendPublisherRunId: 11,
    frontendArtifactId: 31, frontendRunId: 21, frontendAttempt: 1, frontendDigest: 'd'.repeat(64) });
});

test('a missing, skipped, expired, foreign or other-source producer is refused with the Verify rerun that regenerates it', async () => {
  const h = history();
  const main = h.commit('docs/more.md', 'docs');
  const verify = [{ id: 99, path: '.github/workflows/verify.yml', event: 'push', head_branch: 'main', conclusion: 'success', created_at: '2026-12-01T00:00:00Z' }];
  const refused = (github, message) => assert.rejects(resolveBootstrapSources({ main, git: h.git, github, context }),
    error => error instanceof SourceResolutionError && error.code === 'PRODUCER_NOT_FOUND' && message.test(error.message));
  await refused(port({ verify }), /gh run rerun 99/u);
  await refused(port({}), /Verify run が見つからない/u);
  // The gate skipped the publication job: this run certified nothing.
  await refused(port({ backend: [run(11, h.backend, 'backend-release.yml')], jobs: { 11: [{ name: 'Publish immutable GHCR image', conclusion: 'skipped' }] }, verify }), /Backend source/u);
  const common = { backend: [run(11, h.backend, 'backend-release.yml')], jobs: { ...published(11), ...built(21) }, verify };
  const frontendRun = (extra = {}) => [run(21, h.frontend, 'frontend-release.yml', extra)];
  await refused(port({ ...common, frontend: frontendRun(), artifacts: { 21: [artifact(31, h.frontend, 21, { expired: true })] } }), /Frontend source/u);
  await refused(port({ ...common, frontend: frontendRun(), artifacts: { 21: [artifact(31, h.backend, 21)] } }), /Frontend source/u);
  await refused(port({ ...common, frontend: frontendRun({ repository: { ...repo, id: 8 } }), artifacts: { 21: [artifact(31, h.frontend, 21)] } }), /Frontend source/u);
  await refused(port({ ...common, frontend: frontendRun({ path: '.github/workflows/other.yml' }), artifacts: { 21: [artifact(31, h.frontend, 21)] } }), /Frontend source/u);
  await refused(port({ ...common, frontend: frontendRun({ conclusion: 'failure' }), artifacts: { 21: [artifact(31, h.frontend, 21)] } }), /Frontend source/u);
  await refused(port({ ...common, frontend: frontendRun(), artifacts: { 21: [artifact(31, h.frontend, 21, { digest: 'md5:x' })] } }), /Frontend source/u);
  await refused(port({ ...common, frontend: frontendRun(), artifacts: { 21: [artifact(31, h.frontend, 21, { workflow_run: { id: 21, head_sha: h.frontend, repository_id: 8, head_repository_id: 7 } })] } }), /Frontend source/u);
});

test('an explicit override must be a valid candidate of the selected source, never a free choice', async () => {
  const h = history();
  const main = h.commit('docs/more.md', 'docs');
  const github = port({ backend: [run(11, h.backend, 'backend-release.yml')], frontend: [run(21, h.frontend, 'frontend-release.yml')],
    jobs: { ...published(11), ...built(21) }, artifacts: { 21: [artifact(31, h.frontend, 21)] } });
  const ok = await resolveBootstrapSources({ main, git: h.git, github, context, backendPublisherRunId: 11, frontendArtifactId: 31 });
  assert.equal(ok.frontendArtifactId, 31);
  await assert.rejects(resolveBootstrapSources({ main, git: h.git, github, context, backendPublisherRunId: 12 }), error => error.code === 'PRODUCER_MISMATCH');
  await assert.rejects(resolveBootstrapSources({ main, git: h.git, github, context, frontendArtifactId: 32 }), error => error.code === 'PRODUCER_MISMATCH');
});

test('source resolution refuses a malformed main, an unbound checkout and an override that is not a positive ID', async () => {
  assert.throws(() => newestComponentSource('backend', 'A'.repeat(40), () => ''), /The release main is invalid/u);
  assert.throws(() => newestComponentSource('backend', undefined, () => ''), /The release main is invalid/u);
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const script = fileURLToPath(new URL('./resolve-sources.mjs', import.meta.url));
  const cwd = path.dirname(script);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  const environment = { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_REPOSITORY: 'yohn-jp/codexia', GITHUB_REPOSITORY_ID: '100',
    GITHUB_REPOSITORY_OWNER_ID: '50', GH_TOKEN: 'token' };
  const run = args => spawnSync(process.execPath, [script, ...args], { cwd, env: environment, encoding: 'utf8', timeout: 30_000 });
  for (const args of [[], ['--main-sha', 'A'.repeat(40)], ['--main-sha', 'abc']]) {
    const result = run(args);
    assert.notEqual(result.status, 0, JSON.stringify(args));
    assert.match(result.stderr, /--main-sha is required/u, JSON.stringify(args));
  }
  const other = run(['--main-sha', 'b'.repeat(40)]);
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /The checkout is not the release main/u);
  for (const option of ['--backend-publisher-run-id', '--frontend-artifact-id']) {
    for (const value of ['0', 'abc', '01', '1234567890123456789']) {
      const result = run(['--main-sha', head, option, value]);
      assert.notEqual(result.status, 0, option + ' ' + value);
      assert.match(result.stderr, /The override must be a positive ID/u, option + ' ' + value);
    }
  }
});
