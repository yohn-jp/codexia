import { type ActionResult, type SnapshotId, snapshotKey } from '@codexia/contracts';
import { readAllStoryEntities } from '@codexia/contracts/story-entities';
import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { SubjectAssociations, SubjectLink, SubjectTab } from './subject';

export interface StorySubject {
  readonly id: string;
  readonly type: string;
  readonly name?: string;
  /** Story資料の保存先。提案の対象を特定する。 */
  readonly filePath?: string;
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
        includeManuscripts: false,
      }),
    ),
  );
}

/** The explicit associations between Knowledge and Story; the Story module owns the rule. */
export function useStoryLinks(projectId: string, snapshot: SnapshotId | null): StoryRead<SubjectAssociations> {
  const usable = snapshot?.projectId === projectId ? snapshot : null;
  return useStoryRead(usable ? snapshotKey(usable) : '', async signal => {
    const data = dataOf<{ available: boolean; links: SubjectLink[]; omissions: Array<{ reason: string }> }>(
      await api.action(projectId, 'story.knowledge.links', {}, signal, usable ?? undefined),
    );
    // Only the node limit can hide an association; the other limits shorten what one node carries.
    const complete = data.available && !data.omissions.some(omission => omission.reason === 'node-inventory-limit');
    return { links: data.links, complete };
  });
}

export interface StoryReferences {
  readonly backlinks: StoryBacklink[];
  readonly appearances: StoryAppearance[];
}

/** Only what the shown face needs is read: relations need backlinks, appearances need both. */
export function useStoryReferences(
  projectId: string,
  snapshot: SnapshotId | null,
  entityId: string,
  tab: SubjectTab,
): StoryRead<StoryReferences> {
  const usable = snapshot?.projectId === projectId ? snapshot : null;
  const key = usable ? `${snapshotKey(usable)}:${entityId}` : '';
  const wantsAppearances = tab === 'appearances';
  const backlinks = useStoryRead(wantsAppearances || tab === 'relations' ? key : '', async signal =>
    dataOf<StoryBacklink[]>(
      await api.action(projectId, 'story.entities.backlinks', { id: entityId, includeManuscripts: false }, signal, usable ?? undefined),
    ),
  );
  const appearances = useStoryRead(wantsAppearances ? key : '', async signal =>
    dataOf<StoryAppearance[]>(await api.action(projectId, 'story.entities.appearances', { id: entityId }, signal, usable ?? undefined)),
  );
  if (backlinks.state === 'failed') return backlinks;
  if (wantsAppearances && appearances.state !== 'ready') return appearances;
  if (backlinks.state !== 'ready') return backlinks;
  return {
    state: 'ready',
    data: { backlinks: backlinks.data, appearances: appearances.state === 'ready' ? appearances.data : [] },
  };
}

/** The read-only scene evidence returned by the existing Story lifecycle action. */
export interface StoryThreadEvidence {
  readonly mentions: readonly { sceneId: string; matchedKeywords: readonly string[]; via: 'keyword' | 'embedding' }[];
  readonly plantedSceneId?: string;
  readonly resolvedSceneId?: string;
}

export function useStoryThreadEvidence(
  projectId: string,
  snapshot: SnapshotId | null,
  threadId: string,
  active: boolean,
): StoryRead<StoryThreadEvidence | null> {
  const usable = snapshot?.projectId === projectId ? snapshot : null;
  const key = active && usable ? `${snapshotKey(usable)}:${threadId}:lifecycle` : '';
  return useStoryRead(key, async signal => {
    const result = dataOf<{ snapshots: Array<StoryThreadEvidence & { threadId: string }> }>(
      await api.action(projectId, 'story.threads.lifecycle', { threadId }, signal, usable ?? undefined),
    );
    return result.snapshots.find(item => item.threadId === threadId) ?? null;
  });
}
