import { codePointRange, type DisplayText, displayText } from '@codexia/contracts/manuscript';
import { normalizeWithOffsets } from './terminology.js';

export type SearchMode = 'fulltext' | 'exact' | 'prefix';

export interface SearchDocument {
  path: string;
  revision: string;
  content: string;
  /** 検索対象の表示本文と、原稿位置への対応。 */
  display: DisplayText;
  normalizedPath: string;
  normalizedContent: string;
  tokens: ReadonlySet<string>;
}

export interface SearchHit {
  kind: 'document' | 'term';
  path: string;
  title: string;
  revision: string;
  score: number;
  snippet: string;
  /** 本文の一致箇所。`revision` の原稿内容に対するUTF-16位置。 */
  range?: { start: number; end: number };
  quote?: string;
  termId?: string;
  aliases?: string[];
}

export function normalizeSearchText(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

// Kana and ideographs, including supplementary Han characters such as 𠮷.
const JAPANESE = '\\u3040-\\u30ff\\u3400-\\u9fff\\uf900-\\ufaff\\p{Script=Han}';
const JAPANESE_RUN = new RegExp(`^[${JAPANESE}]+$`, 'u');
const HAS_JAPANESE = new RegExp(`[${JAPANESE}]`, 'u');

export function lexicalTokens(value: string): string[] {
  const normalized = normalizeSearchText(value);
  const output = new Set<string>();
  for (const match of normalized.matchAll(/[\p{L}\p{N}_]+/gu)) {
    const token = match[0];
    if (JAPANESE_RUN.test(token)) {
      const chars = Array.from(token);
      if (chars.length === 1) output.add(token);
      for (let index = 0; index < chars.length - 1; index += 1) output.add(chars.slice(index, index + 2).join(''));
    } else output.add(token);
  }
  return [...output];
}

export function createSearchDocument(path: string, revision: string, content: string): SearchDocument {
  const display = displayText(content);
  return {
    path,
    revision,
    content,
    display,
    normalizedPath: normalizeSearchText(path),
    normalizedContent: normalizeSearchText(display.text),
    tokens: new Set(lexicalTokens(`${path}\n${display.text}`)),
  };
}

function titleFor(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name.replace(/\.(?:md|markdown|txt|ya?ml)$/iu, '');
}

/**
 * Source positions of a match in the normalized text. Normalization never joins across a line feed, so only the
 * lines holding the match are segmented; segmenting every whole body costs more than the rest of the search.
 */
function sourceMatch(content: string, at: number, length: number): { offset: number; last: number } {
  let from = 0;
  let before = 0;
  let to = content.indexOf('\n') + 1;
  while (to) {
    const next = before + normalizeSearchText(content.slice(from, to)).length;
    if (next > at) break;
    before = next;
    from = to;
    to = content.indexOf('\n', from) + 1;
  }
  let through = to || content.length;
  let normalizedThrough = before + normalizeSearchText(content.slice(from, through)).length;
  while (normalizedThrough < at + length && through < content.length) {
    const next = content.indexOf('\n', through) + 1 || content.length;
    normalizedThrough += normalizeSearchText(content.slice(through, next)).length;
    through = next;
  }
  const offsets = normalizeWithOffsets(content.slice(from, through));
  return {
    offset: from + (offsets.starts[at - before] ?? 0),
    last: from + (offsets.ends[at - before + length - 1] ?? through - from),
  };
}

function excerpt(document: SearchDocument, query: string, tokens: readonly string[]): Pick<SearchHit, 'snippet' | 'range' | 'quote'> {
  const { display, normalizedContent } = document;
  const content = display.text;
  const matched = [query, ...tokens].find(value => value && normalizedContent.includes(value));
  if (!matched) return { snippet: content.slice(...codePointRange(content, 0, 180)).trim() };
  const at = normalizedContent.indexOf(matched);
  // NFKC may join or expand characters; the range covers every source unit of the matched graphemes.
  const { offset, last } = sourceMatch(content, at, matched.length);
  const [start, end] = codePointRange(content, offset - 70, offset + 180);
  const range = display.sourceRange(offset, last);
  return {
    snippet: `${start ? '…' : ''}${content.slice(start, end).trim()}${end < content.length ? '…' : ''}`,
    range,
    quote: document.content.slice(range.start, range.end),
  };
}

function documentScore(document: SearchDocument, title: string, query: string, tokens: readonly string[], mode: SearchMode): number {
  if (mode === 'prefix') {
    if (document.normalizedPath.startsWith(query) || title.startsWith(query)) return 80;
    if (document.normalizedContent.startsWith(query)) return 35;
    if (HAS_JAPANESE.test(query))
      return [document.normalizedPath, title, document.normalizedContent].some(value => value.includes(query)) ? 25 : 0;
    if ([...document.tokens].some(token => token.startsWith(query))) return 25;
    return 0;
  }
  if (mode === 'exact') {
    return document.normalizedPath === query || title === query ? 100 : 0;
  }
  if (document.normalizedPath === query) return 120;
  if (title === query) return 110;
  if (document.normalizedPath.includes(query) || title.includes(query)) return 85;
  if (document.normalizedContent.includes(query)) return 65;
  if (tokens.length > 0 && tokens.every(token => document.tokens.has(token))) return 30 + tokens.length;
  return 0;
}

export function searchDocuments(
  documents: Iterable<SearchDocument>,
  rawQuery: string,
  mode: SearchMode,
  limit: number,
  scope?: string,
  queryHints: readonly string[] = [],
  /** Authored titles for documents whose path carries no title. */
  titles: ReadonlyMap<string, string> = new Map(),
): SearchHit[] {
  // ルビ記法ごと貼り付けた検索語も表示本文として扱う。
  const visibleQuery = displayText(rawQuery).text;
  const query = normalizeSearchText(visibleQuery.trim());
  const tokens = lexicalTokens(visibleQuery);
  const hints = queryHints.map(normalizeSearchText).filter(hint => hint.length > 1);
  const matches: Array<{ document: SearchDocument; title: string; score: number }> = [];
  for (const document of documents) {
    if (scope && document.path !== scope && !document.path.startsWith(`${scope}/`)) continue;
    const title = titles.get(document.path) || titleFor(document.path);
    let score = documentScore(document, normalizeSearchText(title), query, tokens, mode);
    if (mode === 'fulltext' && hints.length && hints.every(hint => document.normalizedContent.includes(hint)))
      score = Math.max(score, 45 + hints.length);
    if (!score) continue;
    matches.push({ document, title, score });
  }
  matches.sort((left, right) => right.score - left.score || left.document.path.localeCompare(right.document.path));
  return matches.slice(0, limit).map(({ document, title, score }) => ({
    kind: 'document',
    path: document.path,
    title,
    revision: document.revision,
    score,
    ...excerpt(document, query, tokens),
  }));
}

export function searchTerms(
  terms: readonly { id: string; canonical: string; aliases: string[]; targetPath: string }[],
  revisions: ReadonlyMap<string, string>,
  rawQuery: string,
  mode: SearchMode,
  scope?: string,
): SearchHit[] {
  const query = normalizeSearchText(rawQuery.trim());
  const hits: SearchHit[] = [];
  for (const term of terms) {
    const revision = revisions.get(term.targetPath);
    if (!revision || (scope && term.targetPath !== scope && !term.targetPath.startsWith(`${scope}/`))) continue;
    const values = [term.canonical, ...term.aliases].map(normalizeSearchText);
    const exact = values.some(value => value === query);
    const prefix = values.some(value => value.startsWith(query));
    if ((mode === 'exact' && !exact) || (mode === 'prefix' && !prefix)) continue;
    if (mode === 'fulltext' && !exact && !prefix) continue;
    hits.push({
      kind: 'term',
      path: term.targetPath,
      title: term.canonical,
      revision,
      score: exact ? 1_000 : prefix ? 500 : 250,
      snippet: term.aliases.length ? `別名: ${term.aliases.join('、')}` : '',
      termId: term.id,
      aliases: [...term.aliases],
    });
  }
  return hits.sort(
    (left, right) =>
      right.score - left.score || left.title.localeCompare(right.title) || (left.termId ?? '').localeCompare(right.termId ?? ''),
  );
}
