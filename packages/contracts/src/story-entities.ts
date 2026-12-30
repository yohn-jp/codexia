import { z } from 'zod/v4';
import { type ActionResult, snapshotKey } from './index.js';

/** Largest page story.entities.list returns. */
export const STORY_ENTITY_PAGE_LIMIT = 500;
const SNAPSHOT_ATTEMPTS = 3;

/** Input of story.entities.list, shared by the Story action and the named list_entities MCP tool. */
export const storyEntityListShape = {
  type: z.string().optional().describe('Only this entity type, for example character, scene or location'),
  tag: z.string().optional().describe('Only entities with this tag'),
  offset: z.int().min(0).default(0).describe('next_offset from the preceding page; restart at 0 if projectVersion changed'),
  limit: z.int().min(1).max(STORY_ENTITY_PAGE_LIMIT).default(100).describe('Maximum entities in this page'),
  detail: z.boolean().default(false).describe('Return full entities instead of id, type, name and revision'),
  includeManuscripts: z.boolean().default(true).describe('false omits manuscript entities and never reads manuscript text'),
};

export interface StoryEntityPage<T = unknown> {
  total: number;
  entities: T[];
  next_offset?: number;
}

export interface StoryEntityFilter {
  includeManuscripts?: boolean;
  type?: string;
  tag?: string;
  /** Full entities instead of id, type, name and revision. */
  detail?: boolean;
}

function readPage(value: unknown, offset: number): StoryEntityPage {
  const page = value as Partial<StoryEntityPage> | null;
  if (!page || !Array.isArray(page.entities) || typeof page.total !== 'number')
    throw new TypeError('story.entities.list returned an invalid page');
  if (page.next_offset !== undefined && !(page.next_offset > offset)) throw new TypeError('story.entities.list did not advance');
  return page as StoryEntityPage;
}

/**
 * Reads every page of story.entities.list from one project version, restarting from the first page when the version
 * changes. A partial list is never returned.
 */
export async function readAllStoryEntities(
  invoke: (input: StoryEntityFilter & { offset: number; limit: number }) => Promise<ActionResult>,
  filter: StoryEntityFilter = {},
): Promise<ActionResult<unknown[]>> {
  let changed: ActionResult | undefined;
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
    const entities: unknown[] = [];
    let offset = 0;
    let first: ActionResult | undefined;
    for (;;) {
      const result = await invoke({ ...filter, offset, limit: STORY_ENTITY_PAGE_LIMIT });
      if (!result.ok) return result;
      first ??= result;
      if (snapshotKey(result.snapshot) !== snapshotKey(first.snapshot)) {
        changed = result;
        break;
      }
      const page = readPage(result.data, offset);
      entities.push(...page.entities);
      if (page.next_offset === undefined) {
        if (entities.length !== page.total) throw new TypeError('story.entities.list returned an incomplete list');
        return { ok: true, snapshot: result.snapshot, data: entities };
      }
      offset = page.next_offset;
    }
  }
  return {
    ok: false,
    snapshot: (changed as ActionResult).snapshot,
    error: { code: 'snapshot_mismatch', message: 'The project kept changing while its Story entities were read', retryable: true },
  };
}

/** Author-facing wording of Story entity types, shared by the Story panels and the Core subject reference. */
export const STORY_TYPE_LABELS: Readonly<Record<string, string>> = {
  character: '人物',
  location: '場所',
  item: '持ち物・道具',
  faction: '勢力',
  event: '出来事',
  thread: '伏線',
  scene: '場面',
  chapter: '章',
  volume: '巻',
  arc: '物語の流れ',
  lore: '設定',
  dialogue_sketch: '会話スケッチ',
};

export const STORY_RELATION_LABELS: Readonly<Record<string, string>> = {
  plants: '仕込む',
  advances: '進める',
  payoff: '回収する',
  planted: '仕込んだ場面',
  related: '関連',
  affiliated: '所属',
};

export interface StoryEntityField {
  key: string;
  label: string;
  kind?: 'text' | 'textarea' | 'list' | 'number' | 'ref' | 'refs';
  refType?: string;
}

/** The fields each Story entity type has, in the order they are shown and edited. */
export const STORY_ENTITY_FIELDS: Readonly<Record<string, readonly StoryEntityField[]>> = {
  character: [
    { key: 'aliases', label: '別名', kind: 'list' },
    { key: 'status', label: '状態' },
    { key: 'folder', label: '分類フォルダー' },
  ],
  location: [
    { key: 'region', label: '地域' },
    { key: 'description', label: '説明', kind: 'textarea' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  item: [
    { key: 'category', label: '種類' },
    { key: 'owner', label: '持ち主', kind: 'ref', refType: 'character' },
    { key: 'status', label: '状態' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  faction: [
    { key: 'leader', label: '指導者', kind: 'ref', refType: 'character' },
    { key: 'members', label: '構成員', kind: 'refs', refType: 'character' },
    { key: 'status', label: '状態' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  event: [
    { key: 'date', label: '物語内の日付' },
    { key: 'location', label: '場所', kind: 'ref', refType: 'location' },
    { key: 'summary', label: '要約', kind: 'textarea' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  thread: [
    { key: 'status', label: '状態' },
    { key: 'resolution', label: '回収する場面', kind: 'ref', refType: 'scene' },
    { key: 'keywords', label: 'キーワード', kind: 'list' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  scene: [
    { key: 'title', label: '題名' },
    { key: 'goal', label: '場面の目的', kind: 'textarea' },
    { key: 'conflict', label: '葛藤', kind: 'textarea' },
    { key: 'date', label: '物語内の日付' },
    { key: 'pov', label: '視点人物', kind: 'ref', refType: 'character' },
    { key: 'location', label: '場所', kind: 'ref', refType: 'location' },
    { key: 'appears', label: '登場する項目', kind: 'refs' },
    { key: 'mentions', label: '言及される項目', kind: 'refs' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  chapter: [
    { key: 'title', label: '題名' },
    { key: 'summary', label: '要約', kind: 'textarea' },
    { key: 'order', label: '順序', kind: 'number' },
  ],
  volume: [
    { key: 'title', label: '題名' },
    { key: 'summary', label: '要約', kind: 'textarea' },
    { key: 'order', label: '順序', kind: 'number' },
  ],
  arc: [
    { key: 'status', label: '状態' },
    { key: 'resolution', label: '結末' },
    { key: 'threads', label: '関わる伏線', kind: 'refs', refType: 'thread' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  lore: [
    { key: 'aliases', label: '別名', kind: 'list' },
    { key: 'summary', label: '要約', kind: 'textarea' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  dialogue_sketch: [
    { key: 'title', label: '題名' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
};
