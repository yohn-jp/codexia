import assert from 'node:assert/strict';
import test from 'node:test';
import type { DocumentRevision, Document as PersistenceDocument } from '@codexia/persistence-contracts';
import { ApiError } from '../api-error.js';
import type { EditorEvidenceIdentity, EditorPersistenceSave, EditorPersistenceSaveResult } from '../editor/evidence.js';
import {
  PersistenceSaveConflictJournalError,
  type PersistenceSaveJournal,
  type PersistenceSaveRequest,
  runPersistenceSaveProtocol,
} from './persistence-save-protocol.js';
import { type ActiveDocument, resolvePersistenceSaveSuccess, withRemoteHead } from './persistence-save-state.js';

const pending: PersistenceSaveRequest = {
  projectId: 'project-1',
  documentId: 'document-1',
  baseRevisionId: 'revision-1',
  baseMarkdown: 'old',
  markdown: 'new',
  changes: [{ from: 0, to: 3, insert: 'new' }],
  generation: 4,
  idempotencyKey: 'save-operation-1',
  clientId: 'client-1',
};
const authorScope = 'author-1';
const document = { projectId: pending.projectId, id: pending.documentId, headRevisionId: 'revision-2' };
const revision = { id: 'revision-2', projectId: pending.projectId, documentId: pending.documentId, markdown: pending.markdown };
const response = { revisionId: revision.id, markdown: pending.markdown, document, revision } as unknown as EditorPersistenceSaveResult;

function journalHarness() {
  const events: string[] = [];
  const journal: PersistenceSaveJournal = {
    async getPersistenceDraft() {
      events.push('journal:read-draft');
      return undefined;
    },
    async bindPersistenceDraftSave(_projectId, _documentId, _scope, operation) {
      events.push(`journal:bind:${operation.idempotencyKey}`);
      return true;
    },
    async acknowledgePersistenceDraftSave(_projectId, _documentId, _scope, operation, revisionId, rebase = true) {
      events.push(`journal:ack:${operation.idempotencyKey}:${revisionId}:${rebase}`);
      return { acknowledged: true };
    },
    async clearPersistenceDraftSave(_projectId, _documentId, _scope, operation) {
      events.push(`journal:clear:${operation.idempotencyKey}`);
      return true;
    },
  };
  return { events, journal };
}

test('save is journal-bound before send and acknowledged only after exact PostgreSQL receipt', async () => {
  const { events, journal } = journalHarness();
  const result = await runPersistenceSaveProtocol({
    authorScope,
    pending,
    reconcileReplay: false,
    journal,
    async save(_identity, operation) {
      events.push(`api:save:${operation.idempotencyKey}`);
      return response;
    },
    async readHead() {
      throw new Error('normal saves do not require replay lookup');
    },
    signal: new AbortController().signal,
  });
  assert.deepEqual(events, ['journal:bind:save-operation-1', 'api:save:save-operation-1', 'journal:ack:save-operation-1:revision-2:true']);
  assert.equal(result.result.revision.id, 'revision-2');
  assert.equal(result.acknowledgement.acknowledged, true);
});

test('lost response can be retried with the same identity and reconciles the committed head', async () => {
  const { events, journal } = journalHarness();
  let attempts = 0;
  const responseLost = new Error('response lost');
  const input = {
    authorScope,
    pending,
    reconcileReplay: true,
    journal,
    async save(_identity: EditorEvidenceIdentity, operation: EditorPersistenceSave) {
      events.push(`api:save:${operation.idempotencyKey}`);
      attempts += 1;
      if (attempts === 1) throw responseLost;
      return response;
    },
    async readHead() {
      events.push('api:read-head');
      return { document: document as PersistenceDocument, revision: revision as DocumentRevision };
    },
    signal: new AbortController().signal,
  };
  await assert.rejects(runPersistenceSaveProtocol(input), error => error === responseLost);
  const result = await runPersistenceSaveProtocol(input);
  assert.equal(result.result.revision.id, 'revision-2');
  assert.equal(result.replayWasSuperseded, false);
  assert.deepEqual(events, [
    'journal:bind:save-operation-1',
    'api:save:save-operation-1',
    'journal:bind:save-operation-1',
    'api:save:save-operation-1',
    'api:read-head',
    'journal:ack:save-operation-1:revision-2:true',
  ]);
});

test('409 clears only the exact pending save identity while preserving the recovery draft', async () => {
  const { events, journal } = journalHarness();
  const conflict = Object.assign(new Error('conflict'), { status: 409 });
  await assert.rejects(
    runPersistenceSaveProtocol({
      authorScope,
      pending,
      reconcileReplay: false,
      journal,
      async save() {
        throw conflict;
      },
      async readHead() {
        throw new Error('conflicts are handled by the caller');
      },
      signal: new AbortController().signal,
    }),
    error => error === conflict,
  );
  assert.deepEqual(events, ['journal:bind:save-operation-1', 'journal:clear:save-operation-1']);
});

test('only a definitive first-send request rejection releases the bound operation', async () => {
  for (const [reconcileReplay, error, shouldClear] of [
    [false, new ApiError('Request body is too large', 413, 'BODY_TOO_LARGE'), true],
    [false, new ApiError('Request does not match the HTTP contract', 400, 'INVALID_BODY'), true],
    [false, new ApiError('Proxy rejection without Codexia code', 413, 'REQUEST_FAILED'), false],
    [true, new ApiError('Request body is too large', 413, 'BODY_TOO_LARGE'), false],
  ] as const) {
    const { events, journal } = journalHarness();
    await assert.rejects(
      runPersistenceSaveProtocol({
        authorScope,
        pending,
        reconcileReplay,
        journal,
        async save() {
          throw error;
        },
        async readHead() {
          throw new Error('Rejected writes have no receipt');
        },
        signal: new AbortController().signal,
      }),
    );
    assert.deepEqual(events, ['journal:bind:save-operation-1', ...(shouldClear ? ['journal:clear:save-operation-1'] : [])]);
  }
});

test('server receipt identity and content mismatches never acknowledge or clear the recovery operation', async context => {
  const malformed = [
    { label: 'returned text', result: { ...response, markdown: 'different text' } },
    { label: 'revision text', result: { ...response, revision: { ...revision, markdown: 'different text' } } },
    { label: 'document project', result: { ...response, document: { ...document, projectId: 'other-project' } } },
    { label: 'document identity', result: { ...response, document: { ...document, id: 'other-document' } } },
    { label: 'head identity', result: { ...response, document: { ...document, headRevisionId: 'other-revision' } } },
    { label: 'revision project', result: { ...response, revision: { ...revision, projectId: 'other-project' } } },
    { label: 'revision document', result: { ...response, revision: { ...revision, documentId: 'other-document' } } },
    { label: 'revision id', result: { ...response, revisionId: 'different-revision' } },
  ];
  for (const item of malformed) {
    await context.test(item.label, async () => {
      const { events, journal } = journalHarness();
      await assert.rejects(
        runPersistenceSaveProtocol({
          authorScope,
          pending,
          reconcileReplay: false,
          journal,
          async save() {
            events.push('api:save');
            return item.result as unknown as EditorPersistenceSaveResult;
          },
          async readHead() {
            events.push('api:read-head');
            throw new Error('receipt validation must fail first');
          },
          signal: new AbortController().signal,
        }),
        { name: 'Error' },
      );
      assert.deepEqual(events, ['journal:bind:save-operation-1', 'api:save']);
    });
  }
});

function activeState(overrides: Partial<ActiveDocument> = {}): ActiveDocument {
  return {
    document: document as never,
    revision: revision as never,
    baseRevisionId: pending.baseRevisionId,
    baseMarkdown: pending.baseMarkdown,
    markdown: pending.markdown,
    generation: pending.generation,
    remoteHead: null,
    evidence: {} as never,
    evidenceLoadKey: 1,
    ...overrides,
  };
}

test('ABA generations remain distinct after an older save receipt', () => {
  const current = activeState({ generation: pending.generation + 2, markdown: pending.markdown });
  const rebasedDraft = {
    generation: current.generation + 1,
    markdown: current.markdown,
    baseRevisionId: revision.id,
    baseMarkdown: pending.markdown,
  } as never;
  const decision = resolvePersistenceSaveSuccess({
    current,
    pending,
    acknowledgedDocument: document as never,
    acknowledgedRevision: revision as never,
    replayWasSuperseded: false,
    journalAcknowledged: true,
    remainingDraft: rebasedDraft,
  });
  assert.equal(decision.kind, 'apply');
  if (decision.kind !== 'apply') return;
  assert.equal(decision.active.generation, current.generation + 1);
  assert.deepEqual(decision.rebase, { generation: current.generation + 1, dirty: true, protection: 'pending' });
  assert.equal(decision.active.markdown, pending.markdown);
});

test("an exact remote head is kept for comparison without changing the author's text", () => {
  const current = activeState({ markdown: 'author text survives' });
  const latestRevision = { id: 'new-head', markdown: 'remote text' } as never;
  const next = withRemoteHead(current, latestRevision);
  assert.equal(next.markdown, 'author text survives');
  assert.equal(next.remoteHead, latestRevision);
});

test('a failed journal acknowledgement cannot project the PostgreSQL receipt as saved', () => {
  const current = activeState();
  const decision = resolvePersistenceSaveSuccess({
    current,
    pending,
    acknowledgedDocument: document as never,
    acknowledgedRevision: revision as never,
    replayWasSuperseded: false,
    journalAcknowledged: false,
    remainingDraft: undefined,
  });
  assert.equal(decision.kind, 'unreconciled');
  if (decision.kind !== 'unreconciled') return;
  assert.equal(decision.active.markdown, current.markdown, "the author's text is left untouched");
  assert.equal(decision.active.baseRevisionId, current.baseRevisionId, 'the base is not advanced without a journal acknowledgement');
});

test('a replay superseded by another writer with newer local text is reported as a conflict on that head', () => {
  const current = activeState({ generation: pending.generation + 1, markdown: 'newer local text' });
  const head = { ...revision, id: 'revision-3', markdown: 'other writer' };
  const decision = resolvePersistenceSaveSuccess({
    current,
    pending,
    acknowledgedDocument: { ...document, headRevisionId: head.id } as never,
    acknowledgedRevision: head as never,
    replayWasSuperseded: true,
    journalAcknowledged: true,
    remainingDraft: undefined,
  });
  assert.equal(decision.kind, 'apply');
  if (decision.kind !== 'apply') return;
  assert.equal(decision.conflictRevisionId, 'revision-3');
  assert.equal(decision.active.markdown, 'newer local text');
  assert.equal(decision.active.remoteHead?.id, 'revision-3');
  assert.equal(decision.rebase.dirty, true);
});

test('a replay superseded without newer local text adopts the head and is clean', () => {
  const current = activeState();
  const head = { ...revision, id: 'revision-3', markdown: 'other writer' };
  const decision = resolvePersistenceSaveSuccess({
    current: { ...current, markdown: pending.markdown },
    pending,
    acknowledgedDocument: { ...document, headRevisionId: head.id } as never,
    acknowledgedRevision: head as never,
    replayWasSuperseded: true,
    journalAcknowledged: true,
    remainingDraft: undefined,
  });
  assert.equal(decision.kind, 'apply');
  if (decision.kind !== 'apply') return;
  assert.equal(decision.active.markdown, 'other writer');
  assert.deepEqual(decision.rebase, { generation: current.generation, dirty: false, protection: 'protected' });
  assert.equal(decision.conflictRevisionId, undefined);
});

test('a 409 whose journal clear fails remains a recovery failure instead of opening a conflict as resolved', async () => {
  const { journal } = journalHarness();
  journal.clearPersistenceDraftSave = async () => {
    throw new Error('storage unavailable');
  };
  const conflict = Object.assign(new Error('conflict'), { status: 409 });
  await assert.rejects(
    runPersistenceSaveProtocol({
      authorScope,
      pending,
      reconcileReplay: false,
      journal,
      async save() {
        throw conflict;
      },
      async readHead() {
        throw new Error('not reached');
      },
      signal: new AbortController().signal,
    }),
    PersistenceSaveConflictJournalError,
  );
});

test('journal binding failure cannot emit a remote write or an acknowledgement', async () => {
  const { events, journal } = journalHarness();
  journal.bindPersistenceDraftSave = async () => {
    events.push('journal:bind-failed');
    return false;
  };
  await assert.rejects(
    runPersistenceSaveProtocol({
      authorScope,
      pending,
      reconcileReplay: false,
      journal,
      async save() {
        events.push('api:unexpected-write');
        return response;
      },
      async readHead() {
        events.push('api:unexpected-read');
        throw new Error('unexpected read');
      },
      signal: new AbortController().signal,
    }),
    { name: 'Error' },
  );
  assert.deepEqual(events, ['journal:bind-failed'], 'a failed local durability barrier must stop all remote effects');
});

test('aborted save does not start a remote write or acknowledge after a successful journal bind', async () => {
  const { events, journal } = journalHarness();
  const controller = new AbortController();
  journal.bindPersistenceDraftSave = async () => {
    events.push('journal:bind');
    controller.abort();
    return true;
  };
  await assert.rejects(
    runPersistenceSaveProtocol({
      authorScope,
      pending,
      reconcileReplay: false,
      journal,
      async save() {
        events.push('api:unexpected-write');
        return response;
      },
      async readHead() {
        throw new Error('unexpected read');
      },
      signal: controller.signal,
    }),
    { name: 'AbortError' },
  );
  assert.deepEqual(events, ['journal:bind'], 'cancellation after the durability barrier must not send a write');
});

test('replayed save cannot acknowledge a mismatched remote head', async context => {
  const malformed = [
    { name: 'missing revision', head: { document, revision: null } },
    { name: 'foreign project', head: { document: { ...document, projectId: 'other-project' }, revision } },
    { name: 'foreign document', head: { document, revision: { ...revision, documentId: 'other-document' } } },
    { name: 'broken head pointer', head: { document: { ...document, headRevisionId: 'other-revision' }, revision } },
    { name: 'same revision with altered content', head: { document, revision: { ...revision, markdown: 'altered' } } },
  ];
  for (const item of malformed) {
    await context.test(item.name, async () => {
      const { events, journal } = journalHarness();
      await assert.rejects(
        runPersistenceSaveProtocol({
          authorScope,
          pending,
          reconcileReplay: true,
          journal,
          async save() {
            events.push('api:save');
            return response;
          },
          async readHead() {
            events.push('api:read-head');
            return item.head as { document: PersistenceDocument; revision: DocumentRevision | null };
          },
          signal: new AbortController().signal,
        }),
        { name: 'Error' },
      );
      assert.deepEqual(
        events,
        ['journal:bind:save-operation-1', 'api:save', 'api:read-head'],
        'untrusted replay head must never clear or acknowledge a recoverable draft',
      );
    });
  }
});

test('replay superseded by another writer acknowledges the original receipt without rebasing the newer draft', async () => {
  const { events, journal } = journalHarness();
  const laterRevision = { ...revision, id: 'revision-3', markdown: 'newer writer text' };
  const laterDocument = { ...document, headRevisionId: laterRevision.id };
  const result = await runPersistenceSaveProtocol({
    authorScope,
    pending,
    reconcileReplay: true,
    journal,
    async save() {
      events.push('api:save');
      return response;
    },
    async readHead() {
      events.push('api:read-head');
      return { document: laterDocument as PersistenceDocument, revision: laterRevision as DocumentRevision };
    },
    signal: new AbortController().signal,
  });
  assert.equal(result.replayWasSuperseded, true);
  assert.equal(result.result.revision.id, 'revision-2', 'machine receipt identity must remain the exact saved operation response');
  assert.equal(result.acknowledgedRevision.id, laterRevision.id);
  assert.equal(result.acknowledgedRevision.markdown, laterRevision.markdown);
  assert.deepEqual(events, ['journal:bind:save-operation-1', 'api:save', 'api:read-head', 'journal:ack:save-operation-1:revision-2:false']);
});

test('a superseded replay only credits the exact recovery draft on the original base as protected', () => {
  const current = activeState({ generation: pending.generation + 1, markdown: 'latest local text' });
  const head = { ...revision, id: 'revision-3', markdown: 'other writer' };
  const draft = {
    generation: current.generation,
    markdown: current.markdown,
    baseRevisionId: current.baseRevisionId,
    baseMarkdown: current.baseMarkdown,
  };
  for (const [remaining, expected] of [
    [draft, 'protected'],
    [{ ...draft, generation: draft.generation + 1 }, 'other-tab'],
    [{ ...draft, markdown: 'another tab' }, 'other-tab'],
    [{ ...draft, baseRevisionId: 'different' }, 'other-tab'],
    [{ ...draft, baseMarkdown: 'unrelated' }, 'other-tab'],
    [undefined, 'pending'],
  ] as const) {
    const decision = resolvePersistenceSaveSuccess({
      current,
      pending,
      acknowledgedDocument: { ...document, headRevisionId: head.id } as never,
      acknowledgedRevision: head as never,
      replayWasSuperseded: true,
      journalAcknowledged: true,
      remainingDraft: remaining as never,
    });
    assert.equal(decision.kind, 'apply');
    if (decision.kind !== 'apply') return;
    assert.equal(decision.rebase.protection, expected);
    assert.equal(decision.conflictRevisionId, head.id);
    assert.equal(decision.active.markdown, current.markdown);
  }
});

test('a clean superseded replay keeps another tab’s remaining record visible', () => {
  const head = { ...revision, id: 'revision-3', markdown: 'other writer' };
  const decision = resolvePersistenceSaveSuccess({
    current: activeState(),
    pending,
    acknowledgedDocument: { ...document, headRevisionId: head.id } as never,
    acknowledgedRevision: head as never,
    replayWasSuperseded: true,
    journalAcknowledged: true,
    remainingDraft: { generation: pending.generation + 1, markdown: 'other tab' } as never,
  });
  assert.equal(decision.kind, 'apply');
  if (decision.kind !== 'apply') return;
  assert.equal(decision.active.markdown, head.markdown);
  assert.equal(decision.rebase.dirty, false);
  assert.equal(decision.rebase.protection, 'other-tab');
});
