import { UnionFind } from './utils/disjointSet.js';

export interface TermVariantSuggestion {
  candidate: string;
  canonical: string;
  count: number;
}

/** 編集距離が max 以下かを、対角線から max 以内の帯だけを計算して判定する。 */
function withinEditDistance(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  const over = max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => Math.min(j, over));
  let current = new Array<number>(b.length + 1).fill(over);
  for (let i = 1; i <= a.length; i++) {
    const from = Math.max(1, i - max);
    const to = Math.min(b.length, i + max);
    current[from - 1] = from === 1 ? Math.min(i, over) : over;
    let best = current[from - 1] ?? over;
    for (let j = from; j <= to; j++) {
      const diagonal = previous[j - 1] ?? over;
      const distance = a[i - 1] === b[j - 1] ? diagonal : 1 + Math.min(previous[j] ?? over, current[j - 1] ?? over, diagonal);
      current[j] = distance;
      best = Math.min(best, distance);
    }
    if (best > max) return false;
    if (to < b.length) current[to + 1] = over;
    [previous, current] = [current, previous];
  }
  return (previous[b.length] ?? over) <= max;
}

/** Source string-clustering rules: near substrings or short edit-distance variants. */
export function shouldClusterByString(termA: string, termB: string): boolean {
  if (termA.includes(termB) || termB.includes(termA)) {
    if (Math.abs(termA.length - termB.length) <= 3) return true;
  }
  const threshold = Math.min(Math.floor(Math.min(termA.length, termB.length) * 0.3), 2);
  return withinEditDistance(termA, termB, threshold);
}

/** Expand a literal query with known spelling variants using the source rules. */
export function expandSearchTerms(query: string, knownTerms: Iterable<string>): string[] {
  const normalized = query.trim();
  if (!normalized) return [];
  const expanded = new Set<string>([normalized]);
  for (const term of knownTerms) {
    if (!term || term === normalized) continue;
    if (shouldClusterByString(normalized, term)) expanded.add(term);
  }
  return [...expanded];
}

export function suggestTermVariants(
  unknownTermCandidates: Array<{ term: string; count: number }>,
  knownTerms: Set<string>,
): TermVariantSuggestion[] {
  const known = [...knownTerms];
  const result: TermVariantSuggestion[] = [];
  const matched = new Set<number>();
  for (let i = 0; i < unknownTermCandidates.length; i++) {
    const item = unknownTermCandidates[i];
    const canonical = known.find(term => shouldClusterByString(item.term, term));
    if (canonical !== undefined) {
      matched.add(i);
      if (canonical !== item.term) result.push({ candidate: item.term, canonical, count: item.count });
    }
  }
  const remaining = unknownTermCandidates.map((_, i) => i).filter(i => !matched.has(i));
  const union = new UnionFind();
  for (let a = 0; a < remaining.length; a++)
    for (let b = a + 1; b < remaining.length; b++) {
      const i = remaining[a];
      const j = remaining[b];
      if (shouldClusterByString(unknownTermCandidates[i].term, unknownTermCandidates[j].term)) union.union(i, j);
    }
  const clusters = new Map<number, number[]>();
  for (const index of remaining) {
    const root = union.find(index);
    const group = clusters.get(root) ?? [];
    group.push(index);
    clusters.set(root, group);
  }
  for (const indices of clusters.values()) {
    if (indices.length < 2) continue;
    let canonicalIndex = indices[0];
    for (const index of indices.slice(1))
      if (unknownTermCandidates[index].count > unknownTermCandidates[canonicalIndex].count) canonicalIndex = index;
    for (const index of indices)
      if (index !== canonicalIndex)
        result.push({
          candidate: unknownTermCandidates[index].term,
          canonical: unknownTermCandidates[canonicalIndex].term,
          count: unknownTermCandidates[index].count,
        });
  }
  return result;
}
