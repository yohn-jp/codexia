import assert from 'node:assert/strict';
import test from 'node:test';
import type { ActiveDocument } from '../application/persistence-save-state';
import type { DocumentEvidenceState } from '../editor/evidence';
import { createHeadingsSnapshot, createStructureSnapshot } from './useAuthoringProjection';

type Active = ActiveDocument<DocumentEvidenceState>;

function active(overrides: Partial<Active> = {}): Active {
  return {
    document: { id: 'doc', projectId: 'project', title: 'Doc' },
    revision: { id: 'rev', markdown: '# One\n' },
    baseRevisionId: 'rev',
    baseMarkdown: '# One\n',
    markdown: '# One\n',
    generation: 0,
    remoteHead: null,
    evidence: { anchors: [] },
    evidenceLoadKey: 0,
    ...overrides,
  } as unknown as Active;
}

function store(initial: Active | null) {
  let projected = initial;
  return {
    getSessionProjection: () => projected,
    set(next: Active | null) {
      projected = next;
    },
  };
}

test('the structure keeps its reference while only the text, generation and evidence change', () => {
  const source = store(active());
  const read = createStructureSnapshot(source);
  const first = read();
  assert.ok(first);
  for (let generation = 1; generation <= 3; generation++) {
    source.set({
      ...active(),
      document: first.document,
      revision: first.revision,
      markdown: `typed ${generation}`,
      generation,
    });
    assert.equal(read(), first, 'a typed text must not give the Workspace a new document');
  }
});

test('the structure changes with the document, the revision, the remote head and the evidence load key', () => {
  const base = active();
  const source = store(base);
  const read = createStructureSnapshot(source);
  const first = read();
  source.set({ ...base, revision: { ...base.revision, id: 'rev-2' } } as Active);
  const second = read();
  assert.ok(second);
  assert.notEqual(second, first);
  source.set({ ...base, revision: second.revision, evidenceLoadKey: 1 } as Active);
  const third = read();
  assert.notEqual(third, second);
  source.set(null);
  assert.equal(read(), null);
});

test('the headings keep their reference until a heading changes', () => {
  const source = store(active({ markdown: '# One\n\nBody.\n' }));
  const read = createHeadingsSnapshot(source);
  const first = read();
  assert.deepEqual(
    first.map(heading => heading.title),
    ['One'],
  );
  source.set(active({ markdown: '# One\n\nBody, longer now.\n', generation: 1 }));
  assert.equal(read(), first, 'typing inside a paragraph does not change the outline');
  source.set(active({ markdown: '# One\n\nBody.\n\n## Two\n', generation: 2 }));
  const second = read();
  assert.notEqual(second, first);
  assert.deepEqual(
    second.map(heading => heading.title),
    ['One', 'Two'],
  );
  source.set(null);
  assert.deepEqual(read(), []);
});

test('headings of another document are not carried over from the previous one', () => {
  const source = store(active({ markdown: '# Same\n' }));
  const read = createHeadingsSnapshot(source);
  const first = read();
  source.set(active({ document: { id: 'other', projectId: 'project', title: 'Other' } as Active['document'], markdown: '# Same\n' }));
  const second = read();
  assert.deepEqual(second, first, 'equal headings of another document keep the reference; the consumer keys the tree by document');
});
