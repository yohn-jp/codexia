import type { Assertion } from '@codexia/persistence-contracts';
import { useEffect, useState } from 'react';
import { factDigest, type History, readReviews, recordReview } from './fact-review';

export function useFactReviews(key: string, proposition: Assertion['proposition'], active: boolean) {
  const { statement, fieldName, fieldValue } = proposition;
  const [digest, setDigest] = useState<string>();
  const [entries, setEntries] = useState<History>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    async function load() {
      try {
        const hash = await factDigest({ statement, fieldName, fieldValue });
        if (cancelled) return;
        setEntries(readReviews(window.localStorage, key));
        setDigest(hash);
      } catch {
        if (!cancelled) setError('このブラウザーで判断を読み込めませんでした。');
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [active, key, statement, fieldName, fieldValue]);

  function save(entry: History[number]) {
    try {
      setEntries(recordReview(window.localStorage, key, entry));
      setError('');
    } catch {
      setError('判断を保存できませんでした。');
    }
  }
  return { entries, digest, error, save };
}
