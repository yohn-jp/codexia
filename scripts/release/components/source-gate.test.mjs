import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createVerificationPlan } from '../../ci/impact/plan.mjs';
import { deploymentConfigIdentity } from '../../deployment/bootstrap/config-identity.mjs';
import { frontendPushConfigMatches, lastPublishedSource, readRunPlan, selectReleaseSource, verifiedReleaseEvent } from './source-gate.mjs';

const sha = 'a'.repeat(40);
const run = {
  id: 123,
  run_attempt: 1,
  path: '.github/workflows/verify.yml',
  event: 'push',
  head_branch: 'main',
  head_sha: sha,
  status: 'completed',
  conclusion: 'success',
  repository: { full_name: 'yohn-jp/codexia', id: 100, owner: { id: 50 } },
  head_repository: { full_name: 'yohn-jp/codexia', id: 100, owner: { id: 50 } },
};
const env = {
  GITHUB_EVENT_NAME: 'workflow_run',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REPOSITORY: 'yohn-jp/codexia',
  GITHUB_REPOSITORY_ID: '100',
  GITHUB_REPOSITORY_OWNER_ID: '50',
  CODEXIA_SOURCE_SHA: sha,
  CODEXIA_VERIFY_RUN_ID: '123',
};

test('only exact successful main Verify completion can authorize a privileged release', () => {
  assert.equal(verifiedReleaseEvent({ workflow_run: run }, env, sha), run);
  for (const altered of [
    { event: 'pull_request' },
    { head_branch: 'feature' },
    { path: '.github/workflows/other.yml' },
    { head_sha: 'b'.repeat(40) },
    { status: 'in_progress', conclusion: null },
    { conclusion: 'failure' },
    { repository: { full_name: 'attacker/codexia' } },
    { head_repository: { full_name: 'attacker/codexia' } },
    { id: 124 },
  ])
    assert.throws(() => verifiedReleaseEvent({ workflow_run: { ...run, ...altered } }, env, sha));
  assert.throws(() => verifiedReleaseEvent({ workflow_run: run }, { ...env, GITHUB_REF: 'refs/pull/123/merge' }, sha));
  assert.throws(() => verifiedReleaseEvent({ workflow_run: run }, env, 'b'.repeat(40)));
});

test('manual full Verify never gains privileged push publication authority', () => {
  const manual = { ...run, event: 'workflow_dispatch' };
  assert.throws(() => verifiedReleaseEvent({ workflow_run: manual }, env, sha));
  assert.equal(verifiedReleaseEvent({ workflow_run: manual }, env, sha, { allowFrontendCandidate: true }), manual);
  assert.throws(() =>
    verifiedReleaseEvent({ workflow_run: { ...manual, head_branch: 'feature' } }, env, sha, { allowFrontendCandidate: true }),
  );
});

test('config-only main changes invalidate earlier push certification without relaxing the source gate', () => {
  const origin = 'https://codexia.example.test';
  const host = 'codexia-ssh.example.test';
  const cfg = { ...env, CODEXIA_PUBLIC_ORIGIN: origin, CODEXIA_MANAGEMENT_HOSTNAME: host };
  const configId = deploymentConfigIdentity({ repositoryId: 100, ownerId: 50 }, origin, host);
  const plan = createVerificationPlan({ files: null, event: 'push', sha, configurationIdentity: configId });
  assert.equal(frontendPushConfigMatches(plan, cfg), true);
  assert.equal(frontendPushConfigMatches(plan, { ...cfg, CODEXIA_MANAGEMENT_HOSTNAME: 'other.example.test' }), false);
  assert.equal(frontendPushConfigMatches(createVerificationPlan({ files: null, event: 'push', sha }), cfg), false);
  assert.equal(frontendPushConfigMatches(createVerificationPlan({ files: null, event: 'pull_request', sha }), cfg), false);
});

test('full main verification persists the real push boundary as release evidence', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-verification-boundary-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const eventPath = path.join(directory, 'event.json');
  const planPath = path.join(directory, 'plan.json');
  const before = 'b'.repeat(40);
  writeFileSync(eventPath, JSON.stringify({ before, after: sha, ref: 'refs/heads/main' }));
  execFileSync(process.execPath, [fileURLToPath(new URL('../../ci/impact/plan.mjs', import.meta.url))], {
    env: {
      ...process.env,
      CODEXIA_EXPECTED_SHA: sha,
      CODEXIA_CI_PLAN_PATH: planPath,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_EVENT_NAME: 'push',
      GITHUB_OUTPUT: '',
      GITHUB_STEP_SUMMARY: '',
    },
  });
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  assert.equal(plan.base, before);
  assert.equal(plan.sha, sha);
  assert.equal(plan.mode, 'full');
  assert.deepEqual(plan.excluded, []);
});

test('the last publication is the newest recorded first-parent source other than the candidate', async () => {
  const context = { repository: 'yohn-jp/codexia', repositoryId: 100, ownerId: 50 };
  const [newest, candidate, oldest] = ['c', 'b', 'a'].map(value => value.repeat(40));
  const history = [newest, candidate, oldest];
  const images = { core: 'd', full: 'e' };
  for (const profile of Object.keys(images)) images[profile] = `ghcr.io/yohn-jp/codexia-backend@sha256:${images[profile].repeat(64)}`;
  const record = (version, target, metadata = {}, release = {}) => ({
    tag_name: `backend-v${version}`,
    target_commitish: target,
    draft: false,
    prerelease: false,
    body: `\`\`\`json\n${JSON.stringify({ component: 'backend', version, sourceSha: target, images, ...context, ...metadata })}\n\`\`\``,
    ...release,
  });
  const select = (releases, readTagRef, component = 'backend') =>
    lastPublishedSource(component, releases, candidate, history, context, async tag => {
      const target = releases.find(release => release.tag_name === tag).target_commitish;
      return readTagRef?.(target) ?? { object: { type: 'commit', sha: target } };
    });
  assert.equal(await select([record('1.0.1', oldest), record('1.0.3', newest)]), newest);
  assert.equal(await select([record('1.0.1', oldest), record('1.0.2', candidate)]), oldest);
  assert.equal(await select([record('1.0.3', newest, {}, { draft: true })]), null);
  for (const altered of [
    record('1.0.1', 'f'.repeat(40)),
    record('1.0.1', oldest, {}, { prerelease: true }),
    record('1.0.1', oldest, { version: '1.0.2' }),
    record('1.0.1', oldest, { sourceSha: newest }),
    record('1.0.1', oldest, { component: 'frontend' }),
    record('1.0.1', oldest, { repositoryId: 101 }),
    record('1.0.1', oldest, { images: {} }),
    record('1.0.1', oldest, {}, { body: '' }),
  ])
    await assert.rejects(select([altered]));
  await assert.rejects(select([record('1.0.1', oldest)], () => ({ object: { type: 'commit', sha: newest } })));
  await assert.rejects(select([record('1.0.1', oldest)], sha => ({ object: { type: 'tag', sha } })));
  const frontend = metadata => ({
    tag_name: 'frontend-v1.0.1',
    target_commitish: oldest,
    draft: false,
    prerelease: false,
    body: `\`\`\`json\n${JSON.stringify({
      component: 'frontend',
      version: '1.0.1',
      sourceSha: oldest,
      profile: 'full',
      worker: 'codexia-frontend',
      requiredApiEpoch: 1,
      ...context,
      ...metadata,
    })}\n\`\`\``,
  });
  assert.equal(await select([frontend({})], undefined, 'frontend'), oldest);
  for (const metadata of [{ profile: 'core' }, { worker: 'other' }, { requiredApiEpoch: 0 }, { requiredApiEpoch: undefined }])
    await assert.rejects(select([frontend(metadata)], undefined, 'frontend'));
});

test('only a newer change to the same component supersedes an affected source', t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'codexia-release-source-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Codexia CI fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  const commit = (file, contents) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), contents);
    git('add', '--', file);
    git('commit', '-m', file);
    return git('rev-parse', 'HEAD').trim();
  };
  const initial = commit('README.md', 'initial');
  const frontend = commit('app/src/source.ts', 'initial frontend');
  const backend = commit('deploy/backend/config.json', 'backend only');
  const unrelated = commit('docs/notes.md', 'documentation');
  assert.equal(selectReleaseSource('frontend', frontend, unrelated, git).affected, true);
  assert.equal(selectReleaseSource('frontend', unrelated, unrelated, git).affected, false);
  assert.equal(
    selectReleaseSource('backend', unrelated, unrelated, git, frontend).affected,
    true,
    'A single push may include a backend change before its final documentation commit',
  );
  assert.equal(selectReleaseSource('frontend', unrelated, unrelated, git, frontend).affected, false);
  assert.equal(
    selectReleaseSource('frontend', unrelated, unrelated, git, null).affected,
    true,
    'Without a publication nothing is silently dropped',
  );
  assert.equal(
    selectReleaseSource('frontend', unrelated, unrelated, git, initial).affected,
    true,
    'An unpublished component change stays pending after an unrelated push',
  );
  assert.equal(selectReleaseSource('backend', backend, unrelated, git).affected, true);

  const updated = commit('app/src/source.ts', 'new frontend');
  const reverted = commit('app/src/source.ts', 'initial frontend');
  assert.equal(
    selectReleaseSource('frontend', frontend, reverted, git, initial).affected,
    true,
    'A later push with no net frontend delta leaves the earlier affected push eligible',
  );
  assert.equal(
    selectReleaseSource('frontend', reverted, reverted, git, unrelated).affected,
    false,
    'The later change and revert arrived in a single push with no frontend impact',
  );
  assert.equal(selectReleaseSource('frontend', frontend, updated, git).affected, false);
  assert.equal(selectReleaseSource('frontend', updated, reverted, git).affected, false);
  assert.equal(
    selectReleaseSource('frontend', reverted, reverted, git, updated).affected,
    true,
    'A revert pushed separately is itself affected and may release',
  );
  assert.equal(selectReleaseSource('backend', backend, reverted, git).affected, true);

  const releaseRecord = commit('scripts/release/components/record-model.mjs', 'new publication model');
  assert.equal(selectReleaseSource('backend', releaseRecord, releaseRecord, git).affected, true);
  assert.equal(selectReleaseSource('backend', backend, releaseRecord, git).affected, false);

  git('checkout', '-b', 'fixture', frontend);
  const side = commit('app/src/side.ts', 'unmerged');
  git('checkout', 'main');
  git('merge', '--no-ff', '--no-edit', 'fixture');
  const merged = git('rev-parse', 'HEAD').trim();
  assert.equal(selectReleaseSource('frontend', merged, merged, git).affected, true);
  assert.throws(() => selectReleaseSource('frontend', side, merged, git), /first-parent/);
  // A publisher may finish out of order. Run the production entry point with
  // its certified checkout and the main ref fetched inside the deployment job.
  const workflowOutput = path.join(cwd, 'deployment-outputs');
  const summary = path.join(cwd, 'deployment-summary');
  const checkDeployment = (certified, head) => {
    git('checkout', '--detach', certified);
    git('update-ref', 'refs/remotes/origin/main', head);
    writeFileSync(workflowOutput, '');
    execFileSync(process.execPath, [fileURLToPath(new URL('./source-gate.mjs', import.meta.url)), 'backend-deployment'], {
      env: {
        ...process.env,
        GIT_DIR: path.join(cwd, '.git'),
        GIT_WORK_TREE: cwd,
        CODEXIA_VERIFIED_MAIN_SHA: certified,
        GITHUB_OUTPUT: workflowOutput,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    return readFileSync(workflowOutput, 'utf8').trim();
  };
  assert.equal(checkDeployment(frontend, backend), 'current=false');
  assert.match(readFileSync(summary, 'utf8'), /newer backend inputs/u);
  assert.equal(checkDeployment(backend, unrelated), 'current=true');
});

test('the actual manual Verify selector rejects a forged configuration input before any certification', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-manual-identity-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const eventPath = path.join(directory, 'event.json');
  const planPath = path.join(directory, 'plan.json');
  const origin = 'https://codexia.example.test';
  const host = 'codexia-ssh.example.test';
  const digest = deploymentConfigIdentity({ repositoryId: 100, ownerId: 50 }, origin, host);
  const env = {
    ...process.env,
    GITHUB_REPOSITORY: 'yohn-jp/codexia',
    GITHUB_REPOSITORY_ID: '100',
    GITHUB_REPOSITORY_OWNER_ID: '50',
    GITHUB_REF: 'refs/heads/main',
    CODEXIA_PUBLIC_ORIGIN: origin,
    CODEXIA_MANAGEMENT_HOSTNAME: host,
    CODEXIA_EXPECTED_SHA: sha,
    CODEXIA_CI_PLAN_PATH: planPath,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_OUTPUT: '',
    GITHUB_STEP_SUMMARY: '',
  };
  writeFileSync(eventPath, JSON.stringify({ inputs: { configuration_identity: digest } }));
  execFileSync(process.execPath, [fileURLToPath(new URL('../../ci/impact/plan.mjs', import.meta.url))], { env });
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  assert.equal(plan.configurationIdentity, digest);
  assert.equal(plan.mode, 'full');
  writeFileSync(eventPath, JSON.stringify({ inputs: { configuration_identity: 'f'.repeat(64) } }));
  assert.throws(
    () => execFileSync(process.execPath, [fileURLToPath(new URL('../../ci/impact/plan.mjs', import.meta.url))], { env, stdio: 'pipe' }),
    /Manual Verify configuration input/u,
  );
});

test('a run plan is read only from the artifact produced by that run repository', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-run-plan-'));
  try {
    writeFileSync(path.join(directory, 'ci-plan.json'), JSON.stringify({ sha }));
    execFileSync('zip', ['-q', 'plan.zip', 'ci-plan.json'], { cwd: directory });
    const archive = readFileSync(path.join(directory, 'plan.zip'));
    const artifact = {
      id: 7,
      name: 'ci-plan',
      expired: false,
      created_at: '2026-12-01T00:01:00Z',
      size_in_bytes: archive.length,
      digest: `sha256:${createHash('sha256').update(archive).digest('hex')}`,
      workflow_run: { id: run.id, head_sha: sha, repository_id: 100, head_repository_id: 100 },
    };
    const input = {
      run,
      runId: run.id,
      sourceSha: sha,
      jobs: [
        {
          id: 1,
          run_id: run.id,
          run_attempt: 1,
          head_sha: sha,
          name: 'plan',
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-12-01T00:00:00Z',
          completed_at: '2026-12-01T00:02:00Z',
        },
      ],
      artifacts: [artifact],
      repository: 'yohn-jp/codexia',
      token: 'fixture',
      fetchImpl: async url =>
        String(url).startsWith('https://api.github.com/')
          ? new Response(null, { status: 302, headers: { location: 'https://storage.example.invalid/plan.zip' } })
          : new Response(archive),
    };
    assert.deepEqual(await readRunPlan(input), { sha });
    const foreign = { ...artifact, workflow_run: { ...artifact.workflow_run, head_repository_id: 101 } };
    await assert.rejects(readRunPlan({ ...input, artifacts: [foreign] }), { code: 'ERR_ASSERTION', actual: 101, expected: 100 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
