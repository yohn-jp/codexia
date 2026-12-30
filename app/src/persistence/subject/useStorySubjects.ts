import { type ActionResult, type SnapshotId, snapshotKey } from '@codexia/contracts';
import { readAllStoryEntities } from '@codexia/contracts/story-entities';
import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { SubjectLink } from './subject';

export interface StorySubject {
  readonly id: string;
  readonly type: string;
  readonly name?: string;
  readonly aliases?: readonly string[];
  readonly status?: string;
  readonly tags?: readonly string[];
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface StoryAppearance {
  readonly scene: StorySubject;
  readonly volumeId?: string;
  readonly chapterId?: string;
  readonly kinds: readonly string[];
}

export interface StoryBacklink {
  readonly entity: StorySubject;
  readonly link: { readonly kind: string };
}

/** A read is not yet answered, answered, or failed; an answer is never replaced by an empty one on failure. */
export type StoryRead<T> =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly data: T }
  | { readonly state: 'failed'; readonly message: string };

const loading = { state: 'loading' } as const;

function dataOf<T>(result: ActionResult): T {
  if (!result.ok) throw new Error(result.error?.message ?? '作品の設定を読み込めませんでした。');
  return result.data as T;
}

function useStoryRead<T>(key: string, read: (signal: AbortSignal) => Promise<T>): StoryRead<T> {
  const [answer, setAnswer] = useState<{ key: string; read: StoryRead<T> }>({ key: '', read: loading });
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    void read(controller.signal).then(
      data => {
        if (!controller.signal.aborted) setAnswer({ key, read: { state: 'ready', data } });
      },
      (cause: unknown) => {
        if (!controller.signal.aborted)
          setAnswer({
            key,
            read: { state: 'failed', message: cause instanceof Error ? cause.message : '作品の設定を読み込めませんでした。' },
          });
      },
    );
    return () => controller.abort();
    // The key names everything the read depends on.
  }, [key]);
  return key && answer.key === key ? answer.read : loading;
}

/** The Story entities of one saved version of the work. */
export function useStoryList(projectId: string, snapshot: SnapshotId | null): StoryRead<StorySubject[]> {
  const usable = snapshot?.projectId === projectId ? snapshot : null;
  return useStoryRead(usable ? snapshotKey(usable) : '', async signal =>
    dataOf<StorySubject[]>(
      await readAllStoryEntities(input => api.action(projectId, 'story.entities.list', input, signal, usable ?? undefined), {
        detail: true,
      }),
    ),
  );
}

/** The explicit associations between Knowledge and Story; the Story module owns the rule. */
export function useStoryLinks(projectId: string, snapshot: SnapshotId | null): StoryRead<SubjectLink[]> {
  const usable = snapshot?.projectId === projectId ? snapshot : null;
  return useStoryRead(
    usable ? snapshotKey(usable) : '',
    async signal =>
      dataOf<{ links: SubjectLink[] }>(await api.action(projectId, 'story.knowledge.links', {}, signal, usable ?? undefined)).links,
  );
}

export interface StoryReferences {
  readonly backlinks: StoryBacklink[];
  readonly appearances: StoryAppearance[];
}

export function useStoryReferences(projectId: string, snapshot: SnapshotId | null, entityId: string): StoryRead<StoryReferences> {
  const usable = snapshot?.projectId === projectId ? snapshot : null;
  return useStoryRead(usable ? `${snapshotKey(usable)}:${entityId}` : '', async signal => {
    const action = (actionId: string) => api.action(projectId, actionId, { id: entityId }, signal, usable ?? undefined);
    const [backlinks, appearances] = await Promise.all([action('story.entities.backlinks'), action('story.entities.appearances')]);
    return { backlinks: dataOf<StoryBacklink[]>(backlinks), appearances: dataOf<StoryAppearance[]>(appearances) };
  });
}
