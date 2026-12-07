import assert from 'node:assert/strict';
import test from 'node:test';
import { selectReleaseSource } from './source-selection.mjs';

test('release source selection refuses a malformed source or main revision before reading history', () => {
  const sha = 'a'.repeat(40);
  const git = () => { throw new Error('history must not be read'); };
  for (const bad of [undefined, '', 'A'.repeat(40), 'a'.repeat(39), 'z'.repeat(40)]) {
    assert.throws(() => selectReleaseSource('backend', bad === undefined ? '' : bad, sha, git, null), /did not match|regular expression|The input/u, 'source ' + bad);
    assert.throws(() => selectReleaseSource('backend', sha, bad === undefined ? '' : bad, git, null), /did not match|regular expression|The input/u, 'main ' + bad);
  }
  assert.throws(() => selectReleaseSource('backend', sha, 'b'.repeat(40), () => 'c'.repeat(40), null), /outside the first-parent history of main/u, 'history control reaches the history check');
});
