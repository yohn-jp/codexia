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

export function useAssertionEvidence(projectId: string, assertionId: string) {
  const [request, setRequest] = useState<symbol | null>(null);
  const [rows, setRows] = useState<EvidenceRows | 'error' | null>(null);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api.persistenceAssertionEvidence(projectId, assertionId, signal).then(
      result => {
        if (!signal.aborted) setRows(result.evidence);
      },
      () => {
        if (!signal.aborted) setRows('error');
      },
    );
    return () => controller.abort();
  }, [request, projectId, assertionId]);

  function load() {
    setRows(null);
    setRequest(Symbol());
  }
  function close() {
    setRequest(null);
    setRows(null);
  }
  function refresh() {
    setRows(null);
    setRequest(active => active && Symbol());
  }
  return { rows, active: request !== null, load, close, refresh };
}
