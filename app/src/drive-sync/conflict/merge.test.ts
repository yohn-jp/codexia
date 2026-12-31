import assert from 'node:assert/strict';
import test from 'node:test';
import { type Change, compose, threeWaySegments } from './merge';

const changes = (segments: ReturnType<typeof threeWaySegments>) => segments.filter((s): s is Change => s.type === 'change');

test('non-overlapping edits merge without a choice and keep the trailing newline', () => {
  const segments = threeWaySegments('一\n二\n三\n四\n', '壱\n二\n三\n四\n', '一\n二\n三\n肆\n');
  assert.deepEqual(
    changes(segments).map(change => change.kind),
    ['current', 'external'],
  );
  assert.deepEqual(compose(segments, {}), { markdown: '壱\n二\n三\n肆\n', unresolved: 0 });
});

test('a one-sided deletion stays visible and can be reverted', () => {
  const segments = threeWaySegments('一\n二\n三', '一\n二\n三', '一\n三');
  const [deletion] = changes(segments);
  assert.ok(deletion);
  assert.equal(deletion.kind, 'external');
  assert.deepEqual(deletion.base, ['二']);
  assert.equal(compose(segments, {}).markdown, '一\n三');
  assert.equal(compose(segments, { [deletion.key]: { side: 'current' } }).markdown, '一\n二\n三');
});

test('a conflict stays unresolved until a side or a manual text is chosen', () => {
  const segments = threeWaySegments('一\n二\n三', '一\n弐\n三', '一\nニ\n三');
  const [conflict] = changes(segments);
  assert.ok(conflict);
  assert.equal(conflict.kind, 'conflict');
  assert.equal(compose(segments, {}).unresolved, 1);
  assert.deepEqual(compose(segments, { [conflict.key]: { side: 'both' } }), { markdown: '一\n弐\nニ\n三', unresolved: 0 });
  assert.equal(compose(segments, { [conflict.key]: { side: 'manual', text: '' } }).markdown, '一\n三');
});

test('without a common ancestor every difference needs a choice', () => {
  const segments = threeWaySegments(undefined, '一\n二', '一\n弐');
  assert.deepEqual(
    changes(segments).map(change => change.kind),
    ['conflict'],
  );
  assert.equal(compose(segments, {}).unresolved, 1);
});

test('identical edits on both sides are not a conflict, and equal repeated differences get distinct keys', () => {
  assert.equal(changes(threeWaySegments('一', '壱', '壱'))[0]?.kind, 'both');
  const keys = changes(threeWaySegments('a\nx\na', 'b\nx\nb', 'a\nx\na')).map(change => change.key);
  assert.equal(new Set(keys).size, 2);
});
