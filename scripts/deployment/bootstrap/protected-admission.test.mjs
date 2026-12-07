import assert from 'node:assert/strict';
import test from 'node:test';
import { runProtectedBootstrap } from './protected-admission.mjs';

// The reviewed preflight receipt binds the approved plan to this exact run. Each binding is checked before the
// plan is admitted, so every refusal must carry its own reason and the control case must reach plan admission.
const binding = { repository: 'example-org/codexia', repositoryId: 321, ownerId: 123, sourceSha: 'a'.repeat(40), configIdentity: 'b'.repeat(64) };
const planSha256 = 'c'.repeat(64);
const env = { CODEXIA_BOOTSTRAP_PREFLIGHT_RUN_ID: '90', CODEXIA_BOOTSTRAP_PREFLIGHT_ATTEMPT: '2', CODEXIA_BOOTSTRAP_PLAN_SHA256: planSha256 };
const reviewed = { ...binding, runId: 90, attempt: 2, planSha256, plan: { observation: {} } };
const options = (over = {}) => ({ bootstrapMode: 'owner-setup', env: { ...env }, binding: { ...binding }, context: {}, request: { intent: 'install' },
  host: { database: { setupImage: 'image@sha256:' + 'd'.repeat(64) }, topology: {} }, edge: {}, edgeReader: {}, config: {},
  candidateBackend: { image: 'image@sha256:' + 'd'.repeat(64) }, candidateFrontend: {}, reviewed: { ...reviewed }, result: { plan: {} },
  mainSource: async () => {}, onStage: () => {}, ...over });
const reason = error => String(error.message).split('\n')[0];

test('protected bootstrap refuses each unbound reviewed receipt field for its own reason before admitting the plan', async () => {
  const stages = [];
  const control = options({ onStage: stage => stages.push(stage) });
  // The control reaches plan admission: it fails there, not at any of the bindings below.
  const failure = await runProtectedBootstrap(control).then(() => null, error => error);
  assert.ok(failure, 'plan admission must still refuse the placeholder plan');
  const bindings = /^(Owner setup must use|Reviewed preflight source or repository mismatch|Expected values to be strictly equal)/u;
  assert.doesNotMatch(reason(failure), bindings);
  assert.deepEqual(stages, ['bootstrap-admission']);

  const cases = [
    ['setup image', 'Owner setup must use the certified installation image', { candidateBackend: { image: 'other@sha256:' + 'e'.repeat(64) } }],
    ...['repository', 'repositoryId', 'ownerId', 'sourceSha', 'configIdentity'].map(field =>
      [field, 'Reviewed preflight source or repository mismatch', { reviewed: { ...reviewed, [field]: 'different' } }]),
    ['run', /^Expected values to be strictly equal/u, { reviewed: { ...reviewed, runId: 91 } }],
    ['attempt', /^Expected values to be strictly equal/u, { reviewed: { ...reviewed, attempt: 3 } }],
    ['plan digest', /^Expected values to be strictly equal/u, { reviewed: { ...reviewed, planSha256: 'f'.repeat(64) } }],
  ];
  for (const [label, expected, over] of cases) {
    const failed = await runProtectedBootstrap(options(over)).then(() => null, error => error);
    assert.ok(failed, label);
    if (expected instanceof RegExp) assert.match(reason(failed), expected, label);
    else assert.equal(reason(failed), expected, label);
  }
  // Bootstrap itself never installs through the owner setup image.
  const bootstrap = await runProtectedBootstrap(options({ bootstrapMode: 'bootstrap', candidateBackend: { image: 'other' } })).then(() => null, error => error);
  assert.doesNotMatch(reason(bootstrap), /^Owner setup must use/u);
});
