import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONTRACT_VERSION, type ModuleManifest } from '@codexia/contracts';
import { resolveModulePlan } from './module-plan.js';
import { ModuleRuntimeError } from './runtime-error.js';

const manifest = (id: string, overrides: Record<string, unknown> = {}): ModuleManifest =>
  ({
    id,
    version: '1.0.0',
    contractVersion: CONTRACT_VERSION,
    dependencies: [],
    provides: [],
    requires: [],
    statePaths: [],
    locality: 'local',
    ...overrides,
  }) as unknown as ModuleManifest;

const http = (overrides: Record<string, unknown> = {}) => ({
  id: 'route',
  path: 'items',
  methods: ['GET'],
  access: 'owner',
  effect: 'read',
  ...overrides,
});

function reject(manifests: unknown[], requested: string[] = [], host: string[] = []): ModuleRuntimeError {
  try {
    resolveModulePlan(manifests as ModuleManifest[], requested, host);
  } catch (error) {
    assert.ok(error instanceof ModuleRuntimeError, String(error));
    return error;
  }
  assert.fail('expected the plan to be rejected');
}

test('each malformed manifest field is rejected with its own code and message', () => {
  const cases: Array<[string, Record<string, unknown>, string, RegExp]> = [
    ['version', { version: '1.0' }, 'invalid_module_version', /invalid version/],
    ['contract version', { contractVersion: 99 }, 'contract_version_mismatch', /requires contract 99/],
    ['dependencies not array', { dependencies: 'nlp' }, 'invalid_manifest', /invalid dependency, capability, or state metadata/],
    ['provides not array', { provides: undefined }, 'invalid_manifest', /invalid dependency, capability, or state metadata/],
    ['requires not array', { requires: null }, 'invalid_manifest', /invalid dependency, capability, or state metadata/],
    ['optionalRequires not array', { optionalRequires: 'x' }, 'invalid_manifest', /invalid dependency, capability, or state metadata/],
    ['statePaths not array', { statePaths: 'x' }, 'invalid_manifest', /invalid dependency, capability, or state metadata/],
    ['unknown dependency', { dependencies: ['ghost'] }, 'unknown_module_id', /unknown dependency ghost/],
    ['duplicate dependency', { dependencies: ['nlp', 'nlp'] }, 'invalid_manifest', /duplicate or self dependencies/],
    ['self dependency', { dependencies: ['story'] }, 'invalid_manifest', /duplicate or self dependencies/],
    ['bad provided capability', { provides: ['-bad'] }, 'invalid_manifest', /invalid provided capabilities/],
    [
      'too many capabilities',
      { requires: Array.from({ length: 65 }, (_, index) => `c${index}`) },
      'invalid_manifest',
      /invalid required capabilities/,
    ],
    ['non-string capability', { optionalRequires: [1] }, 'invalid_manifest', /invalid optional capabilities/],
    ['duplicate capability', { provides: ['a', 'a'] }, 'invalid_manifest', /duplicate provided capabilities/],
    ['locality', { locality: 'remote' }, 'invalid_manifest', /invalid locality/],
    ['absolute state path', { statePaths: ['/etc'] }, 'invalid_manifest', /unsafe state paths/],
    ['parent state path', { statePaths: ['a/../b'] }, 'invalid_manifest', /unsafe state paths/],
    ['backslash state path', { statePaths: ['a\\b'] }, 'invalid_manifest', /unsafe state paths/],
    ['empty state path', { statePaths: [''] }, 'invalid_manifest', /unsafe state paths/],
    [
      'too many state paths',
      { statePaths: Array.from({ length: 65 }, (_, index) => `p${index}`) },
      'invalid_manifest',
      /unsafe state paths/,
    ],
    [
      'optional repeats required',
      { requires: ['a'], optionalRequires: ['a'] },
      'invalid_manifest',
      /repeats a provided, required, or optional capability/,
    ],
    [
      'optional repeats provided',
      { provides: ['a'], optionalRequires: ['a'] },
      'invalid_manifest',
      /repeats a provided, required, or optional capability/,
    ],
    ['server entry traversal', { serverEntry: '../x.js' }, 'invalid_manifest', /Unsafe story server entry/],
    ['browser entry backslash', { browserEntry: 'a\\b.js' }, 'invalid_manifest', /Unsafe story browser entry/],
    ['worker entry padded', { workerEntry: ' w.js' }, 'invalid_manifest', /Invalid story worker entry/],
    ['empty entry', { serverEntry: '' }, 'invalid_manifest', /Invalid story server entry/],
  ];
  for (const [name, overrides, code, message] of cases) {
    const error = reject([manifest('story', overrides)]);
    assert.equal(error.code, code, name);
    assert.match(error.message, message, name);
  }
  const nonObject = reject([null]);
  assert.equal(nonObject.code, 'unknown_module_id');
  assert.equal(reject([manifest('ghost')]).code, 'unknown_module_id');
  assert.equal(reject('not-an-array' as unknown as unknown[]).code, 'invalid_manifest');
});

test('HTTP contribution metadata is validated per rule', () => {
  const bad: Array<[string, unknown]> = [
    ['not an array', 'x'],
    ['too many descriptors', Array.from({ length: 65 }, (_, index) => http({ id: `r${index}`, path: `p${index}` }))],
    ['non-object entry', [null]],
    ['array entry', [[]]],
    ['bad id', [http({ id: 'has space' })]],
    ['duplicate id', [http(), http({ path: 'other' })]],
    ['empty path', [http({ path: '' })]],
    ['leading slash', [http({ path: '/items' })]],
    ['dot segment', [http({ path: 'a/./b' })]],
    ['parent segment', [http({ path: 'a/../b' })]],
    ['empty segment', [http({ path: 'a//b' })]],
    ['bad characters', [http({ path: 'a b' })]],
    ['unsupported method', [http({ methods: ['PATCH'] })]],
    ['no methods', [http({ methods: [] })]],
    ['too many methods', [http({ methods: ['GET', 'HEAD', 'POST', 'DELETE', 'GET'] })]],
    ['repeated method', [http({ methods: ['GET', 'GET'] })]],
    ['bad access', [http({ access: 'admin' })]],
    ['bad effect', [http({ effect: 'write' })]],
    ['public mutation', [http({ access: 'public', effect: 'compute', methods: ['POST'] })]],
    ['compute via GET', [http({ effect: 'compute', methods: ['GET'] })]],
    ['compute via HEAD', [http({ effect: 'compute', methods: ['HEAD'] })]],
  ];
  for (const [name, value] of bad) {
    const error = reject([manifest('story', { http: value })]);
    assert.equal(error.code, 'invalid_manifest', name);
    assert.match(error.message, /Module story has invalid HTTP metadata/, name);
  }
  const duplicate = reject([manifest('story', { http: [http(), http({ id: 'second', methods: ['GET', 'POST'] })] })]);
  assert.match(duplicate.message, /duplicate HTTP registrations/);
  const plan = resolveModulePlan(
    [
      manifest('story', {
        http: [http({ methods: ['GET', 'HEAD'] }), http({ id: 'run', path: 'run', effect: 'compute', methods: ['POST'] })],
      }),
    ],
    [],
  );
  const stored = plan.manifests.get('story');
  assert.ok(stored);
  assert.deepEqual(
    stored.http?.map(item => [item.id, item.path, item.methods]),
    [
      ['route', 'items', ['GET', 'HEAD']],
      ['run', 'run', ['POST']],
    ],
  );
  assert.ok(Object.isFrozen(stored) && Object.isFrozen(stored.http));
});

test('plan resolution rejects set-level defects and orders dependencies before consumers', () => {
  assert.equal(reject(Array.from({ length: 10 }, () => manifest('story'))).code, 'invalid_manifest');
  assert.deepEqual([reject([manifest('story'), manifest('story')]).code], ['duplicate_module_id']);
  assert.match(
    reject([manifest('story', { provides: ['cap'] }), manifest('nlp', { provides: ['cap'] })]).message,
    /Capability cap is provided by both story and nlp/,
  );
  assert.match(reject([manifest('story', { dependencies: ['nlp'] })]).message, /Module story requires installed module nlp/);
  assert.equal(reject([manifest('story', { dependencies: ['nlp'] })]).code, 'missing_dependency');
  assert.equal(reject([manifest('story')], ['ghost']).code, 'unknown_module_id');
  assert.deepEqual(
    [reject([manifest('story')], ['nlp']).code, reject([manifest('story')], ['nlp']).message.includes('redeployment')],
    ['redeployment_required', true],
  );
  assert.equal(
    reject([manifest('story', { dependencies: ['nlp'] }), manifest('nlp', { dependencies: ['story'] })]).code,
    'dependency_cycle',
  );
  assert.equal(
    reject(
      [
        manifest('story', { requires: ['x'] }),
        manifest('nlp', { provides: ['x'], requires: ['y'] }),
        manifest('semantic', { provides: ['y'], requires: ['x'] }),
      ],
      ['story', 'nlp', 'semantic'],
    ).code,
    'dependency_cycle',
  );
  for (const bad of ['', '-x', 5]) {
    assert.deepEqual(
      [reject([manifest('story')], [], [bad as string]).code, reject([manifest('story')], [], [bad as string]).message],
      ['invalid_capability', 'Host declares an invalid capability ID'],
    );
  }
  assert.match(reject([manifest('story', { provides: ['host-cap'] })], [], ['host-cap']).message, /provided by both the host and story/);
  const missing = reject([manifest('story', { requires: ['a', 'b'] })], ['story'], ['a']);
  assert.equal(missing.code, 'missing_capability');
  assert.match(missing.message, /Module story requires unavailable capabilities: b$/);

  const manifests = [
    manifest('story', { dependencies: ['nlp'], requires: ['cap'] }),
    manifest('nlp'),
    manifest('semantic', { provides: ['cap'] }),
    manifest('speaker'),
  ];
  // A requirement unmet by a disabled module must fail only when its consumer is enabled.
  const disabled = reject(manifests, ['story']);
  assert.equal(disabled.code, 'missing_capability');
  assert.match(reject(manifests, ['story'], ['cap']).message, /provided by both the host and semantic/);
  const withProvider = resolveModulePlan(manifests, ['story', 'semantic'], []);
  assert.deepEqual(withProvider.order, ['nlp', 'semantic', 'story']);
  assert.deepEqual([...withProvider.enabled].sort(), ['nlp', 'semantic', 'story']);
  assert.deepEqual(resolveModulePlan([manifest('story')], []).order, []);
});
