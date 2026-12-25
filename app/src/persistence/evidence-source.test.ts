import assert from 'node:assert/strict';
import test from 'node:test';
import { evidencePositionLabel, evidenceRangeLabel, orphanedLabel, quoteSourceLabel, revealableEvidence } from './evidence-source';

const anchor = { documentId: 'doc', revisionId: 'v2', status: 'confirmed' as const, fromUtf16: 0, toUtf16: 2 };
const source = {
  revisionId: 'v2',
  fromUtf16: 0,
  toUtf16: 2,
  quoteSha256: 'a'.repeat(64),
  status: 'confirmed' as const,
  historical: false,
};

test('a current quote is shown at the open Revision and can be selected', () => {
  assert.equal(evidencePositionLabel(anchor, 'doc', 'v2', true), '表示中の保存済みRevision');
  assert.equal(evidencePositionLabel(anchor, 'doc', 'v2', false), '保存済みRevision · 原稿に未保存の変更あり');
  assert.equal(quoteSourceLabel(source), '根拠の位置と同じRevision');
  assert.equal(revealableEvidence({ anchor, quote: '大阪', quoteSource: source }), true);
});

test('a quote of a past Revision is not presented or selected as the current position', () => {
  const past = { ...source, revisionId: 'v1', status: 'proposed' as const, historical: true };
  const orphaned = { ...anchor, status: 'orphaned' as const, toUtf16: 0 };
  assert.equal(evidencePositionLabel(orphaned, 'doc', 'v2', true), '本文から削除 · 現在の位置はありません');
  assert.equal(quoteSourceLabel(past), '過去の版からの引用 · 現在の本文の位置ではありません');
  assert.equal(revealableEvidence({ anchor: orphaned, quote: '東京', quoteSource: past }), false);
  assert.equal(revealableEvidence({ anchor, quote: '東京', quoteSource: past }), false);
});

test('an unknown source is reported and nothing is selected', () => {
  assert.equal(quoteSourceLabel(null), '出典を確認できません');
  assert.equal(revealableEvidence({ anchor, quote: '', quoteSource: null }), false);
  assert.equal(revealableEvidence({ anchor, quote: '大阪', quoteSource: null }), false);
});

test('an anchor of another document or an earlier Revision is named as such', () => {
  assert.equal(evidencePositionLabel(anchor, 'other', 'v2', true), '別の文書の保存済みRevision');
  assert.equal(evidencePositionLabel(anchor, 'doc', 'v3', true), '過去の保存済みRevision');
});

test('an orphaned anchor that keeps a range is unresolved, not reported as removed', () => {
  const kept = { ...anchor, status: 'orphaned' as const };
  assert.equal(orphanedLabel(0, 2), '位置未確定');
  assert.equal(evidencePositionLabel(kept, 'doc', 'v2', true), '位置未確定 · 保存済みの範囲は現在の位置ではありません');
  assert.equal(evidenceRangeLabel(kept), '0–2（未確認の範囲）');
  assert.equal(evidenceRangeLabel({ ...kept, toUtf16: 0 }), 'なし');
  assert.equal(revealableEvidence({ anchor: kept, quote: '大阪', quoteSource: source }), false);
});
