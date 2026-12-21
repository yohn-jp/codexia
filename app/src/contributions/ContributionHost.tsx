import {
  type BrowserEditorDocument,
  type BrowserModuleContext,
  type ChangeOperation,
  type ChangeProposal,
  type ModuleStatus,
  type SnapshotId,
  snapshotKey,
  type UiContribution,
} from '@codexia/contracts';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';
import { readActionChangeSet } from '../api-knowledge';
import { moduleBrowserLoaders } from '../generated/browser-modules';
import type { BrowserJournal, JournalProposalOwnership } from '../storage/journal';
import { Select } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './ContributionHost.css';
import { discoverableContributions, workspaceContributions } from './catalog';

const NATIVE_REVIEW_REFERENCE_ACTIONS = new Set([
  'publishing.episodes.propose',
  'publishing.shares.create',
  'publishing.shares.revoke',
  'nlp.updateExternalConsent',
]);

const SLOT_LABELS = {
  editor: '執筆ツール',
  dock: 'ドック',
  inspection: '確認',
  review: 'レビュー',
  settings: '設定',
} as const;

export function ContributionHost({
  projectId,
  authorScope,
  slot,
  contributions,
  modules,
  snapshot,
  refresh,
  journal,
  onProposalStored,
  onNativeChangeSetProposed,
  readCurrentEditor,
}: {
  projectId: string;
  authorScope: string;
  slot: UiContribution['slot'];
  contributions: UiContribution[];
  modules: ModuleStatus[];
  snapshot: SnapshotId;
  refresh: () => Promise<void>;
  journal: BrowserJournal | null;
  onProposalStored: () => void;
  onNativeChangeSetProposed: (projectId: string, changeSetId: string) => void;
  readCurrentEditor: () => BrowserEditorDocument | null;
}) {
  const visible = discoverableContributions(contributions, modules, slot);
  const [selection, setSelection] = useState('');
  const headingId = useId();
  const selectorId = useId();
  const selected = visible.find(item => item.id === selection);
  useEffect(() => {
    if (selection && !selected) setSelection('');
  }, [selection, selected]);
  if (visible.length === 0) return null;

  return (
    <section className={`contribution-host contribution-host-${slot} ${styles.host}`} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.heading}>
        {SLOT_LABELS[slot]}
      </h2>
      <label className="contribution-selector" htmlFor={selectorId}>
        <span>機能を選択</span>
        <Select id={selectorId} value={selected?.id ?? ''} onChange={event => setSelection(event.currentTarget.value)}>
          <option value="">選択してください</option>
          {visible.map(item => (
            <option key={item.id} value={item.id}>
              {item.title}（{item.module}）
            </option>
          ))}
        </Select>
      </label>
      {selected && (
        <MountedContribution
          key={selected.id}
          item={selected}
          projectId={projectId}
          authorScope={authorScope}
          snapshot={snapshot}
          refresh={refresh}
          journal={journal}
          onProposalStored={onProposalStored}
          onNativeChangeSetProposed={onNativeChangeSetProposed}
          readCurrentEditor={readCurrentEditor}
        />
      )}
    </section>
  );
}

export function MountedContribution({
  item,
  showTitle = true,
  projectId,
  authorScope,
  snapshot,
  refresh,
  journal,
  onProposalStored,
  onNativeChangeSetProposed,
  readCurrentEditor,
  readDocumentTitle,
  navigateDocument,
  keepAcrossSnapshots = false,
}: {
  item: UiContribution;
  showTitle?: boolean;
  projectId: string;
  authorScope: string;
  snapshot: SnapshotId | null;
  refresh: () => Promise<void>;
  journal: BrowserJournal | null;
  onProposalStored: () => void;
  onNativeChangeSetProposed: (projectId: string, changeSetId: string) => void;
  readCurrentEditor: () => BrowserEditorDocument | null;
  readDocumentTitle?: BrowserModuleContext['readDocumentTitle'];
  navigateDocument?: (path: string) => Promise<void>;
  keepAcrossSnapshots?: boolean;
}) {
  const elementRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const mountSnapshotId = !keepAcrossSnapshots && snapshot ? snapshotKey(snapshot) : null;
  const snapshotRef = useRef(snapshot);
  useLayoutEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);
  // Callback identities change with workspace render state. Refresh their values
  // without remounting a live module panel or discarding in-flight search results.
  // The module panel calls them after the effect that mounted it, so they follow the committed props, not the render.
  const hostCallbacksRef = useRef({
    readCurrentEditor,
    readDocumentTitle,
    navigateDocument,
    onProposalStored,
    onNativeChangeSetProposed,
    refresh,
  });
  useLayoutEffect(() => {
    hostCallbacksRef.current = {
      readCurrentEditor,
      readDocumentTitle,
      navigateDocument,
      onProposalStored,
      onNativeChangeSetProposed,
      refresh,
    };
  }, [readCurrentEditor, readDocumentTitle, navigateDocument, onProposalStored, onNativeChangeSetProposed, refresh]);

  useEffect(() => {
    let cancelled = false;
    let dispose: (() => void) | undefined;
    const controller = new AbortController();
    const getSnapshot = () => {
      const current = snapshotRef.current;
      if (!current || current.projectId !== projectId) throw new Error('作品の保存済みの版を読み込み中です。もう一度お試しください。');
      if (mountSnapshotId !== null && snapshotKey(current) !== mountSnapshotId)
        throw new Error('作品の版が変わりました。もう一度お試しください。');
      return current;
    };
    setError('');
    const loader = moduleBrowserLoaders[item.module];
    if (!loader) {
      setError('この機能のブラウザーパネルは選択中の Core プロファイルに含まれていません。');
      return;
    }

    void (async () => {
      try {
        const definition = await loader();
        const element = elementRef.current;
        if (!element || cancelled) return;
        const context: BrowserModuleContext = {
          projectId,
          get snapshot() {
            return getSnapshot();
          },
          signal: controller.signal,
          formClass: part => styles.browserPanelForm[part],
          readCurrentEditor: () => hostCallbacksRef.current.readCurrentEditor(),
          readDocumentTitle: path => hostCallbacksRef.current.readDocumentTitle?.(path),
          navigateDocument: navigateDocument
            ? async path => {
                if (controller.signal.aborted) throw new DOMException('Panel closed', 'AbortError');
                const navigate = hostCallbacksRef.current.navigateDocument;
                if (!navigate) throw new Error('Document navigation is unavailable.');
                await navigate(path);
              }
            : undefined,
          invoke: async (actionId, input) => {
            const snapshot = getSnapshot();
            const snapshotId = snapshotKey(snapshot);
            const result = await api.action(projectId, actionId, input, controller.signal, snapshot);
            if (controller.signal.aborted) throw new DOMException('Panel closed', 'AbortError');
            if (snapshotKey(result.snapshot) !== snapshotId || snapshotKey(getSnapshot()) !== snapshotId)
              throw new Error('作品の版が変わりました。もう一度お試しください。');
            const nativeReviewReference = NATIVE_REVIEW_REFERENCE_ACTIONS.has(actionId);
            if (result.ok && (nativeReviewReference || actionId === 'core.hierarchy.reorder')) {
              const changeSet = readActionChangeSet(result.data, nativeReviewReference);
              if (changeSet.projectId !== projectId) throw new Error('ChangeSet belongs to a different project.');
              hostCallbacksRef.current.onNativeChangeSetProposed(changeSet.projectId, changeSet.id);
            } else if (result.ok && result.proposals?.length) {
              if (!journal) throw new Error('Browser recovery storage is unavailable; the module proposal was not delivered to its panel.');
              for (const proposal of result.proposals) await journal.putProposal(snapshot.projectId, authorScope, proposal);
              if (result.proposals.length > 0) hostCallbacksRef.current.onProposalStored();
            }
            return result;
          },
          propose: async (operations: ChangeOperation[], evidence) => {
            const isCancelled = () => cancelled || controller.signal.aborted;
            const abortError = () => new DOMException('Panel closed', 'AbortError');
            if (isCancelled()) throw abortError();
            if (!journal) throw new Error('Browser recovery storage is unavailable; the module proposal was not delivered to its panel.');
            const snapshot = getSnapshot();
            const proposalJournal = journal;
            const ownedProposals = new Map<string, JournalProposalOwnership>();
            // A cancelled POST may already be durable in Core even if no reply arrived.
            // Once dispatch begins, the browser copy must survive for ID-based reconciliation.
            let submissionMayHaveReachedCore = false;
            const removeCancelledProposals = async () => {
              if (submissionMayHaveReachedCore) return;
              let removedAny = false;
              for (const [proposalId, ownership] of ownedProposals) {
                removedAny = (await proposalJournal.removeProposal(snapshot.projectId, authorScope, proposalId, ownership)) || removedAny;
                ownedProposals.delete(proposalId);
              }
              if (removedAny) hostCallbacksRef.current.onProposalStored();
            };
            const persistWhileActive = async (proposal: ChangeProposal) => {
              try {
                const ownership = await proposalJournal.putProposal(snapshot.projectId, authorScope, proposal);
                if (ownership) ownedProposals.set(proposal.id, ownership);
              } catch (cause) {
                if (!isCancelled()) throw cause;
                await removeCancelledProposals();
                throw abortError();
              }
              if (isCancelled()) {
                await removeCancelledProposals();
                throw abortError();
              }
            };

            const submitted: ChangeProposal = {
              // The cookie-owner proposals endpoint assigns "author" regardless of the browser request's source.
              // Keep the strict local journal identity identical to the server's canonical proposal.
              id: crypto.randomUUID(),
              snapshot,
              operations,
              source: 'author',
              ...(evidence ? { evidence } : {}),
            };
            await persistWhileActive(submitted);
            hostCallbacksRef.current.onProposalStored();
            if (isCancelled()) {
              await removeCancelledProposals();
              throw abortError();
            }

            let proposal: ChangeProposal;
            try {
              submissionMayHaveReachedCore = true;
              proposal = await api.propose(projectId, submitted, controller.signal);
            } catch (cause) {
              if (!isCancelled()) throw cause;
              await removeCancelledProposals();
              throw abortError();
            }
            if (isCancelled()) {
              await removeCancelledProposals();
              throw abortError();
            }

            await persistWhileActive(proposal);
            const ownership = ownedProposals.get(submitted.id);
            if (proposal.id !== submitted.id && ownership) {
              await proposalJournal.removeProposal(snapshot.projectId, authorScope, submitted.id, ownership);
              ownedProposals.delete(submitted.id);
              if (isCancelled()) {
                await removeCancelledProposals();
                throw abortError();
              }
            }
            hostCallbacksRef.current.onProposalStored();
            return proposal;
          },
          refresh: () => hostCallbacksRef.current.refresh(),
        };
        const cleanup = await definition.mount(item.id, element, context);
        if (cancelled) {
          cleanup?.();
        } else if (cleanup) {
          dispose = cleanup;
        }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : 'Contribution panel could not be loaded.');
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      dispose?.();
    };
  }, [authorScope, item.action, item.id, item.module, journal, projectId, mountSnapshotId]);

  return (
    <article className={`contribution-card ${styles.card}`} aria-label={item.title}>
      {showTitle ? <h3 className={styles.cardTitle}>{item.title}</h3> : null}
      {Boolean(error) && (
        <StatusMessage tone="error" data-kind="error" role="status">
          {error}
        </StatusMessage>
      )}
      <div ref={elementRef} data-contribution={item.id} />
    </article>
  );
}

/** A registered, enabled panel instance; mounting remains subject to the live host catalog. */
export function WorkspaceContribution(
  props: Parameters<typeof MountedContribution>[0] & {
    contributions: UiContribution[];
    modules: ModuleStatus[];
  },
) {
  const allowed = workspaceContributions(props.contributions, props.modules).some(
    item => item.id === props.item.id && item.module === props.item.module && item.action === props.item.action,
  );
  if (!allowed) return <p role="status">このパネルは利用できません。</p>;
  // This form opens with its setup heading; the workspace already names the Assistant panel.
  return <MountedContribution {...props} showTitle={props.item.id !== 'assistant.context'} />;
}
