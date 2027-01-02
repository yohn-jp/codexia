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
async function returnToEditing(
  change: Partial<typeof shown>,
  {
    selected = false,
    refused = false,
    invalidate = 'never',
    opening = false,
    sameDocument = false,
    localResume = false,
    composeBeforePaint = false,
    focusMoved = false,
  } = {},
) {
  let session: typeof shown = shown;
  let intent = 1;
  let epoch = 1;
  let composing = false;
  let confirmations = 0;
  const revealed: number[] = [];
  const errors: string[] = [];
  let allow: (value: { allowed: boolean }) => void = () => undefined;
  const coordinator = {
    authorScope: 'author',
    getSessionProjection: () => session,
    readSession: () => session,
    currentSelectionIntent: () => intent,
    isSelectionCurrent: (value: number) => value === intent,
    capture: () => {
      const start = epoch;
      return { isCurrent: () => start === epoch };
    },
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
  let focused = 0;
  // The control that asked to edit again holds the focus.
  const page = { activeElement: {} as object, body: {} };
  globalThis.window = {
    innerWidth: 100,
    innerHeight: 100,
    document: page,
    ...(localResume && {
      localStorage: { getItem: () => JSON.stringify({ sceneId: document.id, cursorSentenceIndex: 2, scrollTop: 37, textHash: 'same' }) },
    }),
  } as unknown as Window & typeof globalThis;
  globalThis.requestAnimationFrame = frame => frames.push(frame);
  const mounted: Navigation[] = [];
  const scope: Scope = {
    projectId: document.projectId,
    documentId: document.id,
    projectIdRef: { current: document.projectId },
    editorRef: {
      current: {
        revealReadingOffset: (_source: string, offset: number) => revealed.push(offset) > 0,
        revealCaret: () => revealed.push(0) > 0,
        restorePosition: (position: { cursorSentenceIndex: number }) => revealed.push(position.cursorSentenceIndex) > 0,
        isComposing: () => composing,
        focus: () => {
          focused += 1;
        },
      } as never,
    },
    setPageError: message => errors.push(message),
    onPositionMismatch: () => undefined,
    setEvidenceJump: () => undefined,
    requestPanel: () => undefined,
  };
  renderToStaticMarkup(createElement(Probe, { coordinator, scope, mounted }));
  const navigation = mounted.at(-1);
  assert.ok(navigation);
  navigation.readingRef.current = reader() as unknown as HTMLElement;
  if (opening) {
    navigation.documentOpened({
      type: 'document-opened',
      projectId: document.projectId,
      documentId: document.id,
      revision: shown.revision as never,
      intent: sameDocument ? undefined : intent,
      replaceRoute: false,
      sameDocument,
      recovery: 'clean',
    });
  } else navigation.toggleReading();
  if (invalidate === 'duringProtection') epoch += 1;
  session = { ...shown, ...change };
  if (selected) intent += 1;
  navigation.readingRef.current = null;
  allow({ allowed: true });
  await new Promise(resolve => setImmediate(resolve));
  if (focusMoved) page.activeElement = {};
  if (invalidate === 'beforePaint') epoch += 1;
  composing = composeBeforePaint;
  for (const frame of frames) frame(0);
  return { revealed, errors, confirmations, focused };
}

test('the reading position is applied only to the Revision and text it was read from', async () => {
  assert.deepEqual(await returnToEditing({}), { revealed: [5], errors: [], confirmations: 1, focused: 1 });
  for (const change of [{ revision: { id: 'revision-2' } }, { markdown: '追記\n一段落目\n二段落目' }]) {
    const result = await returnToEditing(change);
    assert.deepEqual(result.revealed, []);
    assert.equal(result.errors.length, 1);
  }
});

test('returning to editing leaves the focus that another operation took', async () => {
  assert.deepEqual(await returnToEditing({}, { focusMoved: true }), { revealed: [5], errors: [], confirmations: 1, focused: 0 });
});

test('a later selection or a refused confirmation keeps the reading view', async () => {
  assert.deepEqual(await returnToEditing({}, { selected: true }), { revealed: [], errors: [], confirmations: 0, focused: 0 });
  assert.deepEqual(await returnToEditing({}, { refused: true }), { revealed: [], errors: [], confirmations: 1, focused: 0 });
});

test('reopening identical text invalidates previous navigation work even with the same selection intent', async () => {
  const dropped = { revealed: [], errors: [], confirmations: 0, focused: 0 };
  assert.deepEqual(await returnToEditing({}, { invalidate: 'duringProtection' }), dropped);
  assert.deepEqual(await returnToEditing({}, { invalidate: 'beforePaint' }), { ...dropped, confirmations: 1 });
  assert.deepEqual(await returnToEditing({}, { opening: true }), { ...dropped, revealed: [0] });
  assert.deepEqual(await returnToEditing({}, { opening: true, invalidate: 'beforePaint' }), dropped);
});

function ResumeProbe({
  coordinator,
  scope,
  onNavigation,
}: {
  coordinator: WorkspaceAuthoringCoordinator;
  scope: Scope;
  onNavigation: (navigation: Navigation) => void;
}) {
  onNavigation(useManuscriptNavigation(coordinator, scope));
  return null;
}

/** Keep the editor mounted while the same author loses and regains authentication before the next frame. */
async function resumeWriting(alreadyOpen: boolean, timing: 'normal' | 'reauthenticated' | 'refreshed' | 'composing') {
  const position = { kind: 'writing' as const, cursorSentenceIndex: 2, scrollTop: 37 };
  const opened = {
    type: 'document-opened' as const,
    projectId: document.projectId,
    documentId: document.id,
    revision: shown.revision as never,
    intent: 1,
    replaceRoute: false,
    sameDocument: false,
    recovery: 'clean' as const,
  };
  let epoch = 0;
  let composing = false;
  let navigation: Navigation;
  let selection: Promise<boolean> | undefined;
  const coordinator = {
    authorScope: 'author',
    readSession: () => shown,
    selection: () => document,
    beginSelection: () => 1,
    currentSelectionIntent: () => 1,
    isSelectionCurrent: (intent: number) => intent === 1,
    isSessionBlocked: () => false,
    capture: () => {
      const start = epoch;
      return { isCurrent: () => start === epoch };
    },
    selectDocument: async (command: Parameters<WorkspaceAuthoringCoordinator['selectDocument']>[0]) => {
      command.onProtected?.(command.intent);
      if (!command.alreadyOpen) {
        epoch += 1;
        navigation.documentOpened(opened);
      }
      command.onSettled?.(command.intent);
      return { opened: true, current: true, blocked: null };
    },
  } as unknown as WorkspaceAuthoringCoordinator;
  const scope: Scope = {
    projectId: document.projectId,
    documentId: alreadyOpen ? document.id : 'other',
    projectIdRef: { current: document.projectId },
    editorRef: { current: { isComposing: () => composing } as never },
    setPageError: assert.fail,
    onPositionMismatch: assert.fail,
    setEvidenceJump: () => undefined,
    requestPanel: () => undefined,
  };
  let refreshed = false;
  const applied: boolean[] = [];
  const onNavigation = (next: Navigation) => {
    navigation = next;
    if (!selection) selection = navigation.selectDocument(document.id, position);
    else if (timing !== 'normal' && !refreshed) {
      if (timing === 'composing') composing = true;
      else epoch += 1;
      refreshed = true;
      if (timing === 'refreshed') navigation.documentOpened({ ...opened, sameDocument: true, intent: undefined });
      // Render once more with the same mounted editor, as the shell does when authentication resumes.
      navigation.setReading(false);
    } else if (navigation.writingContinue) {
      assert.equal(navigation.writingContinue.position, position);
      applied.push(navigation.consumeWritingContinue(position));
    }
  };
  renderToStaticMarkup(createElement(ResumeProbe, { coordinator, scope, onNavigation }));
  assert.equal(await selection, true);
  return applied;
}

test('explicit writing resume belongs to the target session and cannot be rebound by a refresh after reauthentication', async () => {
  for (const alreadyOpen of [false, true]) {
    assert.deepEqual(await resumeWriting(alreadyOpen, 'normal'), [true]);
    assert.deepEqual(await resumeWriting(alreadyOpen, 'reauthenticated'), [false]);
    assert.deepEqual(await resumeWriting(alreadyOpen, 'refreshed'), [false]);
  }
});

test('explicit writing resume is discarded when an IME composition starts before application', async () => {
  for (const alreadyOpen of [false, true]) {
    assert.deepEqual(await resumeWriting(alreadyOpen, 'composing'), [false]);
  }
});

test('a refreshed open editor keeps its current position instead of applying the stored resume', async () => {
  assert.deepEqual(await returnToEditing({}, { opening: true, sameDocument: true, localResume: true }), {
    revealed: [],
    errors: [],
    confirmations: 0,
    focused: 0,
  });
});

test('a local writing position cannot overwrite a composition started before paint', async () => {
  const opened = { opening: true, localResume: true };
  assert.deepEqual(await returnToEditing({}, opened), { revealed: [2], errors: [], confirmations: 0, focused: 0 });
  assert.deepEqual(await returnToEditing({}, { ...opened, composeBeforePaint: true }), {
    revealed: [],
    errors: [],
    confirmations: 0,
    focused: 0,
  });
});
