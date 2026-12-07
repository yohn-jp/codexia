import assert from 'node:assert/strict';
import { test } from 'node:test';
import { advanceSourceRevision, createEvidenceGraph, createTextAnchor, EvidenceGraphError, type RevisionChange } from './evidence/index.js';
import type { EvidenceGraph, SourceRevision } from './evidence/types.js';

const revision = (id: string, parent: string | null, length: number, overrides: Partial<SourceRevision> = {}): SourceRevision => ({
  id,
  documentId: 'doc',
  parentRevisionId: parent,
  contentHash: `hash-${id}`,
  lengthUtf16: length,
  ...overrides,
});
const change = (fromUtf16: number, toUtf16: number, insertedLengthUtf16: number): RevisionChange => ({
  fromUtf16,
  toUtf16,
  insertedLengthUtf16,
});

function first(): EvidenceGraph {
  return advanceSourceRevision({ graph: createEvidenceGraph('p'), revision: revision('r1', null, 20), changes: [] });
}

function rejectsWith(action: () => unknown, message: RegExp | string): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof EvidenceGraphError, String(error));
    if (typeof message === 'string') assert.equal(error.message, message);
    else assert.match(error.message, message);
    return true;
  });
}

test('an evidence graph requires a project id', () => {
  rejectsWith(() => createEvidenceGraph(' '), 'Project id cannot be empty.');
  assert.equal(createEvidenceGraph('p').projectId, 'p');
});

test('a text anchor binds to the current head, a non-empty in-range span, a hash and a unique id', () => {
  const graph = first();
  const input = { graph, id: 'a1', documentId: 'doc', revisionId: 'r1', fromUtf16: 2, toUtf16: 5, quoteHash: 'q' };
  const anchor = createTextAnchor(input);
  assert.deepEqual([anchor.status, anchor.currentRevisionId, anchor.history.length], ['current', 'r1', 1]);
  const stale = 'A text anchor must be created against the current source revision.';
  rejectsWith(() => createTextAnchor({ ...input, revisionId: 'missing' }), stale);
  rejectsWith(() => createTextAnchor({ ...input, documentId: 'other' }), stale);
  const advanced = advanceSourceRevision({ graph, revision: revision('r2', 'r1', 20), changes: [] });
  rejectsWith(() => createTextAnchor({ ...input, graph: advanced }), stale);
  const range = /must be a non-empty UTF-16 range within its source revision/;
  for (const [from, to] of [
    [0.5, 3],
    [1, 2.5],
    [-1, 3],
    [3, 3],
    [5, 3],
    [0, 21],
  ] as const) {
    rejectsWith(() => createTextAnchor({ ...input, fromUtf16: from, toUtf16: to }), range);
  }
  rejectsWith(() => createTextAnchor({ ...input, quoteHash: ' ' }), 'Anchor quote hash cannot be empty.');
  rejectsWith(() => createTextAnchor({ ...input, graph: { ...graph, anchors: [anchor] } }), 'Duplicate text anchor id: a1.');
});

test('source revisions must be well formed and extend the current head of their document', () => {
  const graph = first();
  rejectsWith(
    () => advanceSourceRevision({ graph, revision: revision('r1', 'r1', 20), changes: [] }),
    'Source revision already exists: r1.',
  );
  for (const bad of [{ id: ' ' }, { documentId: '' }, { contentHash: ' ' }, { lengthUtf16: -1 }, { lengthUtf16: 1.5 }]) {
    rejectsWith(
      () => advanceSourceRevision({ graph, revision: revision('r2', 'r1', 20, bad), changes: [] }),
      'Source revision is malformed.',
    );
  }
  rejectsWith(() => advanceSourceRevision({ graph, revision: revision('r2', null, 20), changes: [] }), /does not extend its current head/);
  rejectsWith(
    () => advanceSourceRevision({ graph, revision: revision('r2', 'other', 20), changes: [] }),
    /does not extend its current head/,
  );
  const empty = createEvidenceGraph('p');
  rejectsWith(
    () => advanceSourceRevision({ graph: empty, revision: revision('r1', 'ghost', 5), changes: [] }),
    /does not extend its current head/,
  );
  rejectsWith(
    () => advanceSourceRevision({ graph: empty, revision: revision('r1', null, 5), changes: [change(0, 0, 5)] }),
    'A first source revision cannot contain change mappings.',
  );
  // A head whose revision record is missing leaves a dangling parent that cannot be a first revision.
  rejectsWith(
    () => advanceSourceRevision({ graph: { ...empty, sourceHeads: { doc: 'ghost' } }, revision: revision('r1', 'ghost', 5), changes: [] }),
    'A first source revision cannot have a parent.',
  );
  const crossed: EvidenceGraph = { ...graph, sourceRevisions: [revision('r1', null, 20, { documentId: 'other' })] };
  rejectsWith(
    () => advanceSourceRevision({ graph: crossed, revision: revision('r2', 'r1', 20), changes: [] }),
    'A source revision parent must belong to the same document.',
  );
});

test('revision change mappings must be ordered, non-overlapping, combined and length-consistent', () => {
  const graph = first();
  const next = (changes: RevisionChange[], length: number) => () =>
    advanceSourceRevision({ graph, revision: revision('r2', 'r1', length), changes });
  const ordering = 'Revision changes must be sorted, non-overlapping UTF-16 ranges.';
  for (const bad of [
    change(0.5, 1, 1),
    change(0, 1.5, 1),
    change(0, 1, 0.5),
    change(-1, 1, 0),
    change(3, 2, 0),
    change(0, 21, 0),
    change(0, 1, -1),
  ]) {
    rejectsWith(next([bad], 20), ordering);
  }
  rejectsWith(next([change(5, 8, 3), change(4, 6, 2)], 20), ordering);
  rejectsWith(next([change(5, 5, 1), change(5, 5, 1)], 22), 'Changes at the same UTF-16 offset must be combined.');
  rejectsWith(next([change(2, 4, 3)], 20), 'Revision length 20 does not match mapped length 21.');
  assert.equal(next([change(2, 4, 3), change(4, 6, 0)], 19)().sourceHeads.doc, 'r2');
  assert.equal(next([], 20)().sourceRevisions.length, 2);
});
