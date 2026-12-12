import assert from 'node:assert/strict';
import test from 'node:test';
import { assertOciImageManifest, OCI_IMAGE_TAG } from './oci-image.mjs';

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
