import { parseManuscriptMarkup } from '@codexia/contracts/manuscript';

/** UX-CONTRACT S-14: looks a reading up among the explicit ruby of one manuscript. Offsets are source UTF-16. */
export type WorkCompletionLookup =
  | { status: 'candidates'; replace: ReplacementRange; reading: string; candidates: WorkCandidate[] }
  | { status: 'no-match'; replace: ReplacementRange; reading: string }
  | { status: 'not-applicable'; reason: 'no-reading' | 'inside-markup' | 'multiline' | 'too-long' | 'invalid-range' };

export interface ReplacementRange {
  from: number;
  to: number;
  text: string;
}

export interface WorkCandidate {
  text: string;
  reading: string;
  sources: Array<{ from: number; to: number }>;
}

const MAX_QUERY_GRAPHEMES = 64;
const MAX_CANDIDATES = 3;
const KANA = /^[\p{sc=Hiragana}\p{sc=Katakana}ーｰﾞﾟ][\u3099\u309aﾞﾟ]*$/u;
const graphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' });

/** The comparison key of a reading. It never replaces manuscript or candidate text. */
function readingKey(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u30a1-\u30f6]/gu, character => String.fromCharCode(character.charCodeAt(0) - 0x60))
    .normalize('NFC');
}

type Markup = ReturnType<typeof parseManuscriptMarkup>;

function rubies(nodes: Markup): Extract<Markup[number], { kind: 'ruby' }>[] {
  return nodes.flatMap(node => (node.kind === 'ruby' ? [node] : node.kind === 'bouten' ? rubies(node.children) : []));
}

export function lookupWorkCompletion(source: string, anchor: number, head: number): WorkCompletionLookup {
  const start = Math.min(anchor, head);
  const end = Math.max(anchor, head);
  const segments = graphemes.segment(source);
  const boundary = (at: number) =>
    Number.isSafeInteger(at) && at >= 0 && at <= source.length && (at === source.length || segments.containing(at)?.index === at);
  if (!boundary(start) || !boundary(end)) return { status: 'not-applicable', reason: 'invalid-range' };
  if (/[\r\n]/u.test(source.slice(start, end))) return { status: 'not-applicable', reason: 'multiline' };

  // Only inspect the bounded reading; do not enumerate long lines or split a source grapheme.
  const starts: number[] = [];
  if (start < end) {
    let count = 0;
    for (const _segment of graphemes.segment(source.slice(start, end))) {
      if (++count > MAX_QUERY_GRAPHEMES) return { status: 'not-applicable', reason: 'too-long' };
    }
    starts.push(start);
  } else {
    for (let at = start; at > 0; ) {
      const segment = segments.containing(at - 1);
      if (!segment || !KANA.test(segment.segment)) break;
      starts.push(segment.index);
      if (starts.length > MAX_QUERY_GRAPHEMES) return { status: 'not-applicable', reason: 'too-long' };
      at = segment.index;
    }
    if (starts.length === 0) return { status: 'not-applicable', reason: 'no-reading' };
    starts.reverse();
  }

  const markup = parseManuscriptMarkup(source);
  const from = starts[0] ?? start;
  if (markup.some(node => node.kind !== 'text' && from < node.end && end > node.start))
    return { status: 'not-applicable', reason: 'inside-markup' };

  const lexemes = rubies(markup).map(node => ({ ...node, key: readingKey(node.reading) }));
  for (const at of starts) {
    const reading = readingKey(source.slice(at, end));
    const matches = lexemes.filter(lexeme => lexeme.key.startsWith(reading));
    if (matches.length === 0) continue;
    // Exact readings first; then the nearest source before the range, then the sources after it in order.
    matches.sort(
      (a, b) =>
        Number(b.key === reading) - Number(a.key === reading) ||
        Number(a.start >= at) - Number(b.start >= at) ||
        (a.start < at ? b.start - a.start : a.start - b.start),
    );
    const unique = new Map<string, WorkCandidate>();
    for (const { base, key, start, end } of matches) {
      const identity = `${base}\n${key}`;
      const source = { from: start, to: end };
      const existing = unique.get(identity);
      if (existing) existing.sources.push(source);
      else unique.set(identity, { text: base, reading: key, sources: [source] });
    }
    return {
      status: 'candidates',
      replace: { from: at, to: end, text: source.slice(at, end) },
      reading,
      candidates: [...unique.values()].slice(0, MAX_CANDIDATES),
    };
  }
  return { status: 'no-match', replace: { from, to: end, text: source.slice(from, end) }, reading: readingKey(source.slice(from, end)) };
}
