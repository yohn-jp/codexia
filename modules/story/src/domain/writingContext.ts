import type { ActionResult } from '@codexia/contracts';
import { manuscriptIdForPath, splitManuscriptMarkdown } from '@codexia/contracts/manuscript';
import type { VocabularyEntry } from '@codexia/contracts/vocabulary';
import { type LoadedStorySnapshot, requireStoryEntity } from '../snapshot.js';
import { buildSceneLocationInfos } from './graph.js';
import type { StoryEntity } from './types.js';

export type WritingPurpose = 'continuation' | 'revision';

/** Excerpt and list bounds in code points and entries; the request budget still applies on top. */
const PREVIOUS_TAIL_LENGTH = 1200;
const NEXT_HEAD_LENGTH = 600;
const VOCABULARY_PAGE = 100;
const VOCABULARY_LIMIT = 20;
const RELATED_TYPES: ReadonlySet<string> = new Set(['character', 'location', 'item', 'faction', 'lore', 'event']);

export interface WritingGap {
  code: string;
  sceneId?: string;
  entityId?: string;
  reason?: string;
  count?: number;
}
export interface WritingPart {
  kind: string;
  value: unknown;
}

function manuscriptText(story: LoadedStorySnapshot, scene: StoryEntity) {
  const path = scene.raw.manuscript;
  const file = typeof path === 'string' ? story.files.get(path) : undefined;
  if (!file) return undefined;
  const text = manuscriptIdForPath(file.path) === null ? file.content : splitManuscriptMarkdown(file.content).body;
  return { path: file.path, revision: file.revision, text };
}

function neighbor(story: LoadedStorySnapshot, sceneId: string | undefined, side: 'previous' | 'next', gaps: WritingGap[]) {
  if (sceneId === undefined) {
    gaps.push({ code: `no-${side}-scene` });
    return undefined;
  }
  const scene = requireStoryEntity(story, sceneId);
  const manuscript = manuscriptText(story, scene);
  if (!manuscript?.text.trim()) {
    gaps.push({ code: `${side}-scene-manuscript-${manuscript ? 'empty' : 'missing'}`, sceneId });
    return undefined;
  }
  const characters = Array.from(manuscript.text);
  const length = side === 'previous' ? PREVIOUS_TAIL_LENGTH : NEXT_HEAD_LENGTH;
  const excerpt = side === 'previous' ? characters.slice(-length) : characters.slice(0, length);
  return {
    kind: side === 'previous' ? 'previous-scene-tail' : 'next-scene-head',
    value: {
      sceneId,
      title: scene.raw.title,
      path: manuscript.path,
      revision: manuscript.revision,
      text: excerpt.join(''),
      truncated: excerpt.length < characters.length,
    },
  };
}

/** Only links the author registered; a name appearing in prose never makes an entity related. */
function relatedEntities(story: LoadedStorySnapshot, sceneIds: readonly string[], gaps: WritingGap[]): WritingPart[] {
  const related = new Map<string, Array<{ sceneId: string; relation: string }>>();
  for (const sceneId of sceneIds) {
    for (const link of story.links) {
      if (link.from !== sceneId || link.kind === 'manuscript') continue;
      const entity = story.entities.get(link.to);
      if (entity && !RELATED_TYPES.has(entity.type)) continue;
      const linkedFrom = related.get(link.to) ?? [];
      linkedFrom.push({ sceneId, relation: link.kind });
      related.set(link.to, linkedFrom);
    }
  }
  const parts: WritingPart[] = [];
  for (const [entityId, linkedFrom] of related) {
    const entity = story.entities.get(entityId);
    const file = entity ? story.files.get(entity.filePath) : undefined;
    if (!entity || !file) {
      gaps.push({ code: 'linked-entity-missing', entityId, sceneId: linkedFrom[0]?.sceneId });
      continue;
    }
    parts.push({
      kind: 'entity',
      value: {
        entityId,
        type: entity.type,
        name: entity.name,
        aliases: entity.aliases,
        linkedFrom,
        path: file.path,
        revision: file.revision,
        notes: file.content,
      },
    });
  }
  if (!related.size) gaps.push({ code: 'no-linked-entities' });
  return parts;
}

/** Work-wide rated expressions, those tied to the surrounding scenes first. */
function vocabulary(result: ActionResult, scenes: Array<{ sceneId: string; text: string }>, gaps: WritingGap[]): WritingPart[] {
  if (!result.ok) {
    gaps.push({ code: 'vocabulary-unavailable', reason: result.error.code });
    return [];
  }
  const { entries, total } = result.data as { entries: VocabularyEntry[]; total: number };
  if (total > VOCABULARY_PAGE) gaps.push({ code: 'vocabulary-inventory-limit', count: total - VOCABULARY_PAGE });
  const rated = entries
    .flatMap(({ id, version, createdAt: _createdAt, ...entry }) => {
      if (!entry.rating) return [];
      const usedIn = scenes.filter(scene => scene.text.includes(entry.expression)).map(scene => scene.sceneId);
      const sourced = scenes.some(scene => scene.sceneId === entry.source?.documentId);
      return [{ rank: sourced ? 0 : usedIn.length ? 1 : 2, value: { entryId: id, version, ...entry, usedIn } }];
    })
    .sort((left, right) => left.rank - right.rank);
  if (!rated.length) gaps.push({ code: 'no-rated-vocabulary' });
  if (rated.length > VOCABULARY_LIMIT) gaps.push({ code: 'vocabulary-limit', count: rated.length - VOCABULARY_LIMIT });
  return rated.slice(0, VOCABULARY_LIMIT).map(({ value }) => ({ kind: 'vocabulary', value }));
}

/** Author-only material around one scene, read from the same snapshot as the rest of the package. */
export async function writingContextParts(
  story: LoadedStorySnapshot,
  sceneId: string,
  purpose: WritingPurpose,
  listVocabulary: (page: { offset: number; limit: number }) => Promise<ActionResult>,
): Promise<{ parts: WritingPart[]; gaps: WritingGap[] }> {
  const scene = requireStoryEntity(story, sceneId);
  const gaps: WritingGap[] = [];
  const order = buildSceneLocationInfos(story)
    .data.slice()
    .sort((left, right) => left.order - right.order)
    .map(info => info.sceneId);
  const index = order.indexOf(sceneId);
  const previousId = index > 0 ? order[index - 1] : undefined;
  const nextId = index >= 0 ? order[index + 1] : undefined;
  const target = manuscriptText(story, scene);
  if (!target) gaps.push({ code: 'target-manuscript-missing', sceneId });
  else if (!target.text.trim()) gaps.push({ code: 'target-manuscript-empty', sceneId });
  if (scene.raw.world_time === undefined || scene.raw.world_time === null) gaps.push({ code: 'world-time-unknown', sceneId });

  const parts: WritingPart[] = [
    {
      kind: 'scene',
      value: {
        sceneId,
        title: scene.raw.title,
        goal: scene.raw.goal,
        conflict: scene.raw.conflict,
        tone: scene.raw.tone,
        summary: scene.raw.summary,
        path: scene.filePath,
        revision: story.revisions.get(scene.filePath) ?? null,
      },
    },
  ];
  for (const part of [neighbor(story, previousId, 'previous', gaps), neighbor(story, nextId, 'next', gaps)]) {
    if (part) parts.push(part);
  }
  const surrounding = [sceneId, previousId, nextId].flatMap(id =>
    id === undefined ? [] : [{ sceneId: id, text: manuscriptText(story, requireStoryEntity(story, id))?.text ?? '' }],
  );
  parts.push(...vocabulary(await listVocabulary({ offset: 0, limit: VOCABULARY_PAGE }), surrounding, gaps));
  // A continuation also carries who and what the preceding scene left on stage.
  const linkSources = purpose === 'continuation' && previousId !== undefined ? [sceneId, previousId] : [sceneId];
  parts.push(...relatedEntities(story, linkSources, gaps));
  return { parts, gaps };
}
