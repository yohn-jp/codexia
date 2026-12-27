import { parseManuscriptMarkup, readingKey } from '@codexia/contracts/manuscript';

/** UX-CONTRACT S-14: looks a reading up among registered readings and one manuscript's ruby. Offsets are source UTF-16. */
export type WorkCompletionLookup =
  | { status: 'candidates'; replace: ReplacementRange; reading: string; candidates: WorkCandidate[] }
  | { status: 'no-match'; replace: ReplacementRange; reading: string }
  | { status: 'not-applicable'; reason: 'no-reading' | 'inside-markup' | 'multiline' | 'too-long' | 'invalid-range' };

export interface ReplacementRange {
  from: number;
  to: number;
  text: string;
}

/** A reading the author registered for the work (MODULES: 作品読み辞書). */
export interface RegisteredReading {
  id: string;
  surface: string;
  readings: readonly string[];
  kind?: string;
}

export interface WorkCandidate {
  text: string;
  reading: string;
  kind?: string;
  /** Ruby in the manuscript with this spelling and reading. Empty for a candidate only the dictionary holds. */
  sources: Array<{ from: number; to: number }>;
  /** Every registered entry this candidate stands for. */
  entryIds: string[];
}

const MAX_QUERY_GRAPHEMES = 64;
const MAX_CANDIDATES = 3;
const KANA = /^[\p{sc=Hiragana}\p{sc=Katakana}ーｰﾞﾟ][\u3099\u309aﾞﾟ]*$/u;
const graphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' });

type Markup = ReturnType<typeof parseManuscriptMarkup>;

function rubies(nodes: Markup): Extract<Markup[number], { kind: 'ruby' }>[] {
  return nodes.flatMap(node => (node.kind === 'ruby' ? [node] : node.kind === 'bouten' ? rubies(node.children) : []));
}

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function lookupWorkCompletion(
  source: string,
  anchor: number,
  head: number,
  registered: readonly RegisteredReading[] = [],
): WorkCompletionLookup {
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
  const entries = registered
    .flatMap(({ id, surface, readings, kind }) => readings.map(reading => ({ id, surface, kind, key: readingKey(reading) })))
    .sort((a, b) => byCodeUnit(a.key, b.key) || byCodeUnit(a.surface, b.surface) || byCodeUnit(a.kind ?? '', b.kind ?? ''));
  for (const at of starts) {
    const reading = readingKey(source.slice(at, end));
    const rubyMatches = lexemes.filter(lexeme => lexeme.key.startsWith(reading));
    const entryMatches = entries.filter(entry => entry.key.startsWith(reading));
    if (rubyMatches.length === 0 && entryMatches.length === 0) continue;
    // The nearest source before the range first, then the sources after it in order.
    rubyMatches.sort((a, b) => Number(a.start >= at) - Number(b.start >= at) || (a.start < at ? b.start - a.start : a.start - b.start));
    // Exact readings before prefixes; in each group the registered entries come before the ruby.
    const unique = new Map<string, WorkCandidate>();
    const spellings = new Map<string, WorkCandidate>();
    for (const exact of [true, false]) {
      for (const { id, surface, kind, key } of entryMatches) {
        if ((key === reading) !== exact) continue;
        const identity = `${surface}\n${key}\n${kind ?? ''}`;
        const merged = unique.get(identity);
        if (merged) {
          merged.entryIds.push(id);
          continue;
        }
        const candidate: WorkCandidate = { text: surface, reading: key, ...(kind ? { kind } : {}), sources: [], entryIds: [id] };
        unique.set(identity, candidate);
        if (!spellings.has(`${surface}\n${key}`)) spellings.set(`${surface}\n${key}`, candidate);
      }
      for (const { base, key, start, end } of rubyMatches) {
        if ((key === reading) !== exact) continue;
        const spelling = `${base}\n${key}`;
        const range = { from: start, to: end };
        const existing = spellings.get(spelling);
        if (existing) existing.sources.push(range);
        else {
          const candidate: WorkCandidate = { text: base, reading: key, sources: [range], entryIds: [] };
          unique.set(spelling, candidate);
          spellings.set(spelling, candidate);
        }
      }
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
