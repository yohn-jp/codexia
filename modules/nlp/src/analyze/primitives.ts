import type { SnapshotId } from '@codexia/contracts';
import { displayText } from '@codexia/contracts/manuscript';
import type { NlpTokenizerCapability } from '../contracts.js';
import { splitIntoSentenceOffsets } from '../sentenceSplit.js';
import type { MorphologyAnalysis, MorphToken, SentenceSpan } from '../tokenizer/types.js';

export function assignTokensToSentences(text: string, tokens: MorphToken[]): SentenceSpan[] {
  const offsets = splitIntoSentenceOffsets(text);
  const sentences: SentenceSpan[] = [];
  let tokenIndex = 0;
  for (const { start, end } of offsets) {
    while (tokenIndex < tokens.length && tokens[tokenIndex].start < start) tokenIndex++;
    const from = tokenIndex;
    while (tokenIndex < tokens.length && tokens[tokenIndex].start < end) tokenIndex++;
    sentences.push({ start, end, text: text.slice(start, end), tokens: tokens.slice(from, tokenIndex) });
  }
  return sentences;
}

export function buildMorphologyAnalysis(text: string, tokens: MorphToken[]): MorphologyAnalysis {
  return { text, tokens, sentences: assignTokensToSentences(text, tokens) };
}

/**
 * ルビ記法を除いた表示本文を解析し、位置だけを原稿のUTF-16位置へ戻す。
 * `text` は原稿のまま、語の表層形と文の本文は表示本文になる。
 */
export async function analyzeDisplayText(
  tokenizer: NlpTokenizerCapability,
  source: string,
  snapshot: SnapshotId,
  signal: AbortSignal,
): Promise<MorphologyAnalysis> {
  const display = displayText(source);
  const analysis = await tokenizer.analyze(display.text, snapshot, signal);
  if (display.text === source) return analysis;
  const atSource = <T extends { start: number; end: number }>(item: T): T => ({ ...item, ...display.sourceRange(item.start, item.end) });
  return {
    text: source,
    tokens: analysis.tokens.map(atSource),
    sentences: analysis.sentences.map(sentence => ({ ...atSource(sentence), tokens: sentence.tokens.map(atSource) })),
  };
}
