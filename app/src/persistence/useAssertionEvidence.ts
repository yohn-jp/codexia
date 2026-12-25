import type { EvidenceRole } from '@codexia/persistence-contracts';
import { useEffect, useState } from 'react';
import { api } from '../api';
export const evidenceRoles: Record<EvidenceRole, string> = {
  supports: '支持',
  contradicts: '反証',
  quotes: '引用',
  context: '文脈',
};

type EvidenceRows = Awaited<ReturnType<typeof api.persistenceAssertionEvidence>>['evidence'];

export function useAssertionEvidence(projectId: string, assertionId: string, version: object, open: boolean) {
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<{ version: object; rows: EvidenceRows | 'error' } | null>(null);
  const rows = read?.version === version ? read.rows : null;

  useEffect(() => {
    if (!open) {
      setRead(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void api.persistenceAssertionEvidence(projectId, assertionId, signal).then(
      result => {
        if (!signal.aborted) setRead({ version, rows: result.evidence });
      },
      () => {
        if (!signal.aborted) setRead({ version, rows: 'error' });
      },
    );
    return () => controller.abort();
  }, [open, projectId, assertionId, version, attempt]);

  function retry() {
    setRead(null);
    setAttempt(previous => previous + 1);
  }
  return { rows, retry };
}
