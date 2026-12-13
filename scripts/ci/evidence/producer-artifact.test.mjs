import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createVerificationPlan } from '../impact/plan.mjs';
import { fetchLatestProducerArtifact } from './producer-artifact.mjs';

const sourceSha = 'a'.repeat(40);
const runId = 40127302099;
const repository = 'yohn-jp/codexia';
const bytes = Buffer.from('producer archive');
const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const environment = { GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_ID: '9', GITHUB_REPOSITORY_OWNER_ID: '10', PATH: process.env.PATH };

/** Matches the contract message on the first line; `assert.equal` appends its own value diff after it. */
const rejectsWith = message => error => error.message.split('\n')[0] === message;

function fixture(change = {}) {
  const identity = { id: 9, full_name: repository, owner: { id: 10 } };
  const run = {
    id: runId,
    head_sha: sourceSha,
    event: 'push',
    path: '.github/workflows/verify.yml',
    run_attempt: 1,
    repository: identity,
    head_repository: identity,
  };
  const job = {
    id: 1,
    name: 'build-core',
    run_id: runId,
    head_sha: sourceSha,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-11-16T12:53:24Z',
    completed_at: '2026-11-16T12:54:14Z',
  };
  const artifact = {
    id: 77,
    name: 'ci-profile-core',
    created_at: '2026-11-16T12:54:00Z',
    expired: false,
    digest,
    size_in_bytes: bytes.length,
    workflow_run: { id: runId, head_sha: sourceSha, repository_id: 9, head_repository_id: 9 },
  };
  const state = { run, jobs: [job], artifacts: [artifact] };
  change(state);
  return state;
}

function respond({ run, jobs, artifacts }, requests) {
  return async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url.href);
    if (url.hostname === 'storage.example') return new Response(bytes);
    const endpoint = url.pathname.slice(`/repos/${repository}/`.length);
    if (endpoint === `actions/runs/${runId}`) return Response.json(run);
    if (endpoint === `actions/runs/${runId}/jobs`) return Response.json({ total_count: jobs.length, jobs });
    if (endpoint === `actions/runs/${runId}/artifacts`) return Response.json({ total_count: artifacts.length, artifacts });
    if (endpoint === `actions/artifacts/${artifacts[0].id}/zip`) {
      return new Response(null, { status: 302, headers: { location: 'https://storage.example/archive' } });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  };
}

test('latest producer artifact is fetched only for the exact run, repository, event, workflow, attempt and token', async () => {
  const plan = createVerificationPlan({ files: null, event: 'push', sha: sourceSha });
  const run = async ({ change = () => {}, options = {}, env = {} } = {}) => {
    const originalFetch = globalThis.fetch;
    const originalEnvironment = { ...process.env };
    Object.assign(process.env, environment, env);
    globalThis.fetch = respond(fixture(change), []);
    try {
      return await fetchLatestProducerArtifact({
        plan,
        runId,
        repository,
        token: 'token',
        producerJob: 'build-core',
        artifactName: 'ci-profile-core',
        expectedRunAttempt: 1,
        ...options,
      });
    } finally {
      globalThis.fetch = originalFetch;
      for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
      Object.assign(process.env, originalEnvironment);
    }
  };
  const result = await run();
  assert.equal(result.selected.id, 77);
  assert.equal(result.job.run_attempt, 1);
  assert.deepEqual(result.bytes, bytes);
  const cases = [
    ['malformed run ID', { options: { runId: 'abc' } }, error => /^The input did not match the regular expression/u.test(error.message)],
    ['repository', { options: { repository: 'yohn-jp/other-codexia' } }, rejectsWith('Artifact producer repository mismatch')],
    ['token', { options: { token: '' } }, rejectsWith('Artifact read token required')],
    [
      'run repository',
      {
        change: state => {
          state.run.repository = { ...state.run.repository, id: 99 };
        },
      },
      rejectsWith('Artifact producer repository mismatch'),
    ],
    [
      'run source repository',
      {
        change: state => {
          state.run.head_repository = { ...state.run.head_repository, id: 99 };
        },
      },
      rejectsWith('Artifact producer repository mismatch'),
    ],
    [
      'run event',
      {
        change: state => {
          state.run.event = 'pull_request';
        },
      },
      rejectsWith('Artifact producer event mismatch'),
    ],
    [
      'run workflow',
      {
        change: state => {
          state.run.path = '.github/workflows/other.yml';
        },
      },
      rejectsWith('Artifact producer workflow mismatch'),
    ],
    [
      'run ID',
      {
        change: state => {
          state.run.id = runId + 1;
        },
      },
      rejectsWith('Producer run mismatch'),
    ],
    [
      'run source',
      {
        change: state => {
          state.run.head_sha = 'b'.repeat(40);
        },
      },
      rejectsWith('Producer source mismatch'),
    ],
    ['run attempt', { options: { expectedRunAttempt: 2 } }, rejectsWith('Producer workflow run attempt mismatch')],
    [
      'job attempt',
      {
        change: state => {
          state.jobs[0].run_attempt = 0;
        },
      },
      rejectsWith('Invalid producer attempt'),
    ],
  ];
  for (const [label, options, expected] of cases) await assert.rejects(run(options), expected, label);
});
