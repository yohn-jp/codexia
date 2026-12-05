import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertChangeOperation, type ChangeOperation } from './index.js';

const operation: ChangeOperation = {
  id: 'op-1',
  generation: 0,
  projectId: 'project-1',
  baseProjectVersion: 0,
  effect: 'manuscript',
  reads: [],
  writes: [{ path: 'manuscript/scene.md', revision: null, content: 'x' }],
  message: 'Save scene',
};

test('change operation payload limit includes content and UTF-16 insertions cumulatively', () => {
  const content = 'x'.repeat(8 * 1024 * 1024);
  const write = { path: 'manuscript/scene.md', revision: null, content };
  assert.doesNotThrow(() => assertChangeOperation({ ...operation, writes: [write] }));
  assert.throws(
    () =>
      assertChangeOperation({
        ...operation,
        writes: [{ ...write, textChanges: [{ fromUtf16: 0, toUtf16: 0, insert: 'y' }] }],
      }),
    { message: 'Operation payload exceeds limit' },
  );
  assert.throws(
    () =>
      assertChangeOperation({
        ...operation,
        writes: [write, { ...write, path: 'manuscript/second.md', content: 'y' }],
      }),
    { message: 'Operation payload exceeds limit' },
  );
});
