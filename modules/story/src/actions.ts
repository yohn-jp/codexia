import { createHash, randomUUID } from 'node:crypto';
import {
  type ActionResult,
  type ChangeOperation,
  type ChangeProposal,
  type FileRevision,
  type ModuleAction,
  type ModuleActionContext,
  type ModuleContext,
  nextOrderKey,
  type ProposalStatus,
  type SnapshotId,
  snapshotKey,
  snapshotScopeRevision,
  type ValueSchema,
} from '@codexia/contracts';
import YAML from 'yaml';
import { buildReaderModel } from './actions/reader-model.js';
import {
  seriesBindingDelete,
  seriesBindingGet,
  seriesBindingUpdate,
  seriesCreate,
  seriesDelete,
  seriesGet,
  seriesList,
  seriesOverlay,
  seriesUpdate,
} from './actions/series.js';
import { assertSourceRevision, canonical, requestedOperationId, slugifyHint, stringValue } from './actions/support.js';
import { createZukanHandlers, staleSuggestionsForNotesEdit, zukanCreateSchema } from './actions/zukan.js';
import { buildStoryContextPackage } from './domain/context.js';
import {
  analyzeThreadLifecycles,
  buildLocationMap,
  buildMentionDictionary,
  buildSceneContext,
  buildSceneLocationInfos,
  buildSceneTimelineEntries,
  buildStoryCooccurrence,
  collectSceneTextInputs,
  computeThreadForgetRisks,
  diffReaderAndCharacterKnowledge,
  extractReaderDisclosures,
  findMentions,
  getBacklinks,
  getEntityAppearances,
  getEntityStateHistory,
  getGraphData,
  getThreadStatus,
  getThreadsOverview,
  getVolumeTree,
  getWorldStateAtScene,
  listByType,
  listRuleStateEvents,
  mergeSeriesOverlay,
  type SceneTextForDisclosure,
  type StoryEntity,
  type StoryEntityType,
} from './domain/index.js';
import {
  applyNarrativeDecisions,
  type NarrativeDecision,
  type NarrativeDisposition,
  type NarrativeFinding,
  narrativeFindings,
  narrativeSourceFingerprint,
} from './domain/narrativeReview.js';
import { nativeKnowledge } from './domain/nativeKnowledge.js';
import { parseWorldTime, temporalScene } from './domain/temporal.js';
import type { SceneStateEvent } from './domain/worldState.js';
import { buildNarrativeChangeProposal, identifyNarrativeChangeSet } from './narrativeChangeSet.js';
import { appendProposedTextToNotes, collectNotesPlainTexts, normalizeNotes } from './notes.js';
import { buildOperation, isRecord, type ObjectValue, type ProposedWrite, parseRecord, readTextFile, stableJson } from './operations.js';
import { type LoadedStorySnapshot, readStorySnapshot } from './snapshot.js';

const STORY_STATE_ROOT = 'meta/scriptorium/modules/story';
const SERIES_SETTINGS_PATH = `${STORY_STATE_ROOT}/v1/series.json`;
const STATE_PROPOSALS_PATH = `${STORY_STATE_ROOT}/state-proposals.jsonl`;
const ZUKAN_SUGGESTIONS_PATH = `${STORY_STATE_ROOT}/zukan-suggestions.jsonl`;
const REVIEW_PATH = `${STORY_STATE_ROOT}/v1/narrative-review.json`;
const SCENARIO_PATH = `${STORY_STATE_ROOT}/v1/scenarios.json`;

const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const ENTITY_TYPES = new Set<StoryEntityType>([
  'character',
  'location',
  'item',
  'faction',
  'event',
  'thread',
  'scene',
  'chapter',
  'volume',
  'arc',
  'lore',
  'dialogue_sketch',
]);
const ID_PREFIX: Partial<Record<StoryEntityType, string>> = {
  character: 'char-',
  location: 'loc-',
  item: 'item-',
  faction: 'faction-',
  lore: 'lore-',
  scene: 'sc-',
  chapter: 'ch-',
  volume: 'vol-',
  arc: 'arc-',
  thread: 'thread-',
  event: 'event-',
  dialogue_sketch: 'ds-',
};

type MaybeStoryTokenizer = {
  analyze(
    text: string,
    snapshot: SnapshotId,
    signal: AbortSignal,
  ): Promise<{
    tokens: Array<{ surface: string; pos: string; posDetail?: string[]; start: number; end: number }>;
  }>;
};
type StoredStateProposal = {
  id: string;
  scene_id: string;
  event_json: string;
  manuscript_hash: string;
  status: 'proposed' | 'stale' | 'approved' | 'rejected' | string;
  conflict_event_ids_json: string;
  duplicate_of_proposal_id: string | null;
  history_json: string;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
};
type StateProposal = {
  id: string;
  event: Record<string, unknown>;
  manuscriptHash: string;
  status: string;
  conflictEventIds: string[];
  duplicateOfProposalId: string | null;
  history: Array<Record<string, unknown>>;
  createdAt: string;
  updatedAt: string;
};

type StoryCapabilityContext = ModuleContext & {
  acquireCapability<T>(id: string): Promise<{ value: T; release(): Promise<void> }>;
};

const passThrough: ValueSchema = {
  parse(value) {
    return value;
  },
};
const ACTION_PROPOSALS = Symbol('story-action-proposals');
function withActionProposal<T>(value: T, proposal: ChangeProposal): T & { [ACTION_PROPOSALS]?: ChangeProposal[] } {
  return Object.assign(value as object, { [ACTION_PROPOSALS]: [proposal] }) as T & { [ACTION_PROPOSALS]?: ChangeProposal[] };
}
const objectSchema: ValueSchema<ObjectValue> = {
  parse(value) {
    return parseRecord(value);
  },
};
function fieldSchema(required: string[] = [], optionalStrings: string[] = []): ValueSchema<ObjectValue> {
  return {
    parse(value) {
      const input = parseRecord(value);
      for (const key of required) {
        if (!(key in input)) throw new TypeError(`Missing required field: ${key}`);
      }
      for (const key of optionalStrings) {
        if (input[key] !== undefined && typeof input[key] !== 'string') throw new TypeError(`${key} must be a string`);
      }
      return input;
    },
  };
}
function arraySchema(requiredKey: string): ValueSchema<ObjectValue> {
  return {
    parse(value) {
      const input = parseRecord(value);
      if (!Array.isArray(input[requiredKey])) throw new TypeError(`${requiredKey} must be an array`);
      return input;
    },
  };
}

function failure(context: ModuleActionContext, error: unknown): ActionResult {
  const cause = error instanceof Error ? error : new Error(String(error));
  const code =
    typeof (error as { code?: unknown } | null)?.code === 'string'
      ? String((error as { code: string }).code)
      : cause instanceof TypeError
        ? 'invalid_input'
        : 'story_action_failed';
  return {
    ok: false,
    snapshot: context.reader.snapshot,
    error: { code, message: cause.message, retryable: false },
  };
}

function action(
  id: string,
  effect: ModuleAction['effect'],
  inputSchema: ValueSchema = objectSchema,
  handler: (input: ObjectValue, context: ModuleActionContext) => Promise<unknown>,
): ModuleAction {
  return {
    id,
    effect,
    inputSchema,
    outputSchema: passThrough,
    async invoke(value, context) {
      try {
        if (context.signal.aborted) throw context.signal.reason ?? new Error('Action cancelled');
        const input = inputSchema.parse(value) as ObjectValue;
        const proposals: NonNullable<Extract<ActionResult, { ok: true }>['proposals']> = [];
        const actionContext: ModuleActionContext = {
          ...context,
          async propose(operations, evidence, proposalId) {
            const proposal = await context.propose(operations, evidence, proposalId);
            proposals.push(proposal);
            return proposal;
          },
        };
        const returned = (await handler(input, actionContext)) as unknown;
        let data = returned;
        if (returned && typeof returned === 'object' && ACTION_PROPOSALS in returned) {
          const result = returned as { [ACTION_PROPOSALS]?: ChangeProposal[] };
          proposals.push(...(result[ACTION_PROPOSALS] ?? []));
          const clean = { ...(returned as Record<string, unknown>) };
          delete (clean as Record<PropertyKey, unknown>)[ACTION_PROPOSALS];
          data = clean;
        }
        if (context.signal.aborted) throw context.signal.reason ?? new Error('Action cancelled');
        return { ok: true, snapshot: context.reader.snapshot, data, ...(proposals.length ? { proposals } : {}) };
      } catch (error) {
        return failure(context, error);
      }
    },
  };
}

function recordFromParsedLine(line: string): StoredStateProposal {
  const value = JSON.parse(line) as unknown;
  if (!isRecord(value) || typeof value.id !== 'string')
    throw new TypeError('Story state proposal JSONL contains a row without a stable id');
  return value as StoredStateProposal;
}

async function readStateProposals(context: ModuleActionContext): Promise<{
  rows: StoredStateProposal[];
  revision: string | null;
}> {
  const file = await readTextFile(context.reader, STATE_PROPOSALS_PATH);
  const rows = file.content
    .split(/\r?\n/)
    .filter(line => line.trim())
    .map(recordFromParsedLine);
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new TypeError('Story state proposal IDs are duplicated');
  return { rows, revision: file.revision };
}

function normalizeStoredProposal(row: StoredStateProposal): StateProposal {
  const event = typeof row.event_json === 'string' ? JSON.parse(row.event_json) : row.event_json;
  const history = typeof row.history_json === 'string' ? JSON.parse(row.history_json) : row.history_json;
  const conflicts = typeof row.conflict_event_ids_json === 'string' ? JSON.parse(row.conflict_event_ids_json) : row.conflict_event_ids_json;
  if (!isRecord(event) || !Array.isArray(history) || !Array.isArray(conflicts))
    throw new TypeError(`Malformed state proposal row: ${row.id}`);
  return {
    id: row.id,
    event,
    manuscriptHash: row.manuscript_hash,
    status: row.status,
    conflictEventIds: conflicts.filter((id): id is string => typeof id === 'string'),
    duplicateOfProposalId: typeof row.duplicate_of_proposal_id === 'string' ? row.duplicate_of_proposal_id : null,
    history: history.filter(isRecord),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function storedProposal(proposal: StateProposal, prior?: StoredStateProposal): StoredStateProposal {
  return {
    ...(prior ?? {}),
    id: proposal.id,
    scene_id: String(proposal.event.sceneId ?? prior?.scene_id ?? ''),
    event_json: JSON.stringify(proposal.event),
    manuscript_hash: proposal.manuscriptHash,
    status: proposal.status,
    conflict_event_ids_json: JSON.stringify(proposal.conflictEventIds),
    duplicate_of_proposal_id: proposal.duplicateOfProposalId,
    history_json: JSON.stringify(proposal.history),
    created_at: proposal.createdAt,
    updated_at: proposal.updatedAt,
  };
}

function stateProposalFile(rows: readonly StoredStateProposal[]): string {
  return rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');
}

function manuscriptTextHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function createStateEvent(input: ObjectValue, scene: StoryEntity, manuscriptHash: string): StateProposal {
  const raw = parseRecord(input.event, 'event');
  const kind = raw.kind;
  if (!['location', 'acquaintance', 'ownership', 'knowledge', 'attribute'].includes(String(kind)))
    throw new TypeError('event.kind is invalid');
  const subject = stringValue(raw.subject, 'event.subject');
  const object = raw.object === null ? null : stringValue(raw.object, 'event.object');
  const payload = isRecord(raw.payload) ? raw.payload : {};
  if (payload.layer !== undefined && !['objective', 'character-belief', 'reader-knowledge'].includes(String(payload.layer)))
    throw new TypeError('Invalid state layer');
  if (
    kind === 'attribute' &&
    (typeof payload.predicate !== 'string' ||
      !['affiliation', 'rank', 'life'].includes(payload.predicate) ||
      typeof payload.value !== 'string' ||
      !payload.value.trim() ||
      object !== null)
  )
    throw new TypeError('Attribute events require a supported predicate, value and null object');
  const now = new Date().toISOString();
  const event = {
    sceneId: scene.id,
    order: typeof scene.raw.order === 'number' ? scene.raw.order : 0,
    kind,
    subject,
    object,
    payload,
    source: 'llm-draft',
    eventId: typeof raw.eventId === 'string' && raw.eventId ? raw.eventId : `state-${randomUUID()}`,
    propositionId: typeof raw.propositionId === 'string' && raw.propositionId ? raw.propositionId : `proposition-${randomUUID()}`,
    evidence: Array.isArray(raw.evidence) ? raw.evidence : [{ sceneId: scene.id }],
    confidence: typeof raw.confidence === 'number' ? Math.max(0, Math.min(1, raw.confidence)) : 0.5,
    createdAt: now,
    status: 'proposed',
    ...(typeof raw.replacesEventId === 'string' ? { replacesEventId: raw.replacesEventId } : {}),
  };
  return {
    id: typeof input.id === 'string' && SAFE_ID.test(input.id) ? input.id : `state-proposal-${randomUUID()}`,
    event,
    manuscriptHash,
    status: 'proposed',
    conflictEventIds: [],
    duplicateOfProposalId: null,
    history: [{ action: 'created', at: now, event }],
    createdAt: now,
    updatedAt: now,
  };
}

function validateEventReferences(event: Record<string, unknown>, story: LoadedStorySnapshot): void {
  const subject = typeof event.subject === 'string' ? story.entities.get(event.subject) : undefined;
  const object = typeof event.object === 'string' ? story.entities.get(event.object) : undefined;
  if (!subject) throw new TypeError('State event subject must reference an existing entity');
  if (typeof event.object === 'string' && !object) throw new TypeError('State event object must reference an existing entity');
  if (event.kind === 'location' && subject.type !== 'character') throw new TypeError('Location state subject must be a character');
  if (event.kind === 'location' && object?.type !== 'location') throw new TypeError('Location state object must be a location');
  if (event.kind === 'ownership' && subject.type !== 'item') throw new TypeError('Ownership state subject must be an item');
  if (event.kind === 'attribute' && subject.type !== 'character') throw new TypeError('Attribute state subject must be a character');
  if (event.kind === 'knowledge' && subject.type !== 'character') throw new TypeError('Knowledge subject must be a character');
}

function contentRevision(value: unknown): string {
  return `"sha256-${createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')}"`;
}
function scenarioSaveIdentity(projectId: string, operationId: string): { scenarioId: string; proposalId: string } {
  const trimmedOperationId = operationId.trim();
  const normalizedOperationId = trimmedOperationId.startsWith('story-') ? trimmedOperationId : `story-${trimmedOperationId}`;
  const digest = createHash('sha256')
    .update(JSON.stringify([projectId, normalizedOperationId]))
    .digest('hex');
  return { scenarioId: `scenario-${digest}`, proposalId: `story-scenario-save-${digest}` };
}
async function storyEntityScopes(reader: ModuleActionContext['reader']) {
  return Promise.all(
    ['bible', 'plot'].map(async prefix => ({
      prefix,
      revision: await snapshotScopeRevision(reader, prefix),
    })),
  );
}
function sourceEntityRevision(entity: StoryEntity): string {
  return contentRevision({ raw: entity.raw, body: entity.body ?? null });
}

function entityCollectionRevision(entities: Iterable<StoryEntity>): string {
  return contentRevision(
    [...entities].map(entity => [entity.id, sourceEntityRevision(entity)]).sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
}
function entityWithRevision(
  entity: StoryEntity,
  story: LoadedStorySnapshot,
): StoryEntity & { revision: string; fileRevision: string | null } {
  return {
    ...entity,
    revision: sourceEntityRevision(entity),
    fileRevision: story.revisions.get(entity.filePath) ?? null,
  };
}

function pathForEntity(type: StoryEntityType, id: string, raw: ObjectValue): string {
  if (!SAFE_ID.test(id)) throw new TypeError('`id` must contain only letters, numbers, hyphens, and underscores');
  if (type === 'character') return `bible/characters/${id}/profile.yaml`;
  const flat: Partial<Record<StoryEntityType, string>> = {
    location: 'bible/locations',
    item: 'bible/items',
    faction: 'bible/factions',
    event: 'bible/timeline/events',
    lore: 'bible/lore',
    thread: 'plot/threads',
    arc: 'plot/arcs',
    dialogue_sketch: 'bible/dialogue_sketches',
  };
  if (flat[type]) return `${flat[type]}/${id}.yaml`;
  if (type === 'volume') return `plot/volumes/${id}/volume.yaml`;
  if (type === 'chapter') {
    const volume = stringValue(raw.volume, 'volume');
    if (!SAFE_ID.test(volume)) throw new TypeError('`volume` must contain only letters, numbers, hyphens, and underscores');
    return `plot/volumes/${volume}/chapters/${id}/chapter.yaml`;
  }
  if (type === 'scene') {
    const volume = stringValue(raw.volume, 'volume');
    const chapter = stringValue(raw.chapter, 'chapter');
    if (!SAFE_ID.test(volume) || !SAFE_ID.test(chapter))
      throw new TypeError('Scene volume and chapter IDs must contain only letters, numbers, hyphens, and underscores');
    return `plot/volumes/${volume}/chapters/${chapter}/scenes/${id}.yaml`;
  }
  throw new TypeError(`Cannot create entities of type "${type}"`);
}

function allocateEntityId(type: StoryEntityType, entities: ReadonlyMap<string, StoryEntity>, hint?: string): string {
  const prefix = ID_PREFIX[type] ?? `${type.replace(/_/g, '-')}-`;
  const slug = hint?.trim() ? slugifyHint(hint) : '';
  const base = slug ? `${prefix}${slug}` : `${prefix}1`;
  if (!entities.has(base) && SAFE_ID.test(base)) return base;
  for (let n = 2; n < 10_000; n++) {
    const candidate = slug ? `${base}-${n}` : `${prefix}${n}`;
    if (!entities.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

function sanitizeScalar(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^[=\-_~]{3,}\s*$/.test(line))
    .join(' ')
    .trim();
}

function validateReferences(raw: ObjectValue, story: LoadedStorySnapshot, omitId?: string): void {
  const requireEntity = (id: unknown, label: string) => {
    if (typeof id !== 'string' || !story.entities.has(id) || id === omitId)
      throw new TypeError(`${label} must reference an existing entity`);
    if (story.duplicateIds.has(id))
      throw Object.assign(new Error(`${label} references an ambiguous duplicate entity ID`), { code: 'operation_precondition_conflict' });
  };
  const requireType = (id: unknown, type: StoryEntityType, label: string) => {
    requireEntity(id, label);
    if (story.entities.get(id as string)?.type !== type) throw new TypeError(`${label} must reference a ${type}`);
  };
  for (const id of referencedEntityIds(raw)) requireEntity(id, 'Story reference');
  if (raw.volume !== undefined && raw.volume !== null) requireType(raw.volume, 'volume', 'volume');
  if (raw.chapter !== undefined && raw.chapter !== null) requireType(raw.chapter, 'chapter', 'chapter');
  if (raw.pov !== undefined && raw.pov !== null) requireType(raw.pov, 'character', 'pov');
  if (raw.location !== undefined && raw.location !== null) requireType(raw.location, 'location', 'location');
  if (raw.resolution !== undefined && raw.resolution !== null) requireType(raw.resolution, 'scene', 'resolution');
}

function relationSignature(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const target = value.target ?? value.to ?? value.scene ?? value.id;
  if (typeof target !== 'string' || typeof value.kind !== 'string') return null;
  return `${target}\0${value.kind}`;
}

function relationDirectionAllowed(from: StoryEntity, to: StoryEntity, kind: string): boolean {
  if (!['plants', 'planted', 'advances', 'payoff'].includes(kind)) return true;
  if (from.type === 'thread') return to.type === 'scene' && (kind === 'planted' || kind === 'payoff');
  if (from.type === 'scene') return to.type === 'thread' && (kind === 'plants' || kind === 'advances' || kind === 'payoff');
  return false;
}

function validateNewRelationDirections(before: unknown, after: unknown, from: StoryEntity, story: LoadedStorySnapshot): void {
  const prior = new Set(Array.isArray(before) ? before.map(relationSignature).filter((value): value is string => value !== null) : []);
  if (!Array.isArray(after)) return;
  for (const relation of after) {
    const signature = relationSignature(relation);
    if (!signature || prior.has(signature) || !isRecord(relation)) continue;
    const targetId = relation.target ?? relation.to ?? relation.scene ?? relation.id;
    const target = typeof targetId === 'string' ? story.entities.get(targetId) : undefined;
    if (!target || !relationDirectionAllowed(from, target, String(relation.kind))) {
      throw new TypeError(
        `The ${String(relation.kind)} thread relation must point between a scene and a thread in the supported direction`,
      );
    }
  }
}

function referencedEntityIds(raw: ObjectValue): string[] {
  const ids = new Set<string>();
  const relationFields = [
    'appears',
    'mentions',
    'plants',
    'advances',
    'related',
    'pov',
    'affiliated',
    'target',
    'first_appears',
    'planted',
    'payoff',
  ];
  const add = (value: unknown) => {
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (typeof item === 'string' && item) ids.add(item);
      else if (isRecord(item)) {
        const target = item.target ?? item.to ?? item.scene ?? item.id;
        if (typeof target === 'string' && target) ids.add(target);
      }
    }
  };
  for (const key of ['volume', 'chapter', 'pov', 'location', 'resolution', ...relationFields]) add(raw[key]);
  if (Array.isArray(raw.relations)) add(raw.relations);
  if (isRecord(raw.entities)) for (const key of relationFields) add(raw.entities[key]);
  if (isRecord(raw.threads)) {
    add(raw.threads.plants);
    add(raw.threads.advances);
  }
  return [...ids];
}

function yamlContent(value: ObjectValue): string {
  return YAML.stringify(value);
}

async function readForWrite(context: ModuleActionContext, path: string): Promise<{ revision: string | null; content: string }> {
  const file = await context.reader.read(path);
  return file ? { revision: file.revision, content: file.content } : { revision: null, content: '' };
}

async function prepareEntityUpdate(input: {
  story: LoadedStorySnapshot;
  context: ModuleActionContext;
  id: string;
  patch: ObjectValue;
  effect?: 'structure' | 'metadata';
}): Promise<{ entity: StoryEntity; raw: ObjectValue; content: string; path: string; revision: string; reads: FileRevision[] }> {
  const entity = input.story.entities.get(input.id);
  if (!entity) throw new TypeError(`Entity not found: ${input.id}`);
  if (typeof input.patch.type === 'string' && input.patch.type !== entity.type) throw new TypeError("Cannot change an entity's `type`");
  const patch = { ...input.patch };
  if (patch['links[+]'] !== undefined) {
    if (patch.relations !== undefined || !isRecord(patch['links[+]']))
      throw new TypeError('`links[+]` requires one link object without `relations`');
    const link = patch['links[+]'] as ObjectValue;
    const target = link.to ?? link.target;
    if (typeof target !== 'string' || !input.story.entities.has(target)) throw new TypeError('Link target not found');
    const relations = Array.isArray(entity.raw.relations) ? [...entity.raw.relations] : [];
    relations.push({ target, kind: link.type ?? link.kind ?? 'related' });
    patch.relations = relations;
    delete patch['links[+]'];
  }
  if (entity.type === 'scene' && Object.hasOwn(patch, 'world_time')) parseWorldTime(patch.world_time);
  const next: ObjectValue = { ...entity.raw, ...patch, id: entity.id, type: entity.type };
  if ('name' in next) next.name = sanitizeScalar(next.name);
  if ('title' in next) next.title = sanitizeScalar(next.title);
  for (const [key, value] of Object.entries(patch)) if (value === null) delete next[key];
  if (next.notes !== undefined) {
    const normalized = normalizeNotes(next.notes);
    if (normalized) next.notes = normalized;
  }
  validateNewRelationDirections(entity.raw.relations, next.relations, entity, input.story);
  validateReferences(next, input.story, entity.id);
  const file = await readForWrite(input.context, entity.filePath);
  if (file.revision === null) throw new TypeError(`Entity file is missing: ${entity.filePath}`);
  const reads: FileRevision[] = [{ path: entity.filePath, revision: file.revision }];
  for (const id of referencedEntityIds(next)) {
    if (id === entity.id) continue;
    const referenced = input.story.entities.get(id);
    if (!referenced) throw new TypeError(`Story reference is missing: ${id}`);
    const revision = input.story.revisions.get(referenced.filePath);
    if (!revision) throw new TypeError(`Referenced entity file is missing: ${referenced.filePath}`);
    if (!reads.some(entry => entry.path === referenced.filePath)) reads.push({ path: referenced.filePath, revision });
  }
  return { entity, raw: next, content: yamlContent(next), path: entity.filePath, revision: file.revision, reads };
}

function timelineInputs(story: LoadedStorySnapshot) {
  return buildSceneLocationInfos(story).data.map(info => {
    const scene = story.entities.get(info.sceneId)!;
    const chapter = info.chapterId ? story.entities.get(info.chapterId) : undefined;
    const context = buildSceneContext({ ...story, sceneId: scene.id }).data;
    return {
      sceneId: scene.id,
      order: info.order,
      text: context?.manuscriptBody ?? '',
      title: typeof scene.raw.title === 'string' && scene.raw.title.trim() ? scene.raw.title : (scene.name ?? scene.id),
      explicitDateMeta: [scene.raw.date, scene.raw.storyDate, scene.raw.calendarDate].some(value => typeof value === 'string'),
      locationId: info.locationId,
      locationName: info.locationId ? story.entities.get(info.locationId)?.name : undefined,
      characters: info.characterIds.map(id => ({ id, name: story.entities.get(id)?.name?.trim() || id })),
      chapterId: info.chapterId,
      chapterName: chapter?.name,
    };
  });
}

function collectTexts(entity: StoryEntity): string[] {
  const notes = normalizeNotes(entity.raw.notes);
  const result = notes ? collectNotesPlainTexts(notes) : typeof entity.raw.notes === 'string' ? [entity.raw.notes] : [];
  if (entity.body) result.push(entity.body);
  return result;
}

function buildVoicePatterns(entity: StoryEntity): ObjectValue {
  const profiles = Array.isArray(entity.raw.voice_profiles)
    ? entity.raw.voice_profiles.filter(isRecord).filter(profile => typeof profile.id === 'string')
    : [];
  if (profiles.length) {
    const firstPerson = [
      ...new Set(
        profiles.flatMap(profile =>
          Array.isArray(profile.firstPerson) ? profile.firstPerson.filter((item): item is string => typeof item === 'string') : [],
        ),
      ),
    ];
    const sentenceEndings = [
      ...new Set(
        profiles.flatMap(profile =>
          Array.isArray(profile.sentenceEndings) ? profile.sentenceEndings.filter((item): item is string => typeof item === 'string') : [],
        ),
      ),
    ];
    return { ...(firstPerson.length ? { firstPerson } : {}), ...(sentenceEndings.length ? { sentenceEndings } : {}) };
  }
  const patterns = isRecord(entity.raw.voicePatterns) ? entity.raw.voicePatterns : {};
  const result: ObjectValue = {};
  for (const key of ['firstPerson', 'sentenceEndings'] as const) {
    if (Array.isArray(patterns[key])) result[key] = patterns[key]!.filter((item): item is string => typeof item === 'string');
  }
  if (typeof patterns.tone === 'string' && patterns.tone.length) result.tone = patterns.tone;
  if (Object.keys(result).length) return result;
  const voice = isRecord(entity.raw.voice) ? entity.raw.voice : {};
  const voiceFirstPerson = voice.first_person;
  if (Array.isArray(voiceFirstPerson)) {
    const names = voiceFirstPerson
      .filter(isRecord)
      .map(item => item.name)
      .filter((item): item is string => typeof item === 'string');
    if (names.length) result.firstPerson = names;
  }
  const duality = isRecord(voice.duality) ? voice.duality : {};
  const outer = isRecord(duality.outer) ? duality.outer : {};
  const first = isRecord(outer.first_person) ? outer.first_person : {};
  if (!result.firstPerson) {
    const names = [first.name, first.reading].filter((item): item is string => typeof item === 'string' && item.length > 0);
    if (names.length) result.firstPerson = [...new Set(names)];
  }
  if (typeof outer.tone === 'string' && outer.tone.length) result.tone = outer.tone;
  return result;
}

function suggestedTagData(input: {
  entity: StoryEntity;
  entities: ReadonlyMap<string, StoryEntity>;
  tagsConfig: ObjectValue;
  tokenize: (text: string) => Promise<Array<{ surface: string; pos: string }>>;
}): Promise<Array<{ tag: string; score: number; reason: 'keyword' | 'mention' | 'both' }>> {
  return (async () => {
    const entity = input.entity;
    const texts = collectTexts(entity);
    const foundTerms = new Set<string>();
    for (const text of texts) {
      if (!text) continue;
      let current = '';
      const flush = () => {
        if (current.length >= 2 && !/^[\s\p{P}\p{S}0-9]+$/u.test(current)) foundTerms.add(current);
        current = '';
      };
      for (const token of await input.tokenize(text)) {
        if (token.pos === '名詞') current += token.surface;
        else flush();
      }
      flush();
    }
    const categories = isRecord(input.tagsConfig.categories) ? input.tagsConfig.categories : {};
    const keywordScores = new Map<string, number>();
    for (const [category, values] of Object.entries(categories)) {
      if (!Array.isArray(values) || !values.length) continue;
      const keywords = values.filter((value): value is string => typeof value === 'string');
      if (!keywords.length) continue;
      const hits = keywords.filter(keyword => foundTerms.has(keyword)).length;
      if (hits) keywordScores.set(category, hits / keywords.length);
    }
    const mentionDictionary = buildMentionDictionary(input.entities.values());
    const mentionedIds = new Set<string>();
    for (const text of texts) for (const id of findMentions(mentionDictionary, text)) if (id !== entity.id) mentionedIds.add(id);
    const tagCounts = new Map<string, number>();
    for (const id of mentionedIds) for (const tag of input.entities.get(id)?.tags ?? []) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    const result: Array<{ tag: string; score: number; reason: 'keyword' | 'mention' | 'both' }> = [];
    for (const tag of new Set([...keywordScores.keys(), ...tagCounts.keys()])) {
      if (entity.tags?.includes(tag)) continue;
      const keywordScore = keywordScores.get(tag) ?? 0;
      const mentionScore = mentionedIds.size ? (tagCounts.get(tag) ?? 0) / mentionedIds.size : 0;
      const score = keywordScore * 0.6 + mentionScore * 0.4;
      if (score < 0.3) continue;
      result.push({ tag, score, reason: keywordScore && mentionScore ? 'both' : keywordScore ? 'keyword' : 'mention' });
    }
    return result.sort((a, b) => b.score - a.score);
  })();
}

async function withTokenizer<T>(
  capabilityContext: StoryCapabilityContext,
  context: ModuleActionContext,
  task: (tokenizer: MaybeStoryTokenizer) => Promise<T>,
): Promise<T> {
  let lease: { value: MaybeStoryTokenizer; release(): Promise<void> };
  try {
    lease = await capabilityContext.acquireCapability<MaybeStoryTokenizer>('nlp.tokenizer');
  } catch {
    throw Object.assign(new Error('Suggested tags require the optional NLP tokenizer. Enable the NLP module and retry.'), {
      code: 'feature_unavailable',
    });
  }
  try {
    return await task(lease.value);
  } finally {
    await lease.release();
  }
}

function compareScenario(story: LoadedStorySnapshot, input: ObjectValue) {
  const sceneId = stringValue(input.sceneId, 'sceneId');
  const scene = story.entities.get(sceneId);
  if (scene?.type !== 'scene') throw new TypeError('Scene not found');
  if (!Array.isArray(input.alternatives) || input.alternatives.length !== 2) throw new TypeError('Provide exactly two alternatives');
  const baseline = temporalScene(story, sceneId);
  const canonicalEvents = listRuleStateEvents(story).data;
  const canonicalIds = new Set(canonicalEvents.map(event => event.eventId).filter((id): id is string => typeof id === 'string'));
  const alternatives = input.alternatives.map((alternative, index) => {
    const raw = parseRecord(alternative, 'alternative');
    if (!Array.isArray(raw.events) || raw.events.length > 50) throw new TypeError('At most fifty hypothetical events per alternative');
    // Explicit identities have the same meaning in comparison and adoption. Reserve
    // them first so an implicit preview identity can never shadow a real event.
    const usedIds = new Set(canonicalIds);
    const parsed = raw.events.map(event => parseRecord(event, 'event'));
    for (const event of parsed) {
      if (event.eventId === undefined) continue;
      const id = stringValue(event.eventId, 'event.eventId');
      if (id === event.replacesEventId || usedIds.has(id)) throw new TypeError(`Conflicting Scenario event identity: ${id}`);
      usedIds.add(id);
    }
    const events = parsed.map((event, eventIndex) => {
      const candidate = createStateEvent({ event }, scene, 'hypothetical').event;
      validateEventReferences(candidate, story);
      if (candidate.replacesEventId !== undefined) {
        const replaced = canonicalEvents.filter(item => item.eventId === candidate.replacesEventId);
        if (
          replaced.length !== 1 ||
          replaced[0]!.source !== 'manual' ||
          (replaced[0]!.status !== undefined && replaced[0]!.status !== 'confirmed')
        ) {
          throw new TypeError(`Replacement event not found, ambiguous or not confirmed: ${candidate.replacesEventId}`);
        }
      }
      let eventId = event.eventId as string | undefined;
      if (eventId === undefined) {
        eventId = `hypothesis-${index}-${eventIndex}`;
        while (usedIds.has(eventId)) eventId += '-next';
        usedIds.add(eventId);
      }
      return { ...candidate, eventId, source: 'manual', status: 'confirmed' } as unknown as SceneStateEvent;
    });
    return { label: stringValue(raw.label, 'label'), hypothetical: true, projection: temporalScene(story, sceneId, events) };
  });
  return {
    baseline,
    alternatives,
    sourceFingerprint: narrativeSourceFingerprint(story),
    adoption: 'author-approved-state-proposal-required',
  };
}
type SavedScenario = { id: string; label: string; sceneId: string; alternatives: unknown[]; sourceFingerprint: string; savedAt?: string };
async function readModuleRows<T>(context: ModuleActionContext, path: string): Promise<{ rows: T[]; revision: string | null }> {
  const file = await readTextFile(context.reader, path);
  const parsed = file.content.trim() ? JSON.parse(file.content) : [];
  if (!Array.isArray(parsed)) throw new TypeError('Invalid Story module records');
  return { rows: parsed as T[], revision: file.revision };
}
async function writeModuleRows(
  context: ModuleActionContext,
  path: string,
  revision: string | null,
  rows: unknown[],
  message: string,
  operationId?: string,
  reads: FileRevision[] = [],
  proposalId?: string,
) {
  const operation = buildOperation({
    reader: context.reader,
    reads: [{ path, revision }, ...reads],
    writes: [{ path, revision, content: stableJson(rows) }],
    message,
    effect: 'metadata',
    operationId,
  });
  await context.propose([operation], undefined, proposalId);
}
async function reviewFindings(context: ModuleActionContext, story: LoadedStorySnapshot, sceneId?: string) {
  const findings = await narrativeFindings(story, sceneId);
  // Diagnostics is optional; do not invent a result when it is unavailable.
  const diagnostics = await context.invoke('diagnostics.checkConsistency', {}).catch(() => null);
  let diagnosticsAvailable = false;
  if (diagnostics?.ok && snapshotKey(diagnostics.snapshot) === snapshotKey(context.reader.snapshot)) {
    diagnosticsAvailable = true;
    const data = diagnostics.data as { issues?: unknown[] };
    for (const issue of Array.isArray(data.issues) ? data.issues : []) {
      if (!isRecord(issue) || typeof issue.message !== 'string') continue;
      const path = typeof issue.filePath === 'string' ? issue.filePath : typeof issue.path === 'string' ? issue.path : undefined;
      const revision = path ? story.revisions.get(path) : undefined;
      if (!path || !revision) continue;
      const rule = typeof issue.code === 'string' ? issue.code : 'CONSISTENCY';
      const evidence = [{ path, revision }];
      const id = createHash('sha256')
        .update(JSON.stringify(['diagnostics', rule, evidence, issue.message]))
        .digest('hex');
      findings.push({
        id,
        rule: 'DIAGNOSTICS_' + rule,
        version: 1,
        severity: issue.severity === 'error' ? 'error' : 'warning',
        certainty: 'candidate',
        targets: [],
        message: issue.message,
        evidence,
      });
    }
  }
  const { rows } = await readModuleRows<NarrativeDecision>(context, REVIEW_PATH);
  return { findings: applyNarrativeDecisions(findings, rows), diagnosticsAvailable };
}

type StoryActionHandler = (input: ObjectValue, context: ModuleActionContext) => Promise<unknown>;

const compareScenarioAction: StoryActionHandler = async (input, context) =>
  compareScenario(await readStorySnapshot(context.reader, { includeManuscripts: true }), input);

const listScenariosAction: StoryActionHandler = async (_input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const { rows } = await readModuleRows<SavedScenario>(context, SCENARIO_PATH);
  const fingerprint = narrativeSourceFingerprint(story);
  return rows.map(row => ({ ...row, stale: row.sourceFingerprint !== fingerprint }));
};

const saveScenarioAction: StoryActionHandler = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const comparison = compareScenario(story, input);
  if (input.sourceFingerprint !== comparison.sourceFingerprint)
    throw Object.assign(new Error('Story changed; compare alternatives again'), { code: 'stale_source' });
  const { rows, revision } = await readModuleRows<SavedScenario>(context, SCENARIO_PATH);
  const operationId = requestedOperationId(input);
  const identity = operationId ? scenarioSaveIdentity(context.reader.snapshot.projectId, operationId) : undefined;
  const id = typeof input.id === 'string' ? input.id : (identity?.scenarioId ?? randomUUID());
  if (!SAFE_ID.test(id)) throw new TypeError('Invalid scenario id');
  const label = stringValue(input.label, 'label').trim();
  if (!label || label.length > 256) throw new TypeError('Invalid scenario label');
  const saved: SavedScenario = {
    id,
    label,
    sceneId: stringValue(input.sceneId, 'sceneId'),
    alternatives: input.alternatives as unknown[],
    sourceFingerprint: comparison.sourceFingerprint,
  };
  await writeModuleRows(
    context,
    SCENARIO_PATH,
    revision,
    [...rows.filter(row => row.id !== id), saved],
    'Save hypothetical scenario ' + label,
    operationId,
    [],
    identity?.proposalId,
  );
  return saved;
};

const adoptScenarioAction: StoryActionHandler = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const { rows, revision } = await readModuleRows<SavedScenario>(context, SCENARIO_PATH);
  const saved = rows.find(row => row.id === input.id);
  if (!saved) throw new TypeError('Scenario not found');
  const fingerprint = narrativeSourceFingerprint(story);
  if (saved.sourceFingerprint !== fingerprint || input.sourceFingerprint !== fingerprint)
    throw Object.assign(new Error('Saved scenario is stale; compare and save again before adoption'), { code: 'stale_source' });
  const alternativeIndex = Number(input.alternativeIndex);
  if (!Number.isInteger(alternativeIndex) || alternativeIndex < 0 || alternativeIndex >= saved.alternatives.length)
    throw new TypeError('Invalid alternative index');
  compareScenario(story, { sceneId: saved.sceneId, alternatives: saved.alternatives });
  const alternative = parseRecord(saved.alternatives[alternativeIndex], 'alternative');
  const scene = story.entities.get(saved.sceneId)!;
  const manuscriptPath = typeof scene.raw.manuscript === 'string' ? scene.raw.manuscript : undefined;
  const manuscript = manuscriptPath ? ([...story.entities.values()].find(entity => entity.filePath === manuscriptPath)?.body ?? '') : '';
  const proposals = (alternative.events as unknown[]).map(event => createStateEvent({ event }, scene, manuscriptTextHash(manuscript)));
  for (const proposal of proposals) validateEventReferences(proposal.event, story);
  const pending = await readStateProposals(context);
  const occupied = new Set<unknown>(listRuleStateEvents(story).data.map(event => event.eventId));
  for (const row of pending.rows) {
    const prior = normalizeStoredProposal(row);
    if (prior.status === 'proposed' || prior.status === 'stale') occupied.add(prior.event.eventId);
  }
  for (const proposal of proposals) {
    const id = proposal.event.eventId;
    if (occupied.has(id) || id === proposal.event.replacesEventId) throw new TypeError(`Conflicting Scenario event identity: ${id}`);
    occupied.add(id);
  }
  const operation = buildOperation({
    reader: context.reader,
    reads: [
      { path: SCENARIO_PATH, revision },
      { path: STATE_PROPOSALS_PATH, revision: pending.revision },
      { path: scene.filePath, revision: story.revisions.get(scene.filePath) ?? null },
      ...(manuscriptPath ? [{ path: manuscriptPath, revision: story.revisions.get(manuscriptPath) ?? null }] : []),
    ],
    writes: [
      {
        path: STATE_PROPOSALS_PATH,
        revision: pending.revision,
        content: stateProposalFile([...pending.rows, ...proposals.map(proposal => storedProposal(proposal))]),
      },
    ],
    message: 'Submit scenario alternative as state proposals',
    effect: 'metadata',
    operationId: requestedOperationId(input),
  });
  await context.propose([operation]);
  return { scenarioId: saved.id, alternativeIndex, proposals };
};

const worldStateWorkbenchAction: StoryActionHandler = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const scenes = [...story.entities.values()].filter(entity => entity.type === 'scene');
  const events = listRuleStateEvents(story).data;
  const proposals = (await readStateProposals(context)).rows.map(normalizeStoredProposal);
  const sceneId = typeof input.sceneId === 'string' ? input.sceneId : undefined;
  const filtered = sceneId ? proposals.filter(proposal => proposal.event.sceneId === sceneId) : proposals;
  return { scenes, events: sceneId ? events.filter(event => event.sceneId === sceneId) : events, proposals: filtered };
};

const listStateProposalsAction: StoryActionHandler = async (input, context) => {
  const proposals = (await readStateProposals(context)).rows.map(normalizeStoredProposal);
  return proposals.filter(
    proposal =>
      (typeof input.sceneId !== 'string' || proposal.event.sceneId === input.sceneId) &&
      (typeof input.status !== 'string' || proposal.status === input.status),
  );
};

const createStateProposalAction: StoryActionHandler = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const scene = story.entities.get(stringValue(input.sceneId, 'sceneId'));
  if (scene?.type !== 'scene') throw new TypeError(`Scene not found: ${String(input.sceneId)}`);
  const manuscript =
    typeof scene.raw.manuscript === 'string'
      ? ([...story.entities.values()].find(entity => entity.filePath === scene.raw.manuscript)?.body ?? '')
      : '';
  const proposal = createStateEvent(input, scene, manuscriptTextHash(manuscript));
  validateEventReferences(proposal.event, story);
  const { rows, revision } = await readStateProposals(context);
  if (rows.some(row => row.id === proposal.id))
    throw Object.assign(new Error(`State proposal already exists: ${proposal.id}`), { code: 'proposal_conflict' });
  const row = storedProposal(proposal);
  const writes = [...rows, row].map(value => JSON.stringify(value)).join('\n') + '\n';
  const operation = buildOperation({
    reader: context.reader,
    reads: [{ path: STATE_PROPOSALS_PATH, revision }],
    writes: [{ path: STATE_PROPOSALS_PATH, revision, content: writes }],
    message: `Propose world-state event for ${scene.id}`,
    effect: 'metadata',
    operationId: requestedOperationId(input),
  });
  await context.propose([operation]);
  return proposal;
};

const updateStateProposalAction: StoryActionHandler = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const { rows, revision } = await readStateProposals(context);
  const index = rows.findIndex(row => row.id === input.id);
  if (index < 0) throw new TypeError(`State proposal not found: ${String(input.id)}`);
  const prior = normalizeStoredProposal(rows[index]!);
  if (prior.status !== 'proposed' && prior.status !== 'stale') throw new TypeError('State proposal is not editable');
  const scene = story.entities.get(String(prior.event.sceneId));
  if (scene?.type !== 'scene') throw new TypeError('State proposal scene not found');
  const manuscript =
    typeof scene.raw.manuscript === 'string'
      ? ([...story.entities.values()].find(entity => entity.filePath === scene.raw.manuscript)?.body ?? '')
      : '';
  const updated = createStateEvent({ id: prior.id, event: input.event }, scene, manuscriptTextHash(manuscript));
  validateEventReferences(updated.event, story);
  updated.createdAt = prior.createdAt;
  updated.history = [...prior.history, { action: 'edited', at: updated.updatedAt, event: updated.event }];
  rows[index] = storedProposal(updated, rows[index]);
  const operation = buildOperation({
    reader: context.reader,
    reads: [{ path: STATE_PROPOSALS_PATH, revision }],
    writes: [{ path: STATE_PROPOSALS_PATH, revision, content: stateProposalFile(rows) }],
    message: `Edit world-state proposal ${prior.id}`,
    effect: 'metadata',
    operationId: requestedOperationId(input),
  });
  await context.propose([operation]);
  return updated;
};

const approveStateProposalAction: StoryActionHandler = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const { rows, revision } = await readStateProposals(context);
  const index = rows.findIndex(row => row.id === input.id);
  if (index < 0) throw new TypeError(`State proposal not found: ${String(input.id)}`);
  const prior = normalizeStoredProposal(rows[index]!);
  if (prior.status !== 'proposed') throw new TypeError('State proposal is not approvable');
  if (prior.conflictEventIds.length || prior.duplicateOfProposalId)
    throw new TypeError('State proposal has unresolved conflicts or duplicates');
  const scene = story.entities.get(String(prior.event.sceneId));
  if (scene?.type !== 'scene') throw new TypeError('State proposal scene not found');
  const manuscriptPath = typeof scene.raw.manuscript === 'string' ? scene.raw.manuscript : undefined;
  const manuscript = manuscriptPath ? ([...story.entities.values()].find(entity => entity.filePath === manuscriptPath)?.body ?? '') : '';
  if (manuscriptTextHash(manuscript) !== prior.manuscriptHash)
    throw Object.assign(new Error('State proposal source manuscript changed; refresh before approval'), { code: 'stale_source' });
  validateEventReferences(prior.event, story);
  const eventId = prior.event.eventId;
  if (
    typeof eventId === 'string' &&
    (eventId === prior.event.replacesEventId || listRuleStateEvents(story).data.some(event => event.eventId === eventId))
  ) {
    throw new TypeError(`Conflicting state event identity: ${eventId}`);
  }
  const event = { ...prior.event, source: 'manual', status: 'confirmed' };
  const rawEvents = Array.isArray(scene.raw.state_events) ? scene.raw.state_events : [];
  const updatedProposal = {
    ...prior,
    status: 'approved',
    updatedAt: new Date().toISOString(),
    history: [...prior.history, { action: 'approved', at: new Date().toISOString(), event }],
  };
  rows[index] = storedProposal(updatedProposal, rows[index]);
  const sceneFile = await readForWrite(context, scene.filePath);
  if (sceneFile.revision === null) throw new TypeError(`Scene file is missing: ${scene.filePath}`);
  const sceneRaw = { ...scene.raw, state_events: [...rawEvents, event] };
  const operation = buildOperation({
    reader: context.reader,
    reads: [
      { path: scene.filePath, revision: sceneFile.revision },
      { path: STATE_PROPOSALS_PATH, revision },
      ...(manuscriptPath ? [{ path: manuscriptPath, revision: story.revisions.get(manuscriptPath) ?? null }] : []),
    ],
    writes: [
      { path: scene.filePath, revision: sceneFile.revision, content: yamlContent(sceneRaw) },
      { path: STATE_PROPOSALS_PATH, revision, content: stateProposalFile(rows) },
    ],
    ...(typeof eventId === 'string'
      ? { readScopes: [{ prefix: 'plot', revision: await snapshotScopeRevision(context.reader, 'plot') }] }
      : {}),
    message: `Confirm world-state event from proposal ${prior.id}`,
    effect: 'metadata',
    operationId: requestedOperationId(input),
  });
  await context.propose([operation]);
  return updatedProposal;
};

const rejectStateProposalAction: StoryActionHandler = async (input, context) => {
  const { rows, revision } = await readStateProposals(context);
  const index = rows.findIndex(row => row.id === input.id);
  if (index < 0) throw new TypeError(`State proposal not found: ${String(input.id)}`);
  const prior = normalizeStoredProposal(rows[index]!);
  if (prior.status !== 'proposed' && prior.status !== 'stale') throw new TypeError('State proposal is not rejectable');
  const updated = {
    ...prior,
    status: 'rejected',
    updatedAt: new Date().toISOString(),
    history: [...prior.history, { action: 'rejected', at: new Date().toISOString(), event: prior.event }],
  };
  rows[index] = storedProposal(updated, rows[index]);
  const operation = buildOperation({
    reader: context.reader,
    reads: [{ path: STATE_PROPOSALS_PATH, revision }],
    writes: [{ path: STATE_PROPOSALS_PATH, revision, content: stateProposalFile(rows) }],
    message: `Reject world-state proposal ${prior.id}`,
    effect: 'metadata',
    operationId: requestedOperationId(input),
  });
  await context.propose([operation]);
  return updated;
};

const markStaleStateProposalsAction: StoryActionHandler = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const scene = story.entities.get(stringValue(input.sceneId, 'sceneId'));
  if (scene?.type !== 'scene') throw new TypeError('Scene not found');
  const manuscript =
    typeof scene.raw.manuscript === 'string'
      ? ([...story.entities.values()].find(entity => entity.filePath === scene.raw.manuscript)?.body ?? '')
      : '';
  const hash = manuscriptTextHash(manuscript);
  const { rows, revision } = await readStateProposals(context);
  const changed: StateProposal[] = [];
  for (let index = 0; index < rows.length; index++) {
    const proposal = normalizeStoredProposal(rows[index]!);
    if (proposal.event.sceneId !== scene.id || proposal.status !== 'proposed' || proposal.manuscriptHash === hash) continue;
    const updated = {
      ...proposal,
      status: 'stale',
      updatedAt: new Date().toISOString(),
      history: [...proposal.history, { action: 'stale', at: new Date().toISOString(), event: proposal.event }],
    };
    rows[index] = storedProposal(updated, rows[index]);
    changed.push(updated);
  }
  if (!changed.length) return [];
  const operation = buildOperation({
    reader: context.reader,
    reads: [{ path: STATE_PROPOSALS_PATH, revision }],
    writes: [{ path: STATE_PROPOSALS_PATH, revision, content: stateProposalFile(rows) }],
    message: `Mark stale world-state proposals for ${scene.id}`,
    effect: 'metadata',
    operationId: requestedOperationId(input),
  });
  await context.propose([operation]);
  return changed;
};

function makeActions(moduleContext: StoryCapabilityContext): ModuleAction[] {
  const read = 'read' as const;
  const propose = 'propose' as const;
  const compute = 'compute' as const;
  const zukan = createZukanHandlers({ sourceEntityRevision, prepareEntityUpdate });
  return [
    action('story.changes.propose', propose, passThrough, async (input, context) => {
      const source = identifyNarrativeChangeSet(context, input);
      const existingResult = await context.invoke('core.proposals.get', { proposalId: source.coreProposalId });
      if (existingResult.ok) {
        const envelope = (existingResult.data as { proposal?: { payloadComplete?: boolean; proposal?: unknown } }).proposal;
        if (envelope?.payloadComplete === false) {
          throw Object.assign(
            new Error(
              'The complete original Story change proposal payload is unavailable; it cannot be reconstructed from the accepted subset',
            ),
            { code: 'PROPOSAL_PAYLOAD_UNAVAILABLE' },
          );
        }
        const status = envelope;
        const prior = status?.proposal;
        if (!isRecord(prior) || !Array.isArray(prior.evidence)) {
          throw Object.assign(new Error('Existing Core proposal has no Story source identity evidence'), {
            code: 'change_set_identity_conflict',
          });
        }
        const identity = prior.evidence.find(item => isRecord(item) && item.kind === 'source.narrative-change-set.v1');
        const details = isRecord(identity) && isRecord(identity.details) ? identity.details : undefined;
        if (
          prior.id !== source.coreProposalId ||
          details?.sourceFingerprint !== source.sourceFingerprint ||
          details.coreProposalId !== source.coreProposalId ||
          !isRecord(details.operationMap)
        ) {
          throw Object.assign(new Error('This NarrativeChangeSet ID is already bound to a different source payload'), {
            code: 'change_set_identity_conflict',
          });
        }
        const operationMap = details.operationMap;
        const sourceOperationIds = source.operationIds;
        if (
          Object.keys(operationMap).length !== sourceOperationIds.length ||
          sourceOperationIds.some(id => typeof operationMap[id] !== 'string') ||
          Object.values(operationMap).some(id => typeof id !== 'string')
        ) {
          throw Object.assign(new Error('Existing Story proposal has an incomplete source operation mapping'), {
            code: 'change_set_identity_conflict',
          });
        }
        if (typeof details.submittedAt !== 'string' || Number.isNaN(Date.parse(details.submittedAt))) {
          throw Object.assign(new Error('Existing Story proposal is missing its source submission timestamp'), {
            code: 'change_set_identity_conflict',
          });
        }
        for (const field of ['dependencies', 'resultIds', 'resultPaths', 'resultRevisions', 'affectedEntities'] as const) {
          if (!isRecord(details[field]))
            throw Object.assign(new Error(`Existing Story proposal is missing ${field} evidence`), {
              code: 'change_set_identity_conflict',
            });
        }
        return withActionProposal(
          {
            changeSetId: source.changeSetId,
            proposalId: source.coreProposalId,
            coreProposalId: source.coreProposalId,
            submittedAt: details.submittedAt,
            operationIds: sourceOperationIds.map(id => operationMap[id] as string),
            operationMap,
            dependencies: details.dependencies,
            resultIds: details.resultIds,
            resultPaths: details.resultPaths,
            resultRevisions: details.resultRevisions,
            affectedEntities: details.affectedEntities,
            sourceFingerprint: source.sourceFingerprint,
            replayed: true,
          },
          prior as unknown as ChangeProposal,
        );
      }
      if (!new Set(['PROPOSAL_NOT_FOUND', 'proposal_not_found']).has(existingResult.error.code)) {
        throw Object.assign(new Error(`Unable to verify existing Core proposal identity: ${existingResult.error.message}`), {
          code: existingResult.error.code,
        });
      }
      const converted = await buildNarrativeChangeProposal(context, input, source);
      await context.propose(converted.operations, converted.evidence, converted.proposalId);
      return {
        changeSetId: converted.changeSetId,
        proposalId: converted.proposalId,
        coreProposalId: converted.coreProposalId,
        submittedAt: converted.submittedAt,
        operationIds: converted.operationIds,
        operationMap: converted.operationMap,
        dependencies: converted.dependencies,
        resultIds: converted.resultIds,
        resultPaths: converted.resultPaths,
        resultRevisions: converted.resultRevisions,
        affectedEntities: converted.affectedEntities,
        sourceFingerprint: converted.sourceFingerprint,
        replayed: false,
      };
    }),
    action('story.snapshot.materialize', read, objectSchema, async (_input, context) => {
      const snapshot = await readStorySnapshot(context.reader);
      return { entities: snapshot.entities.size, links: snapshot.links.length };
    }),
    action('story.entities.list', read, fieldSchema([], ['type', 'tag']), async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      return [...story.entities.values()]
        .filter(entity => (!input.type || entity.type === input.type) && (!input.tag || entity.tags?.includes(String(input.tag))))
        .sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id, 'ja'))
        .map(entity => entityWithRevision(entity, story));
    }),
    action('story.entities.collection-revision', read, objectSchema, async (_input, context) => {
      const story = await readStorySnapshot(context.reader);
      return { revision: entityCollectionRevision(story.entities.values()) };
    }),
    action('story.entities.get', read, fieldSchema(['id'], ['id']), async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      const entity = story.entities.get(String(input.id));
      return entity ? entityWithRevision(entity, story) : null;
    }),
    action('story.entities.create', propose, fieldSchema(['type']), async (input, context) => {
      const type = stringValue(input.type, 'type') as StoryEntityType;
      if (!ENTITY_TYPES.has(type)) throw new TypeError(`Unsupported entity type: ${type}`);
      const story = await readStorySnapshot(context.reader);
      const collectionRevision = entityCollectionRevision(story.entities.values());
      const treeRevision = contentRevision(getVolumeTree(story).data);
      const baseRevision = input.baseRevision ?? input.base_revision;
      if (baseRevision !== undefined && baseRevision !== collectionRevision && !(type === 'scene' && baseRevision === treeRevision)) {
        throw Object.assign(new Error('Stale base_revision: Story entities changed after the selected snapshot'), {
          code: 'operation_precondition_conflict',
        });
      }
      const data: ObjectValue = { ...input };
      for (const field of ['type', 'baseRevision', 'base_revision', 'operationId', 'operation_id', 'position']) delete data[field];
      const hint =
        typeof data.slug === 'string'
          ? data.slug
          : typeof data.name === 'string'
            ? data.name
            : typeof data.title === 'string'
              ? data.title
              : undefined;
      const slugId =
        type === 'scene' && typeof data.slug === 'string' ? (data.slug.startsWith('sc-') ? data.slug : `sc-${data.slug}`) : undefined;
      const id = typeof data.id === 'string' && data.id ? data.id : (slugId ?? allocateEntityId(type, story.entities, hint));
      delete data.slug;
      if (story.entities.has(id) || story.duplicateIds.has(id))
        throw Object.assign(new Error(`Entity with id "${id}" already exists or is duplicated`), { code: 'entity_conflict' });
      data.id = id;
      data.type = type;
      if (type === 'scene' && Array.isArray(data.characters)) {
        if (!data.characters.every(character => typeof character === 'string')) throw new TypeError('characters must be a string array');
        const relations = Array.isArray(data.relations) ? [...data.relations] : [];
        for (const character of data.characters as string[]) {
          if (story.entities.get(character)?.type !== 'character') throw new TypeError(`Character not found: ${character}`);
          relations.push({ target: character, kind: 'appears' });
        }
        data.relations = relations;
        delete data.characters;
      }
      if ('name' in data) data.name = sanitizeScalar(data.name);
      if ('title' in data) data.title = sanitizeScalar(data.title);
      if ((type === 'chapter' || type === 'scene') && data.order == null) {
        const parentField = type === 'chapter' ? 'volume' : 'chapter';
        const parent = data[parentField];
        const siblings = [...story.entities.values()].filter(entity => entity.type === type && entity.raw[parentField] === parent);
        data.order = nextOrderKey(siblings.map(sibling => String(sibling.raw.order ?? '')));
      }
      if (type === 'chapter') {
        const volume = story.entities.get(String(data.volume));
        if (volume?.type !== 'volume') throw new TypeError('`volume` must reference an existing volume id');
      }
      if (type === 'scene') {
        const chapter = story.entities.get(String(data.chapter));
        if (chapter?.type !== 'chapter') throw new TypeError('`chapter` must reference an existing chapter id');
        const volume = story.entities.get(String(data.volume));
        if (volume?.type !== 'volume') throw new TypeError('`volume` must reference an existing volume id');
        if (chapter.raw.volume !== data.volume) throw new TypeError('Scene chapter must belong to its volume');
        data.manuscript = `manuscript/${String(data.volume)}/${String(data.chapter)}/${id}.md`;
        if (data.location !== undefined && story.entities.get(String(data.location))?.type !== 'location')
          throw new TypeError('location must reference an existing location');
      }
      validateReferences(data, story);
      const referenceReads: FileRevision[] = [];
      for (const referenceId of referencedEntityIds(data)) {
        const referenced = story.entities.get(referenceId);
        if (!referenced || story.duplicateIds.has(referenceId))
          throw Object.assign(new Error(`Story reference is missing or ambiguous: ${referenceId}`), {
            code: 'operation_precondition_conflict',
          });
        const referenceRevision = story.revisions.get(referenced.filePath);
        if (!referenceRevision) throw new TypeError(`Referenced entity file is missing: ${referenced.filePath}`);
        if (!referenceReads.some(entry => entry.path === referenced.filePath))
          referenceReads.push({ path: referenced.filePath, revision: referenceRevision });
      }
      const path = pathForEntity(type, id, data);
      const current = await readForWrite(context, path);
      if (current.revision !== null) throw Object.assign(new Error(`File already exists: ${path}`), { code: 'entity_conflict' });
      const filesToWrite: ProposedWrite[] = [{ path, revision: null, content: yamlContent(data) }];
      const readPaths = new Set([path]);
      if (type === 'scene') {
        const manuscript = String(data.manuscript);
        const manuscriptFile = await readForWrite(context, manuscript);
        if (manuscriptFile.revision !== null)
          throw Object.assign(new Error(`File already exists: ${manuscript}`), { code: 'entity_conflict' });
        filesToWrite.push({
          path: manuscript,
          revision: null,
          content: `---\n${YAML.stringify({ title: typeof data.title === 'string' ? data.title : id, status: 'planned' })}---\n`,
        });
        readPaths.add(manuscript);
      }
      const reads: FileRevision[] = [{ path, revision: null }];
      if (type === 'scene') {
        const existingScenes = [...story.entities.values()]
          .filter(entity => entity.type === 'scene' && entity.raw.chapter === data.chapter)
          .sort((a, b) => Number(a.raw.order ?? 0) - Number(b.raw.order ?? 0) || a.id.localeCompare(b.id));
        const hasPosition = input.position !== undefined;
        if (hasPosition && (!Number.isInteger(input.position) || (input.position as number) < 1))
          throw new TypeError('position must be a positive integer');
        const insertAt = hasPosition ? Math.min((input.position as number) - 1, existingScenes.length) : existingScenes.length;
        const finalIds = existingScenes.map(entity => entity.id);
        finalIds.splice(insertAt, 0, id);
        if (hasPosition) data.order = insertAt + 1;
        filesToWrite[0] = { path, revision: null, content: yamlContent(data) };
        if (hasPosition) {
          for (const sceneId of finalIds) {
            if (sceneId === id) continue;
            const sibling = story.entities.get(sceneId)!;
            const revision = story.revisions.get(sibling.filePath);
            if (!revision) throw new TypeError(`Scene file is missing: ${sibling.filePath}`);
            reads.push({ path: sibling.filePath, revision });
            if (Number(sibling.raw.order ?? 0) !== finalIds.indexOf(sceneId) + 1) {
              filesToWrite.push({
                path: sibling.filePath,
                revision,
                content: yamlContent({ ...sibling.raw, order: finalIds.indexOf(sceneId) + 1 }),
              });
            }
          }
        }
      }
      for (const parentId of [data.volume, data.chapter]) {
        if (typeof parentId === 'string') {
          const parent = story.entities.get(parentId);
          if (parent) reads.push({ path: parent.filePath, revision: story.revisions.get(parent.filePath) ?? null });
        }
      }
      for (const filePath of readPaths) if (!reads.some(entry => entry.path === filePath)) reads.push({ path: filePath, revision: null });
      const completeReads = [...new Map([...reads, ...referenceReads].map(entry => [entry.path, entry])).values()];
      const operation = buildOperation({
        reader: context.reader,
        reads: completeReads,
        readScopes: await storyEntityScopes(context.reader),
        writes: filesToWrite,
        message: `Create Story ${type} ${id}`,
        effect: type === 'scene' || type === 'chapter' || type === 'volume' ? 'structure' : 'metadata',
        operationId: requestedOperationId(input),
      });
      await context.propose([operation]);
      return { id, type, name: typeof data.name === 'string' ? data.name : undefined, tags: data.tags, filePath: path, raw: data };
    }),
    action('story.entities.update', propose, fieldSchema(['id', 'patch']), async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      const patch = parseRecord(input.patch, 'patch');
      const current = story.entities.get(stringValue(input.id, 'id'));
      if (!current) throw new TypeError(`Entity not found: ${String(input.id)}`);
      assertSourceRevision(input, sourceEntityRevision(current));
      const update = await prepareEntityUpdate({ story, context, id: current.id, patch });
      const freshness = Object.hasOwn(patch, 'notes')
        ? await staleSuggestionsForNotesEdit(context, current.id, current.raw.notes, update.raw.notes)
        : { reads: [], writes: [] };
      const operation = buildOperation({
        reader: context.reader,
        operationId: requestedOperationId(input),
        reads: [...update.reads, ...freshness.reads],
        writes: [{ path: update.path, revision: update.revision, content: update.content }, ...freshness.writes],
        message: `Update Story entity ${input.id}`,
        effect: 'metadata',
      });
      await context.propose([operation]);
      return { ...update.entity, raw: update.raw, revision: sourceEntityRevision({ ...update.entity, raw: update.raw }) };
    }),
    action('story.scene.metadata.update', propose, fieldSchema(['sceneId', 'patch']), async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      const scene = story.entities.get(stringValue(input.sceneId, 'sceneId'));
      if (scene?.type !== 'scene') throw new TypeError('Scene not found');
      assertSourceRevision(input, sourceEntityRevision(scene));
      const patch = parseRecord(input.patch, 'patch');
      const update = await prepareEntityUpdate({ story, context, id: scene.id, patch, effect: 'metadata' });
      const freshness = Object.hasOwn(patch, 'notes')
        ? await staleSuggestionsForNotesEdit(context, scene.id, scene.raw.notes, update.raw.notes)
        : { reads: [], writes: [] };
      const operation = buildOperation({
        reader: context.reader,
        operationId: requestedOperationId(input),
        reads: [...update.reads, ...freshness.reads],
        writes: [{ path: update.path, revision: update.revision, content: update.content }, ...freshness.writes],
        message: `Update Story scene metadata ${scene.id}`,
        effect: 'metadata',
      });
      await context.propose([operation]);
      return { ...scene, raw: update.raw, revision: sourceEntityRevision({ ...scene, raw: update.raw }) };
    }),
    action(
      'story.entities.backlinks',
      read,
      fieldSchema(['id'], ['id']),
      async (input, context) => getBacklinks({ ...(await readStorySnapshot(context.reader)), toId: stringValue(input.id, 'id') }).data,
    ),
    action(
      'story.entities.appearances',
      read,
      fieldSchema(['id'], ['id']),
      async (input, context) =>
        getEntityAppearances({ ...(await readStorySnapshot(context.reader)), entityId: stringValue(input.id, 'id') }).data,
    ),
    action('story.entities.voice-patterns', read, fieldSchema(['id'], ['id']), async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      const entity = story.entities.get(stringValue(input.id, 'id'));
      if (!entity) return null;
      return buildVoicePatterns(entity);
    }),
    action('story.entities.freshness', read, fieldSchema(['id'], ['id']), async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      const id = stringValue(input.id, 'id');
      const entity = story.entities.get(id);
      if (!entity) return null;
      const mentionable = [...story.entities.values()].filter(item =>
        ['character', 'location', 'item', 'faction', 'event', 'lore', 'thread'].includes(item.type),
      );
      const dictionary = buildMentionDictionary(mentionable);
      const scenes = [...story.entities.values()].filter(item => item.type === 'scene');
      const mentionedIn = new Set<string>();
      for (const scene of scenes) {
        const text =
          typeof scene.raw.manuscript === 'string'
            ? [...story.entities.values()].find(item => item.filePath === scene.raw.manuscript)?.body
            : undefined;
        if (text && findMentions(dictionary, text).includes(id)) mentionedIn.add(scene.id);
      }
      const baseline =
        isRecord(entity.raw.notesMentionBaseline) && Array.isArray(entity.raw.notesMentionBaseline.sceneIds)
          ? entity.raw.notesMentionBaseline.sceneIds.filter((value): value is string => typeof value === 'string')
          : null;
      const current = [...mentionedIn].sort((a, b) => a.localeCompare(b));
      const known = new Set(baseline ?? []);
      const newMentionSceneIds = baseline ? current.filter(sceneId => !known.has(sceneId)) : [];
      return {
        entityId: id,
        newMentionCount: newMentionSceneIds.length,
        newMentionSceneIds,
        notesUpdatedAt:
          baseline && isRecord(entity.raw.notesMentionBaseline) && typeof entity.raw.notesMentionBaseline.updatedAt === 'string'
            ? entity.raw.notesMentionBaseline.updatedAt
            : null,
      };
    }),
    action('story.entities.suggested-tags', compute, fieldSchema(['id'], ['id']), async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      const entity = story.entities.get(stringValue(input.id, 'id'));
      if (!entity) throw new TypeError(`Entity not found: ${String(input.id)}`);
      const config = await context.reader.read('meta/tags.yaml');
      const tagsConfig = config ? (YAML.parse(config.content) as ObjectValue) : { categories: {} };
      return withTokenizer(moduleContext, context, async tokenizer =>
        suggestedTagData({
          entity,
          entities: story.entities,
          tagsConfig: isRecord(tagsConfig) ? tagsConfig : { categories: {} },
          tokenize: async text => (await tokenizer.analyze(text, context.reader.snapshot, context.signal)).tokens,
        }),
      );
    }),
    action('story.tags.list', read, objectSchema, async (_input, context) => {
      const story = await readStorySnapshot(context.reader);
      return [...new Set([...story.entities.values()].flatMap(entity => entity.tags ?? []))].sort((a, b) => a.localeCompare(b));
    }),
    action('story.scene.context', read, fieldSchema(['sceneId'], ['sceneId']), async (input, context) => {
      const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
      const scene = story.entities.get(stringValue(input.sceneId, 'sceneId'));
      const result = buildSceneContext({ ...story, sceneId: stringValue(input.sceneId, 'sceneId') }).data;
      if (!result || !scene) return null;
      const manuscript = result.manuscript;
      return {
        ...result,
        sceneRevision: sourceEntityRevision(scene),
        sceneFileRevision: story.revisions.get(scene.filePath) ?? null,
        manuscriptPath: manuscript?.filePath ?? (typeof scene.raw.manuscript === 'string' ? scene.raw.manuscript : null),
        manuscriptRevision: manuscript ? sourceEntityRevision(manuscript) : null,
        manuscriptFileRevision: manuscript ? (story.revisions.get(manuscript.filePath) ?? null) : null,
      };
    }),
    action('story.volumes.tree', read, objectSchema, async (_input, context) => {
      const tree = getVolumeTree(await readStorySnapshot(context.reader)).data;
      return { tree, revision: contentRevision(tree) };
    }),
    action(
      'story.threads.overview',
      read,
      objectSchema,
      async (_input, context) => getThreadsOverview(await readStorySnapshot(context.reader)).data,
    ),
    action(
      'story.threads.status',
      read,
      fieldSchema([], ['at', 'threadId']),
      async (input, context) =>
        (
          await getThreadStatus({
            ...(await readStorySnapshot(context.reader, { includeManuscripts: true })),
            ...(typeof input.at === 'string' ? { at: input.at } : {}),
            ...(typeof input.threadId === 'string' ? { threadId: input.threadId } : {}),
          })
        ).data,
    ),
    action('story.threads.lifecycle', read, fieldSchema([], ['threadId']), async (input, context) => {
      const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
      const scenes = collectSceneTextInputs(story).data;
      const lifecycle = await analyzeThreadLifecycles({ ...story, scenes });
      const ids = typeof input.threadId === 'string' ? new Set([input.threadId]) : null;
      return {
        snapshots: lifecycle.data.snapshots.filter(item => !ids || ids.has(item.threadId)),
        warnings: lifecycle.data.warnings.filter(item => !ids || ids.has(item.threadId)),
      };
    }),
    action('story.graph.query', read, objectSchema, async (input, context) => {
      if (input.types !== undefined && (!Array.isArray(input.types) || !input.types.every(type => typeof type === 'string')))
        throw new TypeError('types must be a string array');
      const types = input.types as StoryEntityType[] | undefined;
      const story = await readStorySnapshot(context.reader, {
        includeNativeDocuments: types === undefined || types.includes('manuscript'),
      });
      const graph = getGraphData({ ...story, types }).data;
      const maxNodes =
        typeof input.maxNodes === 'number' && Number.isInteger(input.maxNodes) ? Math.max(1, Math.min(2000, input.maxNodes)) : 1000;
      const nodes = graph.nodes.slice(0, maxNodes);
      const nodeIds = new Set(nodes.map(node => node.id));
      return { nodes, edges: graph.edges.filter(edge => nodeIds.has(edge.from) && nodeIds.has(edge.to)) };
    }),
    action('story.cooccurrence', read, objectSchema, async (input, context) => {
      if (
        input.sceneIds !== undefined &&
        (!Array.isArray(input.sceneIds) ||
          input.sceneIds.length > 10_000 ||
          !input.sceneIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 256))
      ) {
        throw new TypeError('sceneIds must be an array of at most 10000 scene IDs');
      }
      const story = await readStorySnapshot(context.reader);
      return buildStoryCooccurrence({ ...story, sceneIds: input.sceneIds as string[] | undefined });
    }),
    action(
      'story.map.query',
      read,
      objectSchema,
      async (_input, context) => buildLocationMap(await readStorySnapshot(context.reader)).data,
    ),
    action('story.timeline.query', read, fieldSchema([], ['sceneId']), async (input, context) => {
      const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
      const entries = buildSceneTimelineEntries({ snapshot: context.reader.snapshot, scenes: timelineInputs(story) }).data;
      return typeof input.sceneId === 'string' ? entries.filter(entry => entry.sceneId === input.sceneId) : entries;
    }),
    action('story.world-state.temporal', read, fieldSchema(['sceneId'], ['sceneId']), async (input, context) =>
      temporalScene(await readStorySnapshot(context.reader), stringValue(input.sceneId, 'sceneId')),
    ),
    action('story.knowledge.links', read, fieldSchema([], ['sceneId']), async (input, context) => {
      if (!context.reader.knowledge) {
        throw Object.assign(new Error('Knowledge links are unavailable for this snapshot'), { code: 'snapshot_unavailable' });
      }
      const story = await readStorySnapshot(context.reader, { includeManuscripts: false });
      return nativeKnowledge(context.reader, story, input.sceneId as string | undefined);
    }),
    action(
      'story.context.package',
      read,
      fieldSchema(['sceneId', 'scope'], ['sceneId', 'scope', 'characterId']),
      async (input, context) => {
        return buildStoryContextPackage(context.reader, input);
      },
    ),

    action('story.narrative.review', read, fieldSchema([], ['sceneId']), async (input, context) => {
      const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
      return reviewFindings(context, story, input.sceneId as string | undefined);
    }),
    action(
      'story.narrative.disposition',
      propose,
      fieldSchema(['id', 'status', 'reason'], ['id', 'status', 'reason', 'sceneId']),
      async (input, context) => {
        const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
        const current = await reviewFindings(context, story, input.sceneId as string | undefined);
        const item = current.findings.find(f => f.id === input.id);
        if (!item) throw Object.assign(new Error('Finding changed; refresh review'), { code: 'stale_source' });
        const status = stringValue(input.status, 'status') as NarrativeDisposition;
        if (!['confirmed', 'rejected', 'held', 'exception'].includes(status)) throw new TypeError('Invalid review disposition');
        const reason = stringValue(input.reason, 'reason').trim();
        if (!reason || reason.length > 4000) throw new TypeError('Provide a scoped reason (maximum 4000 characters)');
        const { rows, revision } = await readModuleRows<NarrativeDecision>(context, REVIEW_PATH);
        const decision = { id: item.id, status, reason, evidence: item.evidence };
        await writeModuleRows(
          context,
          REVIEW_PATH,
          revision,
          [...rows.filter(row => row.id !== item.id), decision],
          'Review narrative finding ' + item.id,
          requestedOperationId(input),
          item.evidence,
        );
        return decision;
      },
    ),
    action('story.scenario.compare', read, fieldSchema(['sceneId', 'alternatives'], ['sceneId']), compareScenarioAction),
    action('story.scenario.list', read, objectSchema, listScenariosAction),
    action(
      'story.scenario.save',
      propose,
      fieldSchema(['sceneId', 'alternatives', 'label', 'sourceFingerprint'], ['sceneId', 'label', 'sourceFingerprint', 'id']),
      saveScenarioAction,
    ),
    action(
      'story.scenario.adopt',
      propose,
      fieldSchema(['id', 'alternativeIndex', 'sourceFingerprint'], ['id', 'sourceFingerprint']),
      adoptScenarioAction,
    ),
    action(
      'story.world-state.at-scene',
      read,
      fieldSchema(['sceneId'], ['sceneId']),
      async (input, context) =>
        getWorldStateAtScene({ ...(await readStorySnapshot(context.reader)), sceneId: stringValue(input.sceneId, 'sceneId') }).data,
    ),
    action(
      'story.world-state.history',
      read,
      fieldSchema(['entityId'], ['entityId']),
      async (input, context) =>
        getEntityStateHistory({ ...(await readStorySnapshot(context.reader)), entityId: stringValue(input.entityId, 'entityId') }).data,
    ),
    action('story.world-state.workbench', read, fieldSchema([], ['sceneId']), worldStateWorkbenchAction),
    action('story.state-proposals.list', read, fieldSchema([], ['sceneId', 'status']), listStateProposalsAction),
    action('story.state-proposals.create', propose, fieldSchema(['sceneId', 'event'], ['sceneId', 'id']), createStateProposalAction),
    action('story.state-proposals.update', propose, fieldSchema(['id', 'event'], ['id']), updateStateProposalAction),
    action('story.state-proposals.approve', propose, fieldSchema(['id'], ['id']), approveStateProposalAction),
    action('story.state-proposals.reject', propose, fieldSchema(['id'], ['id']), rejectStateProposalAction),
    action('story.state-proposals.stale', propose, fieldSchema(['sceneId'], ['sceneId']), markStaleStateProposalsAction),
    action('story.zukan-suggestions.list', read, fieldSchema([], ['entityId', 'status']), zukan.list),
    action('story.zukan-suggestions.create', propose, zukanCreateSchema(), zukan.create),
    action(
      'story.zukan-suggestions.approve',
      propose,
      fieldSchema(['id'], ['id', 'entityRevision', 'entity_revision', 'operationId', 'operation_id']),
      zukan.approve,
    ),
    action('story.zukan-suggestions.reject', propose, fieldSchema(['id'], ['id', 'operationId', 'operation_id']), zukan.reject),
    action('story.reader-model.build', compute, fieldSchema(['chapterId'], ['chapterId']), buildReaderModel),
    action('story.series.list', read, objectSchema, seriesList),
    action('story.series.get', read, fieldSchema(['id'], ['id']), seriesGet),
    action(
      'story.series.create',
      propose,
      fieldSchema(
        ['name', 'bibleProjectId'],
        ['name', 'bibleProjectId', 'ownerId', 'base_revision', 'baseRevision', 'operation_id', 'operationId'],
      ),
      seriesCreate,
    ),
    action(
      'story.series.update',
      propose,
      fieldSchema(['id', 'patch'], ['base_revision', 'baseRevision', 'operation_id', 'operationId']),
      seriesUpdate,
    ),
    action(
      'story.series.delete',
      propose,
      fieldSchema(['id'], ['base_revision', 'baseRevision', 'operation_id', 'operationId']),
      seriesDelete,
    ),
    action('story.series.binding.get', read, objectSchema, seriesBindingGet),
    action(
      'story.series.binding.update',
      propose,
      fieldSchema(['seriesId'], ['base_revision', 'baseRevision', 'operation_id', 'operationId', 'bibleRev', 'coverLabel']),
      seriesBindingUpdate,
    ),
    action(
      'story.series.binding.delete',
      propose,
      fieldSchema([], ['base_revision', 'baseRevision', 'operation_id', 'operationId']),
      seriesBindingDelete,
    ),
    action('story.series.overlay', read, objectSchema, seriesOverlay),
  ];
}

export function createStoryActions(context: ModuleContext): ModuleAction[] {
  return makeActions(context as StoryCapabilityContext);
}
