import assert from 'node:assert/strict';
import test from 'node:test';
import { planBouten, planRuby, rubyDraft } from './markupEdits';

const apply = (line: string, edit: { from: number; to: number; insert: string } | null) =>
  edit && line.slice(0, edit.from) + edit.insert + line.slice(edit.to);

test('ruby is added to a selection and an existing ruby is edited as a whole', () => {
  const draft = rubyDraft('彼は東京へ', 2, 4);
  assert.deepEqual(draft, { from: 2, to: 4, base: '東京', reading: '' });
  assert.equal(draft && apply('彼は東京へ', planRuby('彼は東京へ', draft, '東京', 'とうきょう')), '彼は｜東京《とうきょう》へ');

  const existing = '彼は|東京《とうきょう》へ';
  const edit = rubyDraft(existing, 4, 4);
  assert.deepEqual(edit, { from: 2, to: 12, base: '東京', reading: 'とうきょう' });
  assert.equal(edit && apply(existing, planRuby(existing, edit, '東京', 'トーキョー')), '彼は｜東京《トーキョー》へ');
  assert.equal(rubyDraft(existing, 0, 5), null);
  assert.equal(draft && planRuby('彼は東京へ', draft, '東京', ''), null);
  assert.equal(draft && planRuby('彼は東京へ', draft, '東京', 'と》う'), null);
});

test('emphasis keeps ruby whole and refuses nesting or a split notation', () => {
  assert.equal(apply('重要な話', planBouten('重要な話', 0, 2)), '《《重要》》な話');
  const ruby = 'ある｜秘密《ひみつ》だ';
  assert.equal(apply(ruby, planBouten(ruby, 0, 4)), '《《ある｜秘密《ひみつ》》》だ');
  assert.equal(planBouten('《《重要》》な話', 2, 3), null);
  assert.equal(planBouten('《《重要》》な話', 3, 8), null);
  assert.equal(planBouten('鉤《か》', 0, 2), null);
  assert.equal(planBouten('本文', 1, 1), null);
});

test('ruby stays inside emphasis or outside it and never splits its notation', () => {
  const line = '前《《重要》》後';
  for (const [from, to] of [
    [0, 4],
    [4, 7],
    [2, 2],
    [0, 9],
  ] as const) {
    assert.equal(rubyDraft(line, from, to), null, `${from}-${to}`);
  }
  const inside = rubyDraft(line, 3, 5);
  assert.equal(inside && apply(line, planRuby(line, inside, '重要', 'じゅうよう')), '前《《｜重要《じゅうよう》》》後');
});
