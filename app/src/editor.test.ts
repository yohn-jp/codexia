import assert from 'node:assert/strict';
import test from 'node:test';
import { redo, undo } from '@codemirror/commands';
import { EditorState, Text, type Transaction } from '@codemirror/state';
import { endFileScope, setFileScope } from '@vanilla-extract/css/fileScope';
import { resolveBracketInput } from './editor/cm/bracketLogic';
import { dispatchManuscriptTransactions, manuscriptHistory, replaceManuscript } from './editor/cm/editability';
import { ellipsisNormalizeExtension, normalizeEllipsisInsert } from './editor/cm/ellipsisNormalize';
import {
  assignShortcut,
  BUILTIN_PALETTE,
  defaultEntryLabel,
  entryForShortcut,
  normalizePaletteSettings,
  paletteSettings,
  planPaletteInsert,
  shortcutFromEvent,
  storePaletteSettings,
} from './editor/palette';
import { normalizeTypographyPresets, normalizeTypographySettings, parseFontSizeInput, withTypographyPreset } from './editor/typography';

// The Node/tsx test does not run Vite's vanilla-extract transform: evaluate the ruby styles in their file scope first.
setFileScope('src/editor/ruby.css.ts', '@codexia/app');
try {
  await import('./editor/ruby.css');
} finally {
  endFileScope();
}
const { documentBody, replaceDocumentBody } = await import('./editor/ruby');

test('writing input retains Japanese bracket pairing and skips an existing closer', () => {
  const empty = Text.of(['']);
  assert.deepEqual(resolveBracketInput(empty, 0, 0, '「'), { insert: '「」', cursor: 1 });
  assert.deepEqual(resolveBracketInput(Text.of(['」']), 0, 0, '「'), { insert: '「', cursor: 1 });
  assert.deepEqual(resolveBracketInput(Text.of(['」']), 0, 0, '」'), { insert: '', cursor: 1 });
  assert.equal(resolveBracketInput(empty, 0, 0, 'あ'), null);
});

test("single ellipses normalize to the source's two-character form", () => {
  assert.equal(normalizeEllipsisInsert('', '…', ''), '……');
  assert.equal(normalizeEllipsisInsert('前', '…', '後'), '……');
  assert.equal(normalizeEllipsisInsert('', '……', ''), '……');
});

test('typing after a complete ellipsis pair does not duplicate either character', () => {
  const state = EditorState.create({ doc: '前……後', extensions: [ellipsisNormalizeExtension()] });
  const updated = state.update({ changes: { from: 3, insert: 'y' } }).state;
  assert.equal(updated.doc.toString(), '前……y後');
});

test('normalizing an ellipsis preserves the input event and the caret for the next character', () => {
  for (const userEvent of ['input.type', 'input.paste', 'input.type.compose.end']) {
    const state = EditorState.create({ doc: '前後', selection: { anchor: 1 }, extensions: [ellipsisNormalizeExtension()] });
    const input = state.update(state.replaceSelection('…'), { userEvent });
    assert.equal(input.newDoc.toString(), '前……後');
    assert.equal(input.newSelection.main.head, 3);
    assert.equal(input.isUserEvent(userEvent), true);
    assert.equal(input.state.update(input.state.replaceSelection('次')).newDoc.toString(), '前……次後');
  }
});

test('external manuscript sync preserves the persisted ellipsis spelling', () => {
  const state = EditorState.create({ doc: '旧稿', extensions: [ellipsisNormalizeExtension()] });
  const updated = replaceManuscript(state, '以前…の原稿')[1].state;
  assert.equal(updated.doc.toString(), '以前…の原稿');
});

test('replacing a manuscript clears the old selection before the next input', () => {
  for (const selection of [{ anchor: 2 }, { anchor: 0, head: 2 }, { anchor: 2, head: 0 }]) {
    const state = EditorState.create({ doc: '旧稿', selection });
    const restored = replaceManuscript(state, '復元した本文')[1].state;
    assert.equal(restored.update(restored.replaceSelection('追記')).newDoc.toString(), '追記復元した本文');
  }
});

test('replacing a manuscript drops the undo and redo history of the old text', () => {
  let state = EditorState.create({ doc: 'ABC', extensions: [manuscriptHistory()] });
  const target = () => ({
    state,
    dispatch: (transaction: Transaction) => {
      state = transaction.state;
    },
  });
  state = state.update({ changes: { from: 0, to: 1 }, userEvent: 'delete' }).state;
  state = state.update({ changes: { from: 2, insert: 'D' }, userEvent: 'input.type' }).state;
  assert.equal(undo(target()), true);

  state = replaceManuscript(state, 'NEW')[1].state;
  assert.equal(undo(target()), false);
  assert.equal(redo(target()), false);
  state = state.update({ changes: { from: 3, insert: '追記' }, userEvent: 'input.type' }).state;
  assert.equal(undo(target()), true);
  assert.equal(state.doc.toString(), 'NEW');
  assert.equal(undo(target()), false);
});

test('read-only editor rejects local transactions but permits external sync', () => {
  let state = EditorState.create({ doc: '本文', extensions: [EditorState.readOnly.of(true)] });
  const view = {
    update(transactions: readonly Transaction[]) {
      for (const transaction of transactions) state = transaction.state;
    },
  };
  dispatchManuscriptTransactions([state.update({ changes: { from: 2, insert: '入力' }, userEvent: 'input.type' })], view);
  dispatchManuscriptTransactions([state.update({ changes: { from: 2, insert: '……' }, filter: false })], view);
  assert.equal(state.doc.toString(), '本文');
  dispatchManuscriptTransactions([state.update({ selection: { anchor: 2 } })], view);
  assert.equal(state.selection.main.head, 2);
  dispatchManuscriptTransactions(replaceManuscript(state, '同期'), view);
  assert.equal(state.doc.toString(), '同期');
});

test('frontmatter bytes are kept around the manuscript body', () => {
  const document = '---\ntitle: 試験\n---\n\n本文\n';
  assert.deepEqual(documentBody(document), { prefix: '---\ntitle: 試験\n---\n\n', body: '本文\n' });
  assert.equal(replaceDocumentBody(document, '新しい本文'), '---\ntitle: 試験\n---\n\n新しい本文');
});

test('palette entries wrap or replace the selection and keep the cursor where writing continues', () => {
  const quotes = BUILTIN_PALETTE.find(entry => entry.id === 'quotes');
  const paragraph = BUILTIN_PALETTE.find(entry => entry.id === 'paragraph');
  assert.ok(quotes && paragraph);
  assert.deepEqual(planPaletteInsert('本文', 0, 2, quotes), { from: 0, to: 2, insert: '「本文」', cursor: 3 });
  assert.equal(planPaletteInsert('本文', 0, 2, paragraph).insert, '\n\n');
});

test('an unnamed palette entry is labelled by whole characters', () => {
  assert.equal(defaultEntryLabel('一二三四五六七𠮟', '八'), '一二三四五六七𠮟');
});

test('palette shortcuts require Alt, move between entries and ignore invalid stored values', () => {
  const key = { code: 'KeyV', altKey: true, ctrlKey: false, metaKey: false, shiftKey: true, getModifierState: () => false };
  assert.equal(shortcutFromEvent(key), 'Alt+Shift+V');
  assert.equal(shortcutFromEvent({ ...key, altKey: false, ctrlKey: true }), null);
  assert.equal(shortcutFromEvent({ ...key, ctrlKey: true }), null);
  assert.equal(shortcutFromEvent({ ...key, getModifierState: () => true }), null);
  assert.equal(shortcutFromEvent({ ...key, shiftKey: false, code: 'KeyD' }), null);
  assert.deepEqual(normalizePaletteSettings({ shortcuts: { x: 'Alt+F', y: 'Ctrl+Alt+1' } }).shortcuts, {});
  const stored = normalizePaletteSettings({ custom: [{ id: 'x', label: '定型', before: '文' }, { id: 1 }], shortcuts: { x: 'Alt+1' } });
  assert.equal(stored.custom.length, 1);
  assert.equal(entryForShortcut(stored, 'Alt+1')?.id, 'x');
  const moved = assignShortcut(stored, 'quotes', 'Alt+1');
  assert.deepEqual(moved.shortcuts, { quotes: 'Alt+1' });
});

test('named typography presets replace the same name and normalize stored values', () => {
  const values = normalizeTypographySettings({ fontSize: 20 });
  const saved = withTypographyPreset(withTypographyPreset([], '推敲', values), '推敲', { ...values, fontSize: 22 });
  assert.deepEqual(
    saved.map(preset => [preset.name, preset.values.fontSize]),
    [['推敲', 22]],
  );
  assert.equal(normalizeTypographyPresets([{ name: '壊れた値', values: { fontSize: 100 } }, { name: '' }])[0]?.values.fontSize, 16);
});

test('a palette change that the browser cannot save still drives the shortcuts', () => {
  const previous = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
    },
  } as unknown as Window & typeof globalThis;
  try {
    storePaletteSettings(assignShortcut(paletteSettings(), 'quotes', 'Alt+1'));
    assert.equal(entryForShortcut(paletteSettings(), 'Alt+1')?.id, 'quotes');
  } finally {
    globalThis.window = previous;
  }
});

test('typography preferences retain source ranges and reject invalid values', () => {
  assert.deepEqual(normalizeTypographySettings({ fontSize: 100, lineHeight: 0, letterSpacing: 0.08, fontFamily: 'mincho' }), {
    fontSize: 16,
    lineHeight: 1.8,
    letterSpacing: 0.08,
    maxWidth: 960,
    fontFamily: 'mincho',
  });
  assert.deepEqual(normalizeTypographySettings(null), {
    fontSize: 16,
    lineHeight: 1.8,
    letterSpacing: 0,
    maxWidth: 960,
    fontFamily: 'gothic',
  });
  assert.equal(normalizeTypographySettings({ maxWidth: 100 }).maxWidth, 960);
});

test('font size input stays a draft until it is a whole number in range', () => {
  assert.equal(parseFontSizeInput('20'), 20);
  assert.equal(parseFontSizeInput('14'), 14);
  for (const draft of ['', '2', '25', '1.5', '-16', 'e', '１８']) assert.equal(parseFontSizeInput(draft), null);
});

test('deleting either half of an ellipsis pair leaves one character', () => {
  for (const [from, userEvent] of [
    [2, 'delete.backward'],
    [1, 'delete.forward'],
  ] as const) {
    const state = EditorState.create({ doc: '前……後', extensions: [ellipsisNormalizeExtension()] });
    const edit = state.update({ changes: { from, to: from + 1 }, userEvent });
    assert.equal(edit.newDoc.toString(), '前…後');
  }
});
