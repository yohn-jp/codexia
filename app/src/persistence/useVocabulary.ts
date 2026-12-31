import { codePointLength, isHierarchyKind, LITERAL_SEARCH_QUERY_MAX_LENGTH, type SnapshotId } from '@codexia/contracts';
import { VOCABULARY_EXPRESSION_MAX_LENGTH, type VocabularyEntry, type VocabularyRating } from '@codexia/contracts/vocabulary';
import type { ChangeSet, ChangeSetResult } from '@codexia/persistence-contracts';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';
import { createLatestRead } from './latest-read';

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
  manuscriptRange?: import('@codexia/contracts').ManuscriptReferenceRange;
}

const emptyDraft: VocabularyDraft = { expression: '', rating: '', memo: '' };

/** A saved draft is cleared only while it is still the one on the form; anything edited since is a new object. */
export function draftAfterSave(current: VocabularyDraft, saved: VocabularyDraft): VocabularyDraft {
  return current === saved ? emptyDraft : current;
}

/**
 * The explicit writes of one workspace. A request already running is not sent again, a retry keeps its key so a lost
 * reply does not add a second entry, and a reply belongs to the form only during the visit of the work that sent it.
 */
export function createVocabularyWrites() {
  const visits = createLatestRead();
  let visit = visits.begin();
  const running = new Set<string>();
  const keys = new Map<string, string>();
  return {
    /** Another work is shown, including a later return to the same one. */
    leave(): void {
      visit = visits.begin();
    },
    begin(request: string) {
      if (running.has(request)) return null;
      running.add(request);
      const key = keys.get(request) ?? crypto.randomUUID();
      keys.set(request, key);
      const sentDuring = visit;
      return {
        key,
        isCurrentVisit: () => sentDuring.isCurrent(),
        finish(applied: boolean): void {
          running.delete(request);
          if (applied) keys.delete(request);
        },
      };
    },
  };
}
const failures: Record<string, string> = {
  vocabulary_source_changed: '出典の原稿が更新されました。本文で表現を選び直してください。',
  vocabulary_quote_mismatch: '選択範囲が保存済みの原稿と一致しません。本文を保存して選び直してください。',
  vocabulary_source_not_found: '出典の文書が見つかりません。本文で表現を選び直してください。',
};

/** The draft of a selection. A source is offered only when the selection is part of the saved manuscript. */
export function vocabularyDraft(
  selection: { from: number; to: number; text: string },
  document: { documentId: string; revisionId: string; title: string; kind: string; unsaved: boolean },
): VocabularyDraft {
  const expression = selection.text;
  if (!isHierarchyKind(document.kind))
    return { ...emptyDraft, expression, sourceNotice: '出典にできるのは巻・章・シーンの本文だけです。出典なしになります。' };
  if (document.unsaved)
    return { ...emptyDraft, expression, sourceNotice: '本文が未保存のため出典なしになります。出典を残すには先に本文を保存してください。' };
  if (codePointLength(selection.text) > VOCABULARY_EXPRESSION_MAX_LENGTH)
    return { ...emptyDraft, expression, sourceNotice: `選択が${VOCABULARY_EXPRESSION_MAX_LENGTH}字を超えるため出典なしになります。` };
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
  const [listError, setListError] = useState('');
  const [searchError, setSearchError] = useState('');
  const [writeError, setWriteError] = useState('');
  const pageSnapshot = useRef<SnapshotId | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const current = useRef(projectId);
  const latestRead = useRef(0);
  const latestSearch = useRef(0);
  const [writes] = useState(createVocabularyWrites);
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useLayoutEffect(() => {
    current.current = projectId;
    writes.leave();
    latestRead.current += 1;
    latestSearch.current += 1;
    setDraft(emptyDraft);
    setList(null);
    setExamples(null);
    setMessage('');
    setListError('');
    setSearchError('');
    setWriteError('');
    pageSnapshot.current = undefined;
    setBusy(false);
  }, [projectId, writes]);

  const read = useCallback(
    async (offset: number): Promise<void> => {
      if (!projectId) return;
      latestRead.current += 1;
      const request = latestRead.current;
      try {
        let result = await api.action(projectId, 'core.vocabulary.list', { offset });
        if (!result.ok) throw new Error(result.error.message);
        if (request !== latestRead.current) return;
        // Offset pages are valid only within the same observed project version. Restart instead of mixing lists.
        const prior = pageSnapshot.current;
        if (
          offset &&
          (!prior || prior.projectId !== result.snapshot.projectId || prior.projectVersion !== result.snapshot.projectVersion)
        ) {
          offset = 0;
          result = await api.action(projectId, 'core.vocabulary.list', { offset });
          if (!result.ok) throw new Error(result.error.message);
          if (request !== latestRead.current) return;
        }
        const page = result.data as { entries: VocabularyEntry[]; total: number };
        pageSnapshot.current = result.snapshot;
        setList(previous => (offset && previous ? { total: page.total, entries: [...previous.entries, ...page.entries] } : page));
        setListError('');
      } catch (cause) {
        if (request === latestRead.current)
          setListError(cause instanceof Error ? `語彙庫を読み込めませんでした。${cause.message}` : '語彙庫を読み込めませんでした。');
      }
    },
    [projectId],
  );

  const search = useCallback(
    async (query: string): Promise<void> => {
      latestSearch.current += 1;
      const request = latestSearch.current;
      setExamples(null);
      setSearchError('');
      if (!projectId || !query.trim()) return;
      if (codePointLength(query) > LITERAL_SEARCH_QUERY_MAX_LENGTH) return;
      try {
        const result = await api.action(projectId, 'core.search', { query, limit: 20, target: 'manuscript' });
        if (!result.ok) throw new Error(result.error.message);
        if (request !== latestSearch.current) return;
        const { results } = result.data as {
          results: {
            filePath: string;
            name?: string;
            snippet?: string;
            offset?: number;
            field?: string;
            manuscriptRange?: import('@codexia/contracts').ManuscriptReferenceRange;
          }[];
        };
        setExamples({
          query,
          results: results.map(item => ({
            filePath: item.filePath,
            title: item.name ?? '',
            snippet: item.snippet ?? '',
            manuscriptRange: item.manuscriptRange,
          })),
        });
      } catch (cause) {
        if (request === latestSearch.current)
          setSearchError(cause instanceof Error ? `用例を検索できませんでした。${cause.message}` : '用例を検索できませんでした。');
      }
    },
    [projectId],
  );

  /**
   * The author's button is the approval: the ChangeSet is approved and applied at once. `sent` is the draft being saved;
   * the result answers whether the reply may still report to the form.
   */
  async function change(actionId: 'core.vocabulary.save' | 'core.vocabulary.remove', input: object, sent?: VocabularyDraft) {
    const write = writes.begin(JSON.stringify([projectId, actionId, input]));
    if (!write) return false;
    const sameForm = () => write.isCurrentVisit() && (sent === undefined || draftRef.current === sent);
    let applied = false;
    setBusy(true);
    setWriteError('');
    setMessage('');
    try {
      const result = await api.action(projectId, actionId, { ...input, idempotencyKey: write.key });
      if (!result.ok) throw new Error(failures[result.error.code] ?? result.error.message);
      let { changeSet } = result.data as ChangeSetResult;
      if (changeSet.status === 'proposed') ({ changeSet } = await api.approveNativeChangeSet(projectId, changeSet.id, changeSet.version));
      if (changeSet.status === 'approved') ({ changeSet } = await api.applyNativeChangeSet(projectId, changeSet.id, changeSet.version));
      if (changeSet.status !== 'applied') throw new Error('変更は適用されていません。レビューを確認してください。');
      applied = true;
      if (write.isCurrentVisit()) onApplied(changeSet);
      // The list is the stored state of the shown work, so it is read again even after leaving and returning.
      if (current.current === projectId) await read(0);
      return sameForm();
    } catch (cause) {
      if (write.isCurrentVisit()) {
        const reason = cause instanceof Error ? cause.message : '語彙庫を更新できませんでした。';
        setWriteError(sameForm() || !sent ? reason : `「${sent.expression}」は保存できませんでした。${reason}`);
      }
      return false;
    } finally {
      write.finish(applied);
      if (write.isCurrentVisit()) setBusy(false);
    }
  }

  async function save(): Promise<boolean> {
    const sent = draft;
    const { expression, rating, memo, source } = sent;
    const report = await change(
      'core.vocabulary.save',
      {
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
      },
      sent,
    );
    if (!report) return false;
    setDraft(current => draftAfterSave(current, sent));
    setMessage('語彙庫に保存しました。');
    return true;
  }

  async function remove(entryId: string): Promise<void> {
    if (await change('core.vocabulary.remove', { entryId })) setMessage('語彙庫から解除しました。');
  }

  function start(next: VocabularyDraft): void {
    setDraft(next);
    setMessage('');
    setWriteError('');
  }

  return {
    draft,
    setDraft,
    start,
    list,
    read,
    examples,
    search,
    save,
    remove,
    message,
    error: [listError, searchError, writeError].filter(Boolean).join(' '),
    writeError,
    busy,
  };
}

export type Vocabulary = ReturnType<typeof useVocabulary>;
