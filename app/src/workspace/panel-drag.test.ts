import assert from 'node:assert/strict';
import test from 'node:test';
import { nextKeyboardDropTarget } from './panel-drag';

test('keyboard placement chooses the nearest candidate in the requested direction', () => {
  const from = { left: 40, top: 30, width: 10, height: 10 };
  const near = { label: '右', previewRect: { ...from, left: 60 } };
  const far = { label: '端', previewRect: { ...from, left: 150 } };
  assert.equal(nextKeyboardDropTarget(from, [far, near], 'ArrowRight'), near);
  assert.equal(nextKeyboardDropTarget(from, [far, near], 'ArrowLeft'), undefined);
});

test('local assistance separates ambiguous proximity, angular preview and final selection', async () => {
  const { assistanceRadius, aimsAtSubmenu, directionCandidate, nearCandidate } = await import('../ui/input-assistance');
  const items = [
    { left: 0, top: 0, width: 10, height: 10 },
    { left: 20, top: 0, width: 10, height: 10 },
  ];
  assert.equal(nearCandidate({ x: 15, y: 5 }, items, item => item, 8).kind, 'ambiguous');
  assert.deepEqual(
    nearCandidate({ x: 12, y: 5 }, items, item => item, 8),
    { kind: 'candidate', value: items[0] },
  );
  assert.equal(assistanceRadius(2), 0);
  assert.equal(directionCandidate({ x: 0, y: 0 }, { x: 20, y: 20 }), undefined);
  assert.equal(directionCandidate({ x: 0, y: 0 }, { x: 20, y: 20 }, 'east'), 'east');
  assert.equal(directionCandidate({ x: 0, y: 0 }, { x: 0, y: 20 }), 'south');
  assert.equal(directionCandidate({ x: 0, y: 0 }, { x: 1, y: 1 }), undefined);
  assert.equal(aimsAtSubmenu({ x: 0, y: 0 }, { x: 5, y: 5 }, { left: 10, top: 0, width: 10, height: 20 }), true);
  assert.equal(aimsAtSubmenu({ x: 0, y: 0 }, { x: 5, y: 15 }, { left: 10, top: 0, width: 10, height: 20 }), false);
});
