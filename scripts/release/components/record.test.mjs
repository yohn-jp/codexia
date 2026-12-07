import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertComponentReleaseRecorded, componentReleaseRecordFromEnvironment, componentReleaseTagFromEnvironment,
  frontendProducerFromEnvironment, recordComponentRelease,
} from './record.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'record.mjs');
const context = { repository: 'yohn-jp/codexia', repositoryId: 100, ownerId: 50 };
const targetSha = 'a'.repeat(40);
const firstLine = error => String(error.message).split('\n')[0];
const rejectsWith = (call, expected, label) => assert.throws(call, error => {
  assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error));
  return true;
}, label);
const actionsEnv = { GITHUB_REPOSITORY: 'yohn-jp/codexia', GITHUB_REPOSITORY_ID: '100', GITHUB_REPOSITORY_OWNER_ID: '50' };

test('the trusted producer version selects exactly one valid component tag', () => {
  assert.equal(componentReleaseTagFromEnvironment('frontend', { CODEXIA_FRONTEND_PRODUCER_VERSION: '0.1.77' }), 'frontend-v0.1.77');
  assert.equal(componentReleaseTagFromEnvironment('backend', { CODEXIA_BACKEND_PRODUCER_VERSION: '2.0.0', CODEXIA_FRONTEND_PRODUCER_VERSION: '9.9.9' }), 'backend-v2.0.0');
  rejectsWith(() => componentReleaseTagFromEnvironment('worker', { CODEXIA_BACKEND_PRODUCER_VERSION: '1.0.0' }), /Unknown component/u, 'component');
  for (const version of [undefined, '', '1.0', '01.0.0', '1.0.0-rc1', 'v1.0.0', '1.0.0\n']) {
    rejectsWith(() => componentReleaseTagFromEnvironment('backend', { CODEXIA_BACKEND_PRODUCER_VERSION: version }), /producer version is invalid/u, 'version ' + version);
  }
  // The other component's version never satisfies the requested component.
  rejectsWith(() => componentReleaseTagFromEnvironment('backend', { CODEXIA_FRONTEND_PRODUCER_VERSION: '1.0.0' }), /producer version is invalid/u, 'cross-component version');
});

test('frontend producer evidence maps only the environment fields of its event', () => {
  const env = {
    CODEXIA_FRONTEND_PRODUCER_EVENT: 'push', CODEXIA_FRONTEND_PRODUCER_SHA: targetSha, CODEXIA_FRONTEND_PRODUCER_VERSION: '0.1.77',
    CODEXIA_FRONTEND_PRODUCER_RUN_ID: '11', CODEXIA_FRONTEND_PRODUCER_ATTEMPT: '2', CODEXIA_FRONTEND_ARTIFACT_ID: '33',
    CODEXIA_FRONTEND_ARTIFACT_DIGEST: 'b'.repeat(64), CODEXIA_FRONTEND_PRODUCER_PR_NUMBER: '7',
    CODEXIA_FRONTEND_PRODUCER_WORKFLOW_ID: '8', CODEXIA_FRONTEND_VERIFY_RUN_ID: '9', CODEXIA_FRONTEND_PR_VERIFY_RUN_ID: '10',
    CODEXIA_FRONTEND_VERIFY_ATTEMPT: '3', CODEXIA_FRONTEND_VERIFY_PLAN_DIGEST: 'c'.repeat(64),
    CODEXIA_FRONTEND_PRODUCER_TREE: 'd'.repeat(40), CODEXIA_FRONTEND_PRODUCER_BASE_SHA: 'e'.repeat(40),
  };
  const identity = { profile: 'full', apiEpoch: 4 };
  assert.deepEqual(frontendProducerFromEnvironment(env, identity), {
    event: 'push', sourceSha: targetSha, version: '0.1.77', workflowRunId: 11, workflowAttempt: 2, artifactId: 33,
    artifactDigest: 'b'.repeat(64), profile: 'full', apiEpoch: 4,
  });
  assert.deepEqual(frontendProducerFromEnvironment({ ...env, CODEXIA_FRONTEND_PRODUCER_EVENT: 'pull_request' }, identity), {
    event: 'pull_request', sourceSha: targetSha, version: '0.1.77', workflowRunId: 11, workflowAttempt: 2, artifactId: 33,
    artifactDigest: 'b'.repeat(64), profile: 'full', apiEpoch: 4, prNumber: 7, workflowId: 8, verifyRunId: 9, proofRunId: 10,
    verifyAttempt: 3, planDigest: 'c'.repeat(64), sourceTree: 'd'.repeat(40), mergeBaseSha: 'e'.repeat(40),
  });
});

test('component release recording refuses an unbound source, component or producer location before reading any file', () => {
  const argv = process.argv[2];
  try {
    const record = (env, component) => () => {
      process.argv[2] = component;
      return componentReleaseRecordFromEnvironment({ ...actionsEnv, ...env });
    };
    rejectsWith(record({ GITHUB_SHA: 'z' }, 'backend'), /Component release source SHA is invalid/u, 'source SHA');
    rejectsWith(record({ CODEXIA_SOURCE_SHA: 'A'.repeat(40), GITHUB_SHA: targetSha }, 'backend'), /Component release source SHA is invalid/u, 'CODEXIA_SOURCE_SHA overrides GITHUB_SHA');
    rejectsWith(record({ GITHUB_SHA: targetSha }, 'worker'), /\bok\b|falsy value|The expression evaluated/u, 'component');
    rejectsWith(record({ GITHUB_SHA: targetSha }, undefined), /\bok\b|falsy value|The expression evaluated/u, 'component');
    // Control: a valid source and component move on to the producer event check.
    rejectsWith(record({ GITHUB_SHA: targetSha, CODEXIA_BACKEND_PRODUCER_EVENT: 'schedule' }, 'backend'), /Backend producer event is invalid/u, 'producer event');
    rejectsWith(record({ GITHUB_SHA: targetSha, CODEXIA_BACKEND_PRODUCER_EVENT: 'pull_request', CODEXIA_BACKEND_PROMOTION_DIR: 'relative' }, 'backend'), /promotion receipt directory is invalid/u, 'relative receipt dir');
    rejectsWith(record({ GITHUB_SHA: targetSha, CODEXIA_BACKEND_PRODUCER_EVENT: 'pull_request' }, 'backend'), /promotion receipt directory is invalid/u, 'missing receipt dir');
    rejectsWith(record({ GITHUB_SHA: targetSha, CODEXIA_BACKEND_PRODUCER_EVENT: 'push', CODEXIA_BACKEND_ARTIFACT_MANIFEST: 'relative.json' }, 'backend'), /build manifest path is invalid/u, 'relative manifest');
    rejectsWith(record({ GITHUB_SHA: targetSha, CODEXIA_BACKEND_PRODUCER_EVENT: 'workflow_run' }, 'backend'), /build manifest path is invalid/u, 'missing manifest');
  } finally {
    process.argv[2] = argv;
  }
});

test('the release recording entrypoint refuses non-main, non-completion or unauthenticated runs before touching GitHub', () => {
  const run = (env, component = 'backend') => spawnSync(process.execPath, [script, component], {
    env: { PATH: process.env.PATH, ...actionsEnv, ...env }, encoding: 'utf8', timeout: 30_000,
  });
  const valid = { GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push', GH_TOKEN: 'token', CODEXIA_BACKEND_PRODUCER_VERSION: 'x' };
  const control = run(valid);
  assert.equal(control.status, 1);
  assert.match(control.stderr, /producer version is invalid/u, 'control reaches the producer version check');
  const cases = [
    ['ref', { GITHUB_REF: 'refs/heads/feature' }, /Expected values to be strictly equal/u],
    ['event', { GITHUB_EVENT_NAME: 'pull_request' }, /Component release requires main or verified completion/u],
    ['token', { GH_TOKEN: undefined }, /The expression evaluated to a falsy value/u],
    ['repository', { GITHUB_REPOSITORY_ID: undefined }, /Missing Actions repository or owner ID/u],
  ];
  for (const [name, change, expected] of cases) {
    const result = run({ ...valid, ...change });
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, expected, name);
    assert.doesNotMatch(result.stderr, /producer version is invalid/u, name + ' fails before the producer version check');
  }
});

const releaseFixture = () => ({
  tag: 'backend-v1.2.3', title: 'backend v1.2.3', targetSha, body: 'certified', metadata: { ...context },
});
const githubFixture = ({ repository = { full_name: context.repository, id: context.repositoryId, owner: { id: context.ownerId } },
  ref = { object: { type: 'commit', sha: targetSha } }, existing = { tag_name: 'backend-v1.2.3', body: 'certified', draft: false },
  calls = [] } = {}) => ({
  calls,
  rest: {
    repos: {
      get: async () => ({ data: repository }),
      getReleaseByTag: async () => {
        calls.push('getReleaseByTag');
        if (existing === null) throw Object.assign(new Error('missing'), { status: 404 });
        return { data: existing };
      },
      createRelease: async () => { calls.push('createRelease'); return { data: {} }; },
    },
    git: { getRef: async () => ({ data: ref }), createRef: async () => { calls.push('createRef'); return { data: {} }; } },
  },
});

test('recording a component release refuses malformed tags, rebound repositories and any divergent existing tag or release', async () => {
  const rejects = async (change, github, expected, label) => {
    await assert.rejects(recordComponentRelease({ ...releaseFixture(), ...change }, { github, context }), error => {
      assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error));
      return true;
    }, label);
  };
  const github = githubFixture();
  await recordComponentRelease(releaseFixture(), { github, context });
  assert.deepEqual(github.calls, ['getReleaseByTag', 'getReleaseByTag'], 'control: an identical existing release is only verified');

  for (const tag of ['backend-1.2.3', 'worker-v1.2.3', 'backend-v1.2', 'backend-v01.2.3', 'backend-v1.2.3-rc', 'xbackend-v1.2.3']) {
    await rejects({ tag }, githubFixture(), /The input did not match the regular expression/u, 'tag ' + tag);
  }
  for (const sha of ['a'.repeat(39), 'A'.repeat(40), undefined]) {
    await rejects({ targetSha: sha }, githubFixture(), /The input did not match|must be of type string|regular expression/u, 'target ' + sha);
  }
  await rejects({ metadata: { ...context, repositoryId: 101 } }, githubFixture(), /different repository or owner/u, 'rebound metadata');
  for (const repository of [
    { full_name: 'other/codexia', id: 100, owner: { id: 50 } }, { full_name: context.repository, id: 101, owner: { id: 50 } },
    { full_name: context.repository, id: 100, owner: { id: 51 } },
  ]) await rejects({}, githubFixture({ repository }), /target repository changed/u, 'repository ' + JSON.stringify(repository));
  await rejects({}, githubFixture({ ref: { object: { type: 'tag', sha: targetSha } } }), /Expected values to be strictly equal/u, 'annotated tag');
  await rejects({}, githubFixture({ ref: { object: { type: 'commit', sha: 'b'.repeat(40) } } }), /already belongs to a different source/u, 'tag target');
  await rejects({}, githubFixture({ existing: { tag_name: 'backend-v1.2.3', body: 'other', draft: false } }), /binds different metadata/u, 'existing body');
  await rejects({}, githubFixture({ existing: { tag_name: 'backend-v9.9.9', body: 'certified', draft: false } }), /Expected values to be strictly equal/u, 'existing tag name');
  await rejects({}, githubFixture({ existing: { tag_name: 'backend-v1.2.3', body: 'certified', draft: true } }), /Expected values to be strictly equal/u, 'draft release');

  const created = githubFixture({ existing: null });
  await assert.rejects(recordComponentRelease(releaseFixture(), { github: created, context }), { message: 'missing', status: 404 },
    'a release that stays absent after creation is not recorded');
  assert.ok(created.calls.includes('createRelease'));

  const foreign = githubFixture({ existing: null, repository: { full_name: 'other/codexia', id: 100, owner: { id: 50 } } });
  await assert.rejects(recordComponentRelease(releaseFixture(), { github: foreign, context }), /target repository changed/u);
  assert.deepEqual(foreign.calls, [], 'a rebound repository is refused before any tag or release write');
  const diverged = githubFixture({ existing: null, ref: { object: { type: 'commit', sha: 'b'.repeat(40) } } });
  await assert.rejects(recordComponentRelease(releaseFixture(), { github: diverged, context }), /already belongs to a different source/u);
  assert.ok(!diverged.calls.includes('createRelease'), 'a tag that names another source never gets a release');

  for (const [change, expected] of [
    [{ repository: { full_name: 'other/codexia', id: 100, owner: { id: 50 } } }, /target repository changed/u],
    [{ ref: { object: { type: 'commit', sha: 'b'.repeat(40) } } }, /already belongs to a different source/u],
    [{ existing: { tag_name: 'backend-v1.2.3', body: 'other', draft: false } }, /binds different metadata/u],
    [{ existing: { tag_name: 'backend-v9.9.9', body: 'certified', draft: false } }, /Expected values to be strictly equal/u],
    [{ existing: { tag_name: 'backend-v1.2.3', body: 'certified', draft: true } }, /Expected values to be strictly equal/u],
    [{ ref: { object: { type: 'tag', sha: targetSha } } }, /Expected values to be strictly equal/u],
  ]) {
    await assert.rejects(assertComponentReleaseRecorded(releaseFixture(), { github: githubFixture(change), context }), error => expected.test(firstLine(error)), JSON.stringify(change));
  }
  await assertComponentReleaseRecorded(releaseFixture(), { github: githubFixture(), context });
});
