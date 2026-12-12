import assert from 'node:assert/strict';
import test from 'node:test';
import { assertOciTagPromotionSource } from './resolve-promotion.mjs';

const sha = 'a'.repeat(40), tree = 'b'.repeat(40), prSha = 'c'.repeat(40);
const tagged = { sourceSha: sha, sourceTree: tree };
const proof = { sourceSha: sha, tree, headSha: prSha };
const plan = { mode: 'full', event: 'pull_request', tasks: ['oci-full'], full_model_oci: true };
const image = { sourceSha: prSha, sourceTree: tree, profile: 'full' };

test('only identical-tree, full certified PR OCI and real-model selection authorize tag promotion', () => {
  assert.equal(assertOciTagPromotionSource(tagged, proof, plan, image), true);
  for (const [candidate, receipt, selected, manifest] of [
    [{ ...tagged, sourceTree: 'd'.repeat(40) }, proof, plan, image],
    [tagged, { ...proof, sourceSha: 'd'.repeat(40) }, plan, image],
    [tagged, { ...proof, tree: 'd'.repeat(40) }, plan, image],
    [tagged, proof, { ...plan, mode: 'affected' }, image],
    [tagged, proof, { ...plan, event: 'push' }, image],
    [tagged, proof, { ...plan, full_model_oci: false }, image],
    [tagged, proof, { ...plan, tasks: [] }, image],
    [tagged, proof, plan, { ...image, sourceSha: 'd'.repeat(40) }],
    [tagged, proof, plan, { ...image, sourceTree: 'd'.repeat(40) }],
    [tagged, proof, plan, { ...image, profile: 'core' }],
  ]) assert.throws(() => assertOciTagPromotionSource(candidate, receipt, selected, manifest));
});
