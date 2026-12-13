import { buildGlobalRegex, buildLineSpacingMatcher } from './rulesEvaluator.js';
import type { LintRule, RegexSequenceRule } from './types.js';

function applyRegexSequenceRules(text: string, rules: RegexSequenceRule[]): string {
  let result = text;
  for (const rule of rules) {
    const regex = buildGlobalRegex(rule.pattern, rule.flags);
    result = result.replace(regex, rule.replacement);
  }
  return result;
}

/** ブロック開始行（会話文など）の前後に空行を1行だけ確保する。 */
function insertLineSpacing(lines: string[], isBlockStart: (line: string) => boolean): string[] {
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isStart = isBlockStart(line);

    if (isStart && out.length > 0 && out[out.length - 1].trim() !== '') {
      out.push('');
    }

    out.push(line);

    const next = lines[i + 1];
    if (isStart && next !== undefined && next.trim() !== '') {
      out.push('');
    }
  }

  return out;
}

/** 2行以上連続する空行を1行の空行に畳む。 */
function collapseBlankRuns(lines: string[]): string[] {
  const out: string[] = [];
  let blankRun = 0;

  for (const line of lines) {
    if (line.trim() === '') {
      blankRun++;
      if (blankRun <= 1) out.push(line);
    } else {
      blankRun = 0;
      out.push(line);
    }
  }

  return out;
}

/** 先頭・末尾の空行を除去する。 */
function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start++;
  while (end > start && lines[end - 1].trim() === '') end--;
  return lines.slice(start, end);
}

/**
 * ルールに基づいて本文を自動整形する純粋関数。
 *
 * - regex_sequence ルール: マッチ箇所を置換で修正する（例: 三点リーダー1片を2つに揃える）。
 * - line_spacing ルール: 対象行の前後に空行を1行確保する（例: 会話文の前後）。
 *   line_spacingルールの有無によらず、連続空行の正規化・先頭末尾の空行trimは常に行う。
 */
export function transformText(text: string, rules: LintRule[]): string {
  const regexSequenceRules = rules.filter(rule => rule.kind === 'regex_sequence');
  const lineSpacingRules = rules.filter(rule => rule.kind === 'line_spacing');

  const afterRegexFixes = applyRegexSequenceRules(text, regexSequenceRules);

  const lineMatchers = lineSpacingRules.map(buildLineSpacingMatcher);
  const isBlockStart = (line: string) => lineMatchers.some(matches => matches(line));
  const lines = afterRegexFixes.split('\n');
  const withSpacing = insertLineSpacing(lines, isBlockStart);
  const collapsed = collapseBlankRuns(withSpacing);

  return trimBlankEdges(collapsed).join('\n');
}
