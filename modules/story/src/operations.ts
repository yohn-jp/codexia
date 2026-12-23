import { createHash, randomUUID } from 'node:crypto';
import {
  type ChangeOperation,
  type FileChange,
  type FileRevision,
  type ModuleActionContext,
  nextOrderKey,
  type ScopeRevision,
  type SnapshotReader,
  snapshotScopeRevision,
  type ValueSchema,
} from '@codexia/contracts';
import { assertStoryNotes, type StoryEntityType } from '@codexia/contracts/story-notes';
import { moduleActionInputError, parseRecord } from '@codexia/module-runtime/module-actions';
import YAML from 'yaml';
import { compareDocumentOrder } from './domain/graph.js';
import { parseWorldTime } from './domain/temporal.js';
import type { StoryEntity } from './domain/types.js';
import { SCENE_STATE_EVENT_KINDS, type SceneStateEventKind } from './domain/worldState.js';
import { STORY_LINK_FIELDS } from './snapshot.js';

export type ObjectValue = Record<string, unknown>;
export type StoryErrorCode = 'invalid_input' | 'operation_precondition_conflict';

export const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const FLAT_ENTITY_DIRS: Partial<Record<StoryEntityType, string>> = {
  location: 'bible/locations',
  item: 'bible/items',
  faction: 'bible/factions',
  event: 'bible/timeline/events',
  lore: 'bible/lore',
  thread: 'plot/threads',
  arc: 'plot/arcs',
  dialogue_sketch: 'bible/dialogue_sketches',
};
export const STORY_ENTITY_TYPES = new Set<StoryEntityType>([
  'character',
  'scene',
  'chapter',
  'volume',
  ...(Object.keys(FLAT_ENTITY_DIRS) as StoryEntityType[]),
]);
const STATE_EVENT_LAYERS = new Set(['objective', 'character-belief', 'reader-knowledge']);
const ATTRIBUTE_PREDICATES = new Set(['affiliation', 'rank', 'life']);

export function storyError(message: string, code: StoryErrorCode = 'invalid_input'): Error {
  return code === 'invalid_input' ? moduleActionInputError(message) : Object.assign(new TypeError(message), { code });
}

export function isRecord(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type RelationEndpoint = { type: string };
const relationTargetId = (value: ObjectValue): unknown => value.target ?? value.scene ?? value.id;

function relationSignature(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const target = relationTargetId(value);
  return typeof target === 'string' && typeof value.kind === 'string' ? `${target}\0${value.kind}` : null;
}

export function makeStoryRelation(target: string, kind: string, note?: string): ObjectValue {
  return { target, kind, ...(typeof note === 'string' ? { note } : {}) };
}

export function relationDirectionAllowed(from: RelationEndpoint, to: RelationEndpoint, kind: string): boolean {
  if (!['plants', 'planted', 'advances', 'payoff'].includes(kind)) return true;
  if (from.type === 'thread') return to.type === 'scene' && (kind === 'planted' || kind === 'payoff');
  if (from.type === 'scene') return to.type === 'thread' && (kind === 'plants' || kind === 'advances' || kind === 'payoff');
  return false;
}

export function invalidNewRelationKind(
  before: unknown,
  after: unknown,
  from: RelationEndpoint,
  entities: ReadonlyMap<string, RelationEndpoint>,
): string | null {
  const prior = new Set(Array.isArray(before) ? before.map(relationSignature).filter((value): value is string => value !== null) : []);
  if (!Array.isArray(after)) return null;
  for (const relation of after) {
    const signature = relationSignature(relation);
    if (!signature || prior.has(signature) || !isRecord(relation)) continue;
    const targetId = relationTargetId(relation);
    const target = typeof targetId === 'string' ? entities.get(targetId) : undefined;
    const kind = String(relation.kind);
    if (!target || !relationDirectionAllowed(from, target, kind)) return kind;
  }
  return null;
}

export function validateNewRelationDirections(
  before: unknown,
  after: unknown,
  from: RelationEndpoint,
  entities: ReadonlyMap<string, RelationEndpoint>,
  errorCode: StoryErrorCode = 'invalid_input',
): void {
  const invalid = invalidNewRelationKind(before, after, from, entities);
  if (invalid !== null) {
    throw storyError(`The ${invalid} thread relation must point between a scene and a thread in the supported direction`, errorCode);
  }
}

function requireSafeId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw storyError(`${label} must be a non-empty string`);
  if (!SAFE_ID.test(value)) throw storyError(`\`${label}\` must contain only letters, numbers, hyphens, and underscores`);
  return value;
}

export function pathForEntity(type: StoryEntityType | string, id: string, raw: ObjectValue): string {
  requireSafeId(id, 'id');
  if (type === 'character') return `bible/characters/${id}/profile.yaml`;
  const flat = FLAT_ENTITY_DIRS[type as StoryEntityType];
  if (flat) return `${flat}/${id}.yaml`;
  if (type === 'volume') return `plot/volumes/${id}/volume.yaml`;
  if (type === 'chapter') return `plot/volumes/${requireSafeId(raw.volume, 'volume')}/chapters/${id}/chapter.yaml`;
  if (type === 'scene') {
    return `plot/volumes/${requireSafeId(raw.volume, 'volume')}/chapters/${requireSafeId(raw.chapter, 'chapter')}/scenes/${id}.yaml`;
  }
  throw storyError(`Cannot create entities of type "${type}"`);
}

export function sanitizeScalar(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^[=\-_~]{3,}\s*$/.test(line))
    .join(' ')
    .trim();
}

export function sanitizeEntityLabels(raw: ObjectValue): void {
  if ('name' in raw) raw.name = sanitizeScalar(raw.name);
  if ('title' in raw) raw.title = sanitizeScalar(raw.title);
}

// The single owner of how a patch becomes an entity's next values: scene world_time validation, label normalization and null removal.
export function applyEntityPatch(entity: { id: string; type: string; raw: ObjectValue }, patch: ObjectValue): ObjectValue {
  if (entity.type === 'scene' && Object.hasOwn(patch, 'world_time')) parseWorldTime(patch.world_time);
  const next: ObjectValue = { ...entity.raw, ...patch, id: entity.id, type: entity.type };
  sanitizeEntityLabels(next);
  for (const [key, value] of Object.entries(patch)) if (value === null) delete next[key];
  return next;
}

export function serializeEntityYaml(value: ObjectValue): string {
  assertStoryNotes(value.notes);
  return YAML.stringify(value);
}

export function referencedEntityIds(raw: ObjectValue): string[] {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === 'string' && item) ids.add(item);
      else if (isRecord(item)) {
        const target = relationTargetId(item);
        if (typeof target === 'string' && target) ids.add(target);
      }
    }
  };
  for (const key of ['volume', 'chapter', 'pov', 'location', 'resolution', ...STORY_LINK_FIELDS]) add(raw[key]);
  if (Array.isArray(raw.relations)) add(raw.relations);
  if (isRecord(raw.entities)) for (const key of STORY_LINK_FIELDS) add(raw.entities[key]);
  if (isRecord(raw.threads)) {
    add(raw.threads.plants);
    add(raw.threads.advances);
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

export function validateEntityReferences(
  entities: ReadonlyMap<string, RelationEndpoint>,
  raw: ObjectValue,
  options: { omitId?: string; duplicateIds?: ReadonlyMap<string, readonly string[]>; errorCode?: StoryErrorCode } = {},
): void {
  const errorCode = options.errorCode ?? 'invalid_input';
  const requireEntity = (id: unknown, label: string, expectedType?: StoryEntityType) => {
    const referenced = typeof id === 'string' ? entities.get(id) : undefined;
    if (!referenced || id === options.omitId) throw storyError(`${label} must reference an existing entity`, errorCode);
    if (options.duplicateIds?.has(id as string)) {
      throw storyError(`${label} references an ambiguous duplicate entity ID`, 'operation_precondition_conflict');
    }
    if (expectedType && referenced.type !== expectedType) throw storyError(`${label} must reference a ${expectedType}`, errorCode);
  };
  for (const id of referencedEntityIds(raw)) requireEntity(id, 'Story reference');
  for (const [key, type] of [
    ['volume', 'volume'],
    ['chapter', 'chapter'],
    ['pov', 'character'],
    ['location', 'location'],
    ['resolution', 'scene'],
  ] as const) {
    if (raw[key] !== undefined && raw[key] !== null) requireEntity(raw[key], key, type);
  }
  for (const field of STORY_LINK_FIELDS) {
    const refs = Array.isArray(raw[field]) ? raw[field] : typeof raw[field] === 'string' ? [raw[field]] : [];
    for (const ref of refs) if (isRecord(ref)) requireEntity(relationTargetId(ref), field);
  }
  // Relations are written only in the canonical { target, kind, note? } form; any other shape is refused, never stored.
  if (raw.relations !== undefined && !Array.isArray(raw.relations)) throw storyError('relations must be a list', errorCode);
  for (const relation of raw.relations ?? []) {
    if (!isRecord(relation) || typeof relation.target !== 'string' || typeof relation.kind !== 'string') {
      throw storyError('Each relation must be { target, kind, note? }', errorCode);
    }
    requireEntity(relation.target, 'relations.target');
  }
}

export function containsEntityLink(raw: ObjectValue, target: string, kind: string): boolean {
  if (Array.isArray(raw.relations) && raw.relations.some(r => isRecord(r) && r.target === target && r.kind === kind)) return true;
  for (const field of STORY_LINK_FIELDS) {
    const values = Array.isArray(raw[field]) ? (raw[field] as unknown[]) : [raw[field]];
    if (values.some(v => v === target || (isRecord(v) && relationTargetId(v) === target && (v.kind === undefined || v.kind === kind)))) {
      return true;
    }
  }
  return false;
}

export async function storyEntityScopes(
  reader: SnapshotReader,
  virtualFiles?: ReadonlyMap<string, { content: string; revision: string | null }>,
): Promise<ScopeRevision[]> {
  const effectiveReader: SnapshotReader = virtualFiles
    ? {
        snapshot: reader.snapshot,
        async read(path) {
          const virtual = virtualFiles.get(path);
          return virtual
            ? { content: virtual.content, revision: virtual.revision ?? createHash('sha256').update(virtual.content, 'utf8').digest('hex') }
            : reader.read(path);
        },
        async list(prefix) {
          const base = await reader.list(prefix);
          const virtual = [...virtualFiles.keys()].filter(path => path === prefix || path.startsWith(`${prefix}/`));
          return [...new Set([...base, ...virtual])].sort((a, b) => a.localeCompare(b));
        },
      }
    : reader;
  return Promise.all(['bible', 'plot'].map(async prefix => ({ prefix, revision: await snapshotScopeRevision(effectiveReader, prefix) })));
}

export function nextSiblingOrder(
  entities: Iterable<{ type: string; raw: ObjectValue }>,
  type: 'chapter' | 'scene',
  parentId: unknown,
): string {
  const parentField = type === 'chapter' ? 'volume' : 'chapter';
  const siblingOrders = [...entities]
    .filter(entity => entity.type === type && entity.raw[parentField] === parentId)
    .map(entity => String(entity.raw.order ?? ''));
  return nextOrderKey(siblingOrders);
}

export const sceneManuscriptPath = (volume: string, chapter: string, sceneId: string): string =>
  `manuscript/${volume}/${chapter}/${sceneId}.md`;

export const sceneManuscriptStub = (sceneId: string, title: unknown): string =>
  `---\n${YAML.stringify({ title: typeof title === 'string' ? title : sceneId, status: 'planned' })}---\n`;

export function orderChapterScenesWithInsertion(
  entities: Iterable<StoryEntity>,
  chapterId: string,
  sceneId: string,
  position: number,
  documentOrderByEntityId?: ReadonlyMap<string, number>,
): string[] {
  const ordered = [...entities]
    .filter(entity => entity.type === 'scene' && entity.raw.chapter === chapterId && entity.id !== sceneId)
    .sort((a, b) => compareDocumentOrder(a, b, documentOrderByEntityId))
    .map(entity => entity.id);
  ordered.splice(Math.min(position - 1, ordered.length), 0, sceneId);
  return ordered;
}

/** A fixed-width order key, so that the canonical text order is the position order. */
export const sceneOrderKey = (position: number): string => String(position).padStart(10, '0');

export function validateStateEventSemantics(kind: unknown, object: unknown, payload: ObjectValue): SceneStateEventKind {
  if (typeof kind !== 'string' || !(SCENE_STATE_EVENT_KINDS as readonly string[]).includes(kind)) throw storyError('event.kind is invalid');
  if (payload.layer !== undefined && !STATE_EVENT_LAYERS.has(String(payload.layer))) throw storyError('Invalid state layer');
  if (
    kind === 'attribute' &&
    (typeof payload.predicate !== 'string' ||
      !ATTRIBUTE_PREDICATES.has(payload.predicate) ||
      typeof payload.value !== 'string' ||
      !payload.value.trim() ||
      object !== null)
  ) {
    throw storyError('Attribute events require a supported predicate, value and null object');
  }
  return kind as SceneStateEventKind;
}

export function validateStateEventReferences<T extends RelationEndpoint>(
  event: Record<string, unknown>,
  entities: ReadonlyMap<string, T>,
  options: { duplicateIds?: ReadonlyMap<string, readonly string[]>; errorCode?: StoryErrorCode } = {},
): { subject: T; object?: T } {
  const errorCode = options.errorCode ?? 'invalid_input';
  const subjectId = typeof event.subject === 'string' ? event.subject : undefined;
  const objectId = typeof event.object === 'string' ? event.object : undefined;
  for (const id of [subjectId, objectId]) {
    if (id && options.duplicateIds?.has(id)) {
      throw storyError(`Duplicate entity ID in Story snapshot: ${id}`, 'operation_precondition_conflict');
    }
  }
  const subject = subjectId ? entities.get(subjectId) : undefined;
  const object = objectId ? entities.get(objectId) : undefined;
  if (!subject) throw storyError('State event subject must reference an existing entity', errorCode);
  if (objectId !== undefined && !object) throw storyError('State event object must reference an existing entity', errorCode);
  const subjectTypeByKind: Partial<Record<string, string>> = {
    location: 'character',
    ownership: 'item',
    attribute: 'character',
    knowledge: 'character',
  };
  const expectedSubjectType = subjectTypeByKind[String(event.kind)];
  if (expectedSubjectType && subject.type !== expectedSubjectType) {
    throw storyError(`${String(event.kind)} state subject must be a ${expectedSubjectType}`, errorCode);
  }
  if (event.kind === 'location' && object?.type !== 'location') {
    throw storyError('Location state object must be a location', errorCode);
  }
  return { subject, ...(object ? { object } : {}) };
}

export function recordSchema<T extends ObjectValue = ObjectValue>(parse: (value: ObjectValue) => T = value => value as T): ValueSchema<T> {
  return {
    parse(value) {
      return parse(parseRecord(value));
    },
  };
}

export function stringField(value: unknown, label: string, required = true): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || (required && !value.trim())) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

export function readFieldRevisions(paths: Iterable<string>, known: ReadonlyMap<string, string>): FileRevision[] {
  const result = new Map<string, string | null>();
  for (const path of paths) result.set(path, known.get(path) ?? null);
  return [...result].map(([path, revision]) => ({ path, revision }));
}

export interface ProposedWrite {
  path: string;
  revision: string | null;
  content: string | null;
}

export function buildOperation(input: {
  reader: SnapshotReader;
  reads: FileRevision[];
  writes: ProposedWrite[];
  readScopes?: ScopeRevision[];
  message: string;
  effect: ChangeOperation['effect'];
  operationId?: string;
}): ChangeOperation {
  const requestedId = input.operationId?.trim();
  const id = requestedId ? (requestedId.startsWith('story-') ? requestedId : `story-${requestedId}`) : `story-${randomUUID()}`;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new TypeError('operationId must contain only letters, numbers, hyphens, and underscores');
  return {
    id,
    generation: 0,
    projectId: input.reader.snapshot.projectId,
    baseProjectVersion: input.reader.snapshot.projectVersion,
    effect: input.effect,
    reads: input.reads,
    ...(input.readScopes ? { readScopes: input.readScopes } : {}),
    writes: input.writes.map((write): FileChange => ({ path: write.path, revision: write.revision, content: write.content })),
    message: input.message,
  };
}

export async function proposeOperation(
  context: ModuleActionContext,
  input: Omit<Parameters<typeof buildOperation>[0], 'reader'>,
): Promise<void> {
  await context.propose([buildOperation({ ...input, reader: context.reader })]);
}

export async function readTextFile(reader: SnapshotReader, path: string): Promise<{ content: string; revision: string | null }> {
  const file = await reader.read(path);
  return file ? { content: file.content, revision: file.revision } : { content: '', revision: null };
}

export function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
