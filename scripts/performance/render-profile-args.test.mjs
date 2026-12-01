import assert from 'node:assert/strict';
import test from 'node:test';
import { assertCompleteProfile, parseRenderProfileArgs } from './render-profile-args.mjs';

test('the run count defaults to one and the dataset path is never read as a count', () => {
  assert.deepEqual(parseRenderProfileArgs(['data', 'out.json']), { dataset: 'data', output: 'out.json', runs: 1 });
  assert.equal(parseRenderProfileArgs(['data', 'out.json', '--runs', '3']).runs, 3);
  assert.equal(parseRenderProfileArgs(['--runs', '2', 'data', 'out.json']).runs, 2);
});

test('a missing, zero, fractional or non-numeric run count is refused', () => {
  for (const runs of [[], ['0'], ['1.5'], ['x'], ['-1']]) {
    assert.throws(() => parseRenderProfileArgs(['data', 'out.json', '--runs', ...runs]), /positive integer/u);
  }
  assert.throws(() => parseRenderProfileArgs(['data']), /Usage/u);
});

test('a profile without every requested run is not complete', () => {
  assert.throws(() => assertCompleteProfile({ runs: 3, results: [{}] }), /1 of 3/u);
  assert.throws(() => assertCompleteProfile({ runs: Number.NaN, results: [] }), /0 of NaN/u);
  assert.doesNotThrow(() => assertCompleteProfile({ runs: 1, results: [{}] }));
});
