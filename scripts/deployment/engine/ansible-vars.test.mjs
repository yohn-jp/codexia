import assert from 'node:assert/strict';
import test from 'node:test';
import { deployAnsibleVariables } from './ansible-vars.mjs';

const admitted = mode => ({ mode, certificate: { image: 'ghcr.io/o/codexia-backend@sha256:' + 'a'.repeat(64), verifiedMainSha: 'b'.repeat(40),
  producer: { sourceSha: 'c'.repeat(40) }, identity: { profile: 'full' } } });
const base = { certificateFile: '/tmp/certificate.json', deployedUiEpoch: 3, priorImage: 'ghcr.io/o/codexia-backend@sha256:' + 'd'.repeat(64) };
const schemaPlan = { digest: 'sha256:' + 'e'.repeat(64), from: 'sha256:' + '1'.repeat(64), target: 'sha256:' + '2'.repeat(64) };

test('an ordinary update carries no schema change unless a saved native plan was approved', () => {
  const vars = deployAnsibleVariables({ ...base, admitted: admitted('update') });
  assert.equal(vars.codexia_database_schema_change_approved, false);
  assert.equal('codexia_expected_schema_change' in vars, false);
});

test('the approved saved plan digest and both release bindings reach the transaction', () => {
  const vars = deployAnsibleVariables({ ...base, admitted: admitted('update'), schemaPlan });
  assert.equal(vars.codexia_database_schema_change_approved, true);
  assert.deepEqual(vars.codexia_expected_schema_change, { planDigest: schemaPlan.digest, from: schemaPlan.from, target: schemaPlan.target });
});

test('a schema change is applied only by an ordinary update with a tagged digest', () => {
  assert.throws(() => deployAnsibleVariables({ ...base, admitted: admitted('activation'), evidence: {}, schemaPlan }), /ordinary update/u);
  assert.throws(() => deployAnsibleVariables({ ...base, admitted: admitted('update'), schemaPlan: { ...schemaPlan, digest: 'e'.repeat(64) } }), /digest/u);
});
