import assert from 'node:assert/strict';
import test from 'node:test';
import { sameRecoverySnapshot, settleRecoveryTarget } from './recoveryRead';

type Record = { generation: number; baseRevisionId: string; markdown: string; pendingSave?: { idempotencyKey: string } };
const pendingRecord: Record = { generation: 1, baseRevisionId: 'rev-1', markdown: 'text', pendingSave: { idempotencyKey: 'op-A' } };

function target(draft: Record | undefined, head: string) {
  return { draft, head };
}

test('a recovery record that is unchanged since it was read is applied as read', async () => {
  const first = target(pendingRecord, 'rev-1');
  let headReads = 0;
  const settled = await settleRecoveryTarget({
    target: first,
    readDraft: async () => ({ ...pendingRecord }),
    readTarget: async () => {
      headReads += 1;
      return first;
    },
    isCurrent: () => true,
  });
  assert.equal(settled, first);
  assert.equal(headReads, 0, 'no second head read when nothing changed');
});

test('an operation confirmed and acknowledged while the selection waited is never brought back from the older record', async () => {
  // The source was being protected (a wait), during which op-A's receipt arrived: the Draft was acknowledged and
  // removed, and the head moved to rev-2.
  const stale = target(pendingRecord, 'rev-1');
  const journal: { draft: Record | undefined } = { draft: undefined };
  const fresh = target(undefined, 'rev-2');
  const settled = await settleRecoveryTarget({
    target: stale,
    readDraft: async () => journal.draft,
    readTarget: async () => fresh,
    isCurrent: () => true,
  });
  assert.equal(settled, fresh);
  assert.equal(settled?.draft?.pendingSave, undefined, 'no pending operation, no old base: the document opens clean on the new head');
  assert.equal(settled?.head, 'rev-2');
});

test('a receipt that also leaves newer input rebased in the journal is applied from the journal, not from the older snapshot', async () => {
  const stale = target(pendingRecord, 'rev-1');
  const rebased: Record = { generation: 2, baseRevisionId: 'rev-2', markdown: 'text and more' };
  const fresh = target(rebased, 'rev-2');
  const settled = await settleRecoveryTarget({
    target: stale,
    readDraft: async () => rebased,
    readTarget: async () => fresh,
    isCurrent: () => true,
  });
  assert.equal(settled?.draft?.markdown, 'text and more');
  assert.equal(settled?.draft?.baseRevisionId, 'rev-2');
});

test('a selection that is no longer current applies nothing', async () => {
  let current = true;
  const settled = await settleRecoveryTarget({
    target: target(pendingRecord, 'rev-1'),
    readDraft: async () => {
      current = false;
      return undefined;
    },
    readTarget: async () => target(undefined, 'rev-2'),
    isCurrent: () => current,
  });
  assert.equal(settled, null);
});

test('a record that keeps changing is refused instead of applying a snapshot that is out of date', async () => {
  let generation = 1;
  await assert.rejects(
    settleRecoveryTarget({
      target: target({ ...pendingRecord }, 'rev-1'),
      readDraft: async () => ({ ...pendingRecord, generation: ++generation }),
      readTarget: async () => target({ ...pendingRecord, generation }, 'rev-1'),
      isCurrent: () => true,
      maxRereads: 2,
    }),
    /回復記録が更新され続けている/u,
  );
});

test('snapshots compare the bound operation as well as the text', () => {
  assert.equal(sameRecoverySnapshot(undefined, undefined), true);
  assert.equal(sameRecoverySnapshot(pendingRecord, undefined), false);
  assert.equal(sameRecoverySnapshot(pendingRecord, { ...pendingRecord, pendingSave: undefined }), false);
  assert.equal(sameRecoverySnapshot(pendingRecord, { ...pendingRecord }), true);
});
