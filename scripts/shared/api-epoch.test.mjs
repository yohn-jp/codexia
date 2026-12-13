import assert from 'node:assert/strict';
import test from 'node:test';
import { backendCompatibility, parseApiEpoch, readApiEpoch, readBackendCompatibility } from './api-epoch.mjs';

test('the API epoch is read from the TypeSpec service declaration only', () => {
  assert.equal(parseApiEpoch('@extension("x-codexia-api-epoch", 12)'), 12);
  for (const text of ['', '@extension("x-codexia-api-epoch", 0)', '@extension("x-codexia-api-epoch", "7")'])
    assert.throws(() => parseApiEpoch(text), /positive API epoch/u);
  assert.throws(() => parseApiEpoch('@extension("x-codexia-api-epoch", 7)\\n@extension("x-codexia-api-epoch", 8)'), /exactly one/u);
  assert.equal(readBackendCompatibility().apiEpoch, readApiEpoch());
  assert.deepEqual(backendCompatibility('{"persistenceFormat":2}', 3), { apiEpoch: 3, persistenceFormat: 2 });
  assert.throws(() => backendCompatibility('{"apiEpoch":99,"persistenceFormat":2}', 3), /must not redefine/u);
  assert.throws(() => backendCompatibility('[]', 3), /must be an object/u);
  for (const manifest of [
    '{}',
    '{"persistenceFormat":0}',
    '{"persistenceFormat":-1}',
    '{"persistenceFormat":1.5}',
    '{"persistenceFormat":"2"}',
  ])
    assert.throws(() => backendCompatibility(manifest, 3), /positive persistence format/u);
});
