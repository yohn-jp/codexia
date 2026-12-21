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
