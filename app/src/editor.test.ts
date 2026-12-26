import assert from 'node:assert/strict';
import test from 'node:test';
import { redo, undo } from '@codemirror/commands';
import { EditorState, Text, type Transaction } from '@codemirror/state';
import { endFileScope, setFileScope } from '@vanilla-extract/css/fileScope';
import { resolveBracketInput } from './editor/cm/bracketLogic';
import { dispatchManuscriptTransactions, manuscriptHistory, replaceManuscript } from './editor/cm/editability';
import { ellipsisNormalizeExtension, normalizeEllipsisInsert } from './editor/cm/ellipsisNormalize';
import { normalizeTypographySettings, parseFontSizeInput } from './editor/typography';
import { planWritingSymbol } from './editor/writingSymbols';

// The Node/tsx test does not run Vite's vanilla-extract transform: evaluate the ruby styles in their file scope first.
setFileScope('src/editor/ruby.css.ts', '@codexia/app');
try {
  await import('./editor/ruby.css');
} finally {
  endFileScope();
}
const { documentBody, parseRubySegments, replaceDocumentBody } = await import('./editor/ruby');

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

test("ruby parsing keeps the source's explicit Aozora syntax and frontmatter bytes", () => {
  const segments = parseRubySegments('彼は|東京《とうきょう》へ行く。');
  assert.deepEqual(
    segments.map(segment => (segment.kind === 'ruby' ? [segment.base, segment.reading] : segment.value)),
    ['彼は', ['東京', 'とうきょう'], 'へ行く。'],
  );
  const fullwidth = parseRubySegments('｜東京《とうきょう》');
  assert.equal(fullwidth.length, 1);
  assert.equal(fullwidth[0]?.kind === 'text' && fullwidth[0].value, '｜東京《とうきょう》');
  const document = '---\ntitle: 試験\n---\n\n本文\n';
  assert.deepEqual(documentBody(document), { prefix: '---\ntitle: 試験\n---\n\n', body: '本文\n' });
  assert.equal(replaceDocumentBody(document, '新しい本文'), '---\ntitle: 試験\n---\n\n新しい本文');
});

test('mobile writing symbols wrap selected text and preserve the cursor inside quotes', () => {
  assert.deepEqual(planWritingSymbol('本文', 0, 2, 'quotes'), {
    from: 0,
    to: 2,
    insert: '「本文」',
    cursor: 3,
  });
  assert.equal(planWritingSymbol('本文', 2, 2, 'paragraph').insert, '\n\n');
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
