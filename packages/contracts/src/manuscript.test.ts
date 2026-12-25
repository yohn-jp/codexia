import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayText } from './manuscript.js';

test('display text drops ruby and emphasis notation and maps ranges back to the manuscript', () => {
  const source = '𠮷は|吉野《よしの》家へ。《《｜彼《かれ》も》》。';
  const display = displayText(source);
  assert.equal(display.text, '𠮷は吉野家へ。彼も。');
  const slice = (word: string) => {
    const at = display.text.indexOf(word);
    const range = display.sourceRange(at, at + word.length);
    return source.slice(range.start, range.end);
  };
  assert.equal(slice('吉野'), '吉野');
  assert.equal(slice('吉野家'), '|吉野《よしの》家');
  assert.equal(slice('彼も'), '｜彼《かれ》も');
  assert.equal(slice('は吉野'), 'は|吉野《よしの》');
  assert.equal(slice('へ'), 'へ');
  assert.equal(displayText('|a《'.repeat(3)).text, '|a《'.repeat(3));
});

test('emphasis notation does not cross a line break', () => {
  const source = '《《朝の\n庭》》';
  assert.equal(displayText(source).text, source);
});
