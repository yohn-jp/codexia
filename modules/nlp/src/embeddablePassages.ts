import { collectNotesPlainTexts, isStructuredNotes } from '@codexia/contracts/story-notes';
import type { CanonicalSnapshotEntity } from './canonicalSnapshot.js';
import { splitIntoSentences } from './sentenceSplit.js';

/** Sentence-level embedding unit. nlp owns its extraction; semantic indexes it and diagnostics supplies it. */
export interface EmbeddablePassage {
  entityId: string;
  /** Source `NearestHit.sceneId`; retained as an alias for downstream source APIs. */
  sceneId: string;
  sentenceIndex: number;
  text: string;
  type?: string;
  name?: string;
  filePath?: string;
}

const EMBEDDABLE_TYPES = new Set(['scene', 'manuscript', 'character', 'location', 'item', 'faction', 'event', 'thread', 'lore']);

/** Preserve source `extractEmbeddableText` field order and source sentence indexes. */
export function extractEmbeddableText(entity: Pick<CanonicalSnapshotEntity, 'body' | 'raw'>): string {
  const parts: string[] = [];
  if (entity.body?.trim()) parts.push(entity.body.trim());
  const description = entity.raw.description;
  if (typeof description === 'string' && description.trim()) parts.push(description.trim());
  const notes = entity.raw.notes;
  if (isStructuredNotes(notes)) {
    for (const text of collectNotesPlainTexts(notes)) if (text.trim()) parts.push(text.trim());
  }
  return parts.join('\n');
}

export function buildEmbeddablePassages(
  entities: readonly Pick<CanonicalSnapshotEntity, 'id' | 'type' | 'name' | 'filePath' | 'body' | 'raw'>[],
): EmbeddablePassage[] {
  const passages: EmbeddablePassage[] = [];
  for (const entity of entities) {
    if (!EMBEDDABLE_TYPES.has(entity.type)) continue;
    const content = extractEmbeddableText(entity);
    if (!content) continue;
    const sentences = splitIntoSentences(content)
      .map(sentence => sentence.trim())
      .filter(sentence => sentence.length > 0);
    for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex++) {
      passages.push({
        entityId: entity.id,
        sceneId: entity.id,
        sentenceIndex,
        text: sentences[sentenceIndex]!,
        type: entity.type,
        ...(entity.name ? { name: entity.name } : {}),
        filePath: entity.filePath,
      });
    }
  }
  return passages;
}
