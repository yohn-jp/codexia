import assert from 'node:assert/strict';
import test from 'node:test';
import { createActor, SimulatedClock } from 'xstate';
import {
  createPersistenceSaveMachine,
  type PersistenceNavigationProtectionResult,
  type PersistenceSaveIdentity,
  type PersistenceSaveMachineServices,
  type PersistenceSaveOperation,
  type PersistenceSaveServiceResult,
  selectPersistenceNavigationResult,
  selectPersistenceSaveProjection,
} from './persistence-save-machine.js';

/**
 * These tests state the contract (XSTATE-STATE-MACHINE-CONTRACT, XST-007/008) as
 * observable behaviour: which service calls happen, what the projection shows and
 * which requests the machine refuses. They do not assert the machine's internal
 * state layout.
 */

const docA: PersistenceSaveIdentity = { projectId: 'project-1', documentId: 'document-a' };
const docB: PersistenceSaveIdentity = { projectId: 'project-1', documentId: 'document-b' };
const AUTOSAVE_MS = 900;

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface SaveCall {
  operation: PersistenceSaveOperation;
  signal: AbortSignal;
  result: Deferred<PersistenceSaveServiceResult>;
}
interface ProtectCall {
  generation: number;
  dirty: boolean;
  explicitSaveRequired: boolean;
  identity: PersistenceSaveIdentity;
  signal: AbortSignal;
  result: Deferred<'protected' | 'other-tab'>;
}
interface NavigationCall {
  requestId: string;
  identity: PersistenceSaveIdentity | null;
  generation: number;
  signal: AbortSignal;
  result: Deferred<PersistenceNavigationProtectionResult>;
}

/** Services whose every call is held until the test settles it, so ordering is decided by the test. */
function harness() {
  const saves: SaveCall[] = [];
  const protects: ProtectCall[] = [];
  const navigations: NavigationCall[] = [];
  let sequence = 0;
  const services: PersistenceSaveMachineServices = {
    createOperationId: () => `op-${++sequence}`,
    protectDraft(input, signal) {
      const call: ProtectCall = { ...input, signal, result: deferred() };
      protects.push(call);
      return call.result.promise;
    },
    saveOperation(operation, signal) {
      const call: SaveCall = { operation, signal, result: deferred() };
      saves.push(call);
      return call.result.promise;
    },
    protectNavigation(input, signal) {
      const call: NavigationCall = { ...input, signal, result: deferred() };
      navigations.push(call);
      return call.result.promise;
    },
  };
  const clock = new SimulatedClock();
  const actor = createActor(createPersistenceSaveMachine(services, { autosaveDelayMs: AUTOSAVE_MS }), { clock });
  actor.start();
  const projection = () => selectPersistenceSaveProjection(actor.getSnapshot());
  const flush = async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  };
  const open = (identity = docA, generation = 0) => actor.send({ type: 'RECOVERY.READY', identity, recovery: 'clean', generation });
  /** An edit that the journal has fully protected. */
  const editProtected = async (identity: PersistenceSaveIdentity, generation: number) => {
    actor.send({ type: 'DRAFT.CHANGED', identity, generation, dirty: true });
    const call = protects.at(-1);
    assert.ok(call && call.generation === generation, 'the edit must start journal protection for its own generation');
    call.result.resolve('protected');
    await flush();
  };
  return { actor, clock, saves, protects, navigations, projection, flush, open, editProtected };
}

test('a manual save is refused until the journal protects the current generation, and is not "saved" before its receipt', async () => {
  const { actor, saves, protects, projection, flush, open } = harness();
  open();
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
  assert.equal(protects.length, 1);
  assert.equal(projection().canSaveManually, false);
  actor.send({ type: 'SAVE.MANUAL', identity: docA });
  assert.equal(saves.length, 0, 'no PATCH before the draft is protected');

  protects[0]?.result.resolve('protected');
  await flush();
  assert.equal(projection().canSaveManually, true);
  actor.send({ type: 'SAVE.MANUAL', identity: docA });
  assert.equal(saves.length, 1);
  assert.equal(saves[0]?.operation.generation, 1);
  assert.equal(projection().save, 'saving');
  assert.notEqual(projection().save, 'saved', 'sending is not a confirmation');

  saves[0]?.result.resolve({
    kind: 'confirmed',
    session: 'open',
    rebase: { generation: 1, dirty: false, protection: 'protected' },
  });
  await flush();
  assert.equal(projection().save, 'saved');
  assert.equal(projection().dirty, false);
  actor.stop();
});

test('automatic save waits for typing to pause and restarts the wait on every edit', async () => {
  const { actor, clock, saves, protects, editProtected, flush, open } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS - 1);
  assert.equal(saves.length, 0, 'the wait has not elapsed');

  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 2, dirty: true });
  protects.at(-1)?.result.resolve('protected');
  await flush();
  clock.increment(AUTOSAVE_MS - 1);
  assert.equal(saves.length, 0, 'a newer edit restarts the wait');
  clock.increment(1);
  await flush();
  assert.equal(saves.length, 1);
  assert.equal(saves[0]?.operation.generation, 2, 'only the latest generation is sent');
  actor.stop();
});

test('automatic save does not run for unprotected, conflicted, blocked or explicit-save documents; a manual save still can run for the explicit one', async () => {
  const { actor, clock, saves, protects, projection, editProtected, flush, open } = harness();
  open();
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
  clock.increment(AUTOSAVE_MS * 3);
  assert.equal(saves.length, 0, 'unprotected');
  protects[0]?.result.resolve('protected');
  await flush();

  actor.send({ type: 'SESSION.BLOCKED' });
  clock.increment(AUTOSAVE_MS * 3);
  assert.equal(saves.length, 0, 'authentication lost');
  assert.equal(projection().canSaveManually, false);
  actor.send({ type: 'SESSION.RESUMED' });
  clock.increment(AUTOSAVE_MS);
  await flush();
  assert.equal(saves.length, 1, 'resumes once authentication returns');
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 1, dirty: false, protection: 'protected' } });
  await flush();

  // A draft kept after a conflict decision needs an explicit save.
  actor.send({
    type: 'SESSION.REPLACED',
    identity: docA,
    generation: 2,
    dirty: true,
    protection: 'pending',
    explicitSaveRequired: true,
  });
  protects.at(-1)?.result.resolve('protected');
  await flush();
  clock.increment(AUTOSAVE_MS * 5);
  assert.equal(saves.length, 1, 'no automatic write of an explicit-save draft');
  assert.equal(projection().explicitSaveRequired, true);
  actor.send({ type: 'SAVE.MANUAL', identity: docA });
  assert.equal(saves.length, 2, 'manual save is a different event and is accepted');
  actor.stop();
  void editProtected;
});

test('after a confirmed save with newer text the next save waits for the pause instead of firing at once', async () => {
  const { actor, clock, saves, protects, editProtected, flush, open } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  assert.equal(saves.length, 1);
  // Typing continued while the save was in flight: the session rebased to generation 3 with unsent text.
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 2, dirty: true });
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 3, dirty: true });
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 3, dirty: true, protection: 'pending' } });
  await flush();
  const protectsBefore = protects.length;
  protects.at(-1)?.result.resolve('protected');
  await flush();
  assert.ok(protects.length >= protectsBefore);
  assert.equal(saves.length, 1, 'no immediate re-save');
  clock.increment(AUTOSAVE_MS - 1);
  assert.equal(saves.length, 1);
  clock.increment(1);
  await flush();
  assert.equal(saves.length, 2);
  assert.equal(saves[1]?.operation.generation, 3);
  actor.stop();
});

test('409 and 412 become one conflict; automatic save stops; an explicit save is refused until the comparison is resolved', async () => {
  for (const status of [409, 412]) {
    const { actor, clock, saves, projection, editProtected, flush, open } = harness();
    open();
    await editProtected(docA, 1);
    clock.increment(AUTOSAVE_MS);
    await flush();
    saves[0]?.result.reject(Object.assign(new Error('conflict'), { status }));
    await flush();
    assert.equal(projection().conflictRevisionId, null, 'a conflict whose head is not yet known');
    assert.equal(projection().save, 'failed');
    clock.increment(AUTOSAVE_MS * 4);
    assert.equal(saves.length, 1, 'no automatic retry into a known conflict');

    actor.send({ type: 'SAVE.CONFLICT.OBSERVED', identity: docA, revisionId: 'revision-9' });
    assert.equal(projection().conflictRevisionId, 'revision-9');
    assert.equal(projection().canSaveManually, false, 'a confirmed conflict needs a comparison first');
    actor.send({ type: 'SAVE.MANUAL', identity: docA });
    assert.equal(saves.length, 1);

    actor.send({ type: 'SAVE.CONFLICT.RESOLVED', identity: docA });
    assert.equal(projection().conflictRevisionId, undefined);
    actor.stop();
  }
});

test('every route to a conflict converges on the same single fact', async () => {
  const fromService = harness();
  fromService.open();
  await fromService.editProtected(docA, 1);
  fromService.clock.increment(AUTOSAVE_MS);
  await fromService.flush();
  fromService.saves[0]?.result.resolve({ kind: 'conflict', session: 'open', revisionId: 'revision-7' });
  await fromService.flush();

  const fromObservation = harness();
  fromObservation.open();
  fromObservation.actor.send({ type: 'SAVE.CONFLICT.OBSERVED', identity: docA, revisionId: 'revision-7' });

  const fromRecovery = harness();
  fromRecovery.actor.send({
    type: 'RECOVERY.READY',
    identity: docA,
    recovery: 'draft',
    generation: 1,
    draftProtected: true,
    conflictRevisionId: 'revision-7',
  });

  for (const route of [fromService, fromObservation, fromRecovery]) {
    assert.equal(route.projection().conflictRevisionId, 'revision-7');
    assert.equal(route.projection().canSaveManually, false);
    route.actor.stop();
  }
});

test('a lost response is re-checked under the same operation ID and never loops on its own', async () => {
  const { actor, clock, saves, protects, projection, editProtected, flush, open } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  const first = saves[0]?.operation;
  saves[0]?.result.reject(new TypeError('network'));
  await flush();
  assert.equal(projection().save, 'failed');
  clock.increment(AUTOSAVE_MS * 10);
  assert.equal(saves.length, 1, 'no retry storm while nothing changed');

  actor.send({ type: 'SAVE.RETRY', identity: docA });
  assert.equal(saves.length, 2);
  assert.equal(saves[1]?.operation.operationId, first?.operationId);
  assert.equal(saves[1]?.operation.reconcileReplay, true);
  saves[1]?.result.reject(new TypeError('network'));
  await flush();

  // A later edit re-arms the same operation, still not a new one.
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 2, dirty: true });
  protects.at(-1)?.result.resolve('protected');
  await flush();
  clock.increment(AUTOSAVE_MS);
  await flush();
  assert.equal(saves.length, 3);
  assert.equal(saves[2]?.operation.operationId, first?.operationId);
  saves[2]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 2, dirty: true, protection: 'pending' } });
  await flush();
  assert.equal(projection().error, null);
  actor.stop();
});

test('a save started on one document keeps its identity across a switch and its old receipt never marks the new document saved', async () => {
  const { actor, clock, saves, protects, projection, editProtected, flush, open } = harness();
  open(docA);
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  assert.equal(saves.length, 1);
  const operationOfA = saves[0]?.operation;
  assert.deepEqual(operationOfA?.identity, docA);

  // The author opens B with an unsent edit; B's text is protected while A's response is outstanding.
  actor.send({ type: 'RECOVERY.READY', identity: docB, recovery: 'draft', generation: 4, draftProtected: false });
  assert.equal(saves[0]?.signal.aborted, false, 'a document switch does not abort the started operation');
  protects.at(-1)?.result.resolve('protected');
  await flush();
  assert.equal(projection().dirty, true);

  // A's receipt arrives, rebasing A. It must not touch B.
  saves[0]?.result.resolve({
    kind: 'confirmed',
    session: 'open',
    rebase: { generation: 9, dirty: false, protection: 'protected' },
  });
  await flush();
  assert.deepEqual(projection().identity, docB);
  assert.equal(projection().dirty, true, "B's unsent text is still unsent");
  assert.equal(projection().save, 'idle', "A's completion is not B's save success");
  assert.equal(projection().conflictRevisionId, undefined);

  // B then saves under its own operation.
  clock.increment(AUTOSAVE_MS);
  await flush();
  assert.equal(saves.length, 2);
  assert.deepEqual(saves[1]?.operation.identity, docB);
  assert.equal(saves[1]?.operation.generation, 4);
  assert.notEqual(saves[1]?.operation.operationId, operationOfA?.operationId);
  actor.stop();
});

test('a late conflict or failure of the previous document does not appear on the current one', async () => {
  const { actor, clock, saves, projection, editProtected, flush, open } = harness();
  open(docA);
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  actor.send({ type: 'RECOVERY.READY', identity: docB, recovery: 'clean', generation: 0 });
  saves[0]?.result.resolve({ kind: 'conflict', session: 'open', revisionId: 'revision-a9' });
  await flush();
  assert.equal(projection().conflictRevisionId, undefined);
  assert.equal(projection().error, null);

  // Late observations addressed to A are ignored too.
  actor.send({ type: 'SAVE.CONFLICT.OBSERVED', identity: docA, revisionId: 'revision-a9' });
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 7, dirty: true });
  assert.equal(projection().conflictRevisionId, undefined);
  assert.equal(projection().dirty, false);
  actor.stop();
});

test('an operation recovered for the newly opened document replays under its original ID after the in-flight one settles', async () => {
  const { actor, saves, flush, open, editProtected, clock, projection } = harness();
  open(docA);
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  actor.send({
    type: 'RECOVERY.READY',
    identity: docB,
    recovery: 'pending-save',
    generation: 3,
    draftProtected: true,
    operationId: 'journal-op-b',
    operationGeneration: 2,
  });
  assert.equal(saves.length, 1, 'B waits for the operation already in flight');
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 1, dirty: false, protection: 'protected' } });
  await flush();
  assert.equal(saves.length, 2);
  assert.equal(saves[1]?.operation.operationId, 'journal-op-b');
  assert.equal(saves[1]?.operation.generation, 2);
  assert.equal(saves[1]?.operation.reconcileReplay, true);
  assert.deepEqual(saves[1]?.operation.identity, docB);
  assert.equal(projection().save, 'saving');
  actor.stop();
});

test('a confirmed receipt whose head moved past newer local text becomes a conflict, not a success', async () => {
  const { actor, clock, saves, projection, editProtected, flush, open } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  saves[0]?.result.resolve({
    kind: 'confirmed',
    session: 'open',
    conflictRevisionId: 'revision-3',
    rebase: { generation: 2, dirty: true, protection: 'protected' },
  });
  await flush();
  assert.equal(projection().conflictRevisionId, 'revision-3');
  assert.equal(projection().save, 'failed');
  clock.increment(AUTOSAVE_MS * 3);
  assert.equal(saves.length, 1);
  actor.stop();
});

test('a journal write failure blocks every server write until protection succeeds, and quota is told apart', async () => {
  for (const [failure, kind] of [
    [new DOMException('quota', 'QuotaExceededError'), 'journal-quota-exceeded'],
    [Object.assign(new Error('journal'), { cause: new DOMException('quota', 'QuotaExceededError') }), 'journal-quota-exceeded'],
    [new Error('storage unavailable'), 'journal-write-failed'],
  ] as const) {
    const { actor, clock, saves, protects, projection, flush, open } = harness();
    open();
    actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
    protects[0]?.result.reject(failure);
    await flush();
    assert.equal(projection().protection, 'failed');
    assert.equal(projection().error, kind);
    clock.increment(AUTOSAVE_MS * 3);
    actor.send({ type: 'SAVE.MANUAL', identity: docA });
    assert.equal(saves.length, 0);

    actor.send({ type: 'PROTECTION.RETRY', identity: docA });
    assert.equal(protects.length, 2);
    protects[1]?.result.resolve('protected');
    await flush();
    assert.equal(projection().protection, 'protected');
    assert.equal(projection().error, null);
    clock.increment(AUTOSAVE_MS);
    await flush();
    assert.equal(saves.length, 1);
    actor.stop();
  }
});

test('a newer recovery record in another tab is never overwritten and stops saving', async () => {
  const { actor, clock, saves, protects, projection, flush, open } = harness();
  open();
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
  protects[0]?.result.resolve('other-tab');
  await flush();
  assert.equal(projection().protection, 'other-tab');
  assert.equal(projection().error, 'other-tab');
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 2, dirty: true });
  clock.increment(AUTOSAVE_MS * 3);
  actor.send({ type: 'SAVE.MANUAL', identity: docA });
  assert.equal(saves.length, 0);
  assert.equal(protects.length, 1, 'the other tab record is not rewritten by further edits');
  actor.stop();
});

test('a stale journal protection result cannot protect a newer generation', async () => {
  const { actor, saves, protects, projection, flush, open } = harness();
  open();
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 2, dirty: true });
  assert.equal(protects.length, 2);
  assert.equal(protects[0]?.signal.aborted, true, 'the older protection is cancelled');
  protects[0]?.result.resolve('protected');
  await flush();
  assert.equal(projection().protection, 'pending');
  actor.send({ type: 'SAVE.MANUAL', identity: docA });
  assert.equal(saves.length, 0);
  protects[1]?.result.resolve('protected');
  await flush();
  actor.send({ type: 'SAVE.MANUAL', identity: docA });
  assert.equal(saves.length, 1);
  assert.equal(saves[0]?.operation.generation, 2);
  actor.stop();
});

test('events delivered twice neither duplicate a save operation nor a protection', async () => {
  const { actor, saves, protects, flush, open } = harness();
  open();
  const edit = { type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true } as const;
  actor.send(edit);
  actor.send(edit);
  assert.equal(protects.filter(call => !call.signal.aborted).length, 1, 'one live protection');
  protects.at(-1)?.result.resolve('protected');
  await flush();
  const save = { type: 'SAVE.MANUAL', identity: docA } as const;
  actor.send(save);
  actor.send(save);
  assert.equal(saves.length, 1);
  assert.equal(new Set(saves.map(call => call.operation.operationId)).size, 1);
  actor.stop();
});

test('losing authentication stops new writes but keeps the started operation and the journal data', async () => {
  const { actor, clock, saves, projection, editProtected, flush, open } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  actor.send({ type: 'SESSION.BLOCKED' });
  assert.equal(saves[0]?.signal.aborted, false, 'the started operation is not abandoned');
  saves[0]?.result.reject(new TypeError('401'));
  await flush();
  actor.send({ type: 'SAVE.RETRY', identity: docA });
  assert.equal(saves.length, 1, 'no retry while blocked');
  actor.send({ type: 'SESSION.RESUMED' });
  actor.send({ type: 'SAVE.RETRY', identity: docA });
  assert.equal(saves.length, 2);
  assert.equal(saves[1]?.operation.operationId, saves[0]?.operation.operationId);
  void projection;
  actor.stop();
});

test('stopping the actor aborts requests but does not claim to undo them', async () => {
  const { actor, clock, saves, editProtected, flush, open } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  actor.stop();
  assert.equal(saves[0]?.signal.aborted, true);
});

test('navigation is allowed only when protection of the requested generation completes unchanged', async () => {
  const { actor, navigations, projection, flush, open } = harness();
  open();
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 2, dirty: true });
  actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1 });
  assert.equal(navigations.length, 1);
  assert.deepEqual(navigations[0]?.identity, docA);
  assert.equal(navigations[0]?.generation, 2);
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'n1'), { state: 'pending' });
  navigations[0]?.result.resolve({ result: 'protected', journalWritten: true });
  await flush();
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'n1'), { state: 'allowed' });
  assert.equal(projection().protection, 'protected', 'the grant also leaves the draft protected');
  actor.stop();
});

test('an edit made while navigation protection runs voids that grant, even if protection then succeeds', async () => {
  const { actor, navigations, flush, open } = harness();
  open();
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
  actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1 });
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 2, dirty: true });
  navigations[0]?.result.resolve({ result: 'protected', journalWritten: true });
  await flush();
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'n1'), { state: 'blocked', reason: 'edited-during-protection' });
  actor.stop();
});

test('a grant that was issued is withdrawn by a later edit', async () => {
  const { actor, navigations, flush, open } = harness();
  open();
  actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1 });
  navigations[0]?.result.resolve({ result: 'protected', journalWritten: true });
  await flush();
  assert.equal(selectPersistenceNavigationResult(actor.getSnapshot(), 'n1').state, 'allowed');
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
  assert.notEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'n1').state, 'allowed');
  actor.stop();
});

test('consecutive selection requests: only the newest can be granted and older results cannot override it', async () => {
  const { actor, navigations, flush, open } = harness();
  open();
  actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'to-b', intent: 1 });
  actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'to-c', intent: 2 });
  assert.equal(navigations[0]?.signal.aborted, true, 'the older protection is cancelled');
  navigations[0]?.result.resolve({ result: 'protected', journalWritten: true });
  navigations[1]?.result.resolve({ result: 'protected', journalWritten: true });
  await flush();
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'to-b'), { state: 'blocked', reason: 'superseded' });
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'to-c'), { state: 'allowed' });

  // A request for an older intent arriving afterwards is never granted.
  actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'late-b', intent: 1 });
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'late-b'), { state: 'blocked', reason: 'superseded' });
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'to-c'), { state: 'allowed' });
  actor.stop();
});

test('navigation protection failures keep the document and say why', async () => {
  for (const result of ['journal-failed', 'journal-quota-exceeded', 'other-tab', 'scratch-failed'] as const) {
    const { actor, navigations, projection, flush, open } = harness();
    open();
    actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
    actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1 });
    navigations[0]?.result.resolve({ result });
    await flush();
    assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'n1'), { state: 'blocked', reason: result });
    assert.equal(projection().dirty, true);
    assert.equal(projection().canSaveManually, false);
    actor.stop();
  }
});

test('a navigation service that throws blocks instead of granting', async () => {
  const { actor, navigations, flush, open } = harness();
  open();
  actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1 });
  navigations[0]?.result.reject(new Error('boom'));
  await flush();
  assert.equal(selectPersistenceNavigationResult(actor.getSnapshot(), 'n1').state, 'blocked');
  actor.stop();
});

test('an exclusive document operation is accepted only for a settled document and blocks saving while it runs', async () => {
  const unsent = harness();
  unsent.open();
  unsent.actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
  unsent.actor.send({ type: 'EXCLUSIVE.REQUESTED', kind: 'restore', identity: docA });
  assert.equal(unsent.projection().exclusive, null, 'refused: unsent or unprotected text');
  unsent.actor.stop();

  const settled = harness();
  settled.open();
  settled.actor.send({ type: 'EXCLUSIVE.REQUESTED', kind: 'restore', identity: docA });
  assert.equal(settled.projection().exclusive, 'restore');
  settled.actor.send({ type: 'SAVE.MANUAL', identity: docA });
  assert.equal(settled.saves.length, 0);
  settled.actor.send({ type: 'EXCLUSIVE.REQUESTED', kind: 'legacy-import', identity: docA });
  assert.equal(settled.projection().exclusive, 'restore', 'a second exclusive operation is refused');
  settled.actor.send({ type: 'EXCLUSIVE.RELEASED', kind: 'restore' });
  assert.equal(settled.projection().exclusive, null);

  // Refused while a save is in flight.
  const busy = harness();
  busy.open();
  await busy.editProtected(docA, 1);
  busy.clock.increment(AUTOSAVE_MS);
  await busy.flush();
  busy.actor.send({ type: 'EXCLUSIVE.REQUESTED', kind: 'restore', identity: docA });
  assert.equal(busy.projection().exclusive, null);
  busy.actor.stop();
  settled.actor.stop();
});

test('after the user resolves a conflict by keeping the draft, the replaced session is protected before any manual save', async () => {
  const { actor, saves, protects, projection, flush, open } = harness();
  actor.send({
    type: 'RECOVERY.READY',
    identity: docA,
    recovery: 'draft',
    generation: 2,
    draftProtected: true,
    conflictRevisionId: 'revision-5',
  });
  assert.equal(projection().conflictRevisionId, 'revision-5');
  actor.send({ type: 'SAVE.CONFLICT.RESOLVED', identity: docA });
  actor.send({ type: 'SESSION.REPLACED', identity: docA, generation: 3, dirty: true, protection: 'pending', explicitSaveRequired: true });
  actor.send({ type: 'SAVE.MANUAL', identity: docA });
  assert.equal(saves.length, 0, 'the rebased draft is not protected yet');
  protects.at(-1)?.result.resolve('protected');
  await flush();
  actor.send({ type: 'SAVE.MANUAL', identity: docA });
  assert.equal(saves.length, 1);
  assert.equal(saves[0]?.operation.generation, 3);
  void open;
  actor.stop();
});

test('the observable status never reaches saved while text is unsent or a conflict stands', async () => {
  const { actor, projection, open, flush, protects } = harness();
  open();
  assert.equal(projection().save, 'saved', 'a freshly opened clean document has nothing unsent');
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
  assert.equal(projection().save, 'idle');
  protects[0]?.result.resolve('protected');
  await flush();
  actor.send({ type: 'SAVE.CONFLICT.OBSERVED', identity: docA, revisionId: 'revision-2' });
  assert.equal(projection().save, 'failed');
  actor.stop();
});

test('a remote head that moved under unsent text is a conflict, but is left alone while our own operation is outstanding', async () => {
  const dirty = harness();
  dirty.open();
  await dirty.editProtected(docA, 1);
  dirty.actor.send({ type: 'REMOTE.HEAD.OBSERVED', identity: docA, revisionId: 'revision-9' });
  assert.equal(dirty.projection().conflictRevisionId, 'revision-9');
  assert.equal(dirty.projection().settled, false);
  dirty.actor.stop();

  const clean = harness();
  clean.open();
  clean.actor.send({ type: 'REMOTE.HEAD.OBSERVED', identity: docA, revisionId: 'revision-9' });
  assert.equal(clean.projection().conflictRevisionId, undefined, 'a clean document is reloaded, not conflicted');
  assert.equal(clean.projection().settled, true);
  clean.actor.stop();

  const inFlight = harness();
  inFlight.open();
  await inFlight.editProtected(docA, 1);
  inFlight.clock.increment(AUTOSAVE_MS);
  await inFlight.flush();
  inFlight.actor.send({ type: 'REMOTE.HEAD.OBSERVED', identity: docA, revisionId: 'revision-2' });
  assert.equal(inFlight.projection().conflictRevisionId, undefined, 'the head may be our own save; the receipt reconciles it');
  inFlight.actor.stop();
});

test('navigation is refused while the editor is not ready for a safe read', () => {
  for (const [editor, reason] of [
    ['composing', 'ime-composing'],
    ['unavailable', 'editor-unavailable'],
  ] as const) {
    const { actor, navigations, open } = harness();
    open();
    actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
    actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1, editor });
    assert.equal(navigations.length, 0);
    assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'n1'), { state: 'blocked', reason });
    actor.stop();
  }
});

test('a confirmed operation that could not rebase its session never makes the machine re-send the same text on its own', async () => {
  const { actor, clock, saves, projection, editProtected, flush, open } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open' });
  await flush();
  clock.increment(AUTOSAVE_MS * 10);
  await flush();
  assert.equal(saves.length, 1, 'the text of generation 1 was already answered for');
  // A genuinely newer edit is saved again.
  await editProtected(docA, 2);
  clock.increment(AUTOSAVE_MS);
  await flush();
  assert.equal(saves.length, 2);
  assert.equal(saves[1]?.operation.generation, 2);
  assert.equal(projection().save, 'saving');
  actor.stop();
});

test('a recovered operation is replayed only after its draft is protected and when no conflict stands', async () => {
  const unprotected = harness();
  unprotected.actor.send({
    type: 'RECOVERY.READY',
    identity: docA,
    recovery: 'pending-save',
    generation: 5,
    draftProtected: false,
    operationId: 'op-r',
  });
  assert.equal(unprotected.saves.length, 0, 'not sent before the journal protects it');
  unprotected.protects.at(-1)?.result.resolve('protected');
  await unprotected.flush();
  assert.equal(unprotected.saves.length, 1);
  unprotected.actor.stop();

  const conflicted = harness();
  conflicted.actor.send({
    type: 'RECOVERY.READY',
    identity: docA,
    recovery: 'pending-save',
    generation: 1,
    draftProtected: true,
    operationId: 'op-r',
    conflictRevisionId: 'rev-9',
  });
  await conflicted.flush();
  assert.equal(conflicted.saves.length, 0);
  assert.equal(conflicted.projection().conflictRevisionId, 'rev-9');
  conflicted.actor.stop();
});

test('a repeated recovery report does not re-send an operation the document already settled', async () => {
  const { actor, clock, saves, flush } = harness();
  const ready = {
    type: 'RECOVERY.READY',
    identity: docA,
    recovery: 'pending-save',
    generation: 1,
    draftProtected: true,
    operationId: 'op-r',
  } as const;
  actor.send(ready);
  actor.send(ready);
  await flush();
  assert.equal(saves.length, 1);
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 1, dirty: false, protection: 'protected' } });
  await flush();
  actor.send(ready);
  clock.increment(AUTOSAVE_MS * 5);
  await flush();
  assert.equal(saves.length, 1);
  actor.stop();
});

test('a navigation request delivered twice protects once', () => {
  const { actor, navigations, open } = harness();
  open();
  const request = { type: 'NAVIGATION.REQUESTED', requestId: 'r1', intent: 1 } as const;
  actor.send(request);
  actor.send(request);
  assert.equal(navigations.length, 1);
  actor.stop();
});

test('resolving a conflict while a save is in flight keeps the operation and its receipt', async () => {
  const { actor, clock, saves, projection, editProtected, flush, open } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  actor.send({ type: 'SAVE.CONFLICT.OBSERVED', identity: docA, revisionId: 'rev-2' });
  actor.send({ type: 'SAVE.CONFLICT.RESOLVED', identity: docA });
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 1, dirty: false, protection: 'protected' } });
  await flush();
  clock.increment(AUTOSAVE_MS * 5);
  await flush();
  assert.equal(saves.length, 1);
  assert.equal(projection().dirty, false);
  actor.stop();
});

test('a rebase from a confirmed receipt keeps an explicit-save decision made while it was in flight', async () => {
  const { actor, clock, saves, protects, projection, editProtected, flush, open } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  actor.send({ type: 'SESSION.REPLACED', identity: docA, generation: 2, dirty: true, protection: 'pending', explicitSaveRequired: true });
  protects.at(-1)?.result.resolve('protected');
  await flush();
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 2, dirty: true, protection: 'protected' } });
  await flush();
  clock.increment(AUTOSAVE_MS * 5);
  await flush();
  assert.equal(saves.length, 1, 'still needs the author to save explicitly');
  assert.equal(projection().explicitSaveRequired, true);
  actor.stop();
});

test('an operation in flight is not registered a second time when its document is reopened and reports it again', async () => {
  const { actor, clock, saves, flush, open, editProtected } = harness();
  open(docA);
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  const operationId = saves[0]?.operation.operationId as string;
  actor.send({ type: 'RECOVERY.READY', identity: docB, recovery: 'clean', generation: 0 });
  actor.send({
    type: 'RECOVERY.READY',
    identity: docA,
    recovery: 'pending-save',
    generation: 1,
    draftProtected: true,
    operationId,
    operationGeneration: 1,
  });
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 1, dirty: false, protection: 'protected' } });
  await flush();
  clock.increment(AUTOSAVE_MS * 5);
  await flush();
  assert.equal(saves.length, 1);
  actor.stop();
});

test('an outcome for a session that is no longer the open one changes nothing for the open document, even for the same document', async () => {
  const { actor, clock, saves, projection, flush, open, editProtected } = harness();
  open(docA);
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  actor.send({ type: 'SAVE.CONFLICT.OBSERVED', identity: docA, revisionId: 'rev-1' });
  actor.send({ type: 'SAVE.CONFLICT.RESOLVED', identity: docA });
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 2, dirty: true });
  saves[0]?.result.resolve({ kind: 'conflict', session: 'elsewhere', revisionId: 'rev-old' });
  await flush();
  assert.equal(projection().conflictRevisionId, undefined, 'an old answer does not become the open session conflict');
  assert.equal(projection().dirty, true);
  actor.stop();
});

test('a navigation grant leaves a standing save error and a journal failure untouched when it wrote nothing', async () => {
  const { actor, clock, saves, navigations, projection, flush, open, editProtected } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  saves[0]?.result.reject(new TypeError('network'));
  await flush();
  assert.equal(projection().error, 'save-failed');
  actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1 });
  navigations[0]?.result.resolve({ result: 'protected', journalWritten: false });
  await flush();
  assert.equal(selectPersistenceNavigationResult(actor.getSnapshot(), 'n1').state, 'allowed');
  assert.equal(projection().error, 'save-failed');
  actor.stop();
});

test('acting on a grant observes the editor again: input, composition or a newer request void it', async () => {
  const { actor, navigations, flush, open } = harness();
  open();
  const grant = async (requestId: string, intent: number) => {
    actor.send({ type: 'NAVIGATION.REQUESTED', requestId, intent });
    navigations.at(-1)?.result.resolve({ result: 'protected', journalWritten: false });
    await flush();
  };
  const state = (requestId: string) => selectPersistenceNavigationResult(actor.getSnapshot(), requestId).state;

  await grant('g1', 1);
  actor.send({ type: 'NAVIGATION.CONSUME', requestId: 'g1', editor: 'ready' });
  assert.equal(state('g1'), 'consumed', 'a ready grant is consumed once');
  actor.send({ type: 'NAVIGATION.CONSUME', requestId: 'g1', editor: 'ready' });
  assert.equal(state('g1'), 'consumed', 'replaying the consumed grant cannot return to allowed');

  await grant('g1-composing', 2);
  actor.send({ type: 'NAVIGATION.CONSUME', requestId: 'g1-composing', editor: 'composing' });
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'g1-composing'), { state: 'blocked', reason: 'ime-composing' });

  await grant('g2', 3);
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
  actor.send({ type: 'NAVIGATION.CONSUME', requestId: 'g2', editor: 'ready' });
  assert.equal(state('g2'), 'blocked', 'input after the grant must prevent consumption');

  await grant('g3', 4);
  await grant('g4', 5);
  actor.send({ type: 'NAVIGATION.CONSUME', requestId: 'g3', editor: 'ready' });
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'g3'), { state: 'blocked', reason: 'superseded' });
  assert.equal(state('g4'), 'allowed', 'a newer request keeps its own grant');
  actor.send({ type: 'NAVIGATION.CONSUME', requestId: 'g4', editor: 'unavailable' });
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'g4'), { state: 'blocked', reason: 'editor-unavailable' });
  actor.stop();
});

test('navigation cannot overwrite another tab after further local edits advance the generation', async () => {
  const { actor, protects, navigations, flush, open } = harness();
  open();
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
  protects[0]?.result.resolve('other-tab');
  await flush();
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 2, dirty: true });
  actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'leave' });
  assert.equal(navigations.length, 0);
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'leave'), { state: 'blocked', reason: 'other-tab' });
  actor.stop();
});

test('an other-tab result cancels pending navigation protection before it can claim the journal', async () => {
  const { actor, protects, navigations, flush, open, projection } = harness();
  open();
  actor.send({ type: 'DRAFT.CHANGED', identity: docA, generation: 1, dirty: true });
  actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'leave' });
  protects[0]?.result.resolve('other-tab');
  await flush();
  assert.equal(navigations[0]?.signal.aborted, true);
  navigations[0]?.result.resolve({ result: 'protected', journalWritten: true });
  await flush();
  assert.equal(projection().protection, 'other-tab');
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'leave'), { state: 'blocked', reason: 'other-tab' });
  actor.stop();
});

test('a receipt reporting another tab must not start a fresh journal write for the open generation', async () => {
  const { actor, clock, saves, protects, projection, flush, open, editProtected } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await flush();
  await editProtected(docA, 2);
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 2, dirty: true, protection: 'other-tab' } });
  await flush();
  assert.equal(protects.length, 2);
  assert.equal(projection().protection, 'other-tab');
  assert.equal(projection().canSaveManually, false);
  actor.stop();
});

test('reopening the same document without a draft restarts autosave at generation one', async () => {
  const { actor, clock, saves, flush, open, editProtected } = harness();
  open();
  await editProtected(docA, 5);
  clock.increment(AUTOSAVE_MS);
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 5, dirty: false, protection: 'protected' } });
  await flush();
  open(docA, 0);
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  assert.equal(saves.length, 2);
  assert.equal(saves[1]?.operation.generation, 1);
  actor.stop();
});

test('a different recovered operation at a reused generation is reconciled under its own ID', async () => {
  const { actor, saves, flush } = harness();
  const ready = { type: 'RECOVERY.READY', identity: docA, recovery: 'pending-save', generation: 1, draftProtected: true } as const;
  actor.send({ ...ready, operationId: 'first-tab' });
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 1, dirty: false, protection: 'protected' } });
  await flush();
  actor.send({ ...ready, operationId: 'second-tab' });
  await flush();
  assert.equal(saves.length, 2);
  assert.equal(saves[1]?.operation.operationId, 'second-tab');
  assert.equal(saves[1]?.operation.reconcileReplay, true);
  actor.stop();
});

test('a receipt advancing the editing generation invalidates a navigation grant before it is consumed', async () => {
  const { actor, clock, saves, navigations, flush, open, editProtected } = harness();
  open();
  await editProtected(docA, 1);
  clock.increment(AUTOSAVE_MS);
  await editProtected(docA, 2);
  actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'leave' });
  navigations[0]?.result.resolve({ result: 'protected', journalWritten: true });
  await flush();
  assert.equal(selectPersistenceNavigationResult(actor.getSnapshot(), 'leave').state, 'allowed');
  saves[0]?.result.resolve({ kind: 'confirmed', session: 'open', rebase: { generation: 3, dirty: true, protection: 'pending' } });
  await flush();
  actor.send({ type: 'NAVIGATION.CONSUME', requestId: 'leave', editor: 'ready' });
  assert.deepEqual(selectPersistenceNavigationResult(actor.getSnapshot(), 'leave'), {
    state: 'blocked',
    reason: 'edited-during-protection',
  });
  actor.stop();
});
