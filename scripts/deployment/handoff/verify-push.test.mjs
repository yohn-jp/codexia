import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REQUIRED_VERIFICATION_JOBS } from '../../ci/impact/contract.mjs';
import * as handoff from './verify-push.mjs';
import {
  createHandoffDeploymentOutputs as createOutputs,
  selectPushDeploymentCertificateAsset,
  verifyBackendPushHandoff,
  assertTrustedBackendPublicationRun as verifyTrustedRun,
} from './verify-push.mjs';

const context = { repository: 'yohn-jp/codexia', owner: 'yohn-jp', repo: 'codexia', repositoryId: 1450072993, ownerId: 405 };

const assertTrustedBackendPublicationRun = (run, expected) => verifyTrustedRun(run, expected, context);
const createHandoffDeploymentOutputs = result => createOutputs(result, context);

const sha = char => char.repeat(40);
const digest = char => `sha256:${char.repeat(64)}`;
const mainSha = sha('a'),
  mainTree = sha('b'),
  sourceSha = sha('c');
const buildRun = () => ({
  id: 100,
  run_attempt: 2,
  path: '.github/workflows/backend-release.yml',
  event: 'workflow_run',
  run_number: 773,
  head_branch: 'main',
  head_sha: mainSha,
  status: 'completed',
  conclusion: 'success',
  repository: { full_name: context.repository, id: context.repositoryId, owner: { id: context.ownerId } },
  head_repository: { full_name: context.repository, id: context.repositoryId, owner: { id: context.ownerId } },
});
const receipt = () => ({
  format: 'codexia-backend-build/v1',
  repository: context.repository,
  repositoryId: context.repositoryId,
  ownerId: context.ownerId,
  event: 'workflow_run',
  sourceSha,
  version: '0.1.3',
  workflowRunId: 101,
  workflowRunNumber: 4,
  sourceTree: mainTree,
  artifacts: {
    core: { id: 201, digest: digest('d'), producerAttempt: 1, archiveSha256: 'e'.repeat(64) },
    full: { id: 202, digest: digest('e'), producerAttempt: 1, archiveSha256: 'f'.repeat(64) },
  },
});
const cert = profile => ({
  format: 'codexia-backend-deployment-certificate/v1',
  verifiedMainSha: mainSha,
  verifiedMainTree: mainTree,
  verifyRun: {
    event: 'push',
    branch: 'main',
    conclusion: 'success',
    repository: context.repository,
    repositoryId: context.repositoryId,
    ownerId: context.ownerId,
    headSha: mainSha,
    id: 90,
    attempt: 1,
  },
  producer: {
    event: 'workflow_run',
    sourceSha,
    sourceTree: mainTree,
    runId: 101,
    attempt: 1,
    artifactId: profile === 'core' ? 201 : 202,
    artifactDigest: digest(profile === 'core' ? 'd' : 'e'),
    receipt: receipt(),
  },
  image: `ghcr.io/yohn-jp/codexia-backend@${digest(profile === 'core' ? 'f' : '9')}`,
  identity: {
    format: 'codexia-backend-identity/v1',
    version: '0.1.3',
    sourceSha,
    profile,
    platform: 'linux/amd64',
    migrationFingerprint: digest('a'),
    persistenceFormat: 1,
    apiEpoch: 1,
  },
});
const certificateName = (source, run = buildRun()) => `codexia-backend-deployment-certificate-${source}-run-${run.id}.json`;
const asset = (name = certificateName(mainSha)) => ({ id: 303, name, state: 'uploaded', digest: digest('1'), size: 500 });
const release = (assets = [asset()], patch = {}) => ({ tag_name: 'backend-v0.1.3', draft: false, immutable: true, assets, ...patch });
const publicationSteps = conclusion => [
  { name: 'Require complete exact-source main verification', status: 'completed', conclusion: 'success' },
  ...['Publish commit-addressed image', 'Record independent backend release', 'Create certified push handoff'].map(name => ({
    name,
    status: 'completed',
    conclusion,
  })),
];

test('accepts only the completed successful main backend publisher run with exact repository and source', () => {
  assert.equal(assertTrustedBackendPublicationRun(buildRun(), { id: 100, attempt: 2, runNumber: 773, headSha: mainSha }).id, 100);
  for (const patch of [
    { path: '.github/workflows/other.yml' },
    { event: 'pull_request' },
    { head_branch: 'feature' },
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { repository: { full_name: 'fork/codexia' } },
    { head_repository: { full_name: 'fork/codexia' } },
    { head_sha: sha('9') },
    { run_attempt: 1 },
  ])
    assert.throws(() =>
      assertTrustedBackendPublicationRun({ ...buildRun(), ...patch }, { id: 100, attempt: 2, runNumber: 773, headSha: mainSha }),
    );
});

test('rejects a verified publisher run whose run number differs from its workflow_run event', () => {
  const publisher = { ...buildRun(), id: 44907163228, run_number: 41 };
  assert.throws(
    () =>
      assertTrustedBackendPublicationRun(publisher, {
        id: 44907163228,
        attempt: 2,
        runNumber: 773,
        headSha: mainSha,
      }),
    /Backend publication run number mismatch/u,
  );
});

test('passes the verified backend publisher run identity instead of the handoff run identity', () => {
  const publisher = { ...buildRun(), id: 44907163228, run_number: 773 };
  const trusted = assertTrustedBackendPublicationRun(publisher, {
    id: 44907163228,
    attempt: 2,
    runNumber: 773,
    headSha: mainSha,
  });
  assert.equal(typeof handoff.backendReleaseValidationEnvironment, 'function');
  assert.deepEqual(
    handoff.backendReleaseValidationEnvironment(
      {
        GITHUB_RUN_ID: '44907575858',
        GITHUB_RUN_NUMBER: '41',
      },
      trusted,
    ),
    {
      GITHUB_RUN_ID: '44907163228',
      GITHUB_RUN_NUMBER: '773',
    },
  );
});

test('selects the single digest-bound certificate asset of the publisher run from immutable Releases', () => {
  const run = buildRun();
  assert.equal(selectPushDeploymentCertificateAsset([release()], run).asset.id, 303);
  // A re-run of the same publisher cannot add a second asset, so the attempt does not select.
  assert.equal(selectPushDeploymentCertificateAsset([release()], { ...run, run_attempt: 3 }).sourceSha, mainSha);
  for (const bad of [
    release([asset()], { draft: true }),
    release([asset()], { immutable: false }),
    release([asset()], { tag_name: 'frontend-v0.1.3' }),
    release([{ ...asset(), state: 'open' }]),
    release([{ ...asset(), digest: null }]),
    release([asset(certificateName(mainSha, { id: 999 }))]),
    release([]),
  ])
    assert.throws(() => selectPushDeploymentCertificateAsset([bad], run));
  assert.throws(() => selectPushDeploymentCertificateAsset([release(), release()], run), /one/);
  const promoted = [release([asset(certificateName(sourceSha))])];
  assert.equal(selectPushDeploymentCertificateAsset(promoted, run, { sourceSha }).asset.id, 303);
  assert.throws(() => selectPushDeploymentCertificateAsset(promoted, run, { sourceSha: mainSha }), /source/u);
});

test('exposes only a validated Full digest and certificate as bounded job outputs', () => {
  const full = cert('full');
  const outputs = createHandoffDeploymentOutputs({
    fullImage: full.image,
    producerSha: full.producer.sourceSha,
    fullCertificate: full,
  });
  assert.equal(outputs.fullImage, full.image);
  assert.equal(outputs.producerSha, sourceSha);
  assert.equal(outputs.fullApiEpoch, '1');
  assert.equal(outputs.verifiedMainSha, mainSha);
  assert.deepEqual(JSON.parse(Buffer.from(outputs.fullCertificate, 'base64').toString('utf8')), full);
  assert.throws(() =>
    createHandoffDeploymentOutputs({
      fullImage: `ghcr.io/yohn-jp/codexia-backend@${digest('1')}`,
      producerSha: full.producer.sourceSha,
      fullCertificate: full,
    }),
  );
});

test('handoff validates the certified ancestor and its own Verify run from the Release asset', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'codexia-handoff-history-'));
  const caller = process.cwd();
  t.after(async () => {
    process.chdir(caller);
    await rm(root, { recursive: true, force: true });
  });
  const repository = path.join(root, 'repo');
  await mkdir(repository);
  const git = (...args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Handoff Test');
  git('config', 'user.email', 'handoff@example.invalid');
  const commit = async (file, content) => {
    await mkdir(path.dirname(path.join(repository, file)), { recursive: true });
    await writeFile(path.join(repository, file), content);
    git('add', '--', file);
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  };
  const certifiedSha = await commit('README.md', 'certified revision');
  const certifiedTree = git('rev-parse', 'HEAD^{tree}');
  const workflowSha = await commit('docs/notes.md', 'unrelated documentation change');
  const value = cert('full');
  value.verifiedMainSha = certifiedSha;
  value.verifiedMainTree = certifiedTree;
  value.verifyRun.headSha = certifiedSha;
  value.producer.sourceTree = certifiedTree;
  value.producer.receipt.sourceTree = certifiedTree;
  const bytes = Buffer.from(JSON.stringify(value));
  const published = release([
    {
      ...asset(certificateName(certifiedSha)),
      digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      size: bytes.length,
    },
  ]);
  const publisher = {
    name: 'Publish immutable GHCR image',
    status: 'completed',
    conclusion: 'success',
    steps: publicationSteps('success'),
  };
  const jobs = [
    { name: 'Resolve verified backend promotion', status: 'completed', conclusion: 'success' },
    { name: 'Build and test backend OCI image (full)', status: 'completed', conclusion: 'success' },
    publisher,
  ];
  const verify = { ...buildRun(), id: 90, run_attempt: 1, path: '.github/workflows/verify.yml', event: 'push', head_sha: certifiedSha };
  const env = {
    GITHUB_REPOSITORY: context.repository,
    GITHUB_REPOSITORY_ID: String(context.repositoryId),
    GITHUB_REPOSITORY_OWNER_ID: String(context.ownerId),
    GITHUB_EVENT_NAME: 'workflow_run',
    GITHUB_REF: 'refs/heads/main',
    CODEXIA_PUBLISHER_RUN_ID: '100',
    GH_TOKEN: 'fixture-read',
    RUNNER_TEMP: root,
  };
  // The certificate binds attempt 1. `latestAttempt` models a later re-run of the same Verify run.
  const run = async (head, verifySha, verifyJobs = [], stored = bytes, { latestAttempt = 1, bound = {} } = {}) => {
    const publicationRun = { ...buildRun(), head_sha: head };
    const fetchImpl = async input => {
      const url = new URL(input);
      if (url.hostname === 'asset.example.invalid') return new Response(stored);
      switch (url.pathname) {
        case '/repos/yohn-jp/codexia/actions/runs/100':
          return Response.json(publicationRun);
        case '/repos/yohn-jp/codexia/actions/runs/100/jobs':
          return Response.json({ total_count: jobs.length, jobs });
        case '/repos/yohn-jp/codexia/releases':
          return Response.json([published]);
        case '/repos/yohn-jp/codexia/releases/assets/303':
          return new Response(null, { status: 302, headers: { location: 'https://asset.example.invalid/certificate.json' } });
        case '/repos/yohn-jp/codexia/actions/runs/90':
          return Response.json({ ...verify, head_sha: verifySha, run_attempt: latestAttempt });
        case '/repos/yohn-jp/codexia/actions/runs/90/attempts/1':
          return Response.json({ ...verify, head_sha: verifySha, ...bound });
        case '/repos/yohn-jp/codexia/actions/runs/90/attempts/1/jobs':
          return Response.json({ total_count: verifyJobs.length, jobs: verifyJobs });
        default:
          assert.fail(`Unexpected external I/O: ${url.pathname}`);
      }
    };
    return verifyBackendPushHandoff({ env, payload: { workflow_run: publicationRun }, fetchImpl });
  };

  process.chdir(repository);
  await assert.rejects(run(workflowSha, certifiedSha, [], Buffer.from(bytes.toString().replace('push', 'pull'))), /digest mismatch/u);
  await assert.rejects(run(workflowSha, workflowSha), /Certificate Verify source SHA mismatch/u);
  await assert.rejects(run(workflowSha, certifiedSha), /Verify certification attempt mismatch/u);
  const completedJobs = REQUIRED_VERIFICATION_JOBS.map(name => ({
    name,
    status: 'completed',
    conclusion: 'success',
    run_id: verify.id,
    head_sha: verify.head_sha,
    run_attempt: verify.run_attempt,
  }));
  const tag = `backend-v${cert('full').identity.version}`;
  t.mock.method(globalThis, 'fetch', async input => {
    const path = decodeURIComponent(new URL(input).pathname);
    if (path === `/repos/yohn-jp/codexia/releases/tags/${tag}`) {
      return Response.json({ message: 'Not Found' }, { status: 404 });
    }
    assert.equal(path, `/repos/yohn-jp/codexia/git/ref/tags/${tag}`);
    return Response.json({ ref: `refs/tags/${tag}`, object: { type: 'commit', sha: certifiedSha } });
  });
  await assert.rejects(run(workflowSha, certifiedSha, completedJobs), { status: 404 });
  // A later re-run (Frontend re-certification) does not replace the attempt that the certificate binds.
  const rerun = { latestAttempt: 2 };
  await assert.rejects(run(workflowSha, certifiedSha, completedJobs, bytes, rerun), { status: 404 });
  for (const [bound, message] of [
    [{ conclusion: 'failure' }, /Certificate Verify run failed/u],
    [{ status: 'in_progress' }, /incomplete/u],
    [{ run_attempt: 2 }, /attempt mismatch/u],
  ])
    await assert.rejects(run(workflowSha, certifiedSha, completedJobs, bytes, { ...rerun, bound }), message);
  const changed = await commit('packages/api/src/server.ts', 'newer backend change');
  await assert.rejects(run(changed, certifiedSha, completedJobs, bytes, rerun), /newer backend change superseded/u);
});

test('a successful freshness gate that skipped every publication step emits no deployment handoff', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'codexia-no-backend-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = path.join(root, 'output');
  await writeFile(output, '');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const run = { ...buildRun(), head_sha: head };
  const env = {
    GITHUB_REPOSITORY: context.repository,
    GITHUB_REPOSITORY_ID: String(context.repositoryId),
    GITHUB_REPOSITORY_OWNER_ID: String(context.ownerId),
    GITHUB_EVENT_NAME: 'workflow_run',
    GITHUB_REF: 'refs/heads/main',
    CODEXIA_PUBLISHER_RUN_ID: '100',
    GH_TOKEN: 'fixture-read',
    RUNNER_TEMP: root,
    GITHUB_OUTPUT: output,
  };
  const invoke = async (steps, releases = [], conclusion = 'success', attempt = 1) =>
    verifyBackendPushHandoff({
      env,
      payload: { workflow_run: { ...run, run_attempt: attempt } },
      fetchImpl: async input => {
        switch (new URL(input).pathname) {
          case '/repos/yohn-jp/codexia/actions/runs/100':
            return Response.json({ ...run, run_attempt: attempt });
          case '/repos/yohn-jp/codexia/actions/runs/100/jobs':
            return Response.json({
              total_count: 1,
              jobs: [
                {
                  name: 'Publish immutable GHCR image',
                  status: 'completed',
                  conclusion,
                  steps,
                },
              ],
            });
          case '/repos/yohn-jp/codexia/releases':
            return Response.json(releases);
          default:
            assert.fail('A skipped publication must not read certificate assets');
        }
      },
    });
  const skipped = publicationSteps('skipped');
  const otherRun = release([asset(certificateName(head, { id: 99 }))]);
  assert.deepEqual(await invoke(skipped, [otherRun]), { skipped: true, publisherRunId: 100 });
  // A skipped re-run keeps the certificate that an earlier attempt of the same run published.
  const own = release([asset(certificateName(head, run))]);
  assert.deepEqual(await invoke(skipped, [own], 'success', 2), { skipped: true, publisherRunId: 100 });
  assert.equal(await readFile(output, 'utf8'), '');
  await assert.rejects(invoke(skipped, [own]), /cannot emit a deployment certificate/u);
  await assert.rejects(
    invoke(skipped.map(step => (step.name === 'Publish commit-addressed image' ? { ...step, conclusion: 'success' } : step))),
    /Incomplete deployment publication/u,
  );
  await assert.rejects(invoke(skipped.slice(1)), /freshness gate/u);
  await assert.rejects(invoke(skipped, [], 'failure'), /publication job failed/u);
  assert.equal(await readFile(output, 'utf8'), '');
});
