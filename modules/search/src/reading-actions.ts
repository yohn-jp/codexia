import { randomUUID } from 'node:crypto';
import type { ActionResult, ChangeOperation, ModuleAction, ModuleActionContext, SnapshotReader } from '@codexia/contracts';
import { declaredInput, defineModuleAction, moduleActionInputError } from '@codexia/module-runtime/module-actions';
import { z } from 'zod/v4';
import { MAX_READING_KIND_LENGTH, MAX_READINGS_PER_ENTRY, MAX_STATE_FILE_BYTES, MAX_TERM_LENGTH } from './limits.js';
import {
  hasRepeatedReading,
  isReadingText,
  parseReadingDictionary,
  READING_DICTIONARY_PATH,
  READING_ENTRY_ID,
  type ReadingDictionary,
  type ReadingEntry,
} from './readings.js';

const line = (max: number, message: string) =>
  z
    .string({ error: message })
    .max(max, message)
    .refine(value => isReadingText(value, max), message);
const entryId = z.string({ error: 'id is invalid' }).regex(READING_ENTRY_ID, 'id is invalid');
const readingsMessage = `readings must contain 1 to ${MAX_READINGS_PER_ENTRY} distinct readings of at most ${MAX_TERM_LENGTH} characters`;
const proposalInput = declaredInput(
  z.object({
    id: entryId.optional().describe('ID of the entry to replace; omit to add one'),
    surface: line(MAX_TERM_LENGTH, `surface must be one line of 1 to ${MAX_TERM_LENGTH} characters`).describe(
      `Spelling to insert. One line of at most ${MAX_TERM_LENGTH} Unicode code points`,
    ),
    readings: z
      .array(line(MAX_TERM_LENGTH, readingsMessage), { error: readingsMessage })
      .min(1, readingsMessage)
      .max(MAX_READINGS_PER_ENTRY, readingsMessage)
      .refine(readings => !hasRepeatedReading(readings), readingsMessage)
      .describe(`1 to ${MAX_READINGS_PER_ENTRY} readings of at most ${MAX_TERM_LENGTH} code points, distinct after kana folding`),
    kind: line(MAX_READING_KIND_LENGTH, `kind must be one line of at most ${MAX_READING_KIND_LENGTH} characters`)
      .optional()
      .describe(`Optional label shown beside the candidate, at most ${MAX_READING_KIND_LENGTH} code points`),
  }),
);
const removalInput = declaredInput(
  z.object({ id: entryId.describe('ID of the registered entry to remove, as returned by search.readings.list') }),
);
const emptyInput = declaredInput(z.looseObject({}));

const byteLength = (content: string): number => new TextEncoder().encode(content).byteLength;

/** An oversized dictionary is still readable here so that it can be listed as broken or shrunk by removal. */
async function readDictionary(reader: SnapshotReader) {
  const file = await reader.read(READING_DICTIONARY_PATH);
  if (!file) return { dictionary: { schemaVersion: 1, entries: [] } as ReadingDictionary, revision: null, bytes: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    throw new TypeError('Reading dictionary is invalid JSON');
  }
  return { dictionary: parseReadingDictionary(parsed), revision: file.revision, bytes: byteLength(file.content) };
}

/** Proposes the whole replaced file against the revision it was read at; the author approves it through Core. */
async function proposeDictionary(
  context: ModuleActionContext,
  revision: string | null,
  content: string,
  change: { kind: string; message: string; details: Record<string, unknown> },
) {
  const file = { path: READING_DICTIONARY_PATH, revision };
  const operation: ChangeOperation = {
    id: `search-${randomUUID()}`,
    generation: 0,
    projectId: context.reader.snapshot.projectId,
    baseProjectVersion: context.reader.snapshot.projectVersion,
    effect: 'metadata',
    reads: [file],
    writes: [{ ...file, content }],
    message: change.message,
  };
  return context.propose(
    [operation],
    [{ id: randomUUID(), snapshot: context.reader.snapshot, module: 'search', kind: change.kind, paths: [file], details: change.details }],
  );
}

export function createReadingActions(): ModuleAction[] {
  return [
    defineModuleAction('search.readings.list', 'read', emptyInput, async (_raw, context) => {
      let entries: ReadingEntry[] = [];
      let warning: string | undefined;
      try {
        const { dictionary, bytes } = await readDictionary(context.reader);
        if (bytes > MAX_STATE_FILE_BYTES) warning = 'reading_dictionary_oversized';
        entries = dictionary.entries;
      } catch {
        warning = 'reading_dictionary_unavailable';
      }
      return { ok: true, snapshot: context.reader.snapshot, data: { entries, ...(warning ? { warning } : {}) } } as ActionResult;
    }),
    defineModuleAction('search.readings.propose', 'propose', proposalInput, async (raw, context) => {
      const input = raw as ReturnType<typeof proposalInput.parse>;
      const { dictionary, revision, bytes } = await readDictionary(context.reader);
      // An oversized dictionary only takes removals, even when this change would bring it under the limit.
      if (bytes > MAX_STATE_FILE_BYTES) throw moduleActionInputError('Reading dictionary exceeds its 1 MiB limit; remove entries first');
      if (input.id !== undefined && !dictionary.entries.some(entry => entry.id === input.id))
        throw Object.assign(new Error('Reading entry was not found'), { code: 'reading_not_found' });
      const id = input.id ?? `reading-${randomUUID()}`;
      const next = parseReadingDictionary({
        schemaVersion: 1,
        entries: [...dictionary.entries.filter(entry => entry.id !== id), { ...input, id }],
      });
      const content = `${JSON.stringify(next)}\n`;
      if (byteLength(content) > MAX_STATE_FILE_BYTES)
        throw moduleActionInputError('Reading dictionary would exceed its 1 MiB limit; remove entries first');
      const entry = next.entries.find(candidate => candidate.id === id) as ReadingEntry;
      const proposal = await proposeDictionary(context, revision, content, {
        kind: 'reading_dictionary_update',
        message: `Update reading entry: ${entry.surface}`,
        details: { entryId: id, surface: entry.surface, readings: entry.readings, ...(entry.kind ? { kind: entry.kind } : {}) },
      });
      return { ok: true, snapshot: context.reader.snapshot, data: { entry, proposal } } as ActionResult;
    }),
    defineModuleAction('search.readings.remove', 'propose', removalInput, async (raw, context) => {
      const { id } = raw as ReturnType<typeof removalInput.parse>;
      const { dictionary, revision } = await readDictionary(context.reader);
      const existing = dictionary.entries.find(entry => entry.id === id);
      if (!existing) throw Object.assign(new Error('Reading entry was not found'), { code: 'reading_not_found' });
      const content = `${JSON.stringify({ schemaVersion: 1, entries: dictionary.entries.filter(entry => entry !== existing) })}\n`;
      const proposal = await proposeDictionary(context, revision, content, {
        kind: 'reading_dictionary_remove',
        message: `Remove reading entry: ${existing.surface}`,
        details: { entryId: id, surface: existing.surface },
      });
      return { ok: true, snapshot: context.reader.snapshot, data: { removed: id, proposal } } as ActionResult;
    }),
  ];
}
