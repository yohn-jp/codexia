import { VOCABULARY_EXPRESSION_MAX_LENGTH, type VocabularyEntry, type VocabularyRating } from '@codexia/contracts/vocabulary';
import type { ChangeSet, ChangeSetResult } from '@codexia/persistence-contracts';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';

export interface VocabularyDraft {
  expression: string;
  rating: VocabularyRating | '';
  memo: string;
  source?: {
    documentId: string;
    revisionId: string;
    fromUtf16: number;
    toUtf16: number;
    quote: string;
    title: string;
  };
  /** Why a selection is saved without its source. */
  sourceNotice?: string;
}

export interface VocabularyExample {
  filePath: string;
  title: string;
  snippet: string;
  offset: number;
}

const emptyDraft: VocabularyDraft = { expression: '', rating: '', memo: '' };
const QUOTE_MAX_LENGTH = VOCABULARY_EXPRESSION_MAX_LENGTH;
const failures: Record<string, string> = {
  vocabulary_source_changed: '出典の原稿が更新されました。本文で表現を選び直してください。',
  vocabulary_quote_mismatch: '選択範囲が保存済みの原稿と一致しません。本文を保存して選び直してください。',
  vocabulary_source_not_found: '出典の文書が見つかりません。本文で表現を選び直してください。',
};

/** The draft of a selection. A source is offered only when the selection is part of the saved manuscript. */
export function vocabularyDraft(
  selection: { from: number; to: number; text: string },
  document: { documentId: string; revisionId: string; title: string; unsaved: boolean },
): VocabularyDraft {
  const expression = selection.text.slice(0, VOCABULARY_EXPRESSION_MAX_LENGTH);
  if (document.unsaved)
    return { ...emptyDraft, expression, sourceNotice: '本文が未保存のため出典なしになります。出典を残すには先に本文を保存してください。' };
  if (selection.text.length > QUOTE_MAX_LENGTH)
    return { ...emptyDraft, expression, sourceNotice: `選択が${QUOTE_MAX_LENGTH}字を超えるため出典なしになります。` };
  return {
    ...emptyDraft,
    expression,
    source: {
      documentId: document.documentId,
      revisionId: document.revisionId,
      fromUtf16: selection.from,
      toUtf16: selection.to,
      quote: selection.text,
      title: document.title,
    },
  };
}

/** The author's vocabulary of the open work: reads, the draft of the next entry and its explicit save or removal. */
export function useVocabulary(projectId: string, onApplied: (changeSet: ChangeSet) => void) {
  const [draft, setDraft] = useState<VocabularyDraft>(emptyDraft);
  const [list, setList] = useState<{ entries: VocabularyEntry[]; total: number } | null>(null);
  const [examples, setExamples] = useState<{ query: string; results: VocabularyExample[] } | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = useRef(projectId);
  const latestRead = useRef(0);
  const latestSearch = useRef(0);
  /** A retry of the same request keeps its key, so a lost reply does not add a second entry. */
  const pending = useRef<{ request: string; key: string } | null>(null);

  useLayoutEffect(() => {
    current.current = projectId;
    pending.current = null;
    latestRead.current += 1;
    latestSearch.current += 1;
    setDraft(emptyDraft);
    setList(null);
    setExamples(null);
    setMessage('');
    setError('');
    setBusy(false);
  }, [projectId]);

  const read = useCallback(
    async (offset: number): Promise<void> => {
      if (!projectId) return;
      latestRead.current += 1;
      const request = latestRead.current;
      try {
        const result = await api.action(projectId, 'core.vocabulary.list', { offset });
        if (!result.ok) throw new Error(result.error.message);
        if (request !== latestRead.current) return;
        const page = result.data as { entries: VocabularyEntry[]; total: number };
        setList(previous => (offset && previous ? { total: page.total, entries: [...previous.entries, ...page.entries] } : page));
        setError('');
      } catch (cause) {
        if (request === latestRead.current)
          setError(cause instanceof Error ? `語彙庫を読み込めませんでした。${cause.message}` : '語彙庫を読み込めませんでした。');
      }
    },
    [projectId],
  );

  const search = useCallback(
    async (query: string): Promise<void> => {
      latestSearch.current += 1;
      const request = latestSearch.current;
      setExamples(null);
      if (!projectId || !query.trim()) return;
      try {
        const result = await api.action(projectId, 'core.search', { query, limit: 20 });
        if (!result.ok) throw new Error(result.error.message);
        if (request !== latestSearch.current) return;
        const { results } = result.data as {
          results: { filePath: string; name?: string; snippet?: string; offset?: number; field?: string }[];
        };
        setExamples({
          query,
          results: results
            .filter(item => item.field === 'body')
            .map(item => ({ filePath: item.filePath, title: item.name ?? '', snippet: item.snippet ?? '', offset: item.offset ?? 0 })),
        });
      } catch (cause) {
        if (request === latestSearch.current)
          setError(cause instanceof Error ? `用例を検索できませんでした。${cause.message}` : '用例を検索できませんでした。');
      }
    },
    [projectId],
  );

  /** The author's button is the approval: the ChangeSet is approved and applied at once. */
  async function change(actionId: 'core.vocabulary.save' | 'core.vocabulary.remove', input: object): Promise<boolean> {
    const request = JSON.stringify([actionId, input]);
    if (pending.current?.request !== request) pending.current = { request, key: crypto.randomUUID() };
    const { key } = pending.current;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await api.action(projectId, actionId, { ...input, idempotencyKey: key });
      if (!result.ok) throw new Error(failures[result.error.code] ?? result.error.message);
      let { changeSet } = result.data as ChangeSetResult;
      if (changeSet.status === 'proposed') ({ changeSet } = await api.approveNativeChangeSet(projectId, changeSet.id, changeSet.version));
      if (changeSet.status === 'approved') ({ changeSet } = await api.applyNativeChangeSet(projectId, changeSet.id, changeSet.version));
      if (current.current !== projectId) return false;
      if (changeSet.status !== 'applied') throw new Error('変更は適用されていません。レビューを確認してください。');
      pending.current = null;
      onApplied(changeSet);
      await read(0);
      return true;
    } catch (cause) {
      if (current.current === projectId) setError(cause instanceof Error ? cause.message : '語彙庫を更新できませんでした。');
      return false;
    } finally {
      if (current.current === projectId) setBusy(false);
    }
  }

  async function save(): Promise<void> {
    const { expression, rating, memo, source } = draft;
    const saved = await change('core.vocabulary.save', {
      expression,
      ...(rating ? { rating } : {}),
      ...(memo ? { memo } : {}),
      ...(source
        ? {
            source: {
              documentId: source.documentId,
              revisionId: source.revisionId,
              fromUtf16: source.fromUtf16,
              toUtf16: source.toUtf16,
              quote: source.quote,
            },
          }
        : {}),
    });
    if (!saved) return;
    setDraft(emptyDraft);
    setMessage('語彙庫に保存しました。');
  }

  async function remove(entryId: string): Promise<void> {
    if (await change('core.vocabulary.remove', { entryId })) setMessage('語彙庫から解除しました。');
  }

  function start(next: VocabularyDraft): void {
    setDraft(next);
    setMessage('');
    setError('');
    void search(next.expression);
  }

  return { draft, setDraft, start, list, read, examples, search, save, remove, message, error, busy };
}

export type Vocabulary = ReturnType<typeof useVocabulary>;
