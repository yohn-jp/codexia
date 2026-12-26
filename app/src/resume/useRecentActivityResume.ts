import type { RecentActivityDeviceType, RecentActivityInput, RecentActivityItem } from '@codexia/contracts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';
import {
  loadWritingResume,
  type RecentActivityIdentity,
  type RecentActivityProjectIdentity,
  recentActivityIdentityKey,
  saveReadingPage,
  saveWritingResume,
  type WritingResumePosition,
} from './continueCandidates';

const LOCAL_DEBOUNCE_MS = 400;
const SERVER_DEBOUNCE_MS = 2_000;
const REFRESH_INTERVAL_MS = 15_000;
const deviceType: RecentActivityDeviceType = 'desktop';

// One writer identity and sequence for this document, even if a shell remounts.
let activityWriter: string | undefined;
let activitySequence = 0;

interface Binding extends RecentActivityIdentity {
  identityKey: string;
  projectIdentityKey: string;
}

interface PendingLocal {
  binding?: Binding;
  writing?: WritingResumePosition;
  reading?: { sceneId: string; pageIndex: number };
}

interface PendingWritingRead {
  binding: Binding;
  sceneId: string;
  read: () => Omit<WritingResumePosition, 'sceneId'>;
}

interface PendingServer {
  binding: Binding;
  input: RecentActivityInput;
}

export interface RecentActivityResumeState {
  items: RecentActivityItem[];
  /** When `items` arrived. "N minutes ago" is measured from here, so rendering does not read the clock. */
  itemsReadAtMs: number;
  snapshotIdentityKey: string;
  itemsProjectIdentityKey: string;
  localWriting: WritingResumePosition | null;
  error: string;
  deviceType: RecentActivityDeviceType;
  /** The caret moved. `read` derives its position and is called when the position is flushed, not when it is reported. */
  onWritingPosition: (sceneId: string, read: () => Omit<WritingResumePosition, 'sceneId'>) => void;
  onReadingPage: (sceneId: string, pageIndex: number) => void;
  flush: (keepalive?: boolean) => void;
}

/**
 * Cross-device cursor/page sync. Local resume remains separate from the
 * IndexedDB manuscript journal and only positions and their saved Revision IDs are sent remotely.
 */
export function useRecentActivityResume({
  binding,
  enabled,
}: {
  binding: Omit<Binding, 'identityKey' | 'projectIdentityKey'> | null;
  enabled: boolean;
}): RecentActivityResumeState {
  const projectIdentity: RecentActivityProjectIdentity | null = binding
    ? {
        authorScope: binding.authorScope,
        projectScopeKey: binding.projectScopeKey,
        projectId: binding.projectId,
      }
    : null;
  const projectIdentityKey = projectIdentity ? recentActivityIdentityKey(projectIdentity) : '';
  const identityKey = binding ? recentActivityIdentityKey(binding) : '';
  // One binding object per visit. Returning to the same identity after a switch makes a new object, so a response of
  // the earlier visit never matches the current one. The visit is derived from the props and adjusted while rendering
  // (React's pattern for state that follows props); nothing is written to a ref in render.
  const visitKey = binding && enabled ? identityKey : '';
  const [visit, setVisit] = useState<Binding | null>(null);
  let currentBinding = visit;
  if ((visit?.identityKey ?? '') !== visitKey) {
    currentBinding = binding && enabled ? { ...binding, identityKey, projectIdentityKey } : null;
    setVisit(currentBinding);
  }
  // Timers, responses and handlers read the binding that was committed. It follows `currentBinding` before any passive
  // effect (including the previous visit's cleanup) and before the next event.
  const bindingRef = useRef<Binding | null>(null);
  useLayoutEffect(() => {
    bindingRef.current = currentBinding;
  }, [currentBinding]);
  const [items, setItems] = useState<RecentActivityItem[]>([]);
  const [itemsReadAtMs, setItemsReadAtMs] = useState(0);
  const [snapshotIdentityKey, setSnapshotIdentityKey] = useState('');
  const [itemsProjectIdentityKey, setItemsProjectIdentityKey] = useState('');
  const [localWriting, setLocalWriting] = useState<WritingResumePosition | null>(null);
  const [error, setError] = useState('');
  const pendingLocalRef = useRef<PendingLocal>({});
  const pendingServerRef = useRef<PendingServer | null>(null);
  const pendingReadRef = useRef<PendingWritingRead | null>(null);
  const localTimerRef = useRef<number | null>(null);
  const serverTimerRef = useRef<number | null>(null);
  const lastWritingRef = useRef<{ bindingKey: string; position: WritingResumePosition } | null>(null);
  const latestWriteVersionRef = useRef(0);
  const refreshSequenceRef = useRef(0);

  /** Derives the position of the last reported caret and takes it as the pending writing position. It reads refs only. */
  const settleWritingRead = useCallback(() => {
    const pending = pendingReadRef.current;
    pendingReadRef.current = null;
    if (!pending) return;
    const { binding: captured, sceneId, read } = pending;
    const { cursorSentenceIndex, scrollTop, textHash, baseRevisionId } = read();
    const position: WritingResumePosition = { sceneId, cursorSentenceIndex, baseRevisionId, scrollTop: Math.max(0, scrollTop), textHash };
    lastWritingRef.current = { bindingKey: captured.projectIdentityKey, position };
    pendingLocalRef.current = { ...pendingLocalRef.current, binding: captured, writing: position };
    pendingServerRef.current = { binding: captured, input: { sceneId, sentenceOffset: cursorSentenceIndex, baseRevisionId, deviceType } };
  }, []);

  const localFlush = useCallback(() => {
    settleWritingRead();
    if (localTimerRef.current !== null) window.clearTimeout(localTimerRef.current);
    localTimerRef.current = null;
    const pending = pendingLocalRef.current;
    pendingLocalRef.current = {};
    const captured = pending.binding;
    if (!captured) return;
    if (pending.writing) {
      saveWritingResume(captured.authorScope, captured.projectScopeKey, pending.writing);
      lastWritingRef.current = { bindingKey: captured.projectIdentityKey, position: pending.writing };
      if (bindingRef.current?.projectIdentityKey === captured.projectIdentityKey) setLocalWriting(pending.writing);
    }
    if (pending.reading)
      saveReadingPage(captured.authorScope, captured.projectScopeKey, pending.reading.sceneId, pending.reading.pageIndex);
  }, [settleWritingRead]);

  const serverFlush = useCallback(
    (keepalive = false) => {
      settleWritingRead();
      if (serverTimerRef.current !== null) window.clearTimeout(serverTimerRef.current);
      serverTimerRef.current = null;
      const pending = pendingServerRef.current;
      pendingServerRef.current = null;
      if (!pending) return;
      if (bindingRef.current?.authorScope !== pending.binding.authorScope) return;
      const version = ++latestWriteVersionRef.current;
      // Dispatch immediately, including on pagehide. The server rejects older
      // reports from this writer, so a delayed PUT cannot rewind the cursor.
      activityWriter ??= crypto.randomUUID();
      const order = `${activityWriter}:${++activitySequence}`;
      void api
        .putRecentActivity(pending.binding.projectId, pending.input, { keepalive, order })
        .then(response => {
          const active = bindingRef.current;
          if (version === latestWriteVersionRef.current && active === pending.binding) {
            setItems(response.items);
            setItemsReadAtMs(Date.now());
            setSnapshotIdentityKey(active.identityKey);
            setItemsProjectIdentityKey(active.projectIdentityKey);
            setError('');
          }
        })
        .catch((caught: unknown) => {
          if (version === latestWriteVersionRef.current && bindingRef.current === pending.binding) {
            setError(caught instanceof Error ? caught.message : '再開位置を同期できませんでした。');
          }
        });
    },
    [settleWritingRead],
  );

  const flush = useCallback(
    (keepalive = false) => {
      localFlush();
      serverFlush(keepalive);
    },
    [localFlush, serverFlush],
  );

  useEffect(() => {
    if (!currentBinding) {
      setItems([]);
      setSnapshotIdentityKey('');
      setItemsProjectIdentityKey('');
      setLocalWriting(null);
      setError('');
      return;
    }
    const captured = currentBinding;
    const controller = new AbortController();
    let alive = true;
    setItems([]);
    setSnapshotIdentityKey(captured.identityKey);
    setItemsProjectIdentityKey(captured.projectIdentityKey);
    const local = loadWritingResume(captured.authorScope, captured.projectScopeKey);
    lastWritingRef.current = local ? { bindingKey: captured.projectIdentityKey, position: local } : null;
    setLocalWriting(local);

    let refreshTimer: number | null = null;
    let pageHidden = false;
    const stopRefreshTimer = () => {
      if (refreshTimer !== null) window.clearInterval(refreshTimer);
      refreshTimer = null;
    };
    const startRefreshTimer = () => {
      if (refreshTimer === null && document.visibilityState === 'visible') {
        refreshTimer = window.setInterval(() => void refresh(), REFRESH_INTERVAL_MS);
      }
    };

    const refresh = async () => {
      if (document.visibilityState !== 'visible') return;
      const sequence = ++refreshSequenceRef.current;
      const startedAt = latestWriteVersionRef.current;
      const isCurrentRefresh = () =>
        alive &&
        !controller.signal.aborted &&
        sequence === refreshSequenceRef.current &&
        startedAt === latestWriteVersionRef.current &&
        bindingRef.current === captured;
      try {
        const response = await api.recentActivity(captured.projectId, controller.signal);
        if (isCurrentRefresh()) {
          setItems(response.items);
          setItemsReadAtMs(Date.now());
          setSnapshotIdentityKey(captured.identityKey);
          setItemsProjectIdentityKey(captured.projectIdentityKey);
          setError('');
        }
      } catch (caught) {
        if (isCurrentRefresh()) {
          setError(caught instanceof Error ? caught.message : '再開位置を読み込めませんでした。');
        }
      }
    };
    if (document.visibilityState === 'visible') void refresh();
    startRefreshTimer();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
        startRefreshTimer();
      } else {
        refreshSequenceRef.current += 1;
        stopRefreshTimer();
        flush(true);
      }
    };
    const onPageHide = () => {
      pageHidden = true;
      flush(true);
    };
    const onPageShow = () => {
      if (!pageHidden) return;
      pageHidden = false;
      if (document.visibilityState === 'visible') {
        void refresh();
        startRefreshTimer();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('beforeunload', onPageHide);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      alive = false;
      controller.abort();
      stopRefreshTimer();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('beforeunload', onPageHide);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      flush(true);
    };
  }, [currentBinding, flush]);

  const onWritingPosition = useCallback(
    (sceneId: string, read: () => Omit<WritingResumePosition, 'sceneId'>) => {
      const active = bindingRef.current;
      if (!active || !enabled || active.viewTarget !== 'writing' || sceneId !== active.documentId) return;
      // A caret reported for another binding is settled with that binding before this one replaces it.
      if (pendingReadRef.current && pendingReadRef.current.binding.identityKey !== active.identityKey) localFlush();
      pendingReadRef.current = { binding: active, sceneId, read };
      if (pendingLocalRef.current.binding && pendingLocalRef.current.binding.identityKey !== active.identityKey) localFlush();
      if (localTimerRef.current !== null) window.clearTimeout(localTimerRef.current);
      localTimerRef.current = window.setTimeout(() => localFlush(), LOCAL_DEBOUNCE_MS);
      if (serverTimerRef.current !== null) window.clearTimeout(serverTimerRef.current);
      serverTimerRef.current = window.setTimeout(() => serverFlush(), SERVER_DEBOUNCE_MS);
    },
    [enabled, localFlush, serverFlush],
  );

  const onReadingPage = useCallback(
    (sceneId: string, pageIndex: number) => {
      const active = bindingRef.current;
      if (
        !active ||
        !enabled ||
        active.viewTarget !== 'reading' ||
        sceneId !== active.documentId ||
        !Number.isSafeInteger(pageIndex) ||
        pageIndex < 0
      )
        return;
      settleWritingRead();
      if (pendingLocalRef.current.binding && pendingLocalRef.current.binding.identityKey !== active.identityKey) localFlush();
      pendingLocalRef.current = { ...pendingLocalRef.current, binding: active, reading: { sceneId, pageIndex } };
      if (localTimerRef.current !== null) window.clearTimeout(localTimerRef.current);
      localTimerRef.current = window.setTimeout(() => localFlush(), LOCAL_DEBOUNCE_MS);
      const localWriting = lastWritingRef.current?.bindingKey === active.projectIdentityKey ? lastWritingRef.current.position : null;
      const serverWriting =
        itemsProjectIdentityKey === active.projectIdentityKey
          ? items.find(item => item.deviceType === deviceType && item.sceneId === sceneId)
          : null;
      const local = localWriting?.sceneId === sceneId ? localWriting : null;
      const input: RecentActivityInput = {
        sceneId,
        sentenceOffset: local ? local.cursorSentenceIndex : (serverWriting?.sentenceOffset ?? null),
        baseRevisionId: local ? local.baseRevisionId : serverWriting?.baseRevisionId,
        pageIndex,
        deviceType,
      };
      pendingServerRef.current = { binding: active, input };
      if (serverTimerRef.current !== null) window.clearTimeout(serverTimerRef.current);
      serverTimerRef.current = window.setTimeout(() => serverFlush(), SERVER_DEBOUNCE_MS);
    },
    [enabled, items, itemsProjectIdentityKey, localFlush, serverFlush, settleWritingRead],
  );

  return {
    items,
    itemsReadAtMs,
    snapshotIdentityKey,
    itemsProjectIdentityKey,
    localWriting,
    error,
    onWritingPosition,
    onReadingPage,
    flush,
    deviceType,
  };
}
