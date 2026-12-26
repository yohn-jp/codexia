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
  const [loaded, setLoaded] = useState<Saved & { digest: string }>();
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
        if (!signal.aborted) setLoaded({ ...saved, digest });
      },
      () => {
        if (!signal.aborted) setError('判断を読み込めませんでした。');
      },
    );
    return () => controller.abort();
  }, [active, projectId, assertionId, statement, fieldName, fieldValue, attempt, version]);

  async function save(review: Review) {
    if (!loaded) return;
    setSaving(true);
    setError('');
    try {
      const saved = await api.recordPersistenceAssertionReview(projectId, assertionId, { review, expectedVersion: loaded.version });
      setLoaded({ ...saved, digest: loaded.digest });
    } catch (cause) {
      const stale = cause instanceof ApiError && cause.status === 409;
      setError((cause instanceof ApiError && factReviewFailure(cause.code)) || '判断を保存できませんでした。');
      if (stale) setAttempt(previous => previous + 1);
    } finally {
      setSaving(false);
    }
  }
  return { entries: loaded?.reviews ?? noReviews, digest: loaded?.digest, version: loaded?.version ?? null, error, saving, save };
}

const noReviews: Review[] = [];
