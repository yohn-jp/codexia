import { codePointLength } from '@codexia/contracts';
import { readingKey } from '@codexia/contracts/manuscript';
import { MAX_TERM_LENGTH } from './limits.js';

/** 作品読み辞書の保存形式。用語レジストリとは別の作者データで、参照先を必須にしない。 */
export const READING_DICTIONARY_PATH = 'meta/scriptorium/modules/search/readings.json';
export const MAX_READING_ENTRIES = 5_000;
export const MAX_READINGS_PER_ENTRY = 8;
export const MAX_READING_KIND_LENGTH = 32;
export const READING_ENTRY_ID = /^[A-Za-z0-9_-]{1,96}$/u;

export interface ReadingEntry {
  id: string;
  surface: string;
  readings: string[];
  kind?: string;
}
export interface ReadingDictionary {
  schemaVersion: 1;
  entries: ReadingEntry[];
}

/** A stored value is one visible line: not blank, without control characters or line separators. */
export function isReadingText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && codePointLength(value) <= maxLength && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}

export function hasRepeatedReading(readings: readonly string[]): boolean {
  return new Set(readings.map(reading => readingKey(reading.trim()))).size !== readings.length;
}

export function parseReadingDictionary(value: unknown): ReadingDictionary {
  const dictionary = value as Partial<ReadingDictionary> | null;
  if (dictionary?.schemaVersion !== 1 || !Array.isArray(dictionary.entries) || dictionary.entries.length > MAX_READING_ENTRIES) {
    throw new TypeError('Reading dictionary has an unsupported format');
  }
  const ids = new Set<string>();
  const entries = dictionary.entries.map((raw: Partial<ReadingEntry> | null, index): ReadingEntry => {
    if (
      typeof raw?.id !== 'string' ||
      !READING_ENTRY_ID.test(raw.id) ||
      ids.has(raw.id) ||
      !isReadingText(raw.surface, MAX_TERM_LENGTH) ||
      !Array.isArray(raw.readings) ||
      raw.readings.length < 1 ||
      raw.readings.length > MAX_READINGS_PER_ENTRY ||
      !raw.readings.every(reading => isReadingText(reading, MAX_TERM_LENGTH)) ||
      hasRepeatedReading(raw.readings) ||
      (raw.kind !== undefined && !isReadingText(raw.kind, MAX_READING_KIND_LENGTH))
    ) {
      throw new TypeError(`Reading dictionary entry ${index + 1} is invalid`);
    }
    ids.add(raw.id);
    return {
      id: raw.id,
      surface: raw.surface.trim(),
      readings: raw.readings.map(reading => reading.trim()),
      ...(raw.kind === undefined ? {} : { kind: raw.kind.trim() }),
    };
  });
  entries.sort((left, right) => left.id.localeCompare(right.id));
  return { schemaVersion: 1, entries };
}
