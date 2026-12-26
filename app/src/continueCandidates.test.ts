import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorState } from '@codemirror/state';
import type { RecentActivityItem } from '@codexia/contracts';
import type { Tree } from './api';
import {
  createUiSentencePositionIndex,
  createUiSentencePositionIndexCache,
  offsetAtUiSentenceIndex,
  uiSentenceIndexAtOffset,
} from './editor/sentencePositions';
import {
  formatHandoffHint,
  loadReadingPage,
  loadWritingResume,
  mergeContinueCandidates,
  recentActivityIdentityKey,
  saveReadingPage,
  saveWritingResume,
  writingResumeStorageKey,
} from './resume/continueCandidates';

const tree: Tree = {
  title: 'Novel',
  volumes: [
    {
      id: 'v1',
      title: 'Volume One',
      chapters: [
        {
          id: 'c1',
          title: 'Chapter One',
          scenes: [
            { id: 'scene-1', title: 'First' },
            { id: 'scene-2', title: 'Second' },
          ],
        },
      ],
    },
  ],
};

test('continue candidates keep distinct device scenes and prefer the local cursor for the same scene', () => {
  const remote: RecentActivityItem[] = [
    { sceneId: 'scene-1', sentenceOffset: 4, pageIndex: 3, deviceType: 'mobile', updatedAt: '2026-10-17T01:00:00Z' },
    { sceneId: 'scene-1', sentenceOffset: 5, pageIndex: 4, deviceType: 'mobile', updatedAt: '2026-10-17T01:01:00Z' },
    { sceneId: 'scene-2', sentenceOffset: 2, pageIndex: null, deviceType: 'desktop', updatedAt: '2026-10-17T01:02:00Z' },
    { sceneId: 'deleted-scene', sentenceOffset: 1, deviceType: 'desktop', updatedAt: '2026-10-17T01:03:00Z' },
  ];
  const identity = {
    authorScope: 'owner-a',
    projectScopeKey: 'work-a',
    projectId: 'project-a',
    documentId: 'scene-1',
    viewTarget: 'writing' as const,
  };
  const candidates = mergeContinueCandidates(
    { sceneId: 'scene-1', cursorSentenceIndex: 7, scrollTop: 120, textHash: '811c9dc5' },
    remote,
    tree,
    {
      identity,
      snapshotIdentityKey: recentActivityIdentityKey(identity),
    },
  );
  assert.deepEqual(candidates, [
    {
      sceneId: 'scene-1',
      sentenceOffset: 7,
      pageIndex: 4,
      source: 'local',
      deviceType: 'mobile',
      updatedAt: '2026-10-17T01:01:00Z',
      scrollTop: 120,
      textHash: '811c9dc5',
    },
    {
      sceneId: 'scene-2',
      sentenceOffset: 2,
      baseRevisionId: null,
      pageIndex: null,
      source: 'server',
      deviceType: 'desktop',
      updatedAt: '2026-10-17T01:02:00Z',
    },
  ]);
});

test('continue candidates reject a snapshot from a different work identity', () => {
  const serverItems: RecentActivityItem[] = [
    { sceneId: 'scene-1', sentenceOffset: 4, pageIndex: 8, deviceType: 'desktop', updatedAt: '2026-10-17T01:00:00Z' },
  ];
  const snapshotIdentityKey = '["owner-a","work-a","project-a","scene-1","reading"]';
  const identities = [
    { authorScope: 'owner-b', projectScopeKey: 'work-a', projectId: 'project-a', documentId: 'scene-1', viewTarget: 'reading' as const },
    { authorScope: 'owner-a', projectScopeKey: 'work-b', projectId: 'project-a', documentId: 'scene-1', viewTarget: 'reading' as const },
    { authorScope: 'owner-a', projectScopeKey: 'work-a', projectId: 'project-b', documentId: 'scene-1', viewTarget: 'reading' as const },
    { authorScope: 'owner-a', projectScopeKey: 'work-a', projectId: 'project-a', documentId: 'scene-2', viewTarget: 'reading' as const },
    { authorScope: 'owner-a', projectScopeKey: 'work-a', projectId: 'project-a', documentId: 'scene-1', viewTarget: 'writing' as const },
  ];

  for (const identity of identities) {
    assert.deepEqual(
      mergeContinueCandidates({ sceneId: 'scene-1', cursorSentenceIndex: 9, scrollTop: 40, textHash: '811c9dc5' }, serverItems, tree, {
        identity,
        snapshotIdentityKey,
      }),
      [],
    );
  }
});

test('recent activity request identity includes the document and view target', () => {
  const work = { authorScope: 'owner-a', projectScopeKey: 'work-a', projectId: 'project-a' };
  const referenceA = { ...work, documentId: 'scene-a', viewTarget: 'reading' as const };
  const writingB = { ...work, documentId: 'scene-b', viewTarget: 'writing' as const };

  assert.notEqual(recentActivityIdentityKey(referenceA), recentActivityIdentityKey(writingB));
});

test('handoff hints identify the other device without displaying prose', () => {
  assert.equal(
    formatHandoffHint('mobile', '2026-10-17T11:59:00.000Z', Date.parse('2026-10-17T12:00:00.000Z'), 'desktop'),
    'スマホで1分前まで編集していました',
  );
  assert.equal(formatHandoffHint('desktop', '2026-10-17T11:59:00.000Z', Date.parse('2026-10-17T12:00:00.000Z'), 'desktop'), null);
  assert.equal(formatHandoffHint('mobile', 'invalid', 0, 'desktop'), null);
});

test('local reading and writing positions are isolated by author, work, and scene', t => {
  const values = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  saveReadingPage('owner-a', 'work-a', 'scene-1', 4);
  saveReadingPage('owner-a', 'work-a', 'scene-2', 7);
  assert.equal(loadReadingPage('owner-a', 'work-a', 'scene-1'), 4);
  assert.equal(loadReadingPage('owner-a', 'work-a', 'scene-2'), 7);
  assert.equal(loadReadingPage('owner-b', 'work-a', 'scene-1'), 0);
  assert.equal(loadReadingPage('owner-a', 'work-b', 'scene-1'), 0);

  const resume = { sceneId: 'scene-1', cursorSentenceIndex: 2, scrollTop: 80, textHash: '811c9dc5' };
  saveWritingResume('owner-a', 'work-a', resume);
  assert.deepEqual(loadWritingResume('owner-a', 'work-a'), resume);
  assert.equal(loadWritingResume('owner-b', 'work-a'), null);
  assert.equal(loadWritingResume('owner-a', 'work-b'), null);

  // A position saved without its text can't be checked, so it is discarded.
  const storageKey = writingResumeStorageKey('owner-a', 'work-a');
  values.set(storageKey, JSON.stringify({ sceneId: 'scene-1', cursorSentenceIndex: 2, scrollTop: 80 }));
  assert.equal(loadWritingResume('owner-a', 'work-a'), null);
  assert.equal(values.has(storageKey), false);
});

test('cursor mapping uses source sentence numbering around Japanese punctuation and dialogue', () => {
  const text = '地の文。「台詞です。」続き。';
  assert.equal(uiSentenceIndexAtOffset(text, 0), 1);
  assert.equal(uiSentenceIndexAtOffset(text, 4), 2);
  assert.equal(uiSentenceIndexAtOffset(text, 11), 3);
  assert.equal(offsetAtUiSentenceIndex(text, 2), 4);
  assert.equal(offsetAtUiSentenceIndex(text, 3), 11);
  assert.equal(offsetAtUiSentenceIndex(text, null), null);
});

test('reusable cursor positions preserve dialogue, UTF-16, and newline offsets', () => {
  const dialogue = createUiSentencePositionIndex('地の文。「台詞です。」続き。');
  assert.equal(dialogue.indexAtOffset(4), 2);
  assert.equal(dialogue.indexAtOffset(11), 3);
  assert.equal(dialogue.offsetAtIndex(2), 4);
  assert.equal(dialogue.offsetAtIndex(3), 11);

  const surrogatePair = createUiSentencePositionIndex('A😀。B。');
  assert.equal(surrogatePair.indexAtOffset(2), 1);
  assert.equal(surrogatePair.indexAtOffset(4), 2);
  assert.equal(surrogatePair.offsetAtIndex(2), 4);

  const multipleLines = createUiSentencePositionIndex('一文目。\n二文目。\n三文目。');
  assert.equal(multipleLines.indexAtOffset(4), null);
  assert.equal(multipleLines.indexAtOffset(5), 2);
  assert.equal(multipleLines.indexAtOffset(10), 3);
  assert.equal(multipleLines.offsetAtIndex(2), 5);
  assert.equal(multipleLines.offsetAtIndex(3), 10);

  const blankLine = createUiSentencePositionIndex('一文目。\n\n四文目。');
  assert.equal(blankLine.offsetAtIndex(3), 6);
  assert.equal(blankLine.indexAtOffset(6), 3);
  assert.equal(blankLine.indexAtOffset(10), 4);
});

test('sentence positions round trip across a long manuscript and an empty one', () => {
  const text = Array.from({ length: 256 }, () => '一文目。').join('\n');
  const index = createUiSentencePositionIndex(text);
  for (let sentence = 1; sentence <= 256; sentence++) {
    const offset = (sentence - 1) * 5;
    assert.equal(index.indexAtOffset(offset), sentence);
    assert.equal(index.offsetAtIndex(sentence), offset);
  }
  assert.equal(createUiSentencePositionIndex('').indexAtOffset(0), 1);
});

test('caret movement reuses the sentence index until the manuscript changes', () => {
  let state = EditorState.create({ doc: '地の文。「台詞です。」続き。\r\n次の行。' });
  let indexBuilds = 0;
  const cache = createUiSentencePositionIndexCache<typeof state.doc>(text => {
    indexBuilds++;
    return createUiSentencePositionIndex(text);
  });

  assert.equal(cache.get(state.doc, state.doc.toString()).offsetAtIndex(3), 11);
  const initialBuilds = indexBuilds;
  for (const [anchor, expected] of [
    [4, 2],
    [11, 3],
  ] as const) {
    state = state.update({ selection: { anchor } }).state;
    assert.equal(cache.get(state.doc).indexAtOffset(state.selection.main.head), expected);
  }
  assert.equal(indexBuilds, initialBuilds, 'caret movement must not rebuild the whole manuscript index');

  state = state.update({ changes: { from: 0, to: state.doc.length, insert: '一文目。\n\n四文目。' } }).state;
  assert.equal(cache.get(state.doc, state.doc.toString()).offsetAtIndex(3), 6);
  const revisedBuilds = indexBuilds;
  state = state.update({ selection: { anchor: 6 } }).state;
  assert.equal(cache.get(state.doc).indexAtOffset(state.selection.main.head), 3);
  assert.equal(indexBuilds, revisedBuilds, 'caret movement still does not rebuild the revised manuscript index');
});
