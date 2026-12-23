import assert from 'node:assert/strict';
import test from 'node:test';
import type { SnapshotId } from '@codexia/contracts';
import { actionClientFromContext } from './api-client.js';

const snapshot: SnapshotId = { projectId: 'project-one', projectVersion: 12 };

test('authorized Core action client preserves the SDK request cancellation signal', async () => {
  const signal = new AbortController().signal;
  const seen: AbortSignal[] = [];
  const client = actionClientFromContext({
    projectId: 'project-one',
    async listActions(receivedSignal) {
      assert.ok(receivedSignal);
      seen.push(receivedSignal);
      return [];
    },
    async invoke(_actionId, _input, receivedSignal) {
      assert.ok(receivedSignal);
      seen.push(receivedSignal);
      return { ok: true, snapshot, data: {} };
    },
  });

  await client.listActions(signal);
  await client.invoke('core.status', {}, signal);
  assert.deepEqual(seen, [signal, signal]);
});
