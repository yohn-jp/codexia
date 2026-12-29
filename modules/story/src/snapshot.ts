import {
  assertProjectPath,
  isModulePreservationArchivePath,
  type NativeStoryDocument,
  SNAPSHOT_READ_MANY_LIMIT,
  type SnapshotReader,
} from '@codexia/contracts';
import { manuscriptIdForPath, NATIVE_DOCUMENT_PATH, splitManuscriptMarkdown } from '@codexia/contracts/manuscript';
import { inferStoryEntityType, STORY_SOURCE_PREFIXES } from '@codexia/contracts/story-notes';
import YAML from 'yaml';
import type { StoryEntity, StoryGraphInput, StoryLink } from './domain/index.js';

export const STORY_LINK_FIELDS = [
  'appears',
  'mentions',
  'plants',
  'advances',
  'related',
  'pov',
  'affiliated',
  'target',
  'first_appears',
  'planted',
  'payoff',
] as const;

export interface StoryFile {
  path: string;
  content: string;
  revision: string;
  revisionId?: string;
  documentKind?: string;
  documentOrder?: number;
}

export interface LoadedStorySnapshot extends StoryGraphInput {
  files: ReadonlyMap<string, StoryFile>;
  revisions: ReadonlyMap<string, string>;
  externalVoiceSources: ReadonlyMap<string, { file: StoryFile; profile: StoryEntity['raw'] }>;
  duplicateIds: ReadonlyMap<string, readonly string[]>;
}

/** Resolve an entity that the caller has already established exists in this snapshot. */
export function requireStoryEntity(story: LoadedStorySnapshot, id: string): StoryEntity {
  const found = story.entities.get(id);
  if (!found) throw new TypeError(`Story entity was not found: ${id}`);
  return found;
}

/** Resolve the manuscript entity referenced by a scene's `manuscript` path. */
export function findSceneManuscript(entities: Iterable<StoryEntity>, scene: Pick<StoryEntity, 'raw'>): StoryEntity | undefined {
  if (typeof scene.raw.manuscript !== 'string') return undefined;
  const manuscriptPath = scene.raw.manuscript;
  for (const entity of entities) {
    if (entity.type === 'manuscript' && entity.filePath === manuscriptPath) return entity;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function appendLink(links: StoryLink[], from: string, to: unknown, kind: string, note?: unknown): void {
  if (typeof to !== 'string' || !to) return;
  links.push({ from, to, kind, ...(typeof note === 'string' ? { note } : {}) });
}

function extractLinks(entityId: string, raw: Record<string, unknown>, links: StoryLink[]): void {
  for (const field of STORY_LINK_FIELDS) {
    const value = raw[field];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') appendLink(links, entityId, item, field);
        else {
          const ref = asRecord(item);
          if (ref) appendLink(links, entityId, ref.target ?? ref.scene ?? ref.id, field, ref.note);
        }
      }
    } else if (typeof value === 'string') {
      appendLink(links, entityId, value, field);
    }
  }

  if (Array.isArray(raw.relations)) {
    for (const value of raw.relations) {
      const relation = asRecord(value);
      if (relation && typeof relation.target === 'string') {
        appendLink(links, entityId, relation.target, typeof relation.kind === 'string' ? relation.kind : 'related', relation.note);
      }
    }
  }

  const nestedEntities = asRecord(raw.entities);
  if (nestedEntities) {
    for (const field of STORY_LINK_FIELDS) {
      const targets = nestedEntities[field];
      if (Array.isArray(targets)) {
        for (const target of targets) appendLink(links, entityId, target, field);
      }
    }
  }

  const threads = asRecord(raw.threads);
  if (threads) {
    for (const field of ['plants', 'advances'] as const) {
      const targets = threads[field];
      if (Array.isArray(targets)) {
        for (const target of targets) appendLink(links, entityId, target, field);
      }
    }
  }
}

/** Project the typed entity fields from author metadata, for saved and newly proposed values alike. */
export function entityFromMetadata(
  filePath: string,
  raw: Record<string, unknown>,
  id: unknown,
  type: StoryEntity['type'] | null,
): StoryEntity | null {
  if (typeof id !== 'string' || !type) return null;
  return {
    id,
    type,
    name: typeof raw.name === 'string' ? raw.name : undefined,
    aliases: Array.isArray(raw.aliases) ? raw.aliases.filter((alias): alias is string => typeof alias === 'string') : undefined,
    status: typeof raw.status === 'string' ? raw.status : undefined,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === 'string') : undefined,
    keywords: Array.isArray(raw.keywords) ? raw.keywords.filter((keyword): keyword is string => typeof keyword === 'string') : undefined,
    resolution: typeof raw.resolution === 'string' ? raw.resolution : undefined,
    filePath,
    raw,
  };
}

function parseStoryEntity(file: StoryFile): StoryEntity | null {
  const id = manuscriptIdForPath(file.path);
  if (id !== null) {
    const { metadata, body } = splitManuscriptMarkdown(file.content);
    return {
      id,
      type: 'manuscript',
      name: typeof metadata.title === 'string' ? metadata.title : undefined,
      status: typeof metadata.status === 'string' ? metadata.status : undefined,
      tags: Array.isArray(metadata.tags) ? metadata.tags.filter((tag): tag is string => typeof tag === 'string') : undefined,
      filePath: file.path,
      raw: metadata,
      body,
    };
  }
  // A native note has an author manuscript but its projected metadata is not a Story entity.
  if (file.documentKind === 'note') return null;
  if (!file.path.endsWith('.yaml') && !file.path.endsWith('.yml')) return null;
  const raw = asRecord(YAML.parse(file.content));
  return raw ? entityFromMetadata(file.path, raw, raw.id, inferStoryEntityType(file.path, raw)) : null;
}

interface StorySnapshotOptions {
  includeManuscripts?: boolean;
  includeNativeDocuments?: boolean;
  manuscriptSceneId?: string;
}

async function readFiles(
  reader: SnapshotReader,
  options: StorySnapshotOptions,
  nativeByPath: ReadonlyMap<string, NativeStoryDocument>,
): Promise<Map<string, StoryFile>> {
  const prefixes: string[] = [...STORY_SOURCE_PREFIXES];
  if (options.includeManuscripts !== false) {
    prefixes.push('manuscript');
    if (options.includeNativeDocuments !== false) prefixes.push('documents');
  }
  const listed = await Promise.all(prefixes.map(prefix => reader.list(prefix)));
  const pathSet = new Set(
    listed
      .flat()
      .filter(filePath =>
        filePath.startsWith('documents/')
          ? NATIVE_DOCUMENT_PATH.test(filePath)
          : filePath.endsWith('.yaml') || filePath.endsWith('.yml') || manuscriptIdForPath(filePath) !== null,
      ),
  );
  for (const path of nativeByPath.keys()) pathSet.add(path);
  const paths = [...pathSet].filter(path => !isModulePreservationArchivePath(path)).sort();
  for (const filePath of paths) assertProjectPath(filePath);

  const files = new Map<string, StoryFile>();
  const batchSize = reader.readMany ? SNAPSHOT_READ_MANY_LIMIT : 12;
  for (let offset = 0; offset < paths.length; offset += batchSize) {
    const batch = paths.slice(offset, offset + batchSize);
    const filePaths = batch.filter(filePath => !nativeByPath.has(filePath));
    const values =
      filePaths.length === 0
        ? []
        : reader.readMany
          ? await reader.readMany(filePaths)
          : await Promise.all(filePaths.map(filePath => reader.read(filePath)));
    if (values.length !== filePaths.length) throw new TypeError('Snapshot file batch has the wrong length');
    let valueIndex = 0;
    for (const filePath of batch) {
      const document = nativeByPath.get(filePath);
      // Existing proposals still use the exact projected bytes and revision.
      const value = document
        ? {
            content: document.metadataContent,
            revision: document.metadataRevision,
            documentKind: document.kind,
            documentOrder: document.documentOrder,
          }
        : values[valueIndex++];
      if (value)
        files.set(filePath, {
          path: filePath,
          content: value.content,
          revision: value.revision,
          ...('revisionId' in value ? { revisionId: value.revisionId } : {}),
          ...(value.documentKind ? { documentKind: value.documentKind } : {}),
          ...(value.documentOrder === undefined ? {} : { documentOrder: value.documentOrder }),
        });
    }
  }
  return files;
}

function parseNativeStoryEntity(document: NativeStoryDocument): StoryEntity | null {
  const kind = document.kind;
  if (kind !== 'volume' && kind !== 'chapter' && kind !== 'scene') return null;
  return entityFromMetadata(document.metadataPath, document.metadata, document.id, kind);
}

/** The same snapshot with one saved entity replaced by unsaved author metadata. Nothing is written. */
export function withStoryEntity(story: LoadedStorySnapshot, entity: StoryEntity): LoadedStorySnapshot {
  const entities = new Map(story.entities).set(entity.id, entity);
  // The manuscript link comes from a path lookup over all entities, so it is kept rather than derived again.
  const links = story.links.filter(link => link.from !== entity.id || link.kind === 'manuscript');
  extractLinks(entity.id, entity.raw, links);
  return { ...story, entities, links };
}

/** Read one pinned Core snapshot, using its typed hierarchy and projected author data. */
export async function readStorySnapshot(reader: SnapshotReader, options: StorySnapshotOptions = {}): Promise<LoadedStorySnapshot> {
  const nativeByPath = new Map((reader.nativeStoryDocuments ?? []).map(document => [document.metadataPath, document]));
  const files = await readFiles(reader, options, nativeByPath);
  const entities = new Map<string, StoryEntity>();
  const filePathsById = new Map<string, string[]>();
  const links: StoryLink[] = [];
  const documentOrderByEntityId = new Map<string, number>();

  const registerEntity = (file: StoryFile) => {
    const native = nativeByPath.get(file.path);
    const entity = native ? parseNativeStoryEntity(native) : parseStoryEntity(file);
    if (!entity) return;
    entities.set(entity.id, entity);
    const order = native?.documentOrder ?? file.documentOrder;
    if (order !== undefined) documentOrderByEntityId.set(entity.id, order);
    const paths = filePathsById.get(entity.id) ?? [];
    paths.push(entity.filePath);
    filePathsById.set(entity.id, paths);
    extractLinks(entity.id, entity.raw, links);
  };
  for (const file of files.values()) {
    if (
      file.path.startsWith('bible/characters/') &&
      file.path.endsWith('/voice.yaml') &&
      files.has(file.path.replace(/voice\.yaml$/, 'profile.yaml'))
    )
      continue;
    registerEntity(file);
  }

  if (options.manuscriptSceneId !== undefined) {
    const scene = entities.get(options.manuscriptSceneId);
    const path = scene?.type === 'scene' ? scene.raw.manuscript : undefined;
    if (typeof path === 'string' && manuscriptIdForPath(path) !== null && !files.has(path)) {
      assertProjectPath(path);
      const saved = await reader.read(path);
      if (saved) {
        const file = { ...saved, path };
        files.set(path, file);
        registerEntity(file);
      }
    }
  }

  const externalVoiceSources = new Map<string, { file: StoryFile; profile: StoryEntity['raw'] }>();
  for (const entity of entities.values()) {
    if (entity.type === 'character' && entity.filePath.endsWith('/profile.yaml')) {
      const voicePath = entity.filePath.replace(/profile\.yaml$/, 'voice.yaml');
      const voiceFile = files.get(voicePath);
      if (voiceFile) {
        try {
          const voice = asRecord(YAML.parse(voiceFile.content));
          if (voice) {
            externalVoiceSources.set(entity.id, { file: voiceFile, profile: entity.raw });
            entity.raw = { ...entity.raw, voice };
          }
        } catch {
          // The source loader keeps the profile usable when an optional voice.yaml is malformed.
        }
      }
    }
    if (entity.type !== 'scene' || typeof entity.raw.manuscript !== 'string') continue;
    const manuscript = findSceneManuscript(entities.values(), entity);
    if (manuscript) appendLink(links, entity.id, manuscript.id, 'manuscript');
  }

  return {
    snapshot: reader.snapshot,
    entities,
    links,
    documentOrderByEntityId,
    files,
    revisions: new Map([...files].map(([filePath, file]) => [filePath, file.revision])),
    externalVoiceSources,
    duplicateIds: new Map([...filePathsById].filter(([, paths]) => paths.length > 1)),
  };
}
