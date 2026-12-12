import assert from 'node:assert/strict';
import test from 'node:test';
import { backendCompatibility, parseApiEpoch, readApiEpoch, readBackendCompatibility } from './api-epoch.mjs';

test('the API epoch is read from the TypeSpec service declaration only', () => {
  assert.equal(parseApiEpoch('@extension("x-codexia-api-epoch", 12)'), 12);
  for (const text of ['', '@extension("x-codexia-api-epoch", 0)', '@extension("x-codexia-api-epoch", "7")'])
    assert.throws(() => parseApiEpoch(text), /positive API epoch/u);
  assert.equal(readBackendCompatibility().apiEpoch, readApiEpoch());
  assert.deepEqual(backendCompatibility('{"persistenceFormat":2}', 3), { apiEpoch: 3, persistenceFormat: 2 });
});
