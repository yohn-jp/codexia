import { type ActionResult, snapshotKey } from '@codexia/contracts';
import type { VocabularyEntry } from '@codexia/contracts/vocabulary';
import { findSceneManuscript, type LoadedStorySnapshot, requireStoryEntity } from '../snapshot.js';
import { orderedStoryScenes } from './graph.js';
import type { StoryEntity } from './types.js';
import { buildVoicePatterns } from './voicePatterns.js';

export type WritingRead = (id: 'core.vocabulary.list' | 'core.document.resolve', input: unknown) => Promise<ActionResult>;

export type WritingPurpose = 'continuation' | 'revision';

/** Excerpt and list bounds in code points and entries; excerpts also shrink with the request's byte budget. */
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

/** The manuscript body as scene context projects it, with the revision of the file it comes from. */
export function sceneManuscript(story: LoadedStorySnapshot, scene: StoryEntity) {
  const manuscript = findSceneManuscript(story.entities.values(), scene);
  const revision = manuscript && story.revisions.get(manuscript.filePath);
  return manuscript && revision ? { path: manuscript.filePath, revision, text: manuscript.body ?? '' } : undefined;
}

function neighbor(story: LoadedStorySnapshot, sceneId: string | undefined, side: 'previous' | 'next', budget: number, gaps: WritingGap[]) {
  if (sceneId === undefined) {
    gaps.push({ code: `no-${side}-scene` });
    return undefined;
  }
  const scene = requireStoryEntity(story, sceneId);
  const manuscript = sceneManuscript(story, scene);
  if (!manuscript?.text.trim()) {
    gaps.push({ code: `${side}-scene-manuscript-${manuscript ? 'empty' : 'missing'}`, sceneId });
    return undefined;
  }
  const characters = Array.from(manuscript.text);
  // Leaves room in a small budget for who is on stage and what the author prefers.
  const length =
    side === 'previous' ? Math.min(PREVIOUS_TAIL_LENGTH, Math.floor(budget / 24)) : Math.min(NEXT_HEAD_LENGTH, Math.floor(budget / 48));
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
    const location = story.entities.get(sceneId)?.raw.location;
    const links = [
      ...(typeof location === 'string' && location ? [{ to: location, kind: 'location' }] : []),
      ...story.links.filter(link => link.from === sceneId && link.kind !== 'manuscript'),
    ];
    for (const link of links) {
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
      },
    });
    const voice = story.externalVoiceSources.get(entityId);
    const { id: _id, type: _type, name: _name, aliases: _aliases, notes, ...fields } = voice?.profile ?? entity.raw;
    const settings = Object.fromEntries(
      Object.entries(fields).filter(([key]) => entity.type !== 'character' || !['voice', 'voicePatterns', 'voice_profiles'].includes(key)),
    );
    if (notes !== undefined || Object.keys(settings).length) {
      parts.push({
        kind: 'entity-notes',
        value: {
          entityId,
          path: file.path,
          revision: file.revision,
          ...(notes !== undefined ? { notes } : {}),
          ...(Object.keys(settings).length ? { settings } : {}),
        },
      });
    }
    if (entity.type === 'character') {
      if (!voice && file.path.endsWith('/profile.yaml') && story.files.has(file.path.replace(/profile\.yaml$/, 'voice.yaml'))) {
        gaps.push({ code: 'declared-voice-unreadable', entityId });
      }
      const sources = voice
        ? [
            { file, patterns: buildVoicePatterns(voice.profile) },
            { file: voice.file, patterns: buildVoicePatterns({ voice: entity.raw.voice }) },
          ]
        : [{ file, patterns: buildVoicePatterns(entity.raw) }];
      const declared = sources.filter(source => Object.keys(source.patterns).length);
      for (const source of declared) {
        parts.push({
          kind: 'declared-voice',
          value: { entityId, path: source.file.path, revision: source.file.revision, patterns: source.patterns },
        });
      }
      if (!declared.length) gaps.push({ code: 'declared-voice-unavailable', entityId });
    }
  }
  if (!related.size) gaps.push({ code: 'no-linked-entities' });
  return parts;
}

/** Ordinary absence can reduce the package; access refusal, cancellation and version drift must fail the request. */
async function writingRead(story: LoadedStorySnapshot, invoke: WritingRead, id: Parameters<WritingRead>[0], input: unknown) {
  const result = await invoke(id, input);
  if (snapshotKey(result.snapshot) !== snapshotKey(story.snapshot)) {
    throw Object.assign(new Error('Writing context read used a different snapshot'), { code: 'snapshot_mismatch' });
  }
  if (
    !result.ok &&
    !['action_not_found', 'document_navigation_unavailable', 'core_read_failed', 'invalid_vocabulary_record'].includes(
      result.error.code.toLowerCase(),
    )
  ) {
    throw Object.assign(new Error(result.error.message), { code: result.error.code, retryable: result.error.retryable });
  }
  return result;
}

interface SurroundingScene {
  sceneId: string;
  text: string;
  documentId?: string;
}

/** Work-wide preferences come after validated related sources and occurrences in surrounding text. */
function vocabulary(result: ActionResult, scenes: SurroundingScene[], gaps: WritingGap[]): WritingPart[] {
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
      const source = entry.source;
      const sourced = source && source.state !== 'unavailable' && scenes.some(scene => scene.documentId === source.documentId);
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
  budget: number,
  invoke: WritingRead,
): Promise<{ parts: WritingPart[]; gaps: WritingGap[] }> {
  const scene = requireStoryEntity(story, sceneId);
  const gaps: WritingGap[] = [];
  const order = orderedStoryScenes(story).map(entry => entry.scene.id);
  const index = order.indexOf(sceneId);
  const previousId = index > 0 ? order[index - 1] : undefined;
  const nextId = index >= 0 ? order[index + 1] : undefined;
  const target = sceneManuscript(story, scene);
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
  for (const part of [neighbor(story, previousId, 'previous', budget, gaps), neighbor(story, nextId, 'next', budget, gaps)]) {
    if (part) parts.push(part);
  }
  const surrounding: SurroundingScene[] = [];
  for (const id of [sceneId, previousId, nextId]) {
    if (id === undefined) continue;
    const scene = requireStoryEntity(story, id);
    const resolved = await writingRead(story, invoke, 'core.document.resolve', { path: scene.filePath });
    const documentId = resolved.ok ? (resolved.data as { documentId?: string | null }).documentId : undefined;
    if (!documentId) {
      gaps.push({ code: 'vocabulary-document-unresolved', sceneId: id, ...(!resolved.ok ? { reason: resolved.error.code } : {}) });
    }
    surrounding.push({ sceneId: id, text: sceneManuscript(story, scene)?.text ?? '', ...(documentId ? { documentId } : {}) });
  }
  // A continuation also carries who and what the preceding scene left on stage.
  const linkSources = purpose === 'continuation' && previousId !== undefined ? [sceneId, previousId] : [sceneId];
  parts.push(...relatedEntities(story, linkSources, gaps));
  const preferredDocumentIds = [...new Set(surrounding.flatMap(scene => (scene.documentId ? [scene.documentId] : [])))];
  const list = await writingRead(story, invoke, 'core.vocabulary.list', {
    offset: 0,
    limit: VOCABULARY_PAGE,
    ratedOnly: true,
    preferredDocumentIds,
  });
  parts.push(...vocabulary(list, surrounding, gaps));
  return { parts, gaps };
}
