import { type LoadedStorySnapshot, requireStoryEntity } from '../snapshot.js';
import { buildSceneLocationInfos } from './graph.js';
import { listRuleStateEvents, type SceneStateEvent } from './worldState.js';

export interface WorldTime {
  earliest: number;
  latest: number;
}
export interface TemporalEvidence {
  sceneId: string;
  path: string;
  revision: string | null;
}
export interface TemporalFact {
  subject: string;
  predicate: string;
  value: string | null;
  sceneId: string;
  narrativeOrder: number;
  time: WorldTime | null;
  evidence: TemporalEvidence;
  eventId?: string;
}
/** A fact whose order against the scene is unknown, kept with the layer it would have joined. */
export interface UnresolvedFact extends TemporalFact {
  layer: 'objective' | 'character-belief';
}
export interface TemporalCell {
  subject: string;
  predicate: string;
  status: 'confirmed' | 'conflict' | 'unknown';
  facts: TemporalFact[];
}

export function parseWorldTime(value: unknown): WorldTime | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('world_time must be null or a day range');
  const raw = value as Record<string, unknown>;
  const { earliest, latest } = raw;
  if (
    Object.keys(raw).length !== 2 ||
    typeof earliest !== 'number' ||
    typeof latest !== 'number' ||
    !Number.isSafeInteger(earliest) ||
    !Number.isSafeInteger(latest) ||
    earliest > latest
  ) {
    throw new TypeError('world_time requires ordered integer earliest/latest days');
  }
  return { earliest, latest };
}

function sceneSource(story: LoadedStorySnapshot, sceneId: string): TemporalEvidence {
  const scene = story.entities.get(sceneId);
  if (scene?.type !== 'scene') throw new TypeError(`Unknown scene: ${sceneId}`);
  return { sceneId, path: scene.filePath, revision: story.revisions.get(scene.filePath) ?? null };
}

function validConfirmed(event: SceneStateEvent): boolean {
  return event.source === 'manual' && (event.status === undefined || event.status === 'confirmed');
}

function eventValue(event: SceneStateEvent): string | null {
  return typeof event.payload.value === 'string' && event.kind === 'attribute' ? event.payload.value : event.object;
}

function predicateOf(event: SceneStateEvent): string {
  return event.kind === 'attribute' && typeof event.payload.predicate === 'string' ? event.payload.predicate : event.kind;
}

/** Snapshot-wide inputs shared by every scene, so a whole-project pass derives them once. */
export function temporalIndex(story: LoadedStorySnapshot) {
  const infos = buildSceneLocationInfos(story).data;
  return { byScene: new Map(infos.map(row => [row.sceneId, row])), events: listRuleStateEvents(story).data };
}

export function temporalScene(
  story: LoadedStorySnapshot,
  sceneId: string,
  hypotheses: readonly SceneStateEvent[] = [],
  index = temporalIndex(story),
) {
  const { byScene } = index;
  const info = byScene.get(sceneId);
  if (!info) throw new TypeError(`Scene has no narrative position: ${sceneId}`);
  const scene = requireStoryEntity(story, sceneId);
  const targetTime = parseWorldTime(scene.raw.world_time);
  const facts: TemporalFact[] = [];
  const unresolved: UnresolvedFact[] = [];
  const candidates: TemporalFact[] = [];
  const beliefs: TemporalFact[] = [];
  const disclosed: TemporalFact[] = [];
  const events = [...index.events, ...hypotheses];
  const replacements = new Set(
    events
      .filter(event => {
        if (!validConfirmed(event)) return false;
        const position = byScene.get(event.sceneId);
        const eventScene = story.entities.get(event.sceneId);
        if (!position || !eventScene) return false;
        if (event.payload.layer === 'reader-knowledge') return position.order <= info.order;
        const time = parseWorldTime(eventScene.raw.world_time);
        return event.sceneId === sceneId || (targetTime !== null && time !== null && time.latest < targetTime.earliest);
      })
      .map(event => event.replacesEventId)
      .filter((id): id is string => typeof id === 'string'),
  );
  for (const event of events) {
    const position = byScene.get(event.sceneId);
    if (!position || (event.eventId && replacements.has(event.eventId))) continue;
    const sourceScene = requireStoryEntity(story, event.sceneId);
    const time = parseWorldTime(sourceScene.raw.world_time);
    const fact: TemporalFact = {
      subject: event.subject,
      predicate: predicateOf(event),
      value: eventValue(event),
      sceneId: event.sceneId,
      narrativeOrder: position.order,
      time,
      evidence: sceneSource(story, event.sceneId),
      ...(event.eventId ? { eventId: event.eventId } : {}),
    };
    // No lexical mention or generated event can establish objective truth or awareness.
    if (!validConfirmed(event)) {
      if (event.sceneId === sceneId) candidates.push(fact);
      continue;
    }
    const layer = event.payload.layer;
    if (layer === 'reader-knowledge') {
      if (position.order <= info.order) disclosed.push(fact);
      continue;
    }
    const isBelief = event.kind === 'knowledge' || layer === 'character-belief';
    if (layer !== undefined && layer !== 'objective' && layer !== 'character-belief') continue;
    if (isBelief && story.entities.get(event.subject)?.type !== 'character') continue;
    if (!isBelief && event.kind === 'ownership' && event.payload.action === 'use_item') continue;
    const sameExactDay =
      targetTime !== null &&
      time !== null &&
      targetTime.earliest === targetTime.latest &&
      time.earliest === time.latest &&
      time.latest === targetTime.latest;
    const before =
      event.sceneId === sceneId ||
      (targetTime !== null && time !== null && time.latest < targetTime.earliest) ||
      (!isBelief && sameExactDay);
    if (!before) {
      if (targetTime === null || time === null || time.earliest <= targetTime.latest)
        unresolved.push({ ...fact, layer: isBelief ? 'character-belief' : 'objective' });
      continue;
    }
    if (isBelief) beliefs.push(fact);
    else facts.push(fact);
  }
  const groups = new Map<string, TemporalFact[]>();
  for (const fact of facts) {
    const key = JSON.stringify([fact.subject, fact.predicate]);
    const list = groups.get(key) ?? [];
    list.push(fact);
    groups.set(key, list);
  }
  const state: TemporalCell[] = [];
  for (const list of groups.values()) {
    const [head] = list;
    if (!head) continue;
    // Partial-order maximal facts: overlapping intervals are not silently ordered.
    const maximal = list.filter(
      fact =>
        !list.some(
          other =>
            other !== fact &&
            ((other.sceneId === sceneId && fact.sceneId !== sceneId && fact.time === null) ||
              (fact.time !== null && other.time !== null && fact.time.latest < other.time.earliest)),
        ),
    );
    const values = new Set(maximal.map(fact => fact.value));
    state.push({
      subject: head.subject,
      predicate: head.predicate,
      status: values.size > 1 ? 'conflict' : 'confirmed',
      facts: maximal,
    });
  }
  for (const fact of unresolved) {
    if (fact.layer !== 'objective') continue;
    const cell = state.find(item => item.subject === fact.subject && item.predicate === fact.predicate);
    if (cell && cell.status !== 'conflict') cell.status = 'unknown';
    else if (!cell) state.push({ subject: fact.subject, predicate: fact.predicate, status: 'unknown', facts: [] });
  }
  return {
    sceneId,
    narrativeOrder: info.order,
    worldTime: targetTime,
    state,
    history: facts,
    beliefs,
    disclosed,
    unresolved,
    candidates,
    source: sceneSource(story, sceneId),
  };
}
