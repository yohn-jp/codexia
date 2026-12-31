import { useEffect, useState } from 'react';
import { useSessionPrincipal } from '../session-access';
import { type DriveWorkSummary, driveSyncApi } from './drive-sync-client';

/** Linked works by project, for the Owner's library. Empty while unknown. */
export function useDriveSyncWorks(sessionBlocked: boolean): { owner: boolean; works: ReadonlyMap<string, DriveWorkSummary> } {
  const owner = useSessionPrincipal()?.role === 'owner';
  const [works, setWorks] = useState<ReadonlyMap<string, DriveWorkSummary>>(() => new Map());
  useEffect(() => {
    if (!owner || sessionBlocked) return;
    const controller = new AbortController();
    driveSyncApi
      .works(controller.signal)
      .then(response => {
        if (!controller.signal.aborted) setWorks(new Map(response.works.map(work => [work.projectId, work])));
      })
      .catch(() => {});
    return () => controller.abort();
  }, [owner, sessionBlocked]);
  return { owner, works };
}

export function driveSummaryLabel({ paused, counts }: DriveWorkSummary): string {
  if (paused) return '停止中';
  const remaining = [
    ['失敗', counts.failed],
    ['反映待ち', counts.pending],
  ] as const;
  const parts = remaining.filter(([, value]) => value > 0).map(([label, value]) => `${label}${value}`);
  return parts.length > 0 ? parts.join('・') : counts.synced === counts.total ? '同期済み' : '同期中';
}
