import { parseManuscriptMarkup } from '@codexia/contracts/manuscript';

/** UX-CONTRACT S-14: looks a reading up among the explicit ruby of one manuscript. Offsets are source UTF-16. */
export type WorkCompletionLookup =
  | { status: 'candidates'; replace: ReplacementRange; reading: string; candidates: WorkCandidate[] }
  | { status: 'no-match'; replace: ReplacementRange; reading: string }
  | { status: 'not-applicable'; reason: 'no-reading' | 'inside-markup' | 'multiline' | 'too-long' };

export interface ReplacementRange {
  from: number;
  to: number;
  text: string;
}

export interface WorkCandidate {
  text: string;
  reading: string;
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
  if (/[\r\n]/u.test(source.slice(start, end))) return { status: 'not-applicable', reason: 'multiline' };
  const markup = parseManuscriptMarkup(source);
  // lastIndexOf clamps a negative position to 0, which would find a break at the caret itself.
  const lineStart = start === 0 ? 0 : Math.max(source.lastIndexOf('\n', start - 1), source.lastIndexOf('\r', start - 1)) + 1;

  // Start offsets of the readings to try, longest first.
  let starts: number[];
  if (start < end) {
    if ([...graphemes.segment(source.slice(start, end))].length > MAX_QUERY_GRAPHEMES)
      return { status: 'not-applicable', reason: 'too-long' };
    starts = [start];
  } else {
    starts = [];
    const before = [...graphemes.segment(source.slice(lineStart, start))];
    for (let at = before.length - 1; at >= 0; at--) {
      const segment = before[at];
      if (!segment || !KANA.test(segment.segment)) break;
      starts.unshift(lineStart + segment.index);
    }
    if (starts.length === 0) return { status: 'not-applicable', reason: 'no-reading' };
    if (starts.length > MAX_QUERY_GRAPHEMES) return { status: 'not-applicable', reason: 'too-long' };
  }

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
    for (const { base, key } of matches) {
      const identity = `${base}\n${key}`;
      if (!unique.has(identity)) unique.set(identity, { text: base, reading: key });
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
