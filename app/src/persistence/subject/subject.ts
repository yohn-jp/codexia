import type { SubjectReference } from '@codexia/contracts';

/** The faces of one subject's detail. */
export const SUBJECT_TABS = [
  { id: 'overview', label: '概要' },
  { id: 'relations', label: '関係' },
  { id: 'appearances', label: '登場・参照' },
  { id: 'facts', label: '作中事実' },
] as const;

export type SubjectTab = (typeof SUBJECT_TABS)[number]['id'];

/** Knowledge and Story name the same sort of subject with different types; the list filters them as one category. */
const CATEGORIES: Readonly<Record<string, string>> = {
  person: 'person',
  character: 'person',
  place: 'place',
  location: 'place',
  organization: 'organization',
  faction: 'organization',
  item: 'item',
  object: 'item',
  setting: 'setting',
  lore: 'setting',
};

export function subjectCategory(type: string): string {
  return Object.hasOwn(CATEGORIES, type) ? (CATEGORIES[type] as string) : type;
}

export interface SubjectVisit {
  readonly subject: SubjectReference;
  readonly tab: SubjectTab;
}

/** Keeps a long reference walk bounded; the oldest step is the one forgotten. */
const HISTORY_LIMIT = 50;

export function sameSubject(left: SubjectReference | null, right: SubjectReference | null): boolean {
  return left?.kind === right?.kind && left?.id === right?.id;
}

/** The history after the author leaves `from` for `to`. Opening the subject already shown adds no step. */
export function visitSubject(history: readonly SubjectVisit[], from: SubjectVisit | null, to: SubjectReference): readonly SubjectVisit[] {
  if (!from || sameSubject(from.subject, to)) return history;
  return [...history, from].slice(-HISTORY_LIMIT);
}

/** One explicit association between Knowledge and Story, as `story.knowledge.links` reports it. */
export interface SubjectLink {
  readonly knowledgeId: string;
  readonly name: string;
  readonly storyEntityIds: readonly string[];
}

/** The Knowledge node a Story entity is the same subject as: only a single explicit association, never a name. */
export function linkedKnowledge(links: readonly SubjectLink[], entityId: string): SubjectLink[] {
  return links.filter(link => link.storyEntityIds.includes(entityId));
}

export function soleKnowledgeSubject(links: readonly SubjectLink[], entityId: string): string | null {
  const matches = linkedKnowledge(links, entityId);
  const [first] = matches;
  return matches.length === 1 && first && first.storyEntityIds.length === 1 ? first.knowledgeId : null;
}
