import { codePointRange } from '@codexia/contracts/manuscript';
import { collectNotesPlainTexts, isStructuredNotes } from '@codexia/contracts/story-notes';
import { type CanonicalSnapshotEntity, expandSearchTerms } from '@codexia/module-nlp';

export type SemanticSearchMode = 'scene' | 'sentence' | 'expression';
export interface SemanticScoreBreakdown {
  rrf: number;
  ftsRank?: number;
  vectorRank?: number;
  ftsScore?: number;
  vectorScore?: number;
  rerank?: number;
}
export interface SemanticSearchHit {
  sceneId: string;
  sentenceIndex?: number;
  snippet?: string;
  score: number;
  scores: SemanticScoreBreakdown;
  type?: string;
  name?: string;
  filePath?: string;
  text?: string;
  entityId?: string;
}

export interface LexicalHit {
  id: string;
  type: string;
  name?: string;
  snippet?: string;
  filePath: string;
  score: number;
  field: 'name' | 'notes' | 'memo' | 'body';
}

interface SearchDocument {
  id: string;
  type: string;
  name?: string;
  filePath: string;
  field: LexicalHit['field'];
  content: string;
  order: number;
}

const FIELD_SCORE: Record<LexicalHit['field'], number> = { name: 10, notes: 6, memo: 5, body: 4 };

/** Source index-db fields, reconstructed only from the immutable canonical reader. */
export function buildSearchDocuments(entities: readonly CanonicalSnapshotEntity[]): SearchDocument[] {
  const documents: SearchDocument[] = [];
  for (const entity of entities) {
    const nameParts = [entity.name, ...(entity.aliases ?? [])].filter(
      (part): part is string => typeof part === 'string' && part.trim().length > 0,
    );
    const add = (field: SearchDocument['field'], content: string): void => {
      if (!content.trim()) return;
      documents.push({
        id: entity.id,
        type: entity.type,
        name: entity.name,
        filePath: entity.filePath,
        field,
        content,
        order: documents.length,
      });
    };
    if (nameParts.length) add('name', nameParts.join('\n'));
    if (entity.body?.trim()) add('body', entity.body);
    if (isStructuredNotes(entity.raw.notes)) {
      add(
        'notes',
        collectNotesPlainTexts(entity.raw.notes)
          .filter(text => text.trim())
          .join('\n'),
      );
    }
    if (typeof entity.raw.memo === 'string' && entity.raw.memo.trim()) add('memo', entity.raw.memo);
  }
  return documents;
}

function trigrams(value: string): string[] {
  const chars = Array.from(value.toLowerCase());
  const result: string[] = [];
  for (let i = 0; i + 2 < chars.length; i++) result.push(chars.slice(i, i + 3).join(''));
  return result;
}

function occurrenceCount(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    count++;
    from = index + 1;
  }
  return count;
}

function ftsPhraseFrequency(document: SearchDocument, term: string): number {
  // FTS5's trigram tokenizer indexes overlapping three-character phrases. A short query
  // follows the source's LIKE fallback, handled separately below.
  if (Array.from(term).length < 3) return occurrenceCount(document.content.toLowerCase(), term.toLowerCase());
  return occurrenceCount(document.content.toLowerCase(), term.toLowerCase());
}

function bm25Scores(
  documents: readonly SearchDocument[],
  groups: readonly string[][],
  matching: readonly SearchDocument[],
): Map<SearchDocument, number> {
  const lengths = new Map<SearchDocument, number>();
  let totalLength = 0;
  for (const document of documents) {
    const length = trigrams(document.content).length;
    lengths.set(document, length);
    totalLength += length;
  }
  const averageLength = documents.length ? totalLength / documents.length : 0;
  const documentFrequency = groups.map(group =>
    documents.reduce((count, document) => count + (group.some(term => ftsPhraseFrequency(document, term) > 0) ? 1 : 0), 0),
  );
  const scores = new Map<SearchDocument, number>();
  for (const document of matching) {
    const dl = lengths.get(document) ?? 0;
    let rank = 0;
    for (let termIndex = 0; termIndex < groups.length; termIndex++) {
      // The source FTS expression ORs spelling variants inside each query-token group.
      const frequency = Math.max(0, ...(groups[termIndex] ?? []).map(term => ftsPhraseFrequency(document, term)));
      if (!frequency) continue;
      const df = documentFrequency[termIndex] ?? 0;
      const numerator = documents.length - df + 0.5;
      const denominator = df + 0.5;
      const idf = Math.max(1e-6, Math.log(numerator / denominator));
      const norm = frequency + 1.2 * (1 - 0.75 + (averageLength > 0 ? (0.75 * dl) / averageLength : 0));
      rank -= (idf * (frequency * 2.2)) / norm;
    }
    scores.set(document, rank);
  }
  return scores;
}

function makeSnippet(content: string, offset: number, length: number): string {
  let end = offset + length;
  // Default Unicode lowercasing can expand a character (e.g. U+0130).
  // Convert the selected folded range back to original UTF-16 coordinates.
  if (content.toLowerCase().length !== content.length) {
    const foldedStart = offset,
      foldedEnd = end;
    let original = 0,
      folded = 0;
    for (const character of content) {
      const next = folded + character.toLowerCase().length;
      if (folded <= foldedStart && foldedStart < next) offset = original;
      if (folded < foldedEnd && foldedEnd <= next) {
        end = original + character.length;
        break;
      }
      original += character.length;
      folded = next;
    }
  }
  return content.slice(...codePointRange(content, offset - 40, end + 80)).replace(/\s+/g, ' ');
}

/** Source `searchEntities` field weighting and RRF rank input over a pinned snapshot. */
export function searchSnapshotLexically(
  entities: readonly CanonicalSnapshotEntity[],
  query: string,
  limit: number,
  knownTerms?: Iterable<string>,
): LexicalHit[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const terms = trimmed.split(/\s+/u).filter(Boolean);
  const known = knownTerms ?? [];
  const groups = terms.map(term => expandSearchTerms(term, known));
  const expandedTerms = [...new Set(groups.flat())];
  const shortTerms = expandedTerms.some(term => term.length > 0 && term.length < 3);
  const documents = buildSearchDocuments(entities);
  const matching = documents.filter(document => {
    const content = document.content.toLowerCase();
    return shortTerms
      ? expandedTerms.every(term => content.includes(term.toLowerCase()))
      : groups.every(group => group.some(term => content.includes(term.toLowerCase())));
  });
  const bm25 = shortTerms ? new Map<SearchDocument, number>() : bm25Scores(documents, groups, matching);
  const bestById = new Map<string, LexicalHit>();
  const queryLower = trimmed.toLowerCase();
  const sourceRows = shortTerms ? matching : [...matching].sort((a, b) => (bm25.get(a) ?? 0) - (bm25.get(b) ?? 0) || a.order - b.order);
  for (const document of sourceRows.slice(0, Math.max(limit * 4, limit))) {
    const content = document.content.toLowerCase();
    let offset = -1;
    let matchLength = 0;
    let matchedTerm = '';
    for (const term of expandedTerms) {
      const index = content.indexOf(term.toLowerCase());
      if (index >= 0 && (offset < 0 || index < offset || (index === offset && term.length > matchLength))) {
        offset = index;
        matchLength = term.length;
        matchedTerm = term;
      }
    }
    const fieldValue = FIELD_SCORE[document.field] ?? 3;
    const idBonus = document.id.toLowerCase().includes(queryLower) ? 10 : 0;
    const nameBonus = document.name?.toLowerCase().includes(queryLower) ? 8 : 0;
    const ftsRank = bm25.get(document) ?? 0;
    const score = fieldValue + idBonus + nameBonus + Math.max(0, Math.min(3, -ftsRank * 1e6));
    const result: LexicalHit = {
      id: document.id,
      type: document.type,
      ...(document.name ? { name: document.name } : {}),
      ...(offset >= 0
        ? { snippet: makeSnippet(document.content, offset, matchedTerm.toLowerCase().length) }
        : { snippet: document.content.slice(...codePointRange(document.content, 0, 120)).replace(/\s+/g, ' ') }),
      filePath: document.filePath,
      score,
      field: document.field,
    };
    const previous = bestById.get(result.id);
    if (!previous || result.score > previous.score) bestById.set(result.id, result);
  }
  return [...bestById.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
}

export function combineHybridScores(ftsRank: number | null | undefined, vectorRank: number | null | undefined, k = 60): number {
  let score = 0;
  if (ftsRank != null && ftsRank > 0) score += 1 / (k + ftsRank);
  if (vectorRank != null && vectorRank > 0) score += 1 / (k + vectorRank);
  return score;
}

export function scoreBreakdown(
  ftsRank: number | null | undefined,
  vectorRank: number | null | undefined,
  ftsScore?: number,
  vectorScore?: number,
): SemanticScoreBreakdown {
  const scores: SemanticScoreBreakdown = { rrf: combineHybridScores(ftsRank, vectorRank) };
  if (ftsRank != null && ftsRank > 0) scores.ftsRank = ftsRank;
  if (vectorRank != null && vectorRank > 0) scores.vectorRank = vectorRank;
  if (ftsScore != null && ftsScore > 0) scores.ftsScore = ftsScore;
  if (vectorScore != null && vectorScore > 0) scores.vectorScore = vectorScore;
  return scores;
}
