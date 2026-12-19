import { randomUUID } from 'node:crypto';
import type { ModuleActionContext } from '@codexia/contracts';
import { moduleActionInputError, parseRecord } from '@codexia/module-runtime/module-actions';
import { mergeSeriesOverlay } from '../domain/index.js';
import { buildOperation, isRecord, type ObjectValue, readTextFile, stableJson } from '../operations.js';
import { readStorySnapshot } from '../snapshot.js';
import { assertSourceRevision, requestedOperationId, slugifyHint, stringValue } from './support.js';

const SERIES_SETTINGS_PATH = 'meta/scriptorium/modules/story/v1/series.json';

type SeriesRecord = {
  id: string;
  name: string;
  ownerId: string;
  bibleProjectId?: string;
  memberProjectIds?: string[];
  /** Legacy owner-local IDs stay explicit until migration resolves them for review. */
  legacyBibleProjectId?: string;
  legacyMemberProjectIds?: string[];
  createdAt: string;
  [key: string]: unknown;
};
type WorkSeriesBinding = {
  projectId?: string;
  legacyProjectId?: string;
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
  return {
    settings: {
      ...parsed,
      version: 1,
      series: parsed.series as unknown as SeriesRecord[],
      bindings: parsed.bindings as unknown as WorkSeriesBinding[],
    },
    revision: file.revision,
  };
}

function assertSeriesSettings(settings: SeriesSettings): void {
  for (const series of settings.series) {
    if (
      !series.id ||
      !series.name?.trim() ||
      !series.ownerId?.trim() ||
      (!series.bibleProjectId?.trim() && !series.legacyBibleProjectId?.trim()) ||
      (series.bibleProjectId !== undefined && !series.bibleProjectId.trim()) ||
      (series.legacyBibleProjectId !== undefined && !series.legacyBibleProjectId.trim()) ||
      (series.memberProjectIds !== undefined &&
        (!Array.isArray(series.memberProjectIds) || series.memberProjectIds.some(id => typeof id !== 'string'))) ||
      (series.legacyMemberProjectIds !== undefined &&
        (!Array.isArray(series.legacyMemberProjectIds) || series.legacyMemberProjectIds.some(id => typeof id !== 'string')))
    ) {
      throw new TypeError('Story series records require id, name, ownerId, and valid repository bindings');
    }
  }
  const ids = settings.series.map(series => series.id);
  if (new Set(ids).size !== ids.length) throw new TypeError('Story series IDs must be unique');
  for (const binding of settings.bindings) {
    if (
      (!binding.projectId?.trim() && !binding.legacyProjectId?.trim()) ||
      !binding.seriesId?.trim() ||
      !settings.series.some(series => series.id === binding.seriesId)
    ) {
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

type ActionHandler = (input: ObjectValue, context: ModuleActionContext) => Promise<unknown>;

export const seriesList: ActionHandler = async (_input, context) => (await readSeriesSettings(context)).settings.series;

export const seriesGet: ActionHandler = async (input, context) =>
  (await readSeriesSettings(context)).settings.series.find(series => series.id === input.id) ?? null;

export const seriesCreate: ActionHandler = async (input, context) => {
  const { settings, revision } = await readSeriesSettings(context);
  assertSourceRevision(input, revision ?? 'missing', 'series settings revision');
  const name = stringValue(input.name, 'name').trim();
  const bibleProjectId = stringValue(input.bibleProjectId, 'bibleProjectId').trim();
  const created: SeriesRecord = {
    id: `series-${slugifyHint(name) || 'series'}-${randomUUID().slice(0, 8)}`,
    name,
    ownerId: stringValue(input.ownerId ?? context.projectId, 'ownerId'),
    bibleProjectId,
    memberProjectIds: [],
    createdAt: new Date().toISOString(),
  };
  settings.series.push(created);
  await proposeSeriesSettings(context, settings, revision, `Create Story series ${created.id}`, requestedOperationId(input));
  return created;
};

export const seriesUpdate: ActionHandler = async (input, context) => {
  const { settings, revision } = await readSeriesSettings(context);
  assertSourceRevision(input, revision ?? 'missing', 'series settings revision');
  const index = settings.series.findIndex(series => series.id === input.id);
  if (index < 0) throw moduleActionInputError(`Series not found: ${String(input.id)}`);
  const patch = parseRecord(input.patch, 'patch', 'invalid_input');
  const previous = settings.series[index] as SeriesRecord;
  const next: SeriesRecord = {
    ...previous,
    name: patch.name !== undefined ? stringValue(patch.name, 'name').trim() : previous.name,
    bibleProjectId:
      patch.bibleProjectId !== undefined ? stringValue(patch.bibleProjectId, 'bibleProjectId').trim() : previous.bibleProjectId,
    memberProjectIds: Array.isArray(patch.memberProjectIds)
      ? [...new Set(patch.memberProjectIds.filter((id): id is string => typeof id === 'string'))]
      : (previous.memberProjectIds ?? []),
  };
  if (!next.name || !next.bibleProjectId) throw moduleActionInputError('Series name and stable bibleProjectId are required');
  settings.series[index] = next;
  await proposeSeriesSettings(context, settings, revision, `Update Story series ${next.id}`, requestedOperationId(input));
  return next;
};

export const seriesDelete: ActionHandler = async (input, context) => {
  const { settings, revision } = await readSeriesSettings(context);
  assertSourceRevision(input, revision ?? 'missing', 'series settings revision');
  const before = settings.series.length;
  settings.series = settings.series.filter(series => series.id !== input.id);
  if (settings.series.length === before) throw moduleActionInputError(`Series not found: ${String(input.id)}`);
  settings.bindings = settings.bindings.filter(binding => binding.seriesId !== input.id);
  await proposeSeriesSettings(context, settings, revision, `Delete Story series ${String(input.id)}`, requestedOperationId(input));
  return { removed: true };
};

export const seriesBindingGet: ActionHandler = async (_input, context) => {
  const { settings } = await readSeriesSettings(context);
  const projectId = context.reader.snapshot.projectId;
  const binding = settings.bindings.find(entry => entry.projectId === projectId);
  if (!binding)
    return {
      binding: null,
      series: null,
      requiresAuthorReview: settings.bindings.some(entry => !entry.projectId),
      unresolvedLegacyBindings: settings.bindings
        .filter(entry => !entry.projectId)
        .map(entry => ({ legacyProjectId: entry.projectId, seriesId: entry.seriesId })),
    };
  const series = settings.series.find(entry => entry.id === binding.seriesId);
  if (!series) return { binding, series: null, requiresAuthorReview: true, error: 'bound_series_missing' };
  return {
    binding,
    bibleProjectId: series.bibleProjectId ?? null,
    series,
    requiresAuthorReview: !series.bibleProjectId,
    legacyBibleProjectId: series.legacyBibleProjectId ?? null,
  };
};

export const seriesBindingUpdate: ActionHandler = async (input, context) => {
  const { settings, revision } = await readSeriesSettings(context);
  assertSourceRevision(input, revision ?? 'missing', 'series settings revision');
  const series = settings.series.find(entry => entry.id === input.seriesId);
  if (!series) throw moduleActionInputError('Series not found');
  if (!series.bibleProjectId)
    throw Object.assign(new Error('The series Bible still uses a legacy project ID and requires author review before it can be linked.'), {
      code: 'author_review_required',
    });
  const projectId = context.reader.snapshot.projectId;
  series.memberProjectIds = [...new Set([...(series.memberProjectIds ?? []), projectId])];
  const binding: WorkSeriesBinding = { projectId, seriesId: series.id };
  if (typeof input.bibleRev === 'string' && input.bibleRev.trim()) binding.bibleRev = input.bibleRev.trim();
  if (typeof input.coverLabel === 'string' && input.coverLabel.trim()) binding.coverLabel = input.coverLabel.trim();
  const index = settings.bindings.findIndex(item => item.projectId === projectId);
  if (index < 0) settings.bindings.push(binding);
  else settings.bindings[index] = binding;
  await proposeSeriesSettings(context, settings, revision, `Bind work to Story series ${series.id}`, requestedOperationId(input));
  return { binding, bibleProjectId: series.bibleProjectId };
};

export const seriesBindingDelete: ActionHandler = async (input, context) => {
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
  if (!binding) {
    if (settings.bindings.some(item => !item.projectId))
      throw Object.assign(new Error('Legacy series bindings must be resolved by the author before the overlay can be read.'), {
        code: 'author_review_required',
      });
    return null;
  }
  const series = settings.series.find(item => item.id === binding.seriesId);
  if (!series) return null;
  if (!series.bibleProjectId)
    throw Object.assign(new Error('The series Bible repository ID is unresolved and requires author review.'), {
      code: 'author_review_required',
    });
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
