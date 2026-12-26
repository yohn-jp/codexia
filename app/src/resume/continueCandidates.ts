import type { RecentActivityDeviceType, RecentActivityItem } from '@codexia/contracts';
import type { Tree } from '../api';

export interface WritingResumePosition {
  sceneId: string;
  cursorSentenceIndex: number | null;
  scrollTop: number;
  /** The manuscript the position was read from. */
  textHash: string;
  baseRevisionId?: string;
}

export interface ContinueCandidate {
  sceneId: string;
  sentenceOffset: number | null;
  pageIndex: number | null;
  source: 'local' | 'server';
  deviceType?: RecentActivityDeviceType;
  updatedAt?: string;
  scrollTop?: number;
  textHash?: string;
  baseRevisionId?: string | null;
}

export type ContinueSceneSource = Tree | { documents: ReadonlyArray<{ id: string }> };

export interface RecentActivityProjectIdentity {
  authorScope: string;
  projectScopeKey: string;
  projectId: string;
}

export interface RecentActivityIdentity extends RecentActivityProjectIdentity {
  documentId: string;
  viewTarget: 'writing' | 'reading';
}

export interface ContinueCandidateScope {
  identity: RecentActivityIdentity;
  snapshotIdentityKey: string;
}

export function recentActivityIdentityKey(identity: RecentActivityProjectIdentity | RecentActivityIdentity): string {
  const workIdentity = [identity.authorScope, identity.projectScopeKey, identity.projectId];
  return 'documentId' in identity && 'viewTarget' in identity
    ? JSON.stringify([...workIdentity, identity.documentId, identity.viewTarget])
    : JSON.stringify(workIdentity);
}

function sceneExistsInTree(tree: Tree, sceneId: string): boolean {
  return tree.volumes.some(volume => volume.chapters.some(chapter => chapter.scenes.some(scene => scene.id === sceneId)));
}

/** Merge the current browser cursor with one server cursor per device. */
export function mergeContinueCandidates(
  local: WritingResumePosition | null,
  serverItems: RecentActivityItem[],
  source: ContinueSceneSource,
  scope: ContinueCandidateScope,
): ContinueCandidate[] {
  if (scope.snapshotIdentityKey !== recentActivityIdentityKey(scope.identity)) return [];
  const exists = (sceneId: string) =>
    'volumes' in source ? sceneExistsInTree(source, sceneId) : source.documents.some(document => document.id === sceneId);
  const byScene = new Map<string, ContinueCandidate>();
  for (const item of serverItems) {
    if (!exists(item.sceneId)) continue;
    const previous = byScene.get(item.sceneId);
    if (previous && (previous.updatedAt ?? '') >= item.updatedAt) continue;
    byScene.set(item.sceneId, {
      sceneId: item.sceneId,
      sentenceOffset: item.sentenceOffset,
      baseRevisionId: item.baseRevisionId ?? null,
      pageIndex: item.pageIndex ?? null,
      source: 'server',
      deviceType: item.deviceType,
      updatedAt: item.updatedAt,
    });
  }
  if (local && exists(local.sceneId)) {
    const previous = byScene.get(local.sceneId);
    byScene.set(local.sceneId, {
      sceneId: local.sceneId,
      sentenceOffset: local.cursorSentenceIndex,
      pageIndex: previous?.pageIndex ?? null,
      source: 'local',
      deviceType: previous?.deviceType,
      updatedAt: previous?.updatedAt,
      scrollTop: local.scrollTop,
      textHash: local.textHash,
    });
  }
  return [...byScene.values()].sort((left, right) => {
    if (left.source !== right.source) return left.source === 'local' ? -1 : 1;
    return (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '');
  });
}

export function formatHandoffHint(
  deviceType: RecentActivityDeviceType | undefined,
  updatedAt: string | undefined,
  nowMs = Date.now(),
  currentDeviceType?: RecentActivityDeviceType,
): string | null {
  if (!deviceType || !updatedAt || deviceType === currentDeviceType) return null;
  const then = Date.parse(updatedAt);
  if (!Number.isFinite(then)) return null;
  const minutes = Math.max(0, Math.round((nowMs - then) / 60_000));
  const label = deviceType === 'desktop' ? 'PC' : 'スマホ';
  const when =
    minutes < 1
      ? 'たった今'
      : minutes < 60
        ? `${minutes}分前`
        : minutes < 60 * 48
          ? `${Math.round(minutes / 60)}時間前`
          : `${Math.round(minutes / 1_440)}日前`;
  return `${label}で${when}まで編集していました`;
}

export function writingResumeStorageKey(authorScope: string, repositoryKey: string): string {
  return `scriptorium:writing-resume:${encodeURIComponent(JSON.stringify([authorScope, repositoryKey]))}`;
}

export function loadWritingResume(authorScope: string, repositoryKey: string): WritingResumePosition | null {
  try {
    const raw = window.localStorage.getItem(writingResumeStorageKey(authorScope, repositoryKey));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    if (
      typeof record.sceneId !== 'string' ||
      !record.sceneId ||
      (record.cursorSentenceIndex !== null &&
        (!Number.isSafeInteger(record.cursorSentenceIndex) || (record.cursorSentenceIndex as number) < 1)) ||
      typeof record.scrollTop !== 'number' ||
      !Number.isFinite(record.scrollTop) ||
      record.scrollTop < 0
    )
      return null;
    if (typeof record.textHash !== 'string') {
      // Saved before positions carried their text: nothing tells whether it still fits, so it is discarded.
      window.localStorage.removeItem(writingResumeStorageKey(authorScope, repositoryKey));
      return null;
    }
    return {
      sceneId: record.sceneId,
      cursorSentenceIndex: record.cursorSentenceIndex as number | null,
      scrollTop: record.scrollTop,
      textHash: record.textHash,
      ...(typeof record.baseRevisionId === 'string' ? { baseRevisionId: record.baseRevisionId } : {}),
    };
  } catch {
    return null;
  }
}

export function saveWritingResume(authorScope: string, repositoryKey: string, position: WritingResumePosition): void {
  try {
    window.localStorage.setItem(writingResumeStorageKey(authorScope, repositoryKey), JSON.stringify(position));
  } catch {
    // Resume is best-effort; manuscript durability remains in the separate IndexedDB journal.
  }
}

export function readingResumeStorageKey(authorScope: string, repositoryKey: string, sceneId: string): string {
  return `scriptorium:reading-resume:${encodeURIComponent(JSON.stringify([authorScope, repositoryKey, sceneId]))}`;
}

export function loadReadingPage(authorScope: string, repositoryKey: string, sceneId: string): number {
  try {
    const page = Number(window.localStorage.getItem(readingResumeStorageKey(authorScope, repositoryKey, sceneId)));
    return Number.isSafeInteger(page) && page >= 0 ? page : 0;
  } catch {
    return 0;
  }
}

export function saveReadingPage(authorScope: string, repositoryKey: string, sceneId: string, pageIndex: number): void {
  try {
    window.localStorage.setItem(readingResumeStorageKey(authorScope, repositoryKey, sceneId), String(pageIndex));
  } catch {
    // Resume is best-effort.
  }
}
