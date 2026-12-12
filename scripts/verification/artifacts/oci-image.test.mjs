import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertLoadedOciImage, assertOciImageManifest, OCI_IMAGE_TAG, verifyOciImageArtifact } from './oci-image.mjs';

const sha = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const identity = { sourceSha: sha, sourceTree: tree, repository: 'yohn-jp/codexia', runId: 100, runAttempt: 2 };
const manifest = Object.freeze({
  format: 'codexia-oci-image/v1', ...identity, profile: 'full', image: OCI_IMAGE_TAG,
  imageId: 'c'.repeat(64), imageDigest: 'sha256:' + 'd'.repeat(64), platform: 'linux/amd64',
  archiveSha256: 'e'.repeat(64), archiveBytes: 150_000_000,
});

test('OCI image receipt binds exact source, tree, repository, run, attempt and immutable content', () => {
  assert.deepEqual(assertOciImageManifest(manifest, identity), manifest);
  for (const [field, value] of [
    ['sourceSha', 'f'.repeat(40)], ['sourceTree', 'f'.repeat(40)], ['repository', 'other/repo'],
    ['runId', 101], ['runAttempt', 1], ['profile', 'core'], ['image', 'some-other-image'],
    ['platform', 'linux/arm64'], ['imageId', 'f'.repeat(64)], ['imageDigest', 'sha256:' + 'f'.repeat(64)],
    ['archiveSha256', 'f'.repeat(64)], ['archiveBytes', 0], ['archiveBytes', 1024 ** 3 + 1],
  ]) {
    const candidate = { ...manifest, [field]: value };
    if (['sourceSha', 'sourceTree', 'repository', 'runId', 'runAttempt'].includes(field)) {
      assert.throws(() => assertOciImageManifest(candidate, identity), field);
    } else if (['imageId', 'imageDigest', 'archiveSha256'].includes(field)) {
      // Different valid digests are bound by the actual archive and loaded-image checks.
      assert.doesNotThrow(() => assertOciImageManifest(candidate, identity), field);
    } else assert.throws(() => assertOciImageManifest(candidate, identity), field);
  }
  assert.throws(() => assertOciImageManifest({ ...manifest, unexpected: true }, identity), /unknown/u);
  assert.throws(() => assertOciImageManifest({ ...manifest, archiveSha256: 'wrong' }, identity));
});

test('OCI image handoff rejects altered archives, unknown files and symlinked artifacts', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-oci-image-proof-'));
  const archive = path.join(directory, 'image.tar.gz');
  const receipt = path.join(directory, 'manifest.json');
  const bytes = Buffer.from('ordinary non-executable fixture archive');
  const artifact = { ...manifest, archiveSha256: createHash('sha256').update(bytes).digest('hex'), archiveBytes: bytes.length };
  try {
    await writeFile(archive, bytes);
    await writeFile(receipt, JSON.stringify(artifact));
    assert.deepEqual(await verifyOciImageArtifact(directory, identity), artifact);
    await appendFile(archive, '!');
    await assert.rejects(() => verifyOciImageArtifact(directory, identity), /archive size mismatch/u);
    await writeFile(archive, Buffer.from('ORDINARY non-executable fixture archive'));
    await assert.rejects(() => verifyOciImageArtifact(directory, identity), /archive SHA-256 mismatch/u);
    await writeFile(archive, bytes);
    await writeFile(path.join(directory, 'unexpected.txt'), 'untrusted');
    await assert.rejects(() => verifyOciImageArtifact(directory, identity), /Unexpected OCI artifact files/u);
    await rm(path.join(directory, 'unexpected.txt'));
    await rm(archive);
    await symlink(receipt, archive);
    await assert.rejects(() => verifyOciImageArtifact(directory, identity), /regular files/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Podman archive transport may rewrite the manifest digest but not the config identity', () => {
  assert.doesNotThrow(() => assertLoadedOciImage(manifest, {
    imageId: manifest.imageId, platform: 'linux/amd64',
    imageDigest: 'sha256:' + 'f'.repeat(64),
  }));
  assert.throws(() => assertLoadedOciImage(manifest, {
    imageId: 'f'.repeat(64), platform: 'linux/amd64', imageDigest: manifest.imageDigest,
  }), /image ID mismatch/u);
  assert.throws(() => assertLoadedOciImage(manifest, {
    imageId: manifest.imageId, platform: 'linux/arm64', imageDigest: manifest.imageDigest,
  }), /platform mismatch/u);
  assert.throws(() => assertLoadedOciImage(manifest, {
    imageId: manifest.imageId, platform: 'linux/amd64', imageDigest: 'invalid',
  }), /manifest digest/u);
});
