#!/usr/bin/env node
// Source/run-bound, short-lived combined OCI image handoff. Never a release admission.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const OCI_IMAGE_ARTIFACT = 'ci-oci-full-image';
export const OCI_IMAGE_TAG = 'codexia-verification:full';
const IMAGE_ARCHIVE = 'image.tar.gz';
const MANIFEST_FILE = 'manifest.json';
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const SHA = /^[a-f0-9]{40}$/u;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const MANIFEST_KEYS = [
  'archiveBytes', 'archiveSha256', 'format', 'image', 'imageDigest', 'imageId',
  'platform', 'profile', 'repository', 'runAttempt', 'runId', 'sourceSha', 'sourceTree',
].sort();

function positiveInteger(value, field) {
  const number = Number(value);
  assert.ok(Number.isSafeInteger(number) && number > 0, 'Invalid ' + field);
  return number;
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function expectedIdentity(env = process.env) {
  const sourceSha = env.CODEXIA_EXPECTED_SHA;
  const repository = env.GITHUB_REPOSITORY;
  assert.match(sourceSha ?? '', SHA, 'Missing exact OCI source SHA');
  assert.match(repository ?? '', /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u, 'Invalid OCI repository');
  assert.equal(git('rev-parse', 'HEAD'), sourceSha, 'OCI checkout source mismatch');
  const sourceTree = git('rev-parse', 'HEAD^{tree}');
  assert.match(sourceTree, SHA);
  return {
    sourceSha, sourceTree, repository,
    runId: positiveInteger(env.GITHUB_RUN_ID, 'OCI run ID'),
    runAttempt: positiveInteger(env.CODEXIA_OCI_PRODUCER_ATTEMPT ?? env.GITHUB_RUN_ATTEMPT, 'OCI producer attempt'),
  };
}

export function assertOciImageManifest(manifest, identity) {
  assert.ok(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'Missing OCI image manifest');
  assert.deepEqual(Object.keys(manifest).sort(), MANIFEST_KEYS, 'Missing or unknown OCI image manifest fields');
  assert.equal(manifest.format, 'codexia-oci-image/v1');
  for (const field of ['sourceSha', 'sourceTree']) {
    assert.match(manifest[field] ?? '', SHA, 'Invalid OCI ' + field);
    assert.equal(manifest[field], identity[field], 'OCI ' + field + ' mismatch');
  }
  assert.equal(manifest.repository, identity.repository, 'OCI repository mismatch');
  assert.equal(manifest.runId, identity.runId, 'OCI run mismatch');
  assert.equal(manifest.runAttempt, identity.runAttempt, 'OCI producer attempt mismatch');
  assert.equal(manifest.profile, 'full');
  assert.equal(manifest.image, OCI_IMAGE_TAG);
  assert.equal(manifest.platform, 'linux/amd64');
  assert.match(manifest.imageId ?? '', HASH, 'Invalid OCI image ID');
  assert.match(manifest.imageDigest ?? '', DIGEST, 'Invalid OCI image manifest digest');
  assert.match(manifest.archiveSha256 ?? '', HASH, 'Invalid OCI archive checksum');
  assert.ok(Number.isSafeInteger(manifest.archiveBytes) && manifest.archiveBytes > 0 &&
    manifest.archiveBytes <= MAX_ARCHIVE_BYTES, 'Invalid OCI archive size');
  return manifest;
}

// A Docker archive import may rewrite a local manifest digest without altering
// the image config or the validated archive bytes. Match the stable config ID.
export function assertLoadedOciImage(manifest, loaded) {
  assert.equal(loaded.imageId, manifest.imageId, 'Loaded OCI image ID mismatch');
  assert.equal(loaded.platform, manifest.platform, 'Loaded OCI image platform mismatch');
  assert.match(loaded.imageDigest ?? '', DIGEST, 'Invalid loaded OCI manifest digest');
}

async function regularFile(filename) {
  const info = await lstat(filename);
  assert.ok(info.isFile() && !info.isSymbolicLink(), 'OCI archive entries must be regular files');
  return info;
}

async function sha256(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

function inspectImage() {
  const result = execFileSync('podman', ['image', 'inspect',
    '--format', '{{.Id}} {{.Digest}} {{.Os}}/{{.Architecture}}', OCI_IMAGE_TAG],
  { encoding: 'utf8' }).trim().split(' ');
  assert.equal(result.length, 3, 'Invalid Podman image inspection');
  const [imageId, imageDigest, platform] = result;
  const normalizedId = imageId.replace(/^sha256:/u, '');
  assert.match(normalizedId, HASH);
  assert.match(imageDigest, DIGEST);
  assert.equal(platform, 'linux/amd64');
  return { imageId: normalizedId, imageDigest, platform };
}

export async function verifyOciImageArtifact(directory, identity) {
  const info = await lstat(directory);
  assert.ok(info.isDirectory() && !info.isSymbolicLink(), 'OCI artifact directory must be real');
  assert.deepEqual((await readdir(directory)).sort(), [IMAGE_ARCHIVE, MANIFEST_FILE].sort(),
    'Unexpected OCI artifact files');
  await regularFile(path.join(directory, MANIFEST_FILE));
  const manifest = assertOciImageManifest(
    JSON.parse(await readFile(path.join(directory, MANIFEST_FILE), 'utf8')), identity);
  const archive = path.join(directory, IMAGE_ARCHIVE);
  const stat = await regularFile(archive);
  assert.equal(stat.size, manifest.archiveBytes, 'OCI archive size mismatch');
  assert.equal(await sha256(archive), manifest.archiveSha256, 'OCI archive SHA-256 mismatch');
  return manifest;
}

async function main(argv, env = process.env) {
  const [command, rawDirectory] = argv;
  assert.ok(['pack', 'restore', 'check', 'loaded'].includes(command) && rawDirectory,
    'Usage: oci-image.mjs pack|restore|check|loaded DIR');
  const directory = path.resolve(rawDirectory);
  const identity = expectedIdentity(env);
  if (command === 'restore') {
    assert.equal(env.GITHUB_EVENT_NAME, 'pull_request', 'OCI image reuse is PR-only');
    const { fetchLatestProducerArtifact } = await import('../../ci/evidence/producer-artifact.mjs');
    const { extractArtifactFiles } = await import('../../ci/evidence/download-artifacts.mjs');
    const { selected, job, bytes } = await fetchLatestProducerArtifact({
      plan: { event: 'pull_request', sha: identity.sourceSha },
      runId: identity.runId, repository: identity.repository, token: env.GH_TOKEN,
      producerJob: 'oci-full', artifactName: OCI_IMAGE_ARTIFACT,
      maxArchive: MAX_ARCHIVE_BYTES, expectedRunAttempt: identity.runAttempt,
    });
    const files = await extractArtifactFiles(bytes, directory, {
      maxArchive: MAX_ARCHIVE_BYTES, maxUncompressed: MAX_ARCHIVE_BYTES,
    });
    assert.deepEqual(files.sort(), [IMAGE_ARCHIVE, MANIFEST_FILE].sort(), 'OCI artifact contains unexpected files');
    const expected = { ...identity, runAttempt: job.run_attempt };
    const manifest = await verifyOciImageArtifact(directory, expected);
    assert.ok(env.GITHUB_ENV, 'Missing GitHub environment output path');
    await appendFile(env.GITHUB_ENV, 'CODEXIA_OCI_PRODUCER_ATTEMPT=' + job.run_attempt + '\n');
    console.log('Restored exact-run OCI image artifact ' + selected.id +
      ' from producer attempt ' + job.run_attempt + ': ' + manifest.imageId);
    return;
  }
  if (command === 'pack') {
    assert.equal(identity.runAttempt, positiveInteger(env.GITHUB_RUN_ATTEMPT, 'current producer attempt'));
    const archive = path.join(directory, IMAGE_ARCHIVE);
    const stat = await regularFile(archive);
    const receipt = {
      format: 'codexia-oci-image/v1', ...identity, profile: 'full', image: OCI_IMAGE_TAG,
      ...inspectImage(), archiveSha256: await sha256(archive), archiveBytes: stat.size,
    };
    assertOciImageManifest(receipt, identity);
    await writeFile(path.join(directory, MANIFEST_FILE), JSON.stringify(receipt) + '\n', { flag: 'wx' });
    console.log('Packed verified OCI Full image ' + receipt.imageId + ' from ' + identity.sourceSha);
    return;
  }
  const manifest = await verifyOciImageArtifact(directory, identity);
  if (command === 'loaded') {
    const loaded = inspectImage();
    assertLoadedOciImage(manifest, loaded);
  }
  console.log('Verified exact-run OCI Full image ' + manifest.imageId);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(String(error));
    process.exitCode = 1;
  });
}
