import type { ChangeSet } from '@codexia/persistence-contracts';
import { useSelector } from '@xstate/react';
import { createContext, type ReactNode, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../../ui/Button';
import { StatusMessage } from '../../ui/StatusMessage';
import { changeActor, OperationDiff, operationIdentity, operationLabel, operationTarget, statusLabel } from '../change-set-operation-view';
import { reviewNeedsRefresh } from '../native-review-machine';
import type { NativeReviewActor } from '../useNativeReview';
import { ChangeSetDecision } from './ChangeSetDecision';
import {
  decidableNearSubject,
  indexBySubject,
  operationSubjects,
  otherOperationCount,
  type ProposalSubject,
  subjectKey,
} from './change-set-subjects';
import { manuscriptMarks } from './manuscript-marks';
import * as styles from './SubjectProposals.css';
import type { PendingProposals } from './usePendingProposals';

interface OpenTarget {
  subject: ProposalSubject;
  label: string;
  ids: string[];
  invoker: HTMLElement;
}

interface SubjectProposalsValue {
  proposals: PendingProposals;
  count(subject: ProposalSubject): number;
  open(subject: ProposalSubject, label: string, invoker: HTMLElement, changeSetId?: string): void;
}

const SubjectProposalsContext = createContext<SubjectProposalsValue | null>(null);

/** 文書ごとに提案があるかを示す小さなマーカー。提案がなければ何も描かない。 */
export function ProposalMarker({ subject, label, tabIndex }: { subject: ProposalSubject; label: string; tabIndex?: number }) {
  const context = useContext(SubjectProposalsContext);
  const count = context?.count(subject) ?? 0;
  if (!context || count === 0) return null;
  return (
    <button
      type="button"
      className={styles.marker}
      tabIndex={tabIndex}
      aria-haspopup="dialog"
      aria-label={`${label}への提案${count}件を確認`}
      data-subject-kind={subject.kind}
      data-subject-id={subject.id}
      onClick={event => {
        event.stopPropagation();
        context.open(subject, label, event.currentTarget);
      }}
    >
      提案 {count}
    </button>
  );
}

const CAPPED_NOTICE = '対象近傍の提案は直近100件の範囲で確認しています。';

/** 全対象に共通する取得状態・上限と、全体一覧への導線。対象ごとの表示がない理由をここで区別する。 */
export function ProposalReadStatus({ onOpenList }: { onOpenList(): void }) {
  const proposals = useContext(SubjectProposalsContext)?.proposals;
  if (!proposals) return null;
  const { state, changeSets, capped } = proposals;
  if (state === 'ready' && changeSets.length === 0 && !capped) return null;
  return (
    <span className={styles.bar} role="status">
      {state === 'loading' && <span>提案を確認中</span>}
      {state === 'error' && (
        <>
          <span>提案を確認できません</span>
          <Button type="button" tone="chrome" size="dense" onClick={proposals.refresh}>
            再確認
          </Button>
        </>
      )}
      <Button type="button" tone="chrome" size="dense" title={capped ? CAPPED_NOTICE : undefined} onClick={onOpenList}>
        {state !== 'ready'
          ? '提案一覧'
          : capped
            ? `未確認の提案 ${changeSets.length}件（直近100件内）`
            : `未確認の提案 ${changeSets.length}件`}
      </Button>
    </span>
  );
}

export interface SubjectMarkerMount {
  element: HTMLElement;
  subject: ProposalSubject;
  label: string;
}

/** 開いている原稿の余白へ置く位置と、その位置からカードを開く操作。 */
export function useManuscriptProposals(open: { documentId: string; title: string; revisionId: string; length: number; clean: boolean }) {
  const context = useContext(SubjectProposalsContext);
  const changeSets = context?.proposals.changeSets;
  const { documentId, revisionId, length, clean } = open;
  const marks = useMemo(
    () => manuscriptMarks(changeSets ?? [], { documentId, revisionId, length, clean }),
    [changeSets, documentId, revisionId, length, clean],
  );
  return {
    marks,
    open: (changeSetId: string, invoker: HTMLElement) =>
      context?.open({ kind: 'document', id: documentId }, open.title, invoker, changeSetId),
  };
}

export function SubjectProposalsProvider({
  projectId,
  proposals,
  review,
  mounts,
  canWrite,
  blockedReason,
  onOpenReview,
  onOpenWorkspace,
  children,
}: {
  projectId: string;
  proposals: PendingProposals;
  review: NativeReviewActor | null;
  /** moduleが所有するDOMへ置くマーカー。 */
  mounts: readonly SubjectMarkerMount[];
  canWrite: boolean;
  /** 未保存の原稿など、この画面の状態から適用できない理由。 */
  blockedReason(changeSet: ChangeSet): string | undefined;
  onOpenReview(changeSetId: string, invoker: HTMLElement): void;
  onOpenWorkspace(changeSetId: string, operation: number | null): void;
  children: ReactNode;
}) {
  const [target, setTarget] = useState<OpenTarget | null>(null);
  // 別の作品へ移ったカードは閉じる。
  useEffect(() => setTarget(null), [projectId]);
  const index = useMemo(() => indexBySubject(proposals.changeSets), [proposals.changeSets]);
  const value = useMemo<SubjectProposalsValue>(
    () => ({
      proposals,
      count: subject => index.get(subjectKey(subject))?.length ?? 0,
      open: (subject, label, invoker, changeSetId) => {
        const ids = (index.get(subjectKey(subject)) ?? []).map(item => item.id);
        if (changeSetId) ids.sort((left, right) => Number(right === changeSetId) - Number(left === changeSetId));
        const first = ids[0];
        if (!first) return;
        // 狭い画面では固定カードを出さず、一覧の確認面を使う。
        if (window.innerWidth < 640) onOpenReview(first, invoker);
        else setTarget({ subject, label, ids, invoker });
      },
    }),
    [index, proposals, onOpenReview],
  );
  return (
    <SubjectProposalsContext.Provider value={value}>
      {children}
      {mounts.map((mount, index) =>
        createPortal(
          <ProposalMarker subject={mount.subject} label={mount.label} />,
          mount.element,
          `${mount.subject.kind}:${mount.subject.id}:${index}`,
        ),
      )}
      {target !== null && review !== null && (
        <ProposalCard
          key={`${projectId}:${target.subject.kind}:${target.subject.id}:${target.ids.join()}`}
          projectId={projectId}
          review={review}
          target={target}
          capped={proposals.capped}
          canWrite={canWrite}
          blockedReason={blockedReason}
          onOpenWorkspace={onOpenWorkspace}
          onClose={() => setTarget(null)}
        />
      )}
    </SubjectProposalsContext.Provider>
  );
}

function place(card: HTMLElement, invoker: HTMLElement): void {
  const anchor = invoker.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = card;
  const gap = 8;
  const left = Math.max(gap, Math.min(anchor.left, window.innerWidth - width - gap));
  const below = anchor.bottom + gap;
  const top = below + height <= window.innerHeight - gap ? below : Math.max(gap, anchor.top - height - gap);
  card.style.left = `${left}px`;
  card.style.top = `${Math.min(top, Math.max(gap, window.innerHeight - height - gap))}px`;
}

function reasonOf(changeSet: ChangeSet): string | undefined {
  const reason = changeSet.provenance.details.reason;
  return typeof reason === 'string' && reason ? reason : undefined;
}

function ProposalCard({
  projectId,
  review,
  target,
  capped,
  canWrite,
  blockedReason,
  onOpenWorkspace,
  onClose,
}: {
  projectId: string;
  review: NativeReviewActor;
  target: OpenTarget;
  capped: boolean;
  canWrite: boolean;
  blockedReason(changeSet: ChangeSet): string | undefined;
  onOpenWorkspace(changeSetId: string, operation: number | null): void;
  onClose(): void;
}) {
  const titleId = useId();
  const card = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const [trial, setTrial] = useState(false);
  const [verified, setVerified] = useState<ReadonlySet<string>>(new Set());
  const snapshot = useSelector(review, state => state);
  const { detail, selectedId } = snapshot.context;
  const busy = snapshot.matches('working') || snapshot.matches('loading') || snapshot.matches('inspecting');
  const needsRefresh = reviewNeedsRefresh(snapshot);
  const id = target.ids[index] ?? '';
  const current = detail?.changeSet.id === id ? detail.changeSet : undefined;
  const message = selectedId === id ? snapshot.context.message : '';
  const inspect = () => review.send({ type: 'SELECT.REQUESTED', id });

  // 別の操作の実行中は受理されないため、完了してから一度だけ読み直す。
  const requested = useRef('');
  useEffect(() => {
    if (busy || requested.current === id) return;
    requested.current = id;
    review.send({ type: 'SELECT.REQUESTED', id });
  }, [busy, id, review]);

  useLayoutEffect(() => {
    const element = card.current;
    if (!element) return;
    element.showPopover();
    element.focus();
    return () => {
      // 作者がカード内にいた場合だけ起点へ戻す。
      const inside = element.contains(document.activeElement) || document.activeElement === document.body;
      if (inside && target.invoker.isConnected) target.invoker.focus();
    };
  }, [target]);

  useLayoutEffect(() => {
    if (card.current) place(card.current, target.invoker);
  });

  const move = (next: number) => {
    const nextId = target.ids[next];
    if (!nextId) return;
    setIndex(next);
    setVerified(new Set());
    setTrial(false);
  };
  const markVerified = useMemo(
    () => (operation: Parameters<typeof operationIdentity>[0]) =>
      setVerified(previous => new Set(previous).add(operationIdentity(operation))),
    [],
  );
  const inline = current ? decidableNearSubject(current, target.subject) : false;
  const unverified = current?.operations.some(
    operation =>
      (operation.type === 'document.save' || operation.type === 'document.restore') && !verified.has(operationIdentity(operation)),
  );
  const others = current ? otherOperationCount(current, target.subject) : 0;
  const reason = current ? reasonOf(current) : undefined;

  return (
    <div
      ref={card}
      popover="auto"
      role="dialog"
      aria-labelledby={titleId}
      tabIndex={-1}
      className={styles.card}
      onToggle={event => {
        if (event.newState === 'closed') onClose();
      }}
    >
      <header className={styles.header}>
        <h3 className={styles.title} id={titleId}>
          {target.label}への提案
        </h3>
        {target.ids.length > 1 && (
          <>
            <Button type="button" tone="outline" size="dense" disabled={busy || index === 0} onClick={() => move(index - 1)}>
              前の提案
            </Button>
            <span>
              {index + 1} / {target.ids.length}
            </span>
            <Button
              type="button"
              tone="outline"
              size="dense"
              disabled={busy || index === target.ids.length - 1}
              onClick={() => move(index + 1)}
            >
              次の提案
            </Button>
          </>
        )}
        <Button type="button" tone="outline" size="dense" onClick={() => card.current?.hidePopover()}>
          閉じる
        </Button>
      </header>
      {message ? (
        <StatusMessage frame="notice" role="status" tone={snapshot.matches('confirmed') ? 'success' : 'error'}>
          {message}
        </StatusMessage>
      ) : null}
      {Boolean(busy) && <p role="status">提案を確認しています。</p>}
      {!busy && (needsRefresh || current === undefined) && (
        <Button type="button" tone="outline" size="control" onClick={inspect}>
          最新状態を再確認
        </Button>
      )}
      {current !== undefined && (
        <>
          <p className={styles.facts}>
            {statusLabel(current.status)} · {changeActor(current)} · 変更記録の版 {current.version}
            {others > 0 ? ` · ほかの対象への変更 ${others}件` : ''}
          </p>
          {reason !== undefined && <p className={styles.facts}>提案理由: {reason}</p>}
          {current.operations.some(operation => operation.type === 'document.save' || operation.type === 'document.restore') && (
            <Button type="button" tone="outline" size="dense" aria-pressed={trial} onClick={() => setTrial(value => !value)}>
              完成形を試し読み
            </Button>
          )}
          {current.operations.map(operation => (
            <section key={operationIdentity(operation)}>
              <h4 className={styles.title}>{operationLabel(operation)}</h4>
              {!operationSubjects(operation).some(item => subjectKey(item) === subjectKey(target.subject)) && (
                <p className={styles.facts}>{operationTarget(operation)}</p>
              )}
              <OperationDiff
                projectId={projectId}
                operation={operation}
                operations={current.operations}
                onVerified={markVerified}
                view={trial ? 'final' : undefined}
              />
            </section>
          ))}
          {inline ? (
            <ChangeSetDecision
              status={current.status}
              canWrite={canWrite}
              busy={busy}
              needsRefresh={needsRefresh}
              applyBlocked={blockedReason(current)}
              decisionBlocked={unverified ? '変更前後を照合できるまで、ここでは承認できません。' : undefined}
              onAction={action => review.send({ type: 'ACTION', action })}
            />
          ) : (
            <p className={styles.facts}>
              {others > 0 || current.operations.length > 1
                ? 'この提案は分けて適用できません。全体を確認してから採否を決めてください。'
                : '変更前の値はここで照合できません。全体を確認してから採否を決めてください。'}
            </p>
          )}
        </>
      )}
      {Boolean(capped) && <p className={styles.facts}>{CAPPED_NOTICE}</p>}
      <Button
        type="button"
        tone="outline"
        size="control"
        onClick={() => {
          card.current?.hidePopover();
          const operation = current?.operations.findIndex(item =>
            operationSubjects(item).some(candidate => subjectKey(candidate) === subjectKey(target.subject)),
          );
          onOpenWorkspace(id, operation !== undefined && operation >= 0 ? operation : null);
        }}
      >
        ChangeSetを開く
      </Button>
    </div>
  );
}
