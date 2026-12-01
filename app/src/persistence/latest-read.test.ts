import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLatestRead } from './latest-read';

test('a read that finishes after a newer one began is not current', () => {
  const reads = createLatestRead();
  const older = reads.begin();
  const newer = reads.begin();
  assert.equal(older.isCurrent(), false);
  assert.equal(newer.isCurrent(), true);
});

test('a read that settled first stays adoptable until something newer begins', () => {
  const reads = createLatestRead();
  const held = reads.begin();
  assert.equal(held.isCurrent(), true);
  reads.begin();
  assert.equal(held.isCurrent(), false);
});

test('a lost session or a changed key ends every issued read, and the next read is current again', () => {
  const reads = createLatestRead();
  const before = reads.begin();
  reads.invalidate();
  assert.equal(before.isCurrent(), false);
  const after = reads.begin();
  assert.equal(after.isCurrent(), true);
  assert.equal(before.isCurrent(), false);
});

test('A to B to A: a read of the first A is not current for the second A', () => {
  const reads = createLatestRead();
  const firstA = reads.begin();
  reads.invalidate(); // left A
  reads.begin(); // B
  reads.invalidate(); // left B
  const secondA = reads.begin();
  assert.equal(firstA.isCurrent(), false);
  assert.equal(secondA.isCurrent(), true);
});
