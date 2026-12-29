import { isRecord, referencedEntityIds } from '../operations.js';
import { type LoadedStorySnapshot, requireStoryEntity } from '../snapshot.js';
import { type TemporalFact, temporalIndex, temporalScene, type WorldTime } from './temporal.js';
import type { SceneLocationInfo, StoryEntity, StorySnapshotResult } from './types.js';
import { snapshotResult } from './types.js';
import { foldWorldStateUpToOrder, type SceneStateEvent } from './worldState.js';

export type ImpactCellStatus = 'confirmed' | 'conflict' | 'unknown' | 'unregistered';
export interface ImpactCell {
  status: ImpactCellStatus;
  values: Array<string | null>;
  facts: Array<Pick<TemporalFact, 'value' | 'time' | 'evidence' | 'eventId'>>;
}
export interface ImpactChange {
  subject: string;
  predicate: string;
  /** `narrative-order` follows movement and item registrations in work order; it is not confirmed world state. */
  layer: 'objective' | 'character-belief' | 'narrative-order';
  /** `candidate` when a side is conflicting or cannot be ordered, and for every `narrative-order` change. */
  certainty: 'confirmed' | 'candidate';
  before: ImpactCell;
  after: ImpactCell;
}
export interface ImpactScene {
  sceneId: string;
  name?: string;
  path: string;
  revision: string;
  narrativeOrder?: number;
}
export type ImpactReason = 'scene-world-time-missing' | 'event-order-undetermined' | 'scene-without-position';

export interface SceneChangeImpact {
  projectVersion: number;
  source: ImpactScene & { worldTime: { before: WorldTime | null; after: WorldTime | null }; changes: ImpactChange[] };
  /** Entities whose registered events, or their order, the change alters. */
  changedSubjects: string[];
  /** Other scenes that reference a changed subject and whose projected state differs, in work order. */
  affected: Array<ImpactScene & { certainty: 'confirmed' | 'candidate'; references: string[]; changes: ImpactChange[] }>;
  /** Scenes that reference a changed subject but cannot be judged from the registered data. */
  unverified: Array<ImpactScene & { reason: ImpactReason; references: string[] }>;
  /** Scenes without an explicit reference are never examined, so their absence proves nothing. */
  coverage: { referencingScenes: number; unreferencedScenes: number };
}

type Projection = ReturnType<typeof temporalScene>;

/** Scene events without the narrative position, which alone does not change what was registered. */
function signature(event: SceneStateEvent): string {
  return JSON.stringify([
    event.sceneId,
    event.kind,
    event.subject,
    event.object,
    event.payload,
    event.source,
    event.status,
    event.eventId,
    event.replacesEventId,
  ]);
}

function changedSubjects(
  before: readonly SceneStateEvent[],
  after: readonly SceneStateEvent[],
  sceneId: string,
  timeChanged: boolean,
): Set<string> {
  const beforeKeys = new Set(before.map(signature));
  const afterKeys = new Set(after.map(signature));
  const changed = [
    ...before.filter(event => !afterKeys.has(signature(event))),
    ...after.filter(event => !beforeKeys.has(signature(event))),
    // Moving a scene in time reorders everything it registers, even when the events are identical.
    ...(timeChanged ? after.filter(event => event.sceneId === sceneId) : []),
  ];
  // A replacement also changes the subject of the event it retires.
  const replaced = new Set(changed.map(event => event.replacesEventId).filter(id => id !== undefined));
  return new Set(
    [...changed, ...after.filter(event => event.eventId !== undefined && replaced.has(event.eventId))].map(event => event.subject),
  );
}

/** Entities a scene names explicitly in its metadata. Manuscript words are never used. */
function sceneReferences(scene: StoryEntity, info: SceneLocationInfo | undefined): Set<string> {
  const ids = new Set([...referencedEntityIds(scene.raw), ...(info?.characterIds ?? [])]);
  const add = (entry: unknown, keys: readonly string[]) => {
    if (!isRecord(entry)) return;
    for (const key of keys) {
      const id = entry[key];
      if (typeof id === 'string') ids.add(id);
    }
  };
  const each = (value: unknown, keys: readonly string[]) => {
    if (Array.isArray(value)) for (const entry of value) add(entry, keys);
  };
  each(scene.raw.effects, ['characterId', 'itemId', 'toCharacterId', 'fromCharacterId', 'toLocationId']);
  each(scene.raw.state_events, ['subject', 'object']);
  each(scene.raw.knowledge_requirements, ['characterId']);
  return ids;
}

function cell(facts: readonly TemporalFact[], status: ImpactCellStatus): ImpactCell {
  return {
    status,
    values: [...new Set(facts.map(fact => fact.value))].sort((a, b) => String(a).localeCompare(String(b))),
    facts: facts.map(({ value, time, evidence, eventId }) => ({ value, time, evidence, ...(eventId ? { eventId } : {}) })),
  };
}

/** Objective cells and character beliefs, keyed by subject and predicate. */
function cells(projection: Projection, subjects: ReadonlySet<string>) {
  const result = new Map<string, Pick<ImpactChange, 'subject' | 'predicate' | 'layer'> & { cell: ImpactCell }>();
  for (const { subject, predicate, status, facts } of projection.state) {
    if (!subjects.has(subject)) continue;
    result.set(JSON.stringify(['objective', subject, predicate]), { subject, predicate, layer: 'objective', cell: cell(facts, status) });
  }
  const beliefs = new Map<string, TemporalFact[]>();
  for (const fact of projection.beliefs) {
    if (!subjects.has(fact.subject)) continue;
    const key = JSON.stringify(['character-belief', fact.subject, fact.predicate]);
    beliefs.set(key, [...(beliefs.get(key) ?? []), fact]);
  }
  for (const [key, facts] of beliefs) {
    const [head] = facts;
    if (head)
      result.set(key, { subject: head.subject, predicate: head.predicate, layer: 'character-belief', cell: cell(facts, 'confirmed') });
  }
  return result;
}

/** Locations and item owners from `effects` and scene placement, which the temporal projection leaves out. */
function narrativeCells(
  story: LoadedStorySnapshot,
  index: ReturnType<typeof temporalIndex>,
  sceneId: string,
  subjects: ReadonlySet<string>,
) {
  const result: ReturnType<typeof cells> = new Map();
  const info = index.byScene.get(sceneId);
  if (!info || subjects.size === 0) return result;
  const world = foldWorldStateUpToOrder({ snapshot: story.snapshot, events: index.events, sceneId, order: info.order }).data;
  const add = (subject: string, predicate: 'location' | 'ownership', value: string | null, since: string) => {
    if (!subjects.has(subject)) return;
    const path = requireStoryEntity(story, since).filePath;
    const fact = { value, time: null, evidence: { sceneId: since, path, revision: story.revisions.get(path) ?? null } };
    result.set(JSON.stringify(['narrative-order', subject, predicate]), {
      subject,
      predicate,
      layer: 'narrative-order',
      cell: { status: 'confirmed', values: [value], facts: [fact] },
    });
  };
  for (const [subject, state] of Object.entries(world.locations)) add(subject, 'location', state.locationId, state.sinceSceneId);
  for (const [subject, state] of Object.entries(world.itemOwners)) add(subject, 'ownership', state.ownerCharacterId, state.sinceSceneId);
  return result;
}

const determinate = (status: ImpactCellStatus) => status === 'confirmed' || status === 'unregistered';

function diff(left: ReturnType<typeof cells>, right: ReturnType<typeof cells>): ImpactChange[] {
  const absent: ImpactCell = { status: 'unregistered', values: [], facts: [] };
  const changes: ImpactChange[] = [];
  for (const key of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const head = left.get(key) ?? right.get(key);
    if (!head) continue;
    const from = left.get(key)?.cell ?? absent;
    const to = right.get(key)?.cell ?? absent;
    if (from.status === to.status && JSON.stringify(from.values) === JSON.stringify(to.values)) continue;
    changes.push({
      subject: head.subject,
      predicate: head.predicate,
      layer: head.layer,
      certainty: head.layer !== 'narrative-order' && determinate(from.status) && determinate(to.status) ? 'confirmed' : 'candidate',
      before: from,
      after: to,
    });
  }
  return changes;
}

/**
 * Compare every referencing scene's world state before and after an unsaved change to one scene.
 * Both sides use the same temporal projection; only explicit registrations connect a scene to the change.
 */
export function findSceneChangeImpact(input: {
  before: LoadedStorySnapshot;
  after: LoadedStorySnapshot;
  sceneId: string;
  revisionOf: (scene: StoryEntity) => string;
}): StorySnapshotResult<SceneChangeImpact> {
  const { before, after, sceneId, revisionOf } = input;
  const left = temporalIndex(before);
  const right = temporalIndex(after);
  if (!left.byScene.has(sceneId) || !right.byScene.has(sceneId)) throw new TypeError(`Scene has no narrative position: ${sceneId}`);
  const sourceBefore = temporalScene(before, sceneId, [], left);
  const sourceAfter = temporalScene(after, sceneId, [], right);
  const timeChanged = JSON.stringify(sourceBefore.worldTime) !== JSON.stringify(sourceAfter.worldTime);
  const subjects = changedSubjects(left.events, right.events, sceneId, timeChanged);
  const ruleEvents = (events: readonly SceneStateEvent[]) => events.filter(event => event.source === 'rule');
  const moved = changedSubjects(ruleEvents(left.events), ruleEvents(right.events), sceneId, false);
  const changesAt = (target: string, from: Projection, to: Projection, named: ReadonlySet<string>) => {
    const derived = new Set([...moved].filter(id => named.has(id)));
    return [
      ...diff(cells(from, named), cells(to, named)),
      ...diff(narrativeCells(before, left, target, derived), narrativeCells(after, right, target, derived)),
    ];
  };

  const describe = (scene: StoryEntity, info: SceneLocationInfo | undefined): ImpactScene => ({
    sceneId: scene.id,
    name: scene.name ?? (typeof scene.raw.title === 'string' ? scene.raw.title : undefined),
    path: scene.filePath,
    revision: revisionOf(scene),
    ...(info ? { narrativeOrder: info.order } : {}),
  });
  const affected: SceneChangeImpact['affected'] = [];
  const unverified: SceneChangeImpact['unverified'] = [];
  const coverage = { referencingScenes: 0, unreferencedScenes: 0 };
  const scenes = [...after.entities.values()]
    .filter(entity => entity.type === 'scene' && entity.id !== sceneId)
    .sort((a, b) => {
      const order = (scene: StoryEntity) => right.byScene.get(scene.id)?.order ?? Number.MAX_SAFE_INTEGER;
      return order(a) - order(b) || a.id.localeCompare(b.id);
    });
  for (const scene of scenes) {
    const info = right.byScene.get(scene.id);
    const references = [...sceneReferences(scene, info)].filter(id => subjects.has(id)).sort();
    if (references.length === 0) {
      coverage.unreferencedScenes += 1;
      continue;
    }
    coverage.referencingScenes += 1;
    if (!info) {
      unverified.push({ ...describe(scene, info), reason: 'scene-without-position', references });
      continue;
    }
    const named = new Set(references);
    const from = temporalScene(before, scene.id, [], left);
    const to = temporalScene(after, scene.id, [], right);
    const changes = changesAt(scene.id, from, to, named);
    if (changes.length > 0) {
      const certainty = changes.some(change => change.certainty === 'confirmed') ? 'confirmed' : 'candidate';
      affected.push({ ...describe(scene, info), certainty, references, changes });
      continue;
    }
    const unordered = [...from.unresolved, ...to.unresolved].some(fact => fact.sceneId === sceneId && named.has(fact.subject));
    if (unordered) {
      const reason = requireStoryEntity(after, scene.id).raw.world_time == null ? 'scene-world-time-missing' : 'event-order-undetermined';
      unverified.push({ ...describe(scene, info), reason, references });
    }
  }
  return snapshotResult(after.snapshot, {
    projectVersion: after.snapshot.projectVersion,
    source: {
      ...describe(requireStoryEntity(before, sceneId), left.byScene.get(sceneId)),
      worldTime: { before: sourceBefore.worldTime, after: sourceAfter.worldTime },
      changes: changesAt(sceneId, sourceBefore, sourceAfter, subjects),
    },
    changedSubjects: [...subjects].sort(),
    affected,
    unverified,
    coverage,
  });
}
