import type { SnapshotReader } from '@codexia/contracts';
import { declaredInput } from '@codexia/module-runtime/module-actions';
import { z } from 'zod/v4';
import type { LoadedStorySnapshot } from '../snapshot.js';
import { readStorySnapshot, requireStoryEntity } from '../snapshot.js';
import { nativeKnowledge } from './nativeKnowledge.js';
import { temporalScene } from './temporal.js';
import { sceneManuscript, type WritingPurpose, type WritingRead, writingContextParts } from './writingContext.js';

export type ContextScope = 'author' | 'character' | 'reader';
const budgetMessage = 'Invalid context budget';
export const contextPackageInput = declaredInput(
  z.object({
    sceneId: z
      .string({ error: 'sceneId must be a nonempty string' })
      .min(1, 'sceneId must be a nonempty string')
      .max(256, 'sceneId must be a nonempty string'),
    scope: z.enum(['author', 'character', 'reader'], { error: 'Invalid context scope' }),
    characterId: z.string({ error: 'characterId must be a string' }).optional().describe('Required when scope is character'),
    budget: z.coerce
      .number({ error: budgetMessage })
      .int(budgetMessage)
      .min(128, budgetMessage)
      .max(200_000, budgetMessage)
      .default(12_000),
    purpose: z
      .enum(['continuation', 'revision'], { error: 'Invalid context purpose' })
      .optional()
      .describe('Adds neighboring scene excerpts, linked entity notes, rated vocabulary and gaps (author scope only)'),
  }),
  'Context request',
);

/** Assemble Story context from exactly one selected PostgreSQL snapshot. */
export async function buildStoryContextPackage(
  reader: SnapshotReader,
  request: ReturnType<typeof contextPackageInput.parse>,
  invoke: WritingRead,
) {
  const story = await readStorySnapshot(reader);
  const native = await nativeKnowledge(reader, story, request.sceneId);
  const author = request.scope === 'author';
  const { purpose } = request;
  const writing =
    purpose && author ? await writingContextParts(story, request.sceneId, purpose, request.budget, invoke) : { parts: [], gaps: [] };
  if (purpose && author && !native.available) writing.gaps.push({ code: 'knowledge-projection-unavailable' });
  const assembled = sceneContextPackage(
    story,
    request.sceneId,
    request.scope,
    request.characterId,
    request.budget,
    native.parts,
    native.omissions,
    writing.parts,
    purpose,
  );
  return {
    ...assembled,
    ...(purpose ? { purpose, gaps: writing.gaps } : {}),
    ...(author ? { knowledgeAvailable: native.available, knowledgeTruncated: native.truncated } : {}),
  };
}

/** The identity needed to read an omitted part again; scene-wide lists are read again through their scene. */
function partReference(value: unknown, sceneId: string): Record<string, string> {
  const source = (value ?? {}) as Record<string, unknown>;
  const identity = Object.fromEntries(
    ['sceneId', 'entityId', 'entryId', 'knowledgeId', 'subject', 'predicate', 'path', 'revision'].flatMap(key =>
      typeof source[key] === 'string' ? [[key, source[key]]] : [],
    ),
  );
  return Object.keys(identity).length ? identity : { sceneId };
}

type ThreadContextMeaning = 'planted' | 'advanced' | 'payoff';

function sceneThreadContextLinks(story: LoadedStorySnapshot, sceneId: string) {
  const byRelation = new Map<
    string,
    {
      threadId: string;
      relation: string;
      meaning: ThreadContextMeaning;
      revision: string | null;
      priority: number;
    }
  >();
  const scene = story.entities.get(sceneId);
  if (scene?.type !== 'scene') return [];

  for (const link of story.links) {
    let threadId: string;
    let relation: string;
    let meaning: ThreadContextMeaning;
    let sourcePath: string;
    let priority: number;
    if (link.to === sceneId && (link.kind === 'planted' || link.kind === 'payoff')) {
      const thread = story.entities.get(link.from);
      if (thread?.type !== 'thread') continue;
      threadId = thread.id;
      relation = link.kind;
      meaning = link.kind;
      sourcePath = thread.filePath;
      priority = 0;
    } else if (link.from === sceneId && (link.kind === 'plants' || link.kind === 'advances' || link.kind === 'payoff')) {
      const thread = story.entities.get(link.to);
      if (thread?.type !== 'thread') continue;
      threadId = thread.id;
      relation = link.kind;
      meaning = link.kind === 'plants' ? 'planted' : link.kind === 'advances' ? 'advanced' : 'payoff';
      sourcePath = scene.filePath;
      priority = 1;
    } else {
      continue;
    }

    const key = JSON.stringify([sceneId, threadId, meaning]);
    const existing = byRelation.get(key);
    if (existing && existing.priority <= priority) continue;
    byRelation.set(key, {
      threadId,
      relation,
      meaning,
      revision: story.revisions.get(sourcePath) ?? null,
      priority,
    });
  }
  return [...byRelation.values()].map(({ priority: _priority, ...link }) => link);
}

function sceneContextPackage(
  story: LoadedStorySnapshot,
  sceneId: string,
  scope: ContextScope,
  characterId: string | undefined,
  budget: number,
  nativeParts: Array<{ kind: string; value: unknown }> = [],
  nativeOmissions: Array<{ reason: string }> = [],
  writingParts: Array<{ kind: string; value: unknown }> = [],
  purpose?: WritingPurpose,
) {
  if (!['author', 'character', 'reader'].includes(scope)) throw new TypeError('Invalid context scope');
  if (!Number.isSafeInteger(budget) || budget < 128 || budget > 200000) throw new TypeError('Invalid context budget');
  if (scope === 'character' && (!characterId || story.entities.get(characterId)?.type !== 'character'))
    throw new TypeError('Character scope requires a valid character');
  const temporal = temporalScene(story, sceneId);
  const scene = requireStoryEntity(story, sceneId);
  const parts: Array<{ kind: string; value: unknown }> = [];
  const perspectiveLinks = story.links.filter(link => link.from === sceneId && link.kind === 'pov').map(link => ({ characterId: link.to }));
  const threadLinks = sceneThreadContextLinks(story, sceneId);
  const authorizedFacts =
    scope === 'character' ? temporal.beliefs.filter(fact => fact.subject === characterId) : scope === 'reader' ? temporal.disclosed : [];
  const acquiredIds = new Set(
    authorizedFacts.filter(fact => fact.predicate === 'knowledge').flatMap(fact => (fact.value === null ? [] : [fact.value])),
  );
  // Restricted scopes expose only author-confirmed knowledge, not whole entity notes or scene text.
  if (scope === 'author') {
    // A writing request reads the target like its neighbors; without a purpose the stored file is returned as is.
    const stored = typeof scene.raw.manuscript === 'string' ? story.files.get(scene.raw.manuscript) : undefined;
    const manuscript = purpose
      ? sceneManuscript(story, scene)
      : stored && { path: stored.path, revision: stored.revision, text: stored.content };
    if (manuscript) parts.push({ kind: 'manuscript', value: manuscript });
    const isWritingIdentity = (part: { kind: string }) => part.kind === 'scene' || part.kind === 'entity';
    parts.push(...writingParts.filter(isWritingIdentity));
    if (!purpose) parts.push(...nativeParts);
    for (const cell of temporal.state) parts.push({ kind: 'objective', value: cell });
    for (const fact of temporal.beliefs) parts.push({ kind: 'character-belief', value: fact });
    for (const fact of temporal.disclosed) parts.push({ kind: 'reader-disclosure', value: fact });
    for (const fact of temporal.candidates) parts.push({ kind: 'candidate-fact', value: fact });
    for (const fact of temporal.unresolved) parts.push({ kind: 'unresolved-fact', value: fact });
    parts.push({ kind: 'perspectives', value: perspectiveLinks });
    parts.push({ kind: 'threads', value: threadLinks });
    if (purpose) {
      parts.push(
        ...nativeParts,
        ...writingParts.filter(part => part.kind === 'declared-voice'),
        ...writingParts.filter(part => !isWritingIdentity(part) && part.kind !== 'declared-voice'),
      );
    }
  } else {
    for (const fact of authorizedFacts)
      parts.push({
        kind: scope === 'character' ? 'character-belief' : 'reader-disclosure',
        value: {
          subject: fact.subject,
          predicate: fact.predicate,
          value: fact.value,
          sceneId: fact.sceneId,
          eventId: fact.eventId,
          evidence: fact.evidence,
        },
      });
    for (const part of nativeParts) {
      const value = part.value as { knowledgeId?: unknown; name?: unknown; type?: unknown; status?: unknown };
      if (typeof value?.knowledgeId === 'string' && value.status === 'confirmed' && acquiredIds.has(value.knowledgeId))
        parts.push({
          kind: 'acquired-knowledge',
          value: { knowledgeId: value.knowledgeId, acquiredAt: authorizedFacts.find(fact => fact.value === value.knowledgeId)?.sceneId },
        });
    }
  }
  const included: Array<{ index: number; part: (typeof parts)[number] }> = [];
  let used = 0;
  let omitted = 0;
  const omissions: Array<{ kind: string; reason: string; ref?: Record<string, string> }> = [];
  const truncations: Array<{ kind: string; reason: string; ref?: Record<string, string> }> = [];
  const prioritizedParts = parts
    .map((part, index) => ({ part, index }))
    .sort((a, b) => Number(a.part.kind === 'manuscript') - Number(b.part.kind === 'manuscript') || a.index - b.index);
  // A writing request keeps up to half the budget for the target text, which is otherwise placed last.
  const manuscriptPart = purpose ? parts.find(part => part.kind === 'manuscript') : undefined;
  const reserved = manuscriptPart ? Math.min(Buffer.byteLength(JSON.stringify(manuscriptPart), 'utf8'), Math.floor(budget / 2)) : 0;
  // A continuation needs where the text stops; everything else keeps where it starts.
  const fromEnd = purpose === 'continuation';
  for (const { part, index } of prioritizedParts) {
    const limit = part.kind === 'manuscript' ? budget : budget - reserved;
    // UTF-8 byte count is a conservative proxy, not a model tokenizer.
    let selected = part;
    let size = Buffer.byteLength(JSON.stringify(selected), 'utf8');
    if (used + size > budget && part.kind === 'manuscript') {
      const value = part.value as { text: string; path: string; revision: string };
      const chars = Array.from(value.text);
      const excerpt = (length: number) => ({
        ...value,
        text: (fromEnd ? chars.slice(chars.length - length) : chars.slice(0, length)).join(''),
        truncated: true,
        ...(fromEnd ? { truncatedFrom: 'start' } : {}),
      });
      let low = 0,
        high = chars.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const candidate = { kind: part.kind, value: excerpt(mid) };
        if (used + Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= budget) low = mid;
        else high = mid - 1;
      }
      if (low > 0) {
        selected = { kind: part.kind, value: excerpt(low) };
        size = Buffer.byteLength(JSON.stringify(selected), 'utf8');
        truncations.push({
          kind: 'manuscript',
          reason: 'utf8-byte-budget',
          ...(purpose && scope === 'author' ? { ref: partReference(value, sceneId) } : {}),
        });
      }
    }
    if (used + size > limit) {
      omitted++;
      omissions.push({
        kind: scope === 'author' ? part.kind : 'scoped-context',
        reason: 'budget',
        ...(purpose && scope === 'author' ? { ref: partReference(part.value, sceneId) } : {}),
      });
      continue;
    }
    const isExcerpt = part.kind === 'previous-scene-tail' || part.kind === 'next-scene-head';
    if (isExcerpt && (part.value as { truncated: boolean }).truncated)
      truncations.push({ kind: part.kind, reason: 'excerpt-limit', ref: partReference(part.value, sceneId) });
    included.push({ index, part: selected });
    used += size;
  }
  if (scope === 'author') omissions.push(...nativeOmissions.map(item => ({ kind: 'native-knowledge', reason: item.reason })));
  return {
    sceneId,
    scope,
    ...(scope === 'character' ? { characterId } : {}),
    parts: included.sort((a, b) => a.index - b.index).map(item => item.part),
    budget,
    used,
    omitted,
    omissions,
    truncations,
    budgetUnit: 'utf8-bytes',
    exclusions:
      scope === 'author'
        ? []
        : [
            'unconfirmed knowledge',
            'unscoped manuscript and author notes',
            'native Knowledge not explicitly acquired or disclosed',
            'author-only perspectives and threads',
            ...(purpose ? ['neighboring scene text, entity notes and vocabulary'] : []),
          ],
  };
}
