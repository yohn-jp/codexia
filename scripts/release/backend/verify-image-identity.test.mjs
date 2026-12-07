import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyBuiltBackendImageIdentity } from './verify-image-identity.mjs';

test('built image identity verification refuses a missing image, malformed source, version or profile before inspecting anything', async () => {
  const sourceSha = 'a'.repeat(40);
  const image = 'ghcr.io/yohn-jp/codexia-backend@sha256:' + 'c'.repeat(64);
  const refuse = (args, pattern, label) => assert.rejects(verifyBuiltBackendImageIdentity({ args, env: {} }), error => {
    assert.match(String(error.message).split('\n')[0], pattern, label);
    return true;
  }, label);
  await refuse([], /Backend image reference is required/u, 'missing image');
  await refuse(['', sourceSha, '0.1.90', 'core'], /Backend image reference is required/u, 'empty image');
  for (const bad of [undefined, 'A'.repeat(40), 'a'.repeat(39), 'z'.repeat(40)]) {
    await refuse([image, bad, '0.1.90', 'core'], /Backend producer source SHA is invalid/u, 'source ' + bad);
  }
  for (const bad of [undefined, '0.1', '01.2.3', '0.1.90-rc1', 'latest']) {
    await refuse([image, sourceSha, bad, 'core'], /Backend producer version is invalid/u, 'version ' + bad);
  }
  for (const bad of [undefined, 'standard', 'Core']) {
    await refuse([image, sourceSha, '0.1.90', bad], /Backend image profile is invalid/u, 'profile ' + bad);
  }
});
