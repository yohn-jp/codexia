import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import { useManuscriptNavigation } from './useManuscriptNavigation';

const document = { id: 'scene', projectId: 'project' };
const shown = { document, revision: { id: 'revision-1' }, markdown: '一段落目\n二段落目' };

/** A reader whose second paragraph is the first visible one. */
function reader() {
  const bounds = { left: 0, right: 100, top: 0, bottom: 100 };
  const lines = [
    { rect: { ...bounds, top: -20, bottom: -1 }, start: '0' },
    { rect: { ...bounds, top: 10, bottom: 30 }, start: '5' },
  ].map(({ rect, start }) => ({ getBoundingClientRect: () => rect, getAttribute: () => start }));
  return {
    closest: () => ({ getBoundingClientRect: () => bounds, querySelector: () => null }),
    getElementsByClassName: () => lines,
  };
}

type Navigation = ReturnType<typeof useManuscriptNavigation>;
type Scope = Parameters<typeof useManuscriptNavigation>[1];

/** Hands the hook's result to the test, starting from the reading view. */
function Probe({ coordinator, scope, mounted }: { coordinator: WorkspaceAuthoringCoordinator; scope: Scope; mounted: Navigation[] }) {
  const navigation = useManuscriptNavigation(coordinator, scope);
  if (!navigation.reading) navigation.setReading(true);
  mounted.push(navigation);
  return null;
}

/** Returns to editing from the reader; `change` happens while the transition check is pending. */
async function returnToEditing(change: Partial<typeof shown>, { selected = false, refused = false } = {}) {
  let session: typeof shown = shown;
  let intent = 1;
  let confirmations = 0;
  const revealed: number[] = [];
  const errors: string[] = [];
  let allow: (value: { allowed: boolean }) => void = () => undefined;
  const coordinator = {
    authorScope: 'author',
    getSessionProjection: () => session,
    readSession: () => session,
    currentSelectionIntent: () => intent,
    confirmTransition: () => {
      confirmations += 1;
      return !refused;
    },
    protectTransition: () =>
      new Promise(resolve => {
        allow = resolve;
      }),
  } as unknown as WorkspaceAuthoringCoordinator;
  const frames: FrameRequestCallback[] = [];
  globalThis.window = { innerWidth: 100, innerHeight: 100 } as Window & typeof globalThis;
  globalThis.requestAnimationFrame = frame => frames.push(frame);
  const mounted: Navigation[] = [];
  const scope: Scope = {
    projectId: document.projectId,
    documentId: document.id,
    projectIdRef: { current: document.projectId },
    editorRef: { current: { revealReadingOffset: (_source: string, offset: number) => revealed.push(offset) > 0 } as never },
    setPageError: message => errors.push(message),
    onPositionMismatch: () => undefined,
    setEvidenceJump: () => undefined,
    requestPanel: () => undefined,
  };
  renderToStaticMarkup(createElement(Probe, { coordinator, scope, mounted }));
  const navigation = mounted.at(-1);
  assert.ok(navigation);
  navigation.readingRef.current = reader() as unknown as HTMLElement;
  navigation.toggleReading();
  session = { ...shown, ...change };
  if (selected) intent += 1;
  navigation.readingRef.current = null;
  allow({ allowed: true });
  await new Promise(resolve => setImmediate(resolve));
  for (const frame of frames) frame(0);
  return { revealed, errors, confirmations };
}

test('the reading position is applied only to the Revision and text it was read from', async () => {
  assert.deepEqual(await returnToEditing({}), { revealed: [5], errors: [], confirmations: 1 });
  for (const change of [{ revision: { id: 'revision-2' } }, { markdown: '追記\n一段落目\n二段落目' }]) {
    const result = await returnToEditing(change);
    assert.deepEqual(result.revealed, []);
    assert.equal(result.errors.length, 1);
  }
});

test('a later selection or a refused confirmation keeps the reading view', async () => {
  assert.deepEqual(await returnToEditing({}, { selected: true }), { revealed: [], errors: [], confirmations: 0 });
  assert.deepEqual(await returnToEditing({}, { refused: true }), { revealed: [], errors: [], confirmations: 1 });
});
