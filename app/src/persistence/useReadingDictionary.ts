import type { ModuleStatus } from '@codexia/contracts';
import { useEffect, useState } from 'react';
import { api } from '../api';
import type { ReadingDictionary } from '../editor/WorkCompletion';
import type { RegisteredReading } from '../editor/workCompletion';

const DISABLED: ReadingDictionary = { entries: [], unavailable: false };
const UNAVAILABLE: ReadingDictionary = { entries: [], unavailable: true };
const PENDING: ReadingDictionary = { entries: [], unavailable: false, pending: true };

function isRegisteredReading(value: unknown): value is RegisteredReading {
  const entry = value as Partial<RegisteredReading> | null;
  return (
    typeof entry?.id === 'string' &&
    typeof entry.surface === 'string' &&
    Array.isArray(entry.readings) &&
    entry.readings.every(reading => typeof reading === 'string') &&
    (entry.kind === undefined || typeof entry.kind === 'string')
  );
}

/**
 * The registered readings of one work and author (UX-CONTRACT S-14). One list belongs to one work version: as soon as
 * another version, work or author is seen, or Search is off, the old list is no longer returned, and only the answer of
 * the latest read is taken. Each returned object is one generation. Nothing is stored and nothing typed is sent.
 */
export function useReadingDictionary(input: {
  projectId: string;
  authorScope: string;
  sessionBlocked: boolean;
  modules: readonly ModuleStatus[];
  moduleError: string;
  /** The version of the work the modules were last read at; undefined while that read is pending. */
  projectVersion: number | undefined;
}): ReadingDictionary {
  const { projectId, authorScope, sessionBlocked, modules, moduleError, projectVersion } = input;
  const enabled = modules.some(item => item.id === 'search' && (item.availability === 'enabled-idle' || item.availability === 'active'));
  const key = projectVersion === undefined ? '' : JSON.stringify([projectId, authorScope, projectVersion]);
  const [loaded, setLoaded] = useState<{ key: string; dictionary: ReadingDictionary } | null>(null);

  useEffect(() => {
    if (!projectId || !key || !enabled || sessionBlocked) return;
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
        setLoaded({ key, dictionary });
      },
      () => {
        if (!controller.signal.aborted) setLoaded({ key, dictionary: UNAVAILABLE });
      },
    );
    return () => {
      controller.abort();
      setLoaded(null);
    };
  }, [projectId, key, enabled, sessionBlocked]);

  if (moduleError && (modules.length === 0 || !key)) return UNAVAILABLE;
  if (!enabled || sessionBlocked) return DISABLED;
  return loaded?.key === key ? loaded.dictionary : PENDING;
}
