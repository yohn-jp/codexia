#!/usr/bin/env node
// Read-only exact-main promotion of a proven combined Full OCI image.
// Never a release authority: tag and GHCR publication remain guarded by the
// existing verify-source and unpublished-image gates.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { actionsRepository, matchesRunRepository } from '../../github/repository.mjs';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { createSourceProofApi } from '../../github/source-proof-api.mjs';
import { paginateActionsInventory } from '../../github/paginate-actions.mjs';
import { readReusableMainEvidence } from '../../ci/certification/reuse-merged-pr.mjs';
import { selectLatestProducerArtifact } from '../../ci/evidence/producer-artifact.mjs';
import { downloadArtifact, extractArtifactFiles, extractJsonEntry } from '../../ci/evidence/download-artifacts.mjs';
import { assertVerificationRunJobs, assertReleaseIdentity, verifiedSourceRun } from '../components/policy.mjs';
import { assertLoadedOciImage, OCI_IMAGE_ARTIFACT, OCI_IMAGE_TAG, verifyOciImageArtifact } from '../../verification/artifacts/oci-image.mjs';

const MAX_ARCHIVE = 1024 * 1024 * 1024;
const shaPattern = /^[a-f0-9]{40}$/u;
const tagImage = 'codexia-ci:full';
class SelectedOciArtifactError extends Error {
  constructor(cause) { super('Selected OCI image artifact failed integrity/admission', { cause }); }
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', timeout: 60_000 }).trim();
}

export function assertOciTagPromotionSource({ sourceSha, sourceTree }, proof, plan, manifest) {
  assert.match(sourceSha ?? '', shaPattern, 'Invalid tag source');
  assert.match(sourceTree ?? '', shaPattern, 'Invalid tag source tree');
  assert.equal(proof?.sourceSha, sourceSha, 'Original PR proof is not from the tagged main');
  assert.equal(proof?.tree, sourceTree, 'Original PR proof tree differs from tagged source');
  assert.equal(plan?.mode, 'full', 'OCI tag promotion requires full PR certification');
  assert.equal(plan?.event, 'pull_request', 'Original proof must be PR verification');
  assert.ok(plan.tasks?.includes('oci-full') && plan.full_model_oci === true,
    'Full OCI producer and independent real-model proof must both be selected');
  assert.equal(manifest?.sourceSha, proof.headSha, 'OCI artifact source is not the verified PR head');
  assert.equal(manifest?.sourceTree, sourceTree, 'OCI artifact tree is not tagged source');
  assert.equal(manifest?.profile, 'full', 'Only Full combined is promotable');
  return true;
}

async function resolve({ env = process.env, fetchImpl = fetch } = {}) {
  const context = actionsRepository(env);
  const { owner, repo, repository } = context;
  const sha = env.GITHUB_SHA;
  assert.equal(env.GITHUB_EVENT_NAME, 'push', 'OCI tag release requires a push event');
  assert.match(env.GITHUB_REF ?? '', /^refs\/tags\/v/u, 'OCI tag release requires a version ref');
  assertReleaseIdentity(env.GITHUB_REF_NAME, sha, git('rev-parse', 'HEAD'));
  assert.ok(env.GH_TOKEN, 'Actions read token required for OCI promotion');
  const sourceTree = git('rev-parse', 'HEAD^{tree}');
  const github = createGitHubOctokit({ token: env.GH_TOKEN, fetchImpl });
  const request = createSourceProofApi(context, env.GH_TOKEN, fetchImpl);

  // Re-check the main certification that the caller has already required.
  // A tag or PR alone is not proof of a product image.
  const runs = await paginateActionsInventory(github, github.rest.actions.listWorkflowRuns,
    { owner, repo, workflow_id: 'verify.yml', head_sha: sha, branch: 'main', event: 'push' }, 'workflow_runs');
  const verified = verifiedSourceRun(runs.filter(run => run.path === '.github/workflows/verify.yml' &&
    matchesRunRepository(run, context)), sha);
  const jobs = await paginateActionsInventory(github, github.rest.actions.listJobsForWorkflowRun,
    { owner, repo, run_id: verified.id, filter: 'latest' }, 'jobs');
  assertVerificationRunJobs(jobs, verified);
  const parents = git('rev-list', '--parents', '-n', '1', sha).split(/\s+/u);
  assert.equal(parents[0], sha);
  assert.equal(parents.length, 3, 'Tag source is not a two-parent verified PR merge');

  const { receipt: proof, plan } = await readReusableMainEvidence({
    sourceSha: sha, before: parents[1], repository, currentRun: verified,
    git: args => git(...args), request,
    readArtifact: async (artifact, name) => JSON.parse(await extractJsonEntry(
      await downloadArtifact(artifact, repository, env.GH_TOKEN, fetchImpl), name)),
  });
  // An affected PR cannot replace the complete original image release proof.
  assert.equal(plan.mode, 'full', 'OCI promotion requires a full original PR plan');
  assert.ok(plan.tasks.includes('oci-full') && plan.full_model_oci,
    'Selected OCI Full and model acceptance evidence required');
  const { selected, job } = await selectLatestProducerArtifact({
    plan: { event: 'pull_request', sha: proof.headSha },
    runId: proof.runId, repository, token: env.GH_TOKEN,
    producerJob: 'oci-full', artifactName: OCI_IMAGE_ARTIFACT,
    expectedRunAttempt: proof.attempt,
  });
  // No fallback after a verified producer has been selected: altered archives
  // or source mismatches must never become a successful publication.
  try {
  const bytes = await downloadArtifact(selected, repository, env.GH_TOKEN, fetchImpl, {
    maxArchive: MAX_ARCHIVE, downloadTimeoutMs: 180_000,
  });
  const scratch = await mkdtemp(path.join(env.RUNNER_TEMP || tmpdir(), 'codexia-oci-tag-promotion-'));
  try {
    const files = await extractArtifactFiles(bytes, scratch, {
      maxArchive: MAX_ARCHIVE, maxUncompressed: MAX_ARCHIVE,
    });
    assert.deepEqual(files.sort(), ['image.tar.gz', 'manifest.json'], 'Unexpected OCI producer archive entries');
    const manifest = await verifyOciImageArtifact(scratch, {
      sourceSha: proof.headSha, sourceTree, repository,
      runId: proof.runId, runAttempt: job.run_attempt,
    });
    assertOciTagPromotionSource({ sourceSha: sha, sourceTree }, proof, plan, manifest);
    execFileSync('podman', ['load', '--input', path.join(scratch, 'image.tar.gz')], { stdio: 'inherit', timeout: 180_000 });
    const image = execFileSync('podman', ['image', 'inspect',
      '--format', '{{.Id}} {{.Digest}} {{.Os}}/{{.Architecture}}', OCI_IMAGE_TAG],
    { encoding: 'utf8', timeout: 30_000 }).trim().split(' ');
    assert.equal(image.length, 3, 'Invalid loaded OCI image identity');
    assertLoadedOciImage(manifest, {
      imageId: image[0].replace(/^sha256:/u, ''), imageDigest: image[1], platform: image[2],
    });
    execFileSync('podman', ['tag', OCI_IMAGE_TAG, tagImage], { stdio: 'inherit' });
    await appendFile(env.GITHUB_OUTPUT, 'promoted=true\n');
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY,
      'Reused exact-tree Full OCI from certified PR #' + proof.prNumber +
      ' / Verify run ' + proof.runId + ' / artifact ' + selected.id + '.\n');
    return true;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  } catch (error) {
    throw new SelectedOciArtifactError(error);
  }
}

async function main() {
  assert.ok(process.env.GITHUB_OUTPUT, 'GitHub step output path required');
  let selected = false;
  try {
    selected = await resolve();
  } catch (error) {
    const reason = String(error instanceof Error ? error.message : error).replace(/[\r\n]/gu, ' ').slice(0, 300);
    if (error instanceof SelectedOciArtifactError) throw error;
    console.log('No promotable exact-tree Full OCI image: ' + reason + '. Building tagged source normally.');
    await appendFile(process.env.GITHUB_OUTPUT, 'promoted=false\n');
  }
  if (selected) console.log('Promoted verified Full OCI candidate; release-time smoke is still mandatory.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
