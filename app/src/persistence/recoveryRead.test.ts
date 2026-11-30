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

import { readyTargetForApply } from './recoveryRead';

const head1 = target(undefined, 'rev-1');

function ready(overrides: Partial<Parameters<typeof readyTargetForApply<typeof head1>>[0]> = {}) {
  const calls: string[] = [];
  const input = {
    target: head1,
    protect: async () => {
      calls.push('protect');
      return true;
    },
    confirm: () => {
      calls.push('confirm');
      return true;
    },
    readDraft: async () => {
      calls.push('readDraft');
      return undefined;
    },
    readTarget: async () => {
      calls.push('readTarget');
      return head1;
    },
    isCurrent: () => true,
    ...overrides,
  };
  return { calls, run: () => readyTargetForApply(input) };
}

test('the grant is confirmed after the last read and before anything else can happen', async () => {
  const { calls, run } = ready();
  assert.equal(await run(), head1);
  assert.deepEqual(calls, ['protect', 'readDraft', 'confirm']);
});

test('input typed or composition begun while the recovery state was reread voids the grant, and the source is protected again', async () => {
  let confirmations = 0;
  const { calls, run } = ready({
    confirm: () => {
      confirmations += 1;
      return confirmations > 1;
    },
  });
  assert.equal(await run(), head1);
  assert.deepEqual(
    calls,
    ['protect', 'readDraft', 'protect', 'readDraft'],
    'protected again, and the record checked again, before applying',
  );
  assert.equal(confirmations, 2);
});

test('a grant that never holds is refused after a bounded number of attempts instead of applying on an old grant', async () => {
  const { calls, run } = ready({ confirm: () => false });
  await assert.rejects(run(), /保存中に本文が更新されました/u);
  assert.equal(calls.filter(call => call === 'protect').length, 3);
});

test('a refused transition applies nothing', async () => {
  const { calls, run } = ready({ protect: async () => false });
  assert.equal(await run(), null);
  assert.deepEqual(calls, []);
});

test('a selection superseded while the source was protected applies nothing', async () => {
  let current = true;
  const { run } = ready({
    protect: async () => {
      current = false;
      return true;
    },
    isCurrent: () => current,
  });
  assert.equal(await run(), null);
});

test('a refresh of the open document has no grant: if the source changed meanwhile it is dropped, never retried over new input', async () => {
  const { calls, run } = ready({ protect: undefined, confirm: () => false });
  assert.equal(await run(), null);
  assert.deepEqual(calls, ['readDraft']);
});
