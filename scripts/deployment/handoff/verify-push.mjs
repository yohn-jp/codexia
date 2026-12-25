#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadReleaseAsset } from '../../ci/evidence/download-artifacts.mjs';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { paginateActionsInventory, paginateGitHubArray } from '../../github/paginate-actions.mjs';
import { actionsRepository, assertBackendImageDigest, matchesRunRepository } from '../../github/repository.mjs';
import { expectedBackendMigrationFingerprint, inspectBackendImageWithoutExecution } from '../../release/backend/image-inspection.mjs';
import {
  publishedBackendCompatibility,
  successfulPublicationJobs,
  verifyExistingBackendRelease,
} from '../../release/backend/verify-existing.mjs';
import { assertVerificationRunJobs } from '../../release/components/policy.mjs';
import { deploymentCertificateSource } from '../../release/components/record-model.mjs';
import { selectReleaseSource } from '../../release/components/source-gate.mjs';
import { readBackendCompatibility } from '../../shared/api-epoch.mjs';
import { validatePushDeploymentCertificate } from '../admission/validate.mjs';

const WORKFLOW_PATH = '.github/workflows/backend-release.yml';
const VERIFY_PATH = '.github/workflows/verify.yml';
const JOB_OUTPUT_LIMIT = 512 * 1024;
const CERTIFICATE_MAX_BYTES = 4 * 1024 * 1024;
const sha = /^[a-f0-9]{40}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const positive = value => Number.isSafeInteger(value) && value > 0;

export function assertTrustedBackendPublicationRun(run, expected, context = actionsRepository()) {
  assert.ok(run && typeof run === 'object', 'Backend publication run is missing');
  assert.equal(run.id, expected.id, 'Backend publication run ID mismatch');
  assert.equal(run.run_attempt, expected.attempt, 'Backend publication run attempt mismatch');
  assert.ok(positive(expected.runNumber), 'Backend publication expected run number is invalid');
  assert.equal(run.run_number, expected.runNumber, 'Backend publication run number mismatch');
  assert.equal(run.path, WORKFLOW_PATH, 'Unexpected backend publication workflow');
  assert.equal(run.event, 'workflow_run', 'Backend publisher must follow verified main Verify');
  assert.equal(run.head_branch, 'main', 'Backend publication branch must be main');
  assert.equal(run.status, 'completed', 'Backend publication is not complete');
  assert.equal(run.conclusion, 'success', 'Backend publication did not succeed');
  assert.ok(matchesRunRepository(run, context), 'Backend publication repository mismatch');
  assert.match(run.head_sha ?? '', sha, 'Backend publication main SHA is invalid');
  assert.equal(run.head_sha, expected.headSha, 'Backend publication source differs from the expected main SHA');
  return run;
}

export function backendReleaseValidationEnvironment(env, run) {
  assert.ok(positive(run?.id) && positive(run?.run_number), 'Backend publication run identity is invalid');
  return { ...env, GITHUB_RUN_ID: String(run.id), GITHUB_RUN_NUMBER: String(run.run_number) };
}

/** The deployment certificate assets that published backend-v* Releases hold for one publication run. */
function deploymentCertificateAssets(releases, run) {
  assert.ok(Array.isArray(releases), 'Backend release inventory is invalid');
  assert.ok(positive(run?.id), 'Backend publication identity is invalid');
  return releases
    .filter(release => release?.draft === false && release.tag_name?.startsWith('backend-v'))
    .flatMap(release =>
      (release.assets ?? []).flatMap(asset => {
        const sourceSha = deploymentCertificateSource(asset?.name, run.id);
        return sourceSha ? [{ release, asset, sourceSha }] : [];
      }),
    );
}

/** Whether a publication run published the deployment certificate of this source. Selection only; the asset is verified separately. */
export function emittedDeploymentCertificate(releases, run, sourceSha) {
  return deploymentCertificateAssets(releases, run).some(match => match.sourceSha === sourceSha);
}

export function selectPushDeploymentCertificateAsset(releases, run, { sourceSha } = {}) {
  const matches = deploymentCertificateAssets(releases, run);
  assert.equal(matches.length, 1, 'Expected one deployment certificate Release asset for this publication run');
  const [selected] = matches;
  if (sourceSha !== undefined) {
    assert.match(sourceSha, sha, 'Backend publication certificate source SHA is invalid');
    assert.equal(selected.sourceSha, sourceSha, 'Deployment certificate source SHA mismatch');
  }
  assert.equal(selected.release.immutable, true, 'Deployment certificate Release is not immutable');
  assert.equal(selected.asset.state, 'uploaded', 'Deployment certificate asset is incomplete');
  assert.match(selected.asset.digest ?? '', digest, 'Deployment certificate asset digest is invalid');
  return selected;
}

/** Download and validate the Full deployment certificate of a selected Release asset. */
async function readPushDeploymentCertificate({ release, asset, sourceSha }, { token, fetchImpl = fetch, context = actionsRepository() }) {
  const bytes = await downloadReleaseAsset(asset, context.repository, token, fetchImpl, { maxBytes: CERTIFICATE_MAX_BYTES });
  const certificate = validatePushDeploymentCertificate(JSON.parse(bytes.toString('utf8')), sourceSha, context);
  assert.equal(certificate.identity.profile, 'full', 'Expected the Full deployment certificate');
  assert.equal(release.tag_name, `backend-v${certificate.identity.version}`, 'Deployment certificate belongs to another Release');
  return certificate;
}

export function createHandoffDeploymentOutputs({ fullImage, producerSha, fullCertificate }, context = actionsRepository()) {
  const certificate = validatePushDeploymentCertificate(fullCertificate, fullCertificate?.verifiedMainSha, context);
  assertBackendImageDigest(fullImage, context.repository);
  assert.match(producerSha ?? '', sha);
  assert.equal(certificate.identity.profile, 'full');
  assert.equal(certificate.image, fullImage);
  assert.equal(certificate.producer.sourceSha, producerSha);
  assert.ok(positive(certificate.identity.apiEpoch), 'Certified Full backend API epoch is invalid');
  const encodedCertificate = Buffer.from(JSON.stringify(certificate)).toString('base64');
  assert.ok(encodedCertificate.length <= JOB_OUTPUT_LIMIT, 'Verified Full deployment certificate exceeds the job output limit');
  return Object.freeze({
    fullImage,
    producerSha,
    verifiedMainSha: certificate.verifiedMainSha,
    fullApiEpoch: String(certificate.identity.apiEpoch),
    fullCertificate: encodedCertificate,
  });
}

async function githubJson(context, resource, token, fetchImpl = fetch) {
  const github = createGitHubOctokit({ token, ...context, fetchImpl, timeout: 20_000 });
  const { owner, repo } = context;
  const run = /^actions\/runs\/([1-9]\d{0,15})(?:\/attempts\/([1-9]\d{0,15}))?$/u.exec(resource);
  assert.ok(run, 'Unapproved backend deployment run lookup');
  const target = { owner, repo, run_id: Number(run[1]) };
  const { actions } = github.rest;
  const response = run[2]
    ? await actions.getWorkflowRunAttempt({ ...target, attempt_number: Number(run[2]) })
    : await actions.getWorkflowRun(target);
  return response.data;
}

async function githubPages(context, resource, token, fetchImpl, key, parameters = {}) {
  const github = createGitHubOctokit({ token, ...context, fetchImpl, timeout: 20_000 });
  const { owner, repo } = context;
  const run = /^actions\/runs\/([1-9]\d{0,15})(?:\/attempts\/([1-9]\d{0,15}))?\/jobs$/u.exec(resource);
  assert.ok(run, 'Unapproved backend deployment pagination endpoint');
  const { actions } = github.rest;
  return paginateActionsInventory(
    github,
    run[2] ? actions.listJobsForWorkflowRunAttempt : actions.listJobsForWorkflowRun,
    { owner, repo, run_id: Number(run[1]), ...(run[2] ? { attempt_number: Number(run[2]) } : {}), ...parameters },
    key,
  );
}

function githubReleases(context, token, fetchImpl) {
  const github = createGitHubOctokit({ token, ...context, fetchImpl, timeout: 20_000 });
  const { owner, repo } = context;
  return paginateGitHubArray(github, github.rest.repos.listReleases, { owner, repo });
}

/**
 * Verifies the exact Verify attempt that the certificate binds; a later re-run of the same run does not replace it.
 * Whether the certified source is still current is decided separately, from the Git history.
 */
async function verifyVerifyRun(context, certificate, token, fetchImpl) {
  const { id, attempt } = certificate.verifyRun;
  const resource = `actions/runs/${id}/attempts/${attempt}`;
  const run = await githubJson(context, resource, token, fetchImpl);
  assert.equal(run.path, VERIFY_PATH, 'Certificate Verify workflow mismatch');
  assert.equal(run.event, 'push', 'PR Verify runs cannot authorize deployment');
  assert.equal(run.head_branch, 'main', 'Certificate Verify run is not on main');
  assert.equal(run.status, 'completed', 'Certificate Verify run is incomplete');
  assert.equal(run.conclusion, 'success', 'Certificate Verify run failed');
  assert.ok(matchesRunRepository(run, context), 'Certificate Verify repository mismatch');
  assert.equal(run.head_sha, certificate.verifiedMainSha, 'Certificate Verify source SHA mismatch');
  assert.equal(run.id, certificate.verifyRun.id, 'Certificate Verify run ID mismatch');
  assert.equal(run.run_attempt, certificate.verifyRun.attempt, 'Certificate Verify run attempt mismatch');
  const jobs = await githubPages(context, `${resource}/jobs`, token, fetchImpl, 'jobs');
  assertVerificationRunJobs(jobs, run);
}

function publisherSkippedRelease(publisher) {
  assert.equal(publisher.status, 'completed', 'Backend publication job is incomplete');
  if (publisher.conclusion === 'skipped') return true;
  assert.equal(publisher.conclusion, 'success', 'Backend publication job failed');
  const steps = publisher.steps ?? [];
  assert.ok(Array.isArray(steps), 'Backend publication step inventory is invalid');
  const freshness = steps.filter(step => step?.name === 'Require complete exact-source main verification');
  assert.ok(
    freshness.length === 1 && freshness[0].status === 'completed' && freshness[0].conclusion === 'success',
    'Missing or unsuccessful backend publication freshness gate',
  );

  const publication = [
    steps.filter(step => step?.name === 'Publish commit-addressed image'),
    steps.filter(step => step?.name === 'Record independent backend release'),
    steps.filter(step => step?.name === 'Create certified push handoff'),
  ];
  assert.ok(
    publication.every(matches => matches.length === 1 && matches[0].status === 'completed'),
    'Incomplete deployment publication step inventory',
  );
  if (publication.every(([step]) => step.conclusion === 'skipped')) return true;
  assert.ok(
    publication.every(([step]) => step.conclusion === 'success'),
    'Incomplete deployment publication: publishing, certification and release recording must agree',
  );
  return false;
}

async function verifyCertificateAndRelease({
  env,
  context,
  payload,
  run,
  token,
  fetchImpl = fetch,
  usePublishedSourceCompatibility = false,
}) {
  const runId = run.id;
  const [jobs, releases] = await Promise.all([
    githubPages(context, `actions/runs/${runId}/jobs`, token, fetchImpl, 'jobs', { filter: 'latest' }),
    githubReleases(context, token, fetchImpl),
  ]);
  const publishers = jobs.filter(job => job?.name === 'Publish immutable GHCR image');
  assert.equal(publishers.length, 1, 'Expected exactly one backend publication job');
  if (publisherSkippedRelease(publishers[0])) {
    // A skipped re-run may follow an attempt that published; only a first attempt proves that none exists.
    if (run.run_attempt === 1)
      assert.equal(deploymentCertificateAssets(releases, run).length, 0, 'A skipped publication cannot emit a deployment certificate');
    return { skipped: true, publisherRunId: run.id };
  }
  const selection = selectPushDeploymentCertificateAsset(releases, run);
  const { sourceSha } = selection;
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 60_000 });
  if (sourceSha !== run.head_sha) {
    assert.ok(
      selectReleaseSource('backend', sourceSha, run.head_sha, git, null).affected,
      'A newer backend change superseded the certified source',
    );
  }
  const sourceTree = git('rev-parse', `${sourceSha}^{tree}`).trim();
  const full = await readPushDeploymentCertificate(selection, { token, fetchImpl, context });
  const scratch = await mkdtemp(path.join(env.RUNNER_TEMP || tmpdir(), 'codexia-backend-deploy-handoff-'));
  try {
    assert.equal(full.verifiedMainTree, sourceTree, 'Deployment certificate source tree differs from the certified Git tree');
    const publisherJobsOkay = successfulPublicationJobs(jobs, full.producer.event === 'pull_request', true);
    assert.ok(publisherJobsOkay, 'Backend publication jobs do not prove the certified producer path');
    await verifyVerifyRun(context, full, token, fetchImpl);

    const receiptPath =
      full.producer.event === 'pull_request'
        ? path.join(scratch, 'codexia-backend-promotion.json')
        : path.join(scratch, 'codexia-backend-build.json');
    await writeFile(receiptPath, `${JSON.stringify(full.producer.receipt)}\n`, { mode: 0o600, flag: 'wx' });
    const backendWorkflowEvent = payload?.workflow_run?.event;
    assert.equal(backendWorkflowEvent, 'workflow_run', 'Backend publication was not triggered by the completed Verify workflow');
    const releaseEnv = {
      ...backendReleaseValidationEnvironment(env, run),
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: run.head_sha,
      GITHUB_EVENT_NAME: backendWorkflowEvent,
      GITHUB_RUN_ID: String(run.id),
      CODEXIA_SOURCE_SHA: sourceSha,
      CODEXIA_VERIFY_RUN_ID: String(full.verifyRun.id),
      GH_TOKEN: token,
      ...(full.producer.event === 'pull_request'
        ? { CODEXIA_BACKEND_PROMOTION_DIR: scratch }
        : { CODEXIA_BACKEND_ARTIFACT_MANIFEST: receiptPath }),
    };
    await verifyExistingBackendRelease({
      env: releaseEnv,
      usePublishedSourceCompatibility,
      args: [full.image, sourceSha, full.producer.sourceSha, full.identity.version, 'full', full.producer.event],
    });

    const compatibility = usePublishedSourceCompatibility ? publishedBackendCompatibility(sourceSha) : readBackendCompatibility();
    const migrationFingerprint = await expectedBackendMigrationFingerprint(usePublishedSourceCompatibility ? sourceSha : undefined);
    execFileSync('podman', ['pull', full.image], { stdio: 'ignore', timeout: 180_000 });
    const observed = await inspectBackendImageWithoutExecution(
      full.image,
      {
        sourceSha: full.identity.sourceSha,
        version: full.identity.version,
        profile: full.identity.profile,
        migrationFingerprint,
        compatibility,
      },
      { tempRoot: env.RUNNER_TEMP || undefined },
    );
    assert.deepEqual(observed, full.identity, 'Published OCI image differs from its handoff certificate');
    return {
      publisherRunId: run.id,
      verifyRunId: full.verifyRun.id,
      fullImage: full.image,
      producerSha: full.producer.sourceSha,
      fullCertificate: full,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Verify a selected completed production publisher in a separately approved maintenance run. */
export async function verifyLifecycleBackendPublication(publisherRunId, { env = process.env, fetchImpl = fetch } = {}) {
  const context = actionsRepository(env);
  assert.equal(env.GITHUB_REF, 'refs/heads/main', 'Lifecycle backend verification requires main');
  assert.ok(positive(publisherRunId), 'Lifecycle backend publisher run ID is invalid');
  const token = env.GH_TOKEN;
  assert.ok(token, 'Actions read token is required');
  const selected = await githubJson(context, `actions/runs/${publisherRunId}`, token, fetchImpl);
  const run = assertTrustedBackendPublicationRun(
    selected,
    {
      id: publisherRunId,
      attempt: selected.run_attempt,
      runNumber: selected.run_number,
      headSha: selected.head_sha,
    },
    context,
  );
  execFileSync('git', ['merge-base', '--is-ancestor', run.head_sha, 'HEAD'], { stdio: 'ignore' });
  const result = await verifyCertificateAndRelease({
    env,
    context,
    payload: { workflow_run: run },
    run,
    token,
    fetchImpl,
    usePublishedSourceCompatibility: true,
  });
  assert.equal(result.skipped, undefined, 'Selected backend publisher did not publish certified images');
  return result;
}

export async function verifyBackendPushHandoff(options = {}) {
  const env = options.env || process.env;
  const payload = options.payload || JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
  const fetchImpl = options.fetchImpl || fetch;
  const context = actionsRepository(env);
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_run', 'Handoff requires a completed backend workflow run');
  assert.equal(env.GITHUB_REF, 'refs/heads/main', 'Handoff workflow must execute from main');
  const triggered = payload?.workflow_run;
  assert.equal(triggered?.path, WORKFLOW_PATH, 'Unexpected completed workflow');
  assert.equal(triggered?.event, 'workflow_run', 'Backend publication must be from verified main source');
  assert.equal(triggered?.head_branch, 'main', 'Backend publication source branch must be main');
  assert.equal(triggered?.conclusion, 'success', 'Failed backend publication cannot hand off an image');
  assert.ok(matchesRunRepository(triggered, context), 'Backend publication repository mismatch');
  assert.ok(
    positive(triggered?.id) && positive(triggered?.run_attempt) && positive(triggered?.run_number),
    'Backend publication run identity is invalid',
  );
  assert.match(triggered?.head_sha ?? '', sha, 'Backend publication main SHA is invalid');
  assert.match(env.CODEXIA_PUBLISHER_RUN_ID ?? '', /^[1-9][0-9]*$/u, 'Trusted publisher run ID is required');
  const publisherRunId = Number(env.CODEXIA_PUBLISHER_RUN_ID);
  assert.ok(positive(publisherRunId), 'Trusted publisher run ID is invalid');
  assert.equal(triggered.id, publisherRunId, 'Publisher run ID differs from the workflow event input');
  assert.equal(
    execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    triggered.head_sha,
    'Handoff checkout differs from backend publication SHA',
  );
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  assert.ok(typeof token === 'string' && token.length > 0, 'Actions read token is required');
  const run = assertTrustedBackendPublicationRun(
    await githubJson(context, `actions/runs/${publisherRunId}`, token, fetchImpl),
    {
      id: publisherRunId,
      attempt: triggered.run_attempt,
      runNumber: triggered.run_number,
      headSha: triggered.head_sha,
    },
    context,
  );
  const result = await verifyCertificateAndRelease({ env, context, payload, run, token, fetchImpl });
  if (result.skipped) {
    if (env.GITHUB_STEP_SUMMARY)
      await writeFile(
        env.GITHUB_STEP_SUMMARY,
        `No backend release was selected for main revision ${triggered.head_sha}; no deployment handoff was emitted.\n`,
      );
    console.log(`No backend release selected in publication run ${result.publisherRunId}; handoff not applicable`);
    return result;
  }
  if (env.GITHUB_OUTPUT) {
    const outputs = createHandoffDeploymentOutputs(result, context);
    await appendFile(
      env.GITHUB_OUTPUT,
      `full-image=${outputs.fullImage}\nfull-api-epoch=${outputs.fullApiEpoch}\nverified-main-sha=${outputs.verifiedMainSha}\nproducer-sha=${outputs.producerSha}\nfull-certificate=${outputs.fullCertificate}\n`,
    );
  }
  if (env.GITHUB_STEP_SUMMARY) {
    await writeFile(
      env.GITHUB_STEP_SUMMARY,
      '## Certified backend handoff\n\nThe backend publication, Verify provenance, immutable image digests, and deployment certificates were validated.\n\nNo VM or production resource was changed.\n',
    );
  }
  console.log(`Verified backend deployment handoff from publication run ${result.publisherRunId}`);
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyBackendPushHandoff().catch(error => {
    console.error(error instanceof Error ? error.message : 'Backend deployment handoff verification failed');
    process.exitCode = 1;
  });
}
