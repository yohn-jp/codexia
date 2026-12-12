#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sha256 = /^[a-f0-9]{64}$/u;
const sourceSha = /^[a-f0-9]{40}$/u;
const imageId = /^sha256:[a-f0-9]{64}$/u;
const baseImage = /^docker\.io\/library\/debian@sha256:[a-f0-9]{64}$/u;
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const MAX_ARCHIVE = 512 * 1024 * 1024;
const keys = ['schemaVersion', 'sourceSha', 'runId', 'runAttempt', 'platform',
  'image', 'imageId', 'baseImage', 'dockerfileSha256', 'entrypointSha256',
  'archiveSha256', 'archiveBytes'].sort();

export function assertFixtureManifest(manifest, { sha, runId, attempt }) {
  assert.ok(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'Missing fixture manifest');
  assert.deepEqual(Object.keys(manifest).sort(), keys, 'Unknown or missing fixture manifest fields');
  assert.equal(manifest.schemaVersion, 1);
  assert.match(sha ?? '', sourceSha, 'Invalid expected source SHA');
  assert.equal(manifest.sourceSha, sha, 'Fixture source SHA mismatch');
  assert.equal(manifest.runId, runId, 'Fixture run ID mismatch');
  assert.equal(manifest.runAttempt, attempt, 'Fixture attempt mismatch');
  assert.ok(Number.isSafeInteger(runId) && runId > 0 && Number.isSafeInteger(attempt) && attempt > 0);
  assert.equal(manifest.platform, 'linux/amd64', 'Unexpected fixture platform');
  assert.equal(manifest.image, `codexia-sshfs-fixture:ci-${sha}`, 'Fixture image tag mismatch');
  assert.match(manifest.imageId, imageId, 'Invalid producer image ID');
  assert.match(manifest.baseImage, baseImage, 'Unpinned fixture base image');
  for (const field of ['dockerfileSha256', 'entrypointSha256', 'archiveSha256'])
    assert.match(manifest[field], sha256, `Invalid fixture ${field}`);
  assert.ok(Number.isSafeInteger(manifest.archiveBytes) && manifest.archiveBytes > 0 &&
    manifest.archiveBytes <= MAX_ARCHIVE, 'Invalid fixture archive size');
  return manifest;
}

async function regularFile(filename) {
  const stat = await lstat(filename);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'Fixture inputs must be regular files');
  return stat;
}

async function fileHash(filename) {
  await regularFile(filename);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyFixtureArtifact(folder, identity, { root = ROOT } = {}) {
  const manifestPath = path.join(folder, 'manifest.json');
  const archive = path.join(folder, 'sshfs-fixture.tar');
  await regularFile(manifestPath);
  const manifest = assertFixtureManifest(JSON.parse(await readFile(manifestPath, 'utf8')), identity);
  const stat = await regularFile(archive);
  assert.equal(stat.size, manifest.archiveBytes, 'Fixture archive byte count mismatch');
  for (const [relative, field] of [
    ['deploy/fixtures/sshfs-server/Dockerfile', 'dockerfileSha256'],
    ['deploy/fixtures/sshfs-server/entrypoint.sh', 'entrypointSha256'],
  ]) assert.equal(await fileHash(path.join(root, relative)), manifest[field], 'Fixture source hash mismatch: ' + relative);
  assert.equal(await fileHash(archive), manifest.archiveSha256, 'Fixture archive checksum mismatch');
  return manifest;
}

// A previous run uses the same run-bound manifest schema. Current source
// admission is by Dockerfile, entrypoint, and the resolved immutable base.
export async function verifyReusableFixtureArtifact(folder, pinnedBase, { root = ROOT } = {}) {
  const prior = JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8'));
  const identity = { sha: prior.sourceSha, runId: prior.runId, attempt: prior.runAttempt };
  await verifyFixtureArtifact(folder, identity, { root });
  assert.equal(prior.baseImage, pinnedBase, 'SSHFS cached base digest mismatch');
  return prior;
}

async function restorePriorFixture(directory, pinnedBase) {
  const { actionsRepository, matchesRunRepository } = await import('../../github/repository.mjs');
  const { fetchLatestProducerArtifact } = await import('../../ci/evidence/producer-artifact.mjs');
  const { extractArtifactFiles } = await import('../../ci/evidence/download-artifacts.mjs');
  const { createGitHubOctokit } = await import('../../github/octokit.mjs');
  const { paginateActionsInventory } = await import('../../github/paginate-actions.mjs');
  const env = process.env, context = actionsRepository(env);
  assert.equal(env.GITHUB_EVENT_NAME, 'pull_request', 'Previous SSHFS fixture reuse is PR-only');
  assert.match(env.GITHUB_HEAD_REF ?? '', /^[A-Za-z0-9._/-]{1,255}$/u);
  const pr = Number(env.CODEXIA_LIFECYCLE_PR);
  assert.ok(Number.isSafeInteger(pr) && pr > 0, 'Invalid current fixture PR');
  assert.ok(env.GH_TOKEN, 'Readonly GitHub token required');
  const runId = Number(env.GITHUB_RUN_ID);
  assert.ok(Number.isSafeInteger(runId) && runId > 0, 'Invalid current SSHFS fixture run');
  const github = createGitHubOctokit({ token: env.GH_TOKEN });
  const { owner, repo, repository } = context;
  const runs = await paginateActionsInventory(github, github.rest.actions.listWorkflowRuns, {
    owner, repo, workflow_id: 'push-app-lifecycle.yml', branch: env.GITHUB_HEAD_REF, event: 'pull_request',
  }, 'workflow_runs');
  const candidates = runs.filter(run => run.id !== runId && run.id < runId &&
    run.status === 'completed' && run.path === '.github/workflows/push-app-lifecycle.yml' &&
    run.event === 'pull_request' && matchesRunRepository(run, context) &&
    run.head_branch === env.GITHUB_HEAD_REF &&
    run.pull_requests?.some(p => p.number === pr && p.base?.ref === 'main'))
    .sort((a,b) => b.id - a.id).slice(0, 8);
  for (const run of candidates) {
    try {
      const { selected, bytes } = await fetchLatestProducerArtifact({
        plan: { event: 'pull_request', sha: run.head_sha }, runId: run.id,
        repository, token: env.GH_TOKEN, producerJob: 'Prebuild and smoke-test source-bound SSHFS fixture',
        artifactName: 'sshfs-fixture-' + run.id + '-attempt-' + run.run_attempt,
        workflowPath: '.github/workflows/push-app-lifecycle.yml',
        maxArchive: 512 * 1024 * 1024, expectedRunAttempt: run.run_attempt,
      });
      const extracted = await extractArtifactFiles(bytes, directory, {
        maxArchive: 512 * 1024 * 1024, maxUncompressed: 512 * 1024 * 1024,
      });
      assert.deepEqual(extracted.sort(), ['manifest.json', 'sshfs-fixture.tar'],
        'Previous SSHFS artifact has unexpected entries');
      const manifest = await verifyReusableFixtureArtifact(directory, pinnedBase);
      assert.equal(manifest.sourceSha, run.head_sha, 'Prior SSHFS source mismatch');
      assert.equal(manifest.runId, run.id, 'Prior SSHFS run mismatch');
      assert.equal(manifest.runAttempt, run.run_attempt, 'Prior SSHFS attempt mismatch');
      console.error('Restored verified prior SSHFS fixture artifact ' + selected.id +
        ' from run ' + run.id + ', same pinned inputs');
      return manifest.image + ' ' + manifest.imageId;
    } catch (error) {
      console.error('Prior SSHFS fixture cannot be reused: ' + String(error).slice(0, 240));
      await rm(directory, { recursive: true, force: true });
    }
  }
  throw new Error('No compatible prior SSHFS fixture; canonical Podman build required');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === 'restore') {
      assert.equal(process.argv.length, 5, 'Usage: sshfs-fixture.mjs restore DIR PINNED_BASE');
      console.log(await restorePriorFixture(path.resolve(process.argv[3]), process.argv[4]));
    } else {
      assert.equal(process.argv.length, 3, 'Usage: sshfs-fixture.mjs DIR');
      const identity = { sha: process.env.CODEXIA_LIFECYCLE_SOURCE_SHA || process.env.GITHUB_SHA,
        runId: Number(process.env.GITHUB_RUN_ID), attempt: Number(process.env.GITHUB_RUN_ATTEMPT) };
      const manifest = await verifyFixtureArtifact(path.resolve(process.argv[2]), identity);
      console.log(`Verified exact-run SSHFS fixture ${manifest.image} (${manifest.imageId})`);
    }
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
}
