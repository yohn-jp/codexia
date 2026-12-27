import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertChangeOperation, type ChangeOperation, MAX_PROPOSAL_BYTES, normalizedOperation } from './index.js';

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

test('change operation payload limit counts the normalized UTF-8 JSON bytes of the whole operation', () => {
  // Japanese, supplementary-plane and JSON-escaped text have different byte and UTF-16 lengths.
  const writes = [
    { path: 'manuscript/scene.md', revision: null, content: 'あ𠮷"\\\n', textChanges: [{ fromUtf16: 0, toUtf16: 0, insert: 'y' }] },
    { path: 'manuscript/second.md', revision: null, content: '' },
  ];
  const used = Buffer.byteLength(JSON.stringify(normalizedOperation({ ...operation, writes })), 'utf8');
  const filled = (length: number) => ({
    ...operation,
    writes: writes.map(write => (write.content ? write : { ...write, content: 'a'.repeat(length) })),
  });
  assert.doesNotThrow(() => assertChangeOperation(filled(MAX_PROPOSAL_BYTES - used)));
  assert.throws(() => assertChangeOperation(filled(MAX_PROPOSAL_BYTES - used + 1)), { message: 'Operation payload exceeds limit' });
});

test('change operation caps file reads and writes independently', () => {
  const reads = Array.from({ length: 512 }, (_, i) => ({ path: `manuscript/read-${i}.md`, revision: null }));
  const writes = Array.from({ length: 256 }, (_, i) => ({ path: `manuscript/write-${i}.md`, revision: null, content: 'x' }));
  assert.doesNotThrow(() => assertChangeOperation({ ...operation, reads, writes }));
  const extra = { path: 'manuscript/extra.md', revision: null, content: 'x' };
  assert.throws(() => assertChangeOperation({ ...operation, reads: [...reads, extra] }), { message: 'Invalid change operation' });
  assert.throws(() => assertChangeOperation({ ...operation, writes: [...writes, extra] }), { message: 'Invalid change operation' });
});
