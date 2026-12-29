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
};

export interface StoryEntityPage<T = unknown> {
  total: number;
  entities: T[];
  next_offset?: number;
}

export interface StoryEntityFilter {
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
