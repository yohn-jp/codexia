import { displayText } from '@codexia/contracts/manuscript';
import { collectNotesPlainTexts, isStructuredNotes } from '@codexia/contracts/story-notes';
import { isNoun } from './tokenizer/pos.js';
import type { Token } from './tokenizer/types.js';

const MIN_TERM_LENGTH = 2;
const SYMBOLS_ONLY_RE = /^[\s\p{P}\p{S}0-9]+$/u;

export interface CandidateTerm {
  term: string;
  reading: string | null;
  sourceEntityIds: string[];
  occurrenceCount: number;
}

export interface CandidateEntityInput {
  id: string;
  name?: string;
  aliases?: string[];
  raw?: Record<string, unknown>;
  body?: string;
}

/** Candidate input: the display text of entity notes and body. */
export function collectEntityTexts(entity: CandidateEntityInput): string[] {
  const texts: string[] = [];
  const notes = entity.raw?.notes;
  if (isStructuredNotes(notes)) texts.push(...collectNotesPlainTexts(notes));
  if (entity.body) texts.push(entity.body);
  return texts.map(text => displayText(text).text);
}

export function extractCompoundNouns(tokens: Token[]): string[] {
  const terms: string[] = [];
  let current = '';
  for (const token of tokens) {
    if (isNoun(token)) current += token.surface;
    else {
      if (current) terms.push(current);
      current = '';
    }
  }
  if (current) terms.push(current);
  return terms;
}

export function extractCompoundNounsWithReading(tokens: Token[]): Array<{ term: string; reading: string | null }> {
  const terms: Array<{ term: string; reading: string | null }> = [];
  let current = '';
  let currentReading = '';
  let readingKnown = true;
  const flush = () => {
    if (current) terms.push({ term: current, reading: readingKnown ? currentReading : null });
    current = '';
    currentReading = '';
    readingKnown = true;
  };
  for (const token of tokens) {
    if (isNoun(token)) {
      current += token.surface;
      if (!token.reading) readingKnown = false;
      else currentReading += token.reading;
    } else flush();
  }
  flush();
  return terms;
}

export function isEligibleTerm(term: string): boolean {
  return term.length >= MIN_TERM_LENGTH && !SYMBOLS_ONLY_RE.test(term);
}

/** Source candidate discovery, adapted from in-memory entities to pinned snapshot documents. */
export function aggregateCandidateTerms(
  documents: ReadonlyArray<{ id: string; tokenizedTexts: ReadonlyArray<Token[]> }>,
  knownTerms: ReadonlySet<string>,
): CandidateTerm[] {
  const aggregated = new Map<string, { reading: string | null; sourceEntityIds: Set<string>; occurrenceCount: number }>();
  for (const document of documents) {
    const seenInDocument = new Map<string, { count: number; reading: string | null }>();
    for (const tokens of document.tokenizedTexts) {
      for (const { term, reading } of extractCompoundNounsWithReading([...tokens])) {
        if (!isEligibleTerm(term) || knownTerms.has(term)) continue;
        const existing = seenInDocument.get(term);
        if (existing) existing.count++;
        else seenInDocument.set(term, { count: 1, reading });
      }
    }
    for (const [term, value] of seenInDocument) {
      const entry = aggregated.get(term) ?? { reading: null, sourceEntityIds: new Set<string>(), occurrenceCount: 0 };
      if (entry.reading === null) entry.reading = value.reading;
      entry.sourceEntityIds.add(document.id);
      entry.occurrenceCount += value.count;
      aggregated.set(term, entry);
    }
  }
  return [...aggregated].map(([term, entry]) => ({
    term,
    reading: entry.reading,
    sourceEntityIds: [...entry.sourceEntityIds],
    occurrenceCount: entry.occurrenceCount,
  }));
}
