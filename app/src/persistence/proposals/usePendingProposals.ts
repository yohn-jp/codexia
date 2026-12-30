import type { ChangeSet } from '@codexia/persistence-contracts';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
import { pendingChangeSets } from './change-set-subjects';

const READ_LIMIT = 100;

export interface PendingProposals {
  state: 'loading' | 'ready' | 'error';
  changeSets: readonly ChangeSet[];
  /** 読取上限に達し、より古い提案が含まれていない可能性がある。 */
  capped: boolean;
  refresh(): void;
}

/** 既存のreview-readを一度読み、対象別の表示に使う。承認状態の正本は持たない。 */
export function usePendingProposals(projectId: string, enabled: boolean): PendingProposals {
  const [generation, setGeneration] = useState(0);
  const [read, setRead] = useState<{ projectId: string; state: PendingProposals['state']; changeSets: ChangeSet[]; capped: boolean }>({
    projectId: '',
    state: 'loading',
    changeSets: [],
    capped: false,
  });
  const refresh = useCallback(() => setGeneration(value => value + 1), []);
  // generation は読み直しの要求そのものを表す。
  useEffect(() => {
    if (!projectId || !enabled) return;
    const controller = new AbortController();
    api.nativeChangeSets(projectId, READ_LIMIT, controller.signal).then(
      ({ changeSets }) => {
        if (controller.signal.aborted) return;
        setRead({
          projectId,
          state: 'ready',
          changeSets: pendingChangeSets(changeSets.filter(item => item.projectId === projectId)),
          capped: changeSets.length >= READ_LIMIT,
        });
      },
      () => {
        if (!controller.signal.aborted) setRead({ projectId, state: 'error', changeSets: [], capped: false });
      },
    );
    return () => controller.abort();
  }, [projectId, enabled, generation]);

  const current = enabled && read.projectId === projectId;
  return {
    state: current ? read.state : 'loading',
    changeSets: current ? read.changeSets : [],
    capped: current && read.capped,
    refresh,
  };
}
