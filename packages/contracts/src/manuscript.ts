import { parse } from 'yaml';

interface ManuscriptMarkdown {
  metadata: Record<string, unknown>;
  prefix: string;
  body: string;
}

/** A closed YAML mapping is metadata. Other leading thematic breaks belong to the manuscript. */
export function splitManuscriptMarkdown(
  content: string,
  { allowYamlDocumentEnd = false }: { allowYamlDocumentEnd?: boolean } = {},
): ManuscriptMarkdown {
  const opening = /^---[ \t]*\r?\n/.exec(content);
  if (!opening) return { metadata: {}, prefix: '', body: content };

  const delimiter = allowYamlDocumentEnd ? /^(?:---|\.\.\.)[ \t]*\r?$/gm : /^---[ \t]*\r?$/gm;
  delimiter.lastIndex = opening[0].length;
  const closing = delimiter.exec(content);
  if (!closing) return { metadata: {}, prefix: '', body: content };

  let metadata: unknown;
  try {
    metadata = parse(content.slice(opening[0].length, closing.index));
  } catch {
    return { metadata: {}, prefix: '', body: content };
  }
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return { metadata: {}, prefix: '', body: content };

  let bodyStart = closing.index + closing[0].length;
  if (content.startsWith('\r\n', bodyStart)) bodyStart += 2;
  else if (content.startsWith('\n', bodyStart)) bodyStart += 1;
  return { metadata: metadata as Record<string, unknown>, prefix: content.slice(0, bodyStart), body: content.slice(bodyStart) };
}

// Core projects native PostgreSQL documents at documents/<documentId>.md.
export const NATIVE_DOCUMENT_PATH = /^documents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.md$/u;

/** The manuscript ID that scene context reports for a body file, or null for a path that is not a manuscript. */
export function manuscriptIdForPath(filePath: string): string | null {
  const nativeId = NATIVE_DOCUMENT_PATH.exec(filePath)?.[1];
  // Keep the legacy manuscript ID namespace unchanged and separate from native IDs.
  if (nativeId) return `doc-ms-${nativeId}`;
  if (!filePath.startsWith('manuscript/') || !filePath.endsWith('.md')) return null;
  return filePath
    .replace(/^manuscript\//, 'ms-')
    .replace(/\//g, '-')
    .replace(/\.md$/, '');
}

/** `slice` bounds for [start, end), widened where an edge would split a surrogate pair. */
export function codePointRange(text: string, start: number, end: number): [number, number] {
  // codePointAt exceeds U+FFFF only on the leading half of a pair.
  const splitsPair = (index: number) => index > 0 && (text.codePointAt(index - 1) ?? 0) > 0xffff;
  const from = Math.max(0, splitsPair(start) ? start - 1 : start);
  const to = Math.min(text.length, splitsPair(end) ? end + 1 : end);
  return [from, to];
}

/*
 * ルビ・傍点の記法。公開、書き出し、検索、語句抽出はこの解釈を共有する。
 * どちらの走査も次の区切り文字で止まるため、閉じていない入力が続いても後戻りが増えない。
 */
export const RUBY_PATTERN = /[|｜]([^《|\n｜]+?)《([^《》\n]+)》/g;
/**
 * 傍点の中身はルビを含められるため、読みの《…》は一まとまりとして扱う。二つの選択肢は先頭の文字が重ならない。
 * ルビと同じく行をまたがない。
 */
export const BOUTEN_PATTERN = /《《((?:[^《》\n]|《[^《》\n]+》)+)》》/g;

/** `start` は原稿のUTF-16位置。 */
export type ManuscriptMarkupNode =
  | { kind: 'text'; value: string; start: number }
  | { kind: 'ruby'; base: string; reading: string; start: number; end: number }
  | { kind: 'bouten'; children: ManuscriptMarkupNode[]; start: number; end: number };

export function parseManuscriptMarkup(source: string, offset = 0): ManuscriptMarkupNode[] {
  const nodes: ManuscriptMarkupNode[] = [];
  let cursor = 0;
  const pushText = (to: number) => {
    if (to > cursor) nodes.push({ kind: 'text', value: source.slice(cursor, to), start: offset + cursor });
  };
  for (const match of source.matchAll(new RegExp(`${RUBY_PATTERN.source}|${BOUTEN_PATTERN.source}`, 'g'))) {
    const [whole, base, reading, emphasized] = match;
    pushText(match.index);
    const start = offset + match.index;
    const end = start + whole.length;
    nodes.push(
      emphasized === undefined
        ? { kind: 'ruby', base: base ?? '', reading: reading ?? '', start, end }
        : // 「《《」の2文字分を飛ばした位置から中身が始まる。
          { kind: 'bouten', children: parseManuscriptMarkup(emphasized, start + 2), start, end },
    );
    cursor = match.index + whole.length;
  }
  pushText(source.length);
  return nodes;
}

export interface DisplayText {
  /** 記法とルビの読みを除いた表示本文。 */
  text: string;
  /**
   * 表示本文の [start, end) に対応する原稿の範囲。
   * ルビや傍点の境界をまたぐ範囲は、記法が欠けないように記法全体まで広げる。
   */
  sourceRange(start: number, end: number): { start: number; end: number };
}

interface DisplayRun {
  at: number;
  source: number;
  length: number;
  /** この文字を囲む記法。外側から順に持つ。 */
  markup: ReadonlyArray<{ start: number; end: number }>;
}

export function displayText(source: string): DisplayText {
  const runs: DisplayRun[] = [];
  let text = '';
  const append = (value: string, at: number, markup: DisplayRun['markup']) => {
    runs.push({ at: text.length, source: at, length: value.length, markup });
    text += value;
  };
  const visit = (nodes: ManuscriptMarkupNode[], markup: DisplayRun['markup']) => {
    for (const node of nodes) {
      if (node.kind === 'text') append(node.value, node.start, markup);
      // 親文字は区切りの「|」1文字の直後から始まる。
      else if (node.kind === 'ruby') append(node.base, node.start + 1, [...markup, node]);
      else visit(node.children, [...markup, node]);
    }
  };
  visit(parseManuscriptMarkup(source), []);
  const runAt = (position: number) => {
    let low = 0;
    let high = runs.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((runs[middle]?.at ?? 0) <= position) low = middle;
      else high = middle - 1;
    }
    return runs[low];
  };
  const sourceAt = (run: DisplayRun, position: number) => run.source + Math.min(position - run.at, run.length);
  return {
    text,
    sourceRange(start, end) {
      const first = runAt(start);
      if (!first) return { start: 0, end: 0 };
      const from = sourceAt(first, start);
      if (end <= start) return { start: from, end: from };
      const last = runAt(end - 1) ?? first;
      const to = sourceAt(last, end - 1) + 1;
      // 両端に共通しない最も外側の記法は、途中で切らずに丸ごと含める。
      let shared = 0;
      while (first.markup[shared] && first.markup[shared] === last.markup[shared]) shared++;
      return { start: first.markup[shared]?.start ?? from, end: last.markup[shared]?.end ?? to };
    },
  };
}

/** Comparison key of a reading (UX-CONTRACT S-14). It never replaces manuscript or candidate text. */
export function readingKey(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u30a1-\u30f6]/gu, character => String.fromCharCode(character.charCodeAt(0) - 0x60))
    .normalize('NFC');
}
