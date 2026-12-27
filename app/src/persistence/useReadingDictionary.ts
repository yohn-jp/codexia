import type { ModuleStatus } from '@codexia/contracts';
import { useEffect, useState } from 'react';
import { api } from '../api';
import type { ReadingDictionary } from '../editor/WorkCompletion';
import type { RegisteredReading } from '../editor/workCompletion';

const DISABLED: ReadingDictionary = { entries: [], unavailable: false };
const UNAVAILABLE: ReadingDictionary = { entries: [], unavailable: true };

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
 * The registered readings of one work and author. The whole list is read when the work opens and when the work's
 * version is seen to change (a save, an applied proposal, a revalidation), and replaced at once. An unchanged list keeps
 * its identity, so candidates on screen stay. Nothing is stored on the device and nothing typed is sent.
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
  const owner = JSON.stringify([projectId, authorScope]);
  const [loaded, setLoaded] = useState<{ owner: string; dictionary: ReadingDictionary } | null>(null);
  const [seen, setSeen] = useState({ owner, version: projectVersion });
  if (seen.owner !== owner || (projectVersion !== undefined && seen.version !== projectVersion))
    setSeen({ owner, version: projectVersion });
  const version = seen.version;

  // `version` is not read inside: it names the state of the work the list has to be fetched for.
  useEffect(() => {
    if (sessionBlocked) {
      setLoaded(null);
      return;
    }
    if (!projectId || !enabled) return;
    const controller = new AbortController();
    const replace = (dictionary: ReadingDictionary) =>
      setLoaded(current =>
        current?.owner === owner && JSON.stringify(current.dictionary) === JSON.stringify(dictionary) ? current : { owner, dictionary },
      );
    void api.action(projectId, 'search.readings.list', {}, controller.signal).then(
      result => {
        if (controller.signal.aborted) return;
        const data =
          result.ok && result.snapshot.projectId === projectId ? (result.data as { entries?: unknown; warning?: unknown }) : null;
        const dictionary =
          data && data.warning === undefined && Array.isArray(data.entries)
            ? { entries: data.entries.filter(isRegisteredReading), unavailable: false }
            : UNAVAILABLE;
        replace(dictionary);
      },
      () => {
        if (!controller.signal.aborted) replace(UNAVAILABLE);
      },
    );
    return () => controller.abort();
  }, [projectId, owner, enabled, sessionBlocked, version]);

  if (moduleError && modules.length === 0) return UNAVAILABLE;
  return enabled && !sessionBlocked && loaded?.owner === owner ? loaded.dictionary : DISABLED;
}
