import YAML from 'yaml';
import { HIERARCHY_KINDS, isModulePreservationArchivePath } from './index.js';

export type StoryEntityType =
  | 'character'
  | 'location'
  | 'item'
  | 'faction'
  | 'event'
  | 'thread'
  | 'scene'
  | 'chapter'
  | 'volume'
  | 'arc'
  | 'lore'
  | 'manuscript'
  | 'dialogue_sketch';

const ENTITY_DIRS: ReadonlyArray<[string, StoryEntityType]> = [
  ['bible/characters', 'character'],
  ['bible/locations', 'location'],
  ['bible/items', 'item'],
  ['bible/factions', 'faction'],
  ['bible/timeline/events', 'event'],
  ['bible/lore', 'lore'],
  ['plot/threads', 'thread'],
  ['plot/arcs', 'arc'],
  ['bible/dialogue_sketches', 'dialogue_sketch'],
];

const ENTITY_TYPES = new Set<StoryEntityType>([...ENTITY_DIRS.map(([, type]) => type), ...HIERARCHY_KINDS, 'manuscript']);

export function inferStoryEntityType(filePath: string, raw: Record<string, unknown>): StoryEntityType | null {
  if (typeof raw.type === 'string' && ENTITY_TYPES.has(raw.type as StoryEntityType)) {
    return raw.type as StoryEntityType;
  }
  for (const [prefix, type] of ENTITY_DIRS) {
    if (filePath.startsWith(`${prefix}/`)) return type;
  }
  if (/^plot\/volumes\/[^/]+\/volume\.ya?ml$/i.test(filePath)) return 'volume';
  if (/^plot\/volumes\/[^/]+\/chapters\/[^/]+\/chapter\.ya?ml$/i.test(filePath)) return 'chapter';
  if (/^plot\/volumes\/[^/]+\/chapters\/[^/]+\/scenes\/[^/]+\.ya?ml$/i.test(filePath)) return 'scene';
  return null;
}

export const STORY_SOURCE_PREFIXES = ['bible', 'plot', 'meta'] as const;

export function isStoryMetadataPath(path: string): boolean {
  return (
    STORY_SOURCE_PREFIXES.some(prefix => path.startsWith(prefix + '/')) &&
    (path.endsWith('.yaml') || path.endsWith('.yml')) &&
    !isModulePreservationArchivePath(path)
  );
}

export function isStoryEntityMetadata(path: string, raw: unknown): raw is Record<string, unknown> {
  if (!isStoryMetadataPath(path) || !isRecord(raw)) return false;
  const byPath = inferStoryEntityType(path, {});
  return (
    (byPath !== null && HIERARCHY_KINDS.some(kind => kind === byPath)) ||
    (typeof raw.id === 'string' && inferStoryEntityType(path, raw) !== null)
  );
}

export function parseStoryEntityMetadata(path: string, text: string): Record<string, unknown> | null {
  if (!isStoryMetadataPath(path)) return null;
  const raw: unknown = YAML.parse(text);
  return isStoryEntityMetadata(path, raw) ? raw : null;
}

export type NotesBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'definitions' | 'steps'; items: Array<{ term: string; description: string }> };
export interface NotesSection {
  heading: string;
  body: NotesBlock[];
  children: NotesSection[];
}
export interface StructuredNotes {
  lead: NotesBlock[];
  sections: NotesSection[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isBlock(value: unknown): value is NotesBlock {
  if (!isRecord(value)) return false;
  if (value.type === 'paragraph') return typeof value.text === 'string';
  return (
    (value.type === 'definitions' || value.type === 'steps') &&
    Array.isArray(value.items) &&
    value.items.every(item => isRecord(item) && typeof item.term === 'string' && typeof item.description === 'string')
  );
}
function isSection(value: unknown): value is NotesSection {
  return (
    isRecord(value) &&
    typeof value.heading === 'string' &&
    Array.isArray(value.body) &&
    value.body.every(isBlock) &&
    Array.isArray(value.children) &&
    value.children.every(isSection)
  );
}
export function isStructuredNotes(value: unknown): value is StructuredNotes {
  return (
    isRecord(value) &&
    Array.isArray(value.lead) &&
    value.lead.every(isBlock) &&
    Array.isArray(value.sections) &&
    value.sections.every(isSection)
  );
}

/** Reject unsupported supplied notes; absent notes are not required. */
export function assertStoryNotes(notes: unknown): asserts notes is StructuredNotes | undefined {
  if (notes !== undefined && !isStructuredNotes(notes)) {
    throw new TypeError('Story notes must use typed blocks in lead and sections');
  }
}

export function collectNotesPlainTexts(notes: StructuredNotes): string[] {
  const result: string[] = [];
  const collectBlocks = (blocks: NotesBlock[]) => {
    for (const block of blocks) {
      if (block.type === 'paragraph') result.push(block.text);
      else for (const item of block.items) result.push(item.term, item.description);
    }
  };
  const collectSections = (sections: NotesSection[]) => {
    for (const section of sections) {
      collectBlocks(section.body);
      collectSections(section.children);
    }
  };
  collectBlocks(notes.lead);
  collectSections(notes.sections);
  return result;
}
