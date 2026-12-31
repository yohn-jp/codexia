import {
  type BrowserEditorDocument,
  type BrowserModuleContext,
  type BrowserSelectionRevisionRequest,
  type ModuleStatus,
  type SnapshotId,
  type SubjectReference,
  snapshotKey,
  type UiContribution,
} from '@codexia/contracts';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';
import { readActionChangeSet } from '../api-knowledge';
import { moduleBrowserLoaders } from '../generated/browser-modules';
import { useSessionPrincipal } from '../session-access';
import { Button } from '../ui/Button';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './ContributionHost.css';
import { workspaceContributions } from './catalog';

const NATIVE_REVIEW_REFERENCE_ACTIONS = new Set(['publishing.episodes.propose', 'publishing.shares.create', 'publishing.shares.revoke']);

export function MountedContribution({
  item,
  projectId,
  snapshot,
  refresh,
  onNativeChangeSetProposed,
  readCurrentEditor,
  readManuscript,
  revealManuscript,
  readDocumentTitle,
  navigateDocument,
  openKnowledgeSearch,
  listDocuments,
  resolveDocumentPath,
  mountProposalMarker,
  openSubject,
  entityRequest,
  selectionRevision,
  consumeSelectionRevision,
  keepAcrossSnapshots = false,
  flagStaleResults = false,
  writesFromRead = false,
  memory,
}: {
  item: UiContribution;
  projectId: string;
  snapshot: SnapshotId | null;
  refresh: () => Promise<void>;
  onNativeChangeSetProposed: (projectId: string, changeSetId: string) => void;
  readCurrentEditor: () => BrowserEditorDocument | null;
  readManuscript?: BrowserModuleContext['readManuscript'];
  revealManuscript?: BrowserModuleContext['revealManuscript'];
  readDocumentTitle?: BrowserModuleContext['readDocumentTitle'];
  navigateDocument?: BrowserModuleContext['navigateDocument'];
  openKnowledgeSearch?: BrowserModuleContext['openKnowledgeSearch'];
  listDocuments?: BrowserModuleContext['listDocuments'];
  resolveDocumentPath?: BrowserModuleContext['resolveDocumentPath'];
  mountProposalMarker?: BrowserModuleContext['mountProposalMarker'];
  openSubject?: (subject: SubjectReference) => void;
  /** A new object is a new request, also for the same entity. */
  entityRequest?: { readonly entityId: string };
  selectionRevision?: BrowserSelectionRevisionRequest;
  consumeSelectionRevision?: (request: BrowserSelectionRevisionRequest) => void;
  keepAcrossSnapshots?: boolean;
  /** The panel keeps showing what it read; say so once the work has moved past the version of its last request. */
  flagStaleResults?: boolean;
  /** The panel writes back what it read (forms, lists): it may not act on a version other than the one it was read at. */
  writesFromRead?: boolean;
  memory?: BrowserModuleContext['memory'];
}) {
  const elementRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [resultSnapshotId, setResultSnapshotId] = useState('');
  // The version the panel was mounted at. A newer version does not remount it, so inputs and results stay.
  const [basis, setBasis] = useState(snapshot);
  if (basis === null && snapshot !== null) setBasis(snapshot);
  const mountSnapshotId = keepAcrossSnapshots || !basis ? null : snapshotKey(basis);
  const outdated = mountSnapshotId !== null && snapshot !== null && snapshotKey(snapshot) !== mountSnapshotId;
  // Set by the user's own input or click in the panel. An untouched panel has nothing to lose and is read again.
  const touchedRef = useRef(false);
  const basisRef = useRef(basis);
  useLayoutEffect(() => {
    basisRef.current = basis;
  }, [basis]);
  useEffect(() => {
    if (outdated && !touchedRef.current) setBasis(snapshot);
  }, [outdated, snapshot]);
  useEffect(() => {
    const element = elementRef.current;
    const touch = () => {
      touchedRef.current = true;
    };
    const events = ['input', 'change', 'click'] as const;
    for (const type of events) element?.addEventListener(type, touch, true);
    return () => {
      for (const type of events) element?.removeEventListener(type, touch, true);
    };
  }, []);
  const snapshotRef = useRef(snapshot);
  const snapshotControllerRef = useRef<AbortController | null>(null);
  const editorListeners = useRef(new Set<() => void>());
  const revisionListener = useRef<((request: BrowserSelectionRevisionRequest) => void) | undefined>(undefined);
  const pendingRevision = useRef(selectionRevision);
  const consumeRevision = useRef(consumeSelectionRevision);
  useLayoutEffect(() => {
    consumeRevision.current = consumeSelectionRevision;
    pendingRevision.current = selectionRevision;
    if (selectionRevision && revisionListener.current) {
      revisionListener.current(selectionRevision);
      pendingRevision.current = undefined;
      consumeSelectionRevision?.(selectionRevision);
    }
  }, [selectionRevision, consumeSelectionRevision]);
  const entityListeners = useRef(new Set<(entityId: string) => void>());
  const entityRequestRef = useRef(entityRequest);
  useLayoutEffect(() => {
    entityRequestRef.current = entityRequest;
    if (entityRequest) for (const listener of entityListeners.current) listener(entityRequest.entityId);
  }, [entityRequest]);
  useLayoutEffect(() => {
    snapshotRef.current = snapshot;
    // Keep touched inputs mounted, but retire reads tied to the old version.
    if (outdated) snapshotControllerRef.current?.abort();
  }, [snapshot, outdated]);
  const principal = useSessionPrincipal();
  const role = principal?.role;
  const permissions =
    principal?.role === 'member' ? principal.projects.find(project => project.projectId === projectId)?.permissions.join(' ') : undefined;
  const scope = useId();
  // Modules mark a control with the action it calls. For an additional user, only the server's list shows it;
  // the owner is unrestricted. The server checks every operation again.
  useLayoutEffect(() => {
    if (role === 'owner') return;
    const controller = new AbortController();
    // A constructed stylesheet, because the content security policy refuses injected style elements.
    const sheet = new CSSStyleSheet();
    const show = (actionIds: readonly string[]) => {
      const allowed = actionIds.map(id => `[data-action="${CSS.escape(id)}"]`).join(',');
      sheet.replaceSync(
        `[data-actions-scope="${CSS.escape(scope)}"] [data-action]${allowed && `:not(${allowed})`} { display: none !important; }`,
      );
    };
    show([]);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    if (role === 'member') {
      api.actionIds(projectId, controller.signal).then(show, () => {
        if (!controller.signal.aborted) setError('実行できる操作を確認できないため、操作ボタンを表示できません。');
      });
    }
    return () => {
      controller.abort();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
    };
  }, [role, permissions, projectId, scope]);
  // Callback identities change with workspace render state. Refresh their values
  // without remounting a live module panel or discarding in-flight search results.
  // The module panel calls them after the effect that mounted it, so they follow the committed props, not the render.
  const hostCallbacksRef = useRef({
    readCurrentEditor,
    readManuscript,
    revealManuscript,
    readDocumentTitle,
    navigateDocument,
    openKnowledgeSearch,
    listDocuments,
    resolveDocumentPath,
    mountProposalMarker,
    openSubject,
    onNativeChangeSetProposed,
    refresh,
  });
  useLayoutEffect(() => {
    hostCallbacksRef.current = {
      readCurrentEditor,
      readManuscript,
      revealManuscript,
      readDocumentTitle,
      navigateDocument,
      openKnowledgeSearch,
      listDocuments,
      resolveDocumentPath,
      mountProposalMarker,
      openSubject,
      onNativeChangeSetProposed,
      refresh,
    };
  }, [
    readCurrentEditor,
    readManuscript,
    revealManuscript,
    readDocumentTitle,
    navigateDocument,
    openKnowledgeSearch,
    listDocuments,
    resolveDocumentPath,
    mountProposalMarker,
    openSubject,
    onNativeChangeSetProposed,
    refresh,
  ]);
  useLayoutEffect(() => {
    for (const listener of editorListeners.current) listener();
  }, [readCurrentEditor]);

  useEffect(() => {
    // A panel bound to a version is mounted once the first snapshot has arrived.
    if (!keepAcrossSnapshots && mountSnapshotId === null) return;
    touchedRef.current = false;
    const mountSnapshot = basisRef.current;
    let cancelled = false;
    let dispose: (() => void) | undefined;
    const controller = new AbortController();
    const snapshotController = writesFromRead ? new AbortController() : undefined;
    if (snapshotController) {
      snapshotControllerRef.current = snapshotController;
      if (mountSnapshotId !== null && snapshotRef.current && snapshotKey(snapshotRef.current) !== mountSnapshotId)
        snapshotController.abort();
    }
    const getSnapshot = () => {
      const current = snapshotRef.current;
      if (!current || current.projectId !== projectId) throw new Error('作品の保存済みの版を読み込み中です。もう一度お試しください。');
      if (writesFromRead && mountSnapshotId !== null && snapshotKey(current) !== mountSnapshotId)
        throw new Error('作品の版が変わりました。最新の版を読み込んでから操作してください。');
      return current;
    };
    setError('');
    setResultSnapshotId('');
    const loader = moduleBrowserLoaders[item.module];
    if (!loader) {
      setError('この機能は現在の構成に含まれていないため、パネルを表示できません。');
      return;
    }

    void (async () => {
      try {
        const definition = await loader();
        const element = elementRef.current;
        if (!element || cancelled) return;
        const context: BrowserModuleContext = {
          projectId,
          // A panel that writes what it read renders against that version; `invoke` refuses a newer one.
          get snapshot() {
            return writesFromRead && mountSnapshot ? mountSnapshot : getSnapshot();
          },
          memory,
          signal: controller.signal,
          snapshotSignal: snapshotController?.signal,
          formClass: part => styles.browserPanelForm[part],
          readCurrentEditor: () => hostCallbacksRef.current.readCurrentEditor(),
          readManuscript: () => hostCallbacksRef.current.readManuscript?.() ?? null,
          revealManuscript: range => !controller.signal.aborted && (hostCallbacksRef.current.revealManuscript?.(range) ?? false),
          subscribeCurrentEditor: listener => {
            const listeners = editorListeners.current;
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          subscribeSelectionRevision: listener => {
            revisionListener.current = listener;
            const request = pendingRevision.current;
            if (request) {
              pendingRevision.current = undefined;
              listener(request);
              consumeRevision.current?.(request);
            }
            return () => {
              if (revisionListener.current === listener) revisionListener.current = undefined;
            };
          },
          readDocumentTitle: path => hostCallbacksRef.current.readDocumentTitle?.(path),
          listDocuments: () => hostCallbacksRef.current.listDocuments?.() ?? [],
          mountProposalMarker: (element, target) => hostCallbacksRef.current.mountProposalMarker?.(element, target) ?? (() => {}),
          resolveDocumentPath: async documentId => {
            const resolve = hostCallbacksRef.current.resolveDocumentPath;
            if (!resolve) throw new Error('この表示では文書を範囲に指定できません。');
            return resolve(documentId);
          },
          openSubject: openSubject
            ? subject => {
                if (!controller.signal.aborted) hostCallbacksRef.current.openSubject?.(subject);
              }
            : undefined,
          openKnowledgeSearch: openKnowledgeSearch
            ? query => {
                if (!controller.signal.aborted) hostCallbacksRef.current.openKnowledgeSearch?.(query);
              }
            : undefined,
          subscribeEntityRequest: listener => {
            const listeners = entityListeners.current;
            listeners.add(listener);
            if (entityRequestRef.current) listener(entityRequestRef.current.entityId);
            return () => listeners.delete(listener);
          },
          navigateDocument: navigateDocument
            ? async (path, options) => {
                if (controller.signal.aborted) throw new DOMException('Panel closed', 'AbortError');
                const navigate = hostCallbacksRef.current.navigateDocument;
                if (!navigate) throw new Error('この操作では文書を移動できません。');
                await navigate(path, options);
              }
            : undefined,
          invoke: async (actionId, input) => {
            const snapshot = getSnapshot();
            const snapshotId = snapshotKey(snapshot);
            setResultSnapshotId('');
            const result = await api.action(projectId, actionId, input, controller.signal, snapshot);
            if (controller.signal.aborted) throw new DOMException('Panel closed', 'AbortError');
            if (snapshotKey(result.snapshot) !== snapshotId || snapshotKey(getSnapshot()) !== snapshotId)
              throw new Error('作品の版が変わりました。もう一度お試しください。');
            setResultSnapshotId(snapshotId);
            const nativeReviewReference = NATIVE_REVIEW_REFERENCE_ACTIONS.has(actionId);
            if (result.ok && (nativeReviewReference || actionId === 'core.hierarchy.reorder')) {
              const changeSet = readActionChangeSet(result.data, nativeReviewReference);
              if (changeSet.projectId !== projectId) throw new Error('この変更セットは別の作品のものです。');
              hostCallbacksRef.current.onNativeChangeSetProposed(changeSet.projectId, changeSet.id);
            } else if (result.ok && result.changeSets?.length) {
              const [reference] = result.changeSets;
              if (reference.projectId !== projectId) throw new Error('この変更セットは別の作品のものです。');
              hostCallbacksRef.current.onNativeChangeSetProposed(reference.projectId, reference.id);
            }
            return result;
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
        if (!cancelled) setError(cause instanceof Error ? cause.message : 'パネルを読み込めませんでした。');
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      snapshotController?.abort();
      if (snapshotControllerRef.current === snapshotController) snapshotControllerRef.current = null;
      dispose?.();
    };
  }, [item.action, item.id, item.module, projectId, mountSnapshotId, keepAcrossSnapshots, writesFromRead, memory]);

  return (
    <article className={`contribution-card ${styles.card}`} aria-label={item.title}>
      {Boolean(error) && (
        <StatusMessage tone="error" data-kind="error" role="status">
          {error}
        </StatusMessage>
      )}
      {flagStaleResults && resultSnapshotId !== '' && snapshot !== null && snapshotKey(snapshot) !== resultSnapshotId && (
        <StatusMessage role="status">前回の検索の後に作品が更新されました。結果が古い可能性があります。再検索してください。</StatusMessage>
      )}
      {outdated ? (
        <>
          <StatusMessage role="status">
            {writesFromRead
              ? '作品が更新されました。このパネルは前の版の内容のため、ここからの操作は実行できません。必要な入力を控えて、最新の版を読み込んでください。'
              : '作品が更新されました。このパネルには前の版の結果が含まれる可能性があります。操作をやり直すか、最新の版を読み込んでください。'}
          </StatusMessage>
          <Button type="button" tone="outline" onClick={() => setBasis(snapshot)}>
            最新の版を読み込む（入力と結果は消えます）
          </Button>
        </>
      ) : null}
      {keepAcrossSnapshots || basis !== null ? null : <p>作品の保存済みの版を読み込んでいます。</p>}
      <div ref={elementRef} data-contribution={item.id} data-actions-scope={scope} />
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
  // The workspace panel header already names the panel; the module's own sections follow directly.
  return <MountedContribution {...props} />;
}
