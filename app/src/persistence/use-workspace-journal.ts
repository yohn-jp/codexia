import { useCallback, useEffect, useState } from 'react';
import { BrowserJournal, JOURNAL_BLOCKED_MESSAGE, JOURNAL_CLOSED_MESSAGE, journalFailureRetryable } from '../storage/journal';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';

/** Owns the IndexedDB journal connection for one mounted workspace. */
export function useWorkspaceJournal(coordinator: WorkspaceAuthoringCoordinator) {
  const [journal, setJournal] = useState<BrowserJournal | null>(null);
  const [journalError, setJournalError] = useState('');
  const [journalAttempt, setJournalAttempt] = useState(0);
  const retryJournal = useCallback(() => {
    setJournalAttempt(value => value + 1);
  }, []);
  const journalRecoverable = journalError !== '' && journalFailureRetryable(journalError);

  useEffect(() => {
    const abandon = new AbortController();
    const release = (message: string) => {
      if (abandon.signal.aborted) return;
      coordinator.journal()?.close();
      coordinator.bindJournal(null);
      setJournal(null);
      setJournalError(message);
    };
    void BrowserJournal.open({
      signal: abandon.signal,
      onBlocked: () => setJournalError(JOURNAL_BLOCKED_MESSAGE),
      onClosed: () => release(JOURNAL_CLOSED_MESSAGE),
    })
      .then(value => {
        if (abandon.signal.aborted) {
          value.close();
          return;
        }
        coordinator.bindJournal(value);
        setJournal(value);
        setJournalError('');
      })
      .catch((error: unknown) => {
        if (abandon.signal.aborted) return;
        setJournalError(error instanceof Error ? error.message : 'IndexedDB回復Journalを開けませんでした。');
      });
    return () => {
      abandon.abort();
      coordinator.journal()?.close();
      coordinator.bindJournal(null);
      setJournal(null);
    };
  }, [coordinator, journalAttempt]);

  return { journal, journalError, retryJournal, journalRecoverable };
}
