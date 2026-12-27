import type { ModuleStatus } from '@codexia/contracts';
import { useEffect, useState } from 'react';
import { api } from '../api';
import type { ReadingDictionary } from '../editor/WorkCompletion';
import type { RegisteredReading } from '../editor/workCompletion';
import type { JournalProposal } from '../storage/journal';

const DISABLED: ReadingDictionary = { entries: [], unavailable: false };
const UNAVAILABLE: ReadingDictionary = { entries: [], unavailable: true };

function isRegisteredReading(value: unknown): value is RegisteredReading {
  const entry = value as Partial<RegisteredReading> | null;
  return (
    typeof entry?.surface === 'string' &&
    Array.isArray(entry.readings) &&
    entry.readings.every(reading => typeof reading === 'string') &&
    (entry.kind === undefined || typeof entry.kind === 'string')
  );
}

/** Changes when a dictionary change of this work has been applied. */
function appliedChanges(proposals: readonly JournalProposal[]): string {
  return proposals
    .filter(
      item =>
        item.status?.state === 'applied' &&
        item.proposal.evidence?.some(evidence => evidence.module === 'search' && evidence.kind.startsWith('reading_dictionary')),
    )
    .map(item => item.proposal.id)
    .sort()
    .join('\n');
}

/**
 * The registered readings of one work and author. The whole list is read when the work opens and after a change to it
 * is applied, and replaced at once. Nothing is stored on the device and nothing typed is sent.
 */
export function useReadingDictionary(input: {
  projectId: string;
  authorScope: string;
  sessionBlocked: boolean;
  modules: readonly ModuleStatus[];
  moduleError: string;
  proposals: readonly JournalProposal[];
}): ReadingDictionary {
  const { projectId, authorScope, sessionBlocked, modules, moduleError, proposals } = input;
  const enabled = modules.some(item => item.id === 'search' && (item.availability === 'enabled-idle' || item.availability === 'active'));
  const owner = JSON.stringify([projectId, authorScope]);
  const applied = appliedChanges(proposals);
  const [loaded, setLoaded] = useState<{ owner: string; dictionary: ReadingDictionary } | null>(null);

  // `applied` is not read inside: it names the dictionary revision that has to be fetched again.
  useEffect(() => {
    if (sessionBlocked) {
      setLoaded(null);
      return;
    }
    if (!projectId || !enabled) return;
    const controller = new AbortController();
    void api.action(projectId, 'search.readings.list', {}, controller.signal).then(
      result => {
        if (controller.signal.aborted) return;
        const data =
          result.ok && result.snapshot.projectId === projectId ? (result.data as { entries?: unknown; warning?: unknown }) : null;
        const dictionary =
          data && data.warning === undefined && Array.isArray(data.entries)
            ? { entries: data.entries.filter(isRegisteredReading), unavailable: false }
            : UNAVAILABLE;
        setLoaded({ owner, dictionary });
      },
      () => {
        if (!controller.signal.aborted) setLoaded({ owner, dictionary: UNAVAILABLE });
      },
    );
    return () => controller.abort();
  }, [projectId, owner, enabled, sessionBlocked, applied]);

  if (moduleError && modules.length === 0) return UNAVAILABLE;
  return enabled && !sessionBlocked && loaded?.owner === owner ? loaded.dictionary : DISABLED;
}
