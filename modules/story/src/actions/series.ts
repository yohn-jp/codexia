import { randomUUID } from 'node:crypto';
import type { ModuleActionContext } from '@codexia/contracts';
import { declaredInput, moduleActionInputError } from '@codexia/module-runtime/module-actions';
import { z } from 'zod/v4';
import { mergeSeriesOverlay } from '../domain/index.js';
import { buildOperation, isRecord, type ObjectValue, readTextFile, stableJson } from '../operations.js';
import { readStorySnapshot } from '../snapshot.js';
import { assertSourceRevision, requestedOperationId, requiredText, revisionFields, slugifyHint } from './support.js';

const seriesId = requiredText.describe('Series ID');
export const seriesGetInput = declaredInput(z.looseObject({ id: seriesId }));
export const seriesCreateInput = declaredInput(
  z.looseObject({ name: requiredText, bibleProjectId: requiredText, ownerId: requiredText.nullish(), ...revisionFields }),
);
export const seriesUpdateInput = declaredInput(
  z.looseObject({
    id: seriesId,
    patch: z.looseObject({
      name: z.string().optional(),
      bibleProjectId: z.string().optional(),
      memberProjectIds: z.unknown().optional().describe('Array of project IDs'),
    }),
    ...revisionFields,
  }),
);
export const seriesDeleteInput = declaredInput(z.looseObject({ id: seriesId, ...revisionFields }));
export const seriesBindingUpdateInput = declaredInput(
  z.looseObject({ seriesId: requiredText, bibleRev: z.string().optional(), coverLabel: z.string().optional(), ...revisionFields }),
);
export const seriesBindingDeleteInput = declaredInput(z.looseObject({ ...revisionFields }));

const SERIES_SETTINGS_PATH = 'meta/scriptorium/modules/story/v1/series.json';

type SeriesRecord = {
  id: string;
  name: string;
  ownerId: string;
  bibleProjectId: string;
  memberProjectIds?: string[];
  createdAt: string;
  [key: string]: unknown;
};
type WorkSeriesBinding = {
  projectId: string;
  seriesId: string;
  bibleRev?: string;
  coverLabel?: string;
  [key: string]: unknown;
};
type SeriesSettings = { version: 1; series: SeriesRecord[]; bindings: WorkSeriesBinding[]; [key: string]: unknown };

function emptySeriesSettings(): SeriesSettings {
  return { version: 1, series: [], bindings: [] };
}
async function readSeriesSettings(context: ModuleActionContext): Promise<{ settings: SeriesSettings; revision: string | null }> {
  const file = await readTextFile(context.reader, SERIES_SETTINGS_PATH);
  if (!file.content.trim()) return { settings: emptySeriesSettings(), revision: file.revision };
  const parsed: unknown = JSON.parse(file.content);
  if (
    !isRecord(parsed) ||
    !Array.isArray(parsed.series) ||
    !parsed.series.every(isRecord) ||
    !Array.isArray(parsed.bindings) ||
    !parsed.bindings.every(isRecord)
  )
    throw new TypeError('Story series settings are malformed');
  const settings: SeriesSettings = {
    ...parsed,
    version: 1,
    series: parsed.series as unknown as SeriesRecord[],
    bindings: parsed.bindings as unknown as WorkSeriesBinding[],
  };
  assertSeriesSettings(settings);
  return { settings, revision: file.revision };
}

function assertSeriesSettings(settings: SeriesSettings): void {
  for (const series of settings.series) {
    if (
      !series.id ||
      !series.name?.trim() ||
      !series.ownerId?.trim() ||
      !series.bibleProjectId?.trim() ||
      (series.memberProjectIds !== undefined &&
        (!Array.isArray(series.memberProjectIds) || series.memberProjectIds.some(id => typeof id !== 'string')))
    ) {
      throw new TypeError('Story series records require id, name, ownerId, and valid repository bindings');
    }
  }
  const ids = settings.series.map(series => series.id);
  if (new Set(ids).size !== ids.length) throw new TypeError('Story series IDs must be unique');
  for (const binding of settings.bindings) {
    if (!binding.projectId?.trim() || !binding.seriesId?.trim() || !settings.series.some(series => series.id === binding.seriesId)) {
      throw new TypeError('Story series bindings must use a repository identity and reference an existing series');
    }
  }
}

async function proposeSeriesSettings(
  context: ModuleActionContext,
  settings: SeriesSettings,
  revision: string | null,
  message: string,
  operationId?: string,
) {
  assertSeriesSettings(settings);
  const operation = buildOperation({
    reader: context.reader,
    reads: [{ path: SERIES_SETTINGS_PATH, revision }],
    writes: [{ path: SERIES_SETTINGS_PATH, revision, content: stableJson(settings) }],
    message,
    effect: 'settings',
    operationId,
  });
  await context.propose([operation]);
  return settings;
}

type ActionHandler<T = ObjectValue> = (input: T, context: ModuleActionContext) => Promise<unknown>;

export const seriesList: ActionHandler = async (_input, context) => (await readSeriesSettings(context)).settings.series;

export const seriesGet: ActionHandler<ReturnType<typeof seriesGetInput.parse>> = async (input, context) =>
  (await readSeriesSettings(context)).settings.series.find(series => series.id === input.id) ?? null;

export const seriesCreate: ActionHandler<ReturnType<typeof seriesCreateInput.parse>> = async (input, context) => {
  const { settings, revision } = await readSeriesSettings(context);
  assertSourceRevision(input, revision ?? 'missing', 'series settings revision');
  const name = input.name.trim();
  const bibleProjectId = input.bibleProjectId.trim();
  const created: SeriesRecord = {
    id: `series-${slugifyHint(name) || 'series'}-${randomUUID().slice(0, 8)}`,
    name,
    ownerId: input.ownerId ?? context.projectId,
    bibleProjectId,
    memberProjectIds: [],
    createdAt: new Date().toISOString(),
  };
  settings.series.push(created);
  await proposeSeriesSettings(context, settings, revision, `Create Story series ${created.id}`, requestedOperationId(input));
  return created;
};

export const seriesUpdate: ActionHandler<ReturnType<typeof seriesUpdateInput.parse>> = async (input, context) => {
  const { settings, revision } = await readSeriesSettings(context);
  assertSourceRevision(input, revision ?? 'missing', 'series settings revision');
  const index = settings.series.findIndex(series => series.id === input.id);
  if (index < 0) throw moduleActionInputError(`Series not found: ${input.id}`);
  const { patch } = input;
  const previous = settings.series[index] as SeriesRecord;
  const next: SeriesRecord = {
    ...previous,
    name: patch.name?.trim() ?? previous.name,
    bibleProjectId: patch.bibleProjectId?.trim() ?? previous.bibleProjectId,
    memberProjectIds: Array.isArray(patch.memberProjectIds)
      ? [...new Set(patch.memberProjectIds.filter((id): id is string => typeof id === 'string'))]
      : (previous.memberProjectIds ?? []),
  };
  if (!next.name || !next.bibleProjectId) throw moduleActionInputError('Series name and stable bibleProjectId are required');
  settings.series[index] = next;
  await proposeSeriesSettings(context, settings, revision, `Update Story series ${next.id}`, requestedOperationId(input));
  return next;
};

export const seriesDelete: ActionHandler<ReturnType<typeof seriesDeleteInput.parse>> = async (input, context) => {
  const { settings, revision } = await readSeriesSettings(context);
  assertSourceRevision(input, revision ?? 'missing', 'series settings revision');
  const before = settings.series.length;
  settings.series = settings.series.filter(series => series.id !== input.id);
  if (settings.series.length === before) throw moduleActionInputError(`Series not found: ${input.id}`);
  settings.bindings = settings.bindings.filter(binding => binding.seriesId !== input.id);
  await proposeSeriesSettings(context, settings, revision, `Delete Story series ${input.id}`, requestedOperationId(input));
  return { removed: true };
};

export const seriesBindingGet: ActionHandler = async (_input, context) => {
  const { settings } = await readSeriesSettings(context);
  const projectId = context.reader.snapshot.projectId;
  const binding = settings.bindings.find(entry => entry.projectId === projectId);
  if (!binding) return { binding: null, series: null };
  const series = settings.series.find(entry => entry.id === binding.seriesId) as SeriesRecord;
  return { binding, bibleProjectId: series.bibleProjectId, series };
};

export const seriesBindingUpdate: ActionHandler<ReturnType<typeof seriesBindingUpdateInput.parse>> = async (input, context) => {
  const { settings, revision } = await readSeriesSettings(context);
  assertSourceRevision(input, revision ?? 'missing', 'series settings revision');
  const series = settings.series.find(entry => entry.id === input.seriesId);
  if (!series) throw moduleActionInputError('Series not found');
  const projectId = context.reader.snapshot.projectId;
  series.memberProjectIds = [...new Set([...(series.memberProjectIds ?? []), projectId])];
  const binding: WorkSeriesBinding = { projectId, seriesId: series.id };
  const bibleRev = input.bibleRev?.trim();
  const coverLabel = input.coverLabel?.trim();
  if (bibleRev) binding.bibleRev = bibleRev;
  if (coverLabel) binding.coverLabel = coverLabel;
  const index = settings.bindings.findIndex(item => item.projectId === projectId);
  if (index < 0) settings.bindings.push(binding);
  else settings.bindings[index] = binding;
  await proposeSeriesSettings(context, settings, revision, `Bind work to Story series ${series.id}`, requestedOperationId(input));
  return { binding, bibleProjectId: series.bibleProjectId };
};

export const seriesBindingDelete: ActionHandler<ReturnType<typeof seriesBindingDeleteInput.parse>> = async (input, context) => {
  const { settings, revision } = await readSeriesSettings(context);
  assertSourceRevision(input, revision ?? 'missing', 'series settings revision');
  const projectId = context.reader.snapshot.projectId;
  const prior = settings.bindings.find(item => item.projectId === projectId);
  if (!prior) throw moduleActionInputError('Series binding not found');
  settings.bindings = settings.bindings.filter(item => item.projectId !== projectId);
  const series = settings.series.find(item => item.id === prior.seriesId);
  if (series?.memberProjectIds) series.memberProjectIds = series.memberProjectIds.filter(id => id !== projectId);
  await proposeSeriesSettings(context, settings, revision, 'Remove Story series binding', requestedOperationId(input));
  return { removed: true };
};

export const seriesOverlay: ActionHandler = async (_input, context) => {
  const { settings } = await readSeriesSettings(context);
  const projectId = context.reader.snapshot.projectId;
  const binding = settings.bindings.find(item => item.projectId === projectId);
  if (!binding) return null;
  const series = settings.series.find(item => item.id === binding.seriesId) as SeriesRecord;
  const linked = await context.linkedReader(series.bibleProjectId);
  const work = await readStorySnapshot(context.reader);
  const bible = await readStorySnapshot(linked);
  const merged = mergeSeriesOverlay({
    snapshot: context.reader.snapshot,
    workEntities: work.entities,
    workLinks: work.links,
    bibleEntities: bible.entities,
    bibleLinks: bible.links,
  }).data;
  return {
    entities: [...merged.entities.values()],
    workEntities: [...work.entities.values()],
    bibleEntities: [...bible.entities.values()],
    links: merged.links,
    workSnapshot: context.reader.snapshot,
    bibleSnapshot: linked.snapshot,
    binding,
    series,
  };
};
