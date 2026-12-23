import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Token } from '@codexia/module-nlp';
import { mineFrequentPhrases } from './phraseMining.js';

const sentence = (...surfaces: string[]) => ({
  tokens: surfaces.map((surface): Token => ({ surface, baseForm: surface, pos: '名詞' }) as Token),
});
const repeated = (...surfaces: string[]) => [1, 2, 3].map(() => sentence(...surfaces));
const summary = (sentences: ReturnType<typeof sentence>[]) =>
  mineFrequentPhrases(sentences).map(({ phrase, sentenceIndices }) => [phrase, sentenceIndices] as const);

test('別の文に独立して現れるフレーズは文字列が包含関係でも両方報告する', () => {
  for (const [short, long] of [
    [
      ['学生', '時代'],
      ['大学生', '時代'],
    ],
    [
      ['学校', '行事'],
      ['小学校', '行事'],
    ],
  ]) {
    assert.deepEqual(
      new Map(summary([...repeated(...short), ...repeated(...long)])),
      new Map([
        [short.join(''), [1, 2, 3]],
        [long.join(''), [4, 5, 6]],
      ]),
    );
  }
});

test('すべての出現が長い語列の内側にあるフレーズは除去する', () => {
  assert.deepEqual(summary(repeated('青', '空', '公園')), [['青空公園', [1, 2, 3]]]);
});

test('形態素の区切りが異なる語列は合算しない', () => {
  assert.deepEqual(summary([sentence('東京', '都庁'), sentence('東京都', '庁'), sentence('東京', '都庁')]), []);
});
