import type {
  EffectClass,
  ModuleActionContext,
  ModuleChangeOperation,
  NativeChangeSetReference,
  ProposalEvidence,
} from '@codexia/contracts';
import { manuscriptIdForPath } from '@codexia/contracts/manuscript';
import YAML from 'yaml';
import { isRecord } from './operations.js';

/** One Story source file as the action wants it to be after the change; `null` removes it. */
export interface ProposedWrite {
  path: string;
  content: string | null;
  /** The delegation this write needs; a change of existing metadata unless stated. */
  effect?: EffectClass;
}

/** The action context Story handlers see: they state the files they change and Story registers the typed writes. */
export type StoryContext = Omit<ModuleActionContext, 'propose' | 'findProposal' | 'proposeChangeSet'> & {
  propose(writes: readonly ProposedWrite[], evidence?: ProposalEvidence[], proposalId?: string): Promise<NativeChangeSetReference>;
  /** Report an already registered ChangeSet as this call's result. */
  reuse(reference: NativeChangeSetReference): void;
};

const STORY_STATE_PREFIX = 'meta/scriptorium/modules/story/';
const HIERARCHY_PATH = /^plot\/volumes\/([^/]+)\/(?:volume\.yaml|chapters\/([^/]+)\/(?:chapter\.yaml|scenes\/([^/]+)\.yaml))$/u;
const HIERARCHY_DEPTH = { volume: 0, chapter: 1, scene: 2 };

/** Turn the Story files one action changes into the typed operations of one ChangeSet. */
export async function storyChangeOperations(
  reader: ModuleActionContext['reader'],
  writes: readonly ProposedWrite[],
): Promise<ModuleChangeOperation[]> {
  // Later writes of the same file replace earlier ones, so each record is written once.
  const files = new Map(writes.map(write => [write.path, write.content]));
  const effects = new Map(writes.flatMap(write => (write.effect ? [[write.path, write.effect] as const] : [])));
  const effectOf = (path: string): EffectClass => effects.get(path) ?? 'metadata';
  const hierarchyPaths = new Set(reader.nativeStoryDocuments?.map(document => document.metadataPath));
  const created: Extract<ModuleChangeOperation, { type: 'document.create' }>[] = [];
  const createdManuscripts = new Set<string>();
  const operations: ModuleChangeOperation[] = [];
  for (const [path, content] of files) {
    const match = HIERARCHY_PATH.exec(path);
    if (!match && !hierarchyPaths.has(path)) continue;
    if (content === null) throw new TypeError(`Story does not remove hierarchy documents: ${path}`);
    const metadata: unknown = YAML.parse(content);
    if (!isRecord(metadata)) throw new TypeError(`Story hierarchy metadata is invalid: ${path}`);
    const current = await reader.read(path);
    if (current) {
      // Moving a document among its siblings is a structural change, not an attribute edit.
      const moved = (YAML.parse(current.content) as Record<string, unknown>).order !== metadata.order;
      operations.push({ type: 'story.metadata.save', effect: moved ? 'structure' : effectOf(path), path, content });
      continue;
    }
    if (!match) throw new TypeError(`Story hierarchy path is not canonical: ${path}`);
    const [, volume, chapter, scene] = match as unknown as [string, string, string?, string?];
    const manuscript = typeof metadata.manuscript === 'string' ? metadata.manuscript : undefined;
    const markdown = manuscript === undefined ? undefined : files.get(manuscript);
    if (manuscript !== undefined && markdown !== undefined) createdManuscripts.add(manuscript);
    const logicalId = scene ?? chapter ?? volume;
    created.push({
      type: 'document.create',
      effect: 'structure',
      kind: scene ? 'scene' : chapter ? 'chapter' : 'volume',
      logicalId,
      title: typeof metadata.title === 'string' && metadata.title.trim() ? metadata.title : logicalId,
      ...(chapter ? { volumeId: volume } : {}),
      ...(scene ? { chapterId: chapter } : {}),
      ...(typeof markdown === 'string' ? { markdown } : {}),
      attributes: metadata,
    });
  }
  // A parent created by the same change must precede its children.
  created.sort((a, b) => HIERARCHY_DEPTH[a.kind] - HIERARCHY_DEPTH[b.kind]);
  for (const [path, content] of files) {
    if (hierarchyPaths.has(path) || HIERARCHY_PATH.test(path) || createdManuscripts.has(path)) continue;
    if (path.startsWith(STORY_STATE_PREFIX)) operations.push({ type: 'module.artifact.save', effect: effectOf(path), path, content });
    else if (manuscriptIdForPath(path) !== null) {
      if (content === null) throw new TypeError(`Story does not remove manuscripts: ${path}`);
      operations.push({ type: 'manuscript.save', effect: 'manuscript', path, content });
    } else operations.push({ type: 'story.artifact.save', effect: effectOf(path), path, content });
  }
  return [...created, ...operations];
}
