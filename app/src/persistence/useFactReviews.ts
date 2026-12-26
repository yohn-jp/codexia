import { factDigest } from '@codexia/contracts/fact-review';
import type { Assertion } from '@codexia/persistence-contracts';
import { useEffect, useState } from 'react';
import { ApiError, api } from '../api';
import { factReviewFailure, type Review } from './fact-review';

type Saved = Awaited<ReturnType<typeof api.persistenceAssertionReviews>>;

export function useFactReviews(
  projectId: string,
  assertionId: string,
  proposition: Assertion['proposition'],
  active: boolean,
  version: object,
) {
  const { statement, fieldName, fieldValue } = proposition;
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<{ evidenceVersion: object; result: (Saved & { digest: string }) | 'error' } | null>(null);
  const result = read?.evidenceVersion === version ? read.result : null;
  const loaded = result === 'error' ? null : result;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      factDigest({ statement, fieldName, fieldValue }),
      api.persistenceAssertionReviews(projectId, assertionId, signal),
    ]).then(
      ([digest, saved]) => {
        if (!signal.aborted) setRead({ evidenceVersion: version, result: { ...saved, digest } });
      },
      () => {
        if (!signal.aborted) setRead({ evidenceVersion: version, result: 'error' });
      },
    );
    return () => controller.abort();
  }, [active, projectId, assertionId, statement, fieldName, fieldValue, attempt, version]);

  function retry() {
    setRead(null);
    setAttempt(previous => previous + 1);
  }

  async function save(review: Review) {
    if (!loaded) return;
    setSaving(true);
    setError('');
    try {
      const saved = await api.recordPersistenceAssertionReview(projectId, assertionId, { review, expectedVersion: loaded.version });
      setRead(previous =>
        previous?.evidenceVersion === version && previous.result === loaded
          ? { evidenceVersion: version, result: { ...saved, digest: loaded.digest } }
          : previous,
      );
    } catch (cause) {
      const stale = cause instanceof ApiError && cause.status === 409;
      setError((cause instanceof ApiError && factReviewFailure(cause.code)) || '判断を保存できませんでした。');
      if (stale) retry();
    } finally {
      setSaving(false);
    }
  }
  return {
    entries: loaded?.reviews ?? noReviews,
    digest: loaded?.digest,
    version: loaded?.version ?? null,
    readFailed: result === 'error',
    retry,
    error,
    saving,
    save,
  };
}

const noReviews: Review[] = [];
