import { codePointLength, codePointLimitMessage, type DocumentReferenceOptions, LITERAL_SEARCH_QUERY_MAX_LENGTH } from '@codexia/contracts';
import { NATIVE_DOCUMENT_PATH } from '@codexia/contracts/manuscript';
import { VOCABULARY_EXPRESSION_MAX_LENGTH, VOCABULARY_MEMO_MAX_LENGTH, type VocabularyEntry } from '@codexia/contracts/vocabulary';
import { useEffect, useId, useState } from 'react';
import { useWorkAccess } from '../../session-access';
import { Button } from '../../ui/Button';
import { TextArea, TextInput } from '../../ui/Field';
import { Modal, useShownModal } from '../../ui/Modal';
import * as style from '../PersistenceKnowledge.css';
import { ProposalMarker } from '../proposals/SubjectProposals';
import type { Vocabulary } from '../useVocabulary';

const ratingLabels = { like: '好き', avoid: '避けたい' } as const;
const stateLabels = { current: '現在の版', previous: '旧版', unavailable: '版はこの作品にありません' } as const;

function SourceQuote({ source }: { source: NonNullable<VocabularyEntry['source']> }) {
  return (
    <>
      <p className={style.meta}>
        <span>{source.title ?? '出典の文書'}</span>
        <span>{stateLabels[source.state]}</span>
        <span>
          {source.fromUtf16}–{source.toUtf16}
        </span>
      </p>
      {source.quote !== undefined && (
        <p className={style.quote}>
          {source.before}
          <mark className={style.marked}>{source.quote}</mark>
          {source.after}
        </p>
      )}
    </>
  );
}

/** Saved expressions of the open work, and the form for the next one. Reading it never edits the manuscript. */
export function VocabularyPanel({
  idPrefix,
  projectId,
  manuscriptRevision,
  vocabulary,
  onRegister,
  onOpen,
}: {
  idPrefix: string;
  projectId: string;
  /** A saved manuscript changes which entries are current, so the list is read again. */
  manuscriptRevision: string;
  vocabulary: Vocabulary;
  onRegister: () => void;
  onOpen: (path: string, options?: DocumentReferenceOptions) => void;
}) {
  const { list, read, examples, search, busy } = vocabulary;
  const [query, setQuery] = useState('');
  // A change here is proposed, approved and applied in one step.
  const { canPropose, canApprove } = useWorkAccess(projectId);
  const canChange = canPropose && canApprove;
  useEffect(() => {
    if (projectId) void read(0);
  }, [projectId, manuscriptRevision, read]);
  if (!projectId)
    return (
      <aside className={style.aside} aria-label="語彙庫">
        <p className={style.note}>作品を選ぶと語彙庫を利用できます。</p>
      </aside>
    );
  const field = (name: string) => `${idPrefix}-vocabulary-${name}`;
  const searchable = (expression: string) => codePointLength(expression) <= LITERAL_SEARCH_QUERY_MAX_LENGTH;
  return (
    <aside className={style.aside} aria-label="語彙庫">
      <section className={style.panel}>
        <h2 className={style.heading}>表現の用例を探す</h2>
        <form
          className={style.form}
          onSubmit={event => {
            event.preventDefault();
            void search(query);
          }}
        >
          <label className={style.label} htmlFor={field('search')}>
            検索する表現
          </label>
          <TextInput
            id={field('search')}
            value={query}
            maxCodePoints={LITERAL_SEARCH_QUERY_MAX_LENGTH}
            onChange={event => setQuery(event.target.value)}
          />
          <Button type="submit" tone="outline" size="control" disabled={!query.trim() || !searchable(query)}>
            用例を探す
          </Button>
        </form>
        {Boolean(canChange) && (
          <Button type="button" tone="outline" size="control" disabled={busy} onClick={onRegister}>
            表現を登録
          </Button>
        )}
        {Boolean(vocabulary.message) && <p role="status">{vocabulary.message}</p>}
        {Boolean(vocabulary.error) && <p role="alert">{vocabulary.error}</p>}
      </section>
      {examples ? (
        <section className={style.panel} aria-label="原稿の用例">
          <h2 className={style.heading}>「{examples.query}」の用例</h2>
          <p className={style.note}>
            検索した時点の原稿を巻・章・シーンの本文から文書ごとに1件まで表示します。旧稿と活用形は検索していません。
          </p>
          {examples.results.length === 0 && (
            <p className={style.note}>現在の原稿の検索では見つかりませんでした。作品で未使用という確認ではありません。</p>
          )}
          <ul className={style.list}>
            {examples.results.map(example => (
              <li key={example.filePath} className={style.listItem}>
                <p className={style.meta}>
                  <span>{example.title}</span>
                  <span>検索時点の版</span>
                  <span>{example.manuscriptRange ? `${example.manuscriptRange.start}–${example.manuscriptRange.end}` : '位置未確認'}</span>
                </p>
                <p className={style.quote}>{example.snippet}</p>
                <Button
                  type="button"
                  tone="outline"
                  size="control"
                  onClick={() =>
                    onOpen(example.filePath, {
                      keepReference: true,
                      range: example.manuscriptRange ?? null,
                      documentId: NATIVE_DOCUMENT_PATH.exec(example.filePath)?.[1],
                    })
                  }
                >
                  {example.manuscriptRange ? '該当箇所を開く' : '原稿を開く（位置未確認）'}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className={style.panel} aria-label="保存した表現">
        <h2 className={style.heading}>保存した表現</h2>
        <Button type="button" tone="outline" size="control" onClick={() => read(0)}>
          再読み込み
        </Button>
        {list?.total === 0 && <p className={style.note}>保存した表現はありません。</p>}
        <ul className={style.list}>
          {list?.entries.map(entry => (
            <li key={entry.id} className={style.listItem}>
              <p className={style.meta}>
                <strong>{entry.expression}</strong>
                <ProposalMarker subject={{ kind: 'vocabulary', id: entry.id }} label={entry.expression} />
                {entry.rating !== undefined && <span>{ratingLabels[entry.rating]}</span>}
              </p>
              {entry.memo !== undefined && <p className={style.quote}>{entry.memo}</p>}
              {entry.source ? <SourceQuote source={entry.source} /> : <p className={style.note}>出典なし</p>}
              <Button
                type="button"
                tone="outline"
                size="control"
                disabled={!searchable(entry.expression)}
                onClick={() => search(entry.expression)}
              >
                用例を探す
              </Button>
              {entry.source?.title !== undefined && (
                <Button
                  type="button"
                  tone="outline"
                  size="control"
                  onClick={() => {
                    const source = entry.source;
                    if (!source) return;
                    onOpen(`documents/${source.documentId}.md`, {
                      documentId: source.documentId,
                      keepReference: true,
                      ...(source.state === 'current' && source.quote !== undefined
                        ? {
                            range: {
                              revision: { kind: 'id', value: source.revisionId },
                              start: source.fromUtf16,
                              end: source.toUtf16,
                              quote: source.quote,
                            },
                          }
                        : { range: null }),
                    });
                  }}
                >
                  原稿を開く
                </Button>
              )}
              {Boolean(canChange) && (
                <Button type="button" tone="outline" size="control" disabled={busy} onClick={() => vocabulary.remove(entry.id)}>
                  解除
                </Button>
              )}
            </li>
          ))}
        </ul>
        {list && list.entries.length < list.total && (
          <Button type="button" tone="outline" size="control" onClick={() => read(list.entries.length)}>
            さらに表示
          </Button>
        )}
      </section>
    </aside>
  );
}

/** The same vocabulary draft/save contract, used for selected or manually entered expressions. */
export function VocabularySaveDialog({ vocabulary, onClose }: { vocabulary: Vocabulary; onClose: (saved: boolean) => void }) {
  const dialog = useShownModal();
  const form = useId();
  const { draft, setDraft, busy } = vocabulary;
  const expressionExcess = codePointLimitMessage(draft.expression, VOCABULARY_EXPRESSION_MAX_LENGTH);
  return (
    <Modal
      ref={dialog}
      size="form"
      title="語彙庫に表現を登録"
      dismiss={busy ? 'none' : 'request'}
      onClose={event => onClose(event.currentTarget.returnValue === 'saved')}
      footer={
        <>
          <Button type="button" tone="outline" size="control" disabled={busy} onClick={() => dialog.current?.close()}>
            キャンセル
          </Button>
          <Button type="submit" form={form} tone="primary" size="control" disabled={busy || !draft.expression.trim() || !!expressionExcess}>
            語彙庫に保存
          </Button>
        </>
      }
    >
      <form
        id={form}
        className={style.form}
        onSubmit={event => {
          event.preventDefault();
          if (!busy && !expressionExcess && draft.expression.trim())
            void vocabulary.save().then(saved => {
              if (saved) dialog.current?.close('saved');
            });
        }}
      >
        <label className={style.label}>
          表現
          <TextInput
            value={draft.expression}
            disabled={busy}
            maxCodePoints={VOCABULARY_EXPRESSION_MAX_LENGTH}
            onChange={event => setDraft({ ...draft, expression: event.target.value })}
          />
        </label>
        {expressionExcess && <p role="alert">表現は{expressionExcess}</p>}
        <fieldset className={style.form}>
          <legend className={style.label}>評価（任意）</legend>
          {(['like', 'avoid', ''] as const).map(rating => (
            <label key={rating || 'none'} className={style.label}>
              <input
                type="radio"
                name={form}
                value={rating}
                disabled={busy}
                checked={draft.rating === rating}
                onChange={() => setDraft({ ...draft, rating })}
              />
              {rating ? ratingLabels[rating] : '保存だけ'}
            </label>
          ))}
        </fieldset>
        <label className={style.label}>
          メモ（任意）
          <TextArea
            value={draft.memo}
            disabled={busy}
            maxCodePoints={VOCABULARY_MEMO_MAX_LENGTH}
            onChange={event => setDraft({ ...draft, memo: event.target.value })}
          />
        </label>
        <p className={style.note}>
          {draft.source ? `出典: ${draft.source.title}「${draft.source.quote}」` : (draft.sourceNotice ?? '出典なし')}
        </p>
        <p className={style.note}>
          「好き」「避けたい」と評価した表現とメモは、この作品の執筆文脈の取得対象です。原稿を自動で変更することはありません。
        </p>
        {Boolean(vocabulary.writeError) && <p role="alert">{vocabulary.writeError}</p>}
      </form>
    </Modal>
  );
}
