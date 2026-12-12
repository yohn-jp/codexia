import assert from 'node:assert/strict';
import test from 'node:test';
import { fnv1aHash } from './text-hash.js';

// Golden values from the pre-consolidation FNV-1a UTF-16 algorithm. These hashes
// identify persisted Story proposals, Speaker corrections and module snapshots;
// a code-point, UTF-8 or implicit-trim rewrite must not silently re-key them.
test('shared manuscript hash retains persisted UTF-16 FNV-1a identities', () => {
  for (const [source, expected] of [
    ['', '811c9dc5'],
    ['a', 'e40c292c'],
    ['hello', '4f9f2cab'],
    ['原稿', '8a993b43'],
    ['😀', 'cb31c4b8'],
    [' A ', 'a0e67ece'],
  ] as const)
    assert.equal(fnv1aHash(source), expected, JSON.stringify(source));
  assert.notEqual(fnv1aHash(' A '), fnv1aHash('A'), 'Only Speaker may trim dialogue text before hashing');
});
