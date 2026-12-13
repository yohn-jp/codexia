import type { KnowledgeNode, KnowledgeNodeId } from '@codexia/persistence-contracts';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PersistenceAnchorView, PersistenceNodeRead } from '../api';
import { api } from '../api';
import { ApiError } from '../api-error';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import { emptyKnowledgeDraft, type KnowledgeDraft } from './KnowledgeContextInspector';

/**
 * The Knowledge feature. It owns what the Knowledge panel reads and what the author does there: the browse list
 * (query, filters, pages), the selected node and its detail, the evidence linked to the node, the drafts of the
 * inspector forms, and the creation of a candidate.
 *
 * Reads are owned per semantic scope, not per endpoint:
 * - browse: `projectId` and the filters. A change abandons the list and the page request still waiting.
 * - detail of the selected node: `projectId` and `nodeId` (one read feeds the list fallback and the inspector).
 * - evidence of the selected node: `projectId`, `nodeId`, the open revision and the evidence load key.
 *
 * A result is applied only to the read that asked for it. A request that is abandoned is aborted when the
 * transport can abort it; aborting abandons the wait and never rolls back a write. Commands re-read through
 * `refresh()` and `reloadSelected()`, not through counters that an effect would have to notice.
 */
export interface KnowledgeScope {
  readonly authorScope: string;
  readonly projectId: string;
  /** The project record is loaded; writes need it. */
  readonly projectReady: boolean;
  readonly sessionBlocked: boolean;
}

export interface KnowledgeOpenDocument {
  readonly revisionId: string | undefined;
  /** The evidence load key of the open document; a new key asks for the evidence of the node again. */
  readonly evidenceLoadKey: number;
}

interface CreateIntent {
  projectId: string;
  id: KnowledgeNodeId;
  type: string;
  name: string;
  needsReconciliation: boolean;
}

const KNOWLEDGE_TYPES_WITH_LABELS = ['person', 'place', 'event', 'setting', 'term'];

export interface Knowledge {
  // browse
  readonly nodes: KnowledgeNode[];
  readonly query: string;
  readonly typeFilter: string;
  readonly statusFilter: string;
  readonly setQuery: (value: string) => void;
  readonly setTypeFilter: (value: string) => void;
  readonly setStatusFilter: (value: string) => void;
  readonly nextCursor: string | null;
  readonly complete: boolean;
  readonly listLoading: boolean;
  readonly pageLoading: boolean;
  readonly listError: string;
  readonly loadMore: () => void;
  /** Types the browse list holds beyond the built-in ones, for the filter. */
  readonly extraTypes: string[];
  // selection
  readonly nodeId: string;
  readonly selectedNode: KnowledgeNode | null;
  readonly select: (node: KnowledgeNode | null, id?: string) => void;
  readonly selectionError: string;
  readonly detail: PersistenceNodeRead | null;
  readonly detailError: string;
  readonly linkedEvidence: PersistenceAnchorView[] | null;
  readonly evidenceError: string;
  readonly draftKey: string | null;
  readonly draft: KnowledgeDraft | undefined;
  readonly updateDraft: (update: (draft: KnowledgeDraft) => KnowledgeDraft) => void;
  // commands
  readonly confirm: (node: KnowledgeNode) => Promise<boolean>;
  /** Reads the browse list, the detail and the evidence again. */
  readonly refresh: (from?: { projectId: string }) => void;
  /** The page returned or the open document was revalidated: reads the list and the evidence again. */
  readonly revalidate: () => void;
  /** Reads the detail and the evidence of the selected node again (after the inspector wrote). */
  readonly reloadSelected: (from: { projectId: string; nodeId: string }) => void;
  /** Keeps a node the inspector changed, and reads the list again. */
  readonly nodeChanged: (node: KnowledgeNode) => void;
  readonly merged: (target: KnowledgeNode, source: KnowledgeNode) => void;
  /** Why the last confirmation failed, for the project that is open. Owned here, not by the shared notice. */
  readonly writeError: string;
  // creation
  readonly create: {
    readonly name: string;
    readonly type: string;
    readonly setName: (value: string) => void;
    readonly setType: (value: string) => void;
    readonly pending: boolean;
    readonly uncertain: boolean;
    readonly error: string;
    readonly submit: (event: FormEvent<HTMLFormElement>) => Promise<void>;
  };
}

/** The evidence of a node that its author has not rejected. */
export function visibleNodeEvidence(evidence: readonly PersistenceAnchorView[], nodeId: string): PersistenceAnchorView[] {
  return evidence.filter(item => item.mentions.some(({ link }) => link.nodeId === nodeId && link.status !== 'rejected'));
}

export function useKnowledge(
  coordinator: WorkspaceAuthoringCoordinator,
  scope: KnowledgeScope,
  document: KnowledgeOpenDocument,
  report: { readonly notice: (message: string) => void },
): Knowledge {
  const { authorScope, projectId, projectReady, sessionBlocked } = scope;
  const { revisionId, evidenceLoadKey } = document;
  const { notice } = report;

  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [list, setList] = useState<{ nodes: KnowledgeNode[]; nextCursor: string | null; complete: boolean }>({
    nodes: [],
    nextCursor: null,
    complete: false,
  });
  const [listLoading, setListLoading] = useState(false);
  const [pageLoading, setPageLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [picked, setPicked] = useState<KnowledgeNode | null>(null);
  const [detailRead, setDetailRead] = useState<{ projectId: string; nodeId: string; read: PersistenceNodeRead } | null>(null);
  const [detailPending, setDetailPending] = useState(false);
  const [detailFailure, setDetailFailure] = useState<{ projectId: string; nodeId: string; message: string } | null>(null);
  const [evidenceRead, setEvidenceRead] = useState<{ projectId: string; nodeId: string; evidence: PersistenceAnchorView[] } | null>(null);
  const [evidenceFailure, setEvidenceFailure] = useState<{ projectId: string; nodeId: string; message: string } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, KnowledgeDraft>>({});
  const [name, setName] = useState('');
  const [type, setType] = useState('person');
  const [createError, setCreateError] = useState<{ projectId: string; message: string } | null>(null);
  const [createPending, setCreatePending] = useState(false);
  const [confirmError, setConfirmError] = useState<{ projectId: string; message: string } | null>(null);
  const [createUncertain, setCreateUncertain] = useState<{ projectId: string; nodeId: KnowledgeNodeId } | null>(null);
  const createIntentRef = useRef<CreateIntent | null>(null);

  // The project the feature is bound to. Writes that outlive it do not show their result in another project.
  const projectEpochRef = useRef(0);

  const browseRef = useRef<{ controller: AbortController; timer: number | null } | null>(null);
  const pageControllerRef = useRef<AbortController | null>(null);
  const detailControllerRef = useRef<AbortController | null>(null);
  const evidenceControllerRef = useRef<AbortController | null>(null);

  const stopBrowse = useCallback(() => {
    const running = browseRef.current;
    if (running) {
      if (running.timer !== null) window.clearTimeout(running.timer);
      running.controller.abort();
    }
    browseRef.current = null;
    pageControllerRef.current?.abort();
    pageControllerRef.current = null;
  }, []);

  const runBrowse = useCallback(
    (targetProject: string, filters: { q: string; type: string; status: string }, delayMs: number) => {
      stopBrowse();
      setPageLoading(false);
      setList({ nodes: [], nextCursor: null, complete: false });
      setListError('');
      if (!targetProject) {
        setListLoading(false);
        return;
      }
      setListLoading(true);
      const controller = new AbortController();
      const run = () => {
        void api
          .persistenceKnowledgePage(targetProject, filters, controller.signal)
          .then(result => {
            if (controller.signal.aborted || coordinator.isSessionBlocked()) return;
            setList({ nodes: result.nodes, nextCursor: result.nextCursor, complete: result.nextCursor === null });
            setListError('');
          })
          .catch((cause: unknown) => {
            if (!controller.signal.aborted) setListError(cause instanceof Error ? cause.message : 'Knowledge一覧を読み込めませんでした。');
          })
          .finally(() => {
            if (!controller.signal.aborted) setListLoading(false);
          });
      };
      const entry: { controller: AbortController; timer: number | null } = { controller, timer: null };
      browseRef.current = entry;
      if (delayMs > 0)
        entry.timer = window.setTimeout(() => {
          entry.timer = null;
          run();
        }, delayMs);
      else run();
    },
    [coordinator, stopBrowse],
  );
  const startBrowse = useCallback(
    (delayMs: number) => runBrowse(projectId, { q: query, type: typeFilter, status: statusFilter }, delayMs),
    [runBrowse, projectId, query, typeFilter, statusFilter],
  );
  // What the author has open now. Commands that finish later (a write that was sent earlier, an inspector that
  // has since been replaced) read this instead of the values their own render closed over.
  const liveRef = useRef({ projectId, nodeId: '', q: '', type: '', status: '' });
  useEffect(() => {
    liveRef.current = { projectId, nodeId, q: query, type: typeFilter, status: statusFilter };
  });
  const restartBrowse = useCallback(() => {
    const live = liveRef.current;
    runBrowse(live.projectId, { q: live.q, type: live.type, status: live.status }, 0);
  }, [runBrowse]);

  // The list follows its key: the project and the filters.
  useEffect(() => {
    if (sessionBlocked) return;
    startBrowse(200);
    return stopBrowse;
  }, [startBrowse, stopBrowse, sessionBlocked]);

  const loadMore = useCallback(() => {
    const cursor = list.nextCursor;
    if (!projectId || !cursor || pageLoading || !browseRef.current) return;
    const browse = browseRef.current;
    const controller = new AbortController();
    pageControllerRef.current = controller;
    // A new list read, a filter change or a project change abandons this page as well.
    const isCurrent = () => !controller.signal.aborted && browseRef.current === browse && !coordinator.isSessionBlocked();
    setPageLoading(true);
    void api
      .persistenceKnowledgePage(projectId, { q: query, type: typeFilter, status: statusFilter, cursor }, controller.signal)
      .then(result => {
        if (!isCurrent()) return;
        setList(current => ({
          nodes: [...current.nodes, ...result.nodes],
          nextCursor: result.nextCursor,
          complete: result.nextCursor === null,
        }));
        setListError('');
      })
      .catch((cause: unknown) => {
        if (isCurrent()) setListError(cause instanceof Error ? cause.message : 'Knowledge一覧を読み込めませんでした。');
      })
      .finally(() => {
        if (pageControllerRef.current === controller) pageControllerRef.current = null;
        if (isCurrent()) setPageLoading(false);
      });
  }, [coordinator, projectId, list.nextCursor, pageLoading, query, typeFilter, statusFilter]);

  // Another project has no node, no draft and no pending candidate of this one.
  useEffect(
    () => () => {
      projectEpochRef.current += 1;
      setNodeId('');
      setPicked(null);
      setList({ nodes: [], nextCursor: null, complete: false });
    },
    [projectId],
  );

  const listed = list.nodes.find(candidate => candidate.id === nodeId && candidate.projectId === projectId) ?? null;
  const pickedHere = picked?.id === nodeId && picked.projectId === projectId ? picked : null;
  const detailHere = detailRead?.projectId === projectId && detailRead.nodeId === nodeId ? detailRead.read : null;
  const detailNode = detailHere && detailHere.node.projectId === projectId && detailHere.node.id === nodeId ? detailHere.node : null;
  const selectedNode = listed ?? pickedHere ?? detailNode;
  // The detail is read again when the node the author sees changes version; the version of the detail itself is
  // not part of the key, or the read would ask for itself.
  const knownVersion = (listed ?? pickedHere)?.version;

  const runDetail = useCallback(
    (projectId: string, nodeId: string) => {
      detailControllerRef.current?.abort();
      detailControllerRef.current = null;
      if (!projectId || !nodeId) return;
      const controller = new AbortController();
      detailControllerRef.current = controller;
      setDetailFailure(null);
      setDetailPending(true);
      void api
        .persistenceNode(projectId, nodeId, controller.signal)
        .then(read => {
          if (controller.signal.aborted || coordinator.isSessionBlocked()) return;
          // A canonical evidence link can point outside the current browse page.
          if (read.node.projectId !== projectId || read.node.id !== nodeId) throw new Error('Knowledgeの識別情報が一致しません。');
          setDetailRead({ projectId, nodeId, read });
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted && !coordinator.isSessionBlocked())
            setDetailFailure({
              projectId,
              nodeId,
              message: cause instanceof Error ? cause.message : 'Knowledge詳細を読み込めませんでした。',
            });
        })
        .finally(() => {
          if (detailControllerRef.current === controller) {
            detailControllerRef.current = null;
            setDetailPending(false);
          }
        });
    },
    [coordinator],
  );
  const startDetail = useCallback(() => runDetail(projectId, nodeId), [runDetail, projectId, nodeId]);

  useEffect(() => {
    if (sessionBlocked) return;
    startDetail();
    return () => {
      detailControllerRef.current?.abort();
      detailControllerRef.current = null;
    };
  }, [startDetail, knownVersion, sessionBlocked]);

  const runEvidence = useCallback(
    (projectId: string, nodeId: string) => {
      evidenceControllerRef.current?.abort();
      evidenceControllerRef.current = null;
      setEvidenceRead(null);
      setEvidenceFailure(null);
      if (!projectId || !nodeId) return;
      const controller = new AbortController();
      evidenceControllerRef.current = controller;
      void api
        .persistenceNodeEvidence(projectId, nodeId, 500, controller.signal)
        .then(result => {
          if (controller.signal.aborted || coordinator.isSessionBlocked()) return;
          setEvidenceRead({ projectId, nodeId, evidence: result.evidence });
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted)
            setEvidenceFailure({ projectId, nodeId, message: cause instanceof Error ? cause.message : '根拠を読み込めませんでした。' });
        })
        .finally(() => {
          if (evidenceControllerRef.current === controller) evidenceControllerRef.current = null;
        });
    },
    [coordinator],
  );
  const startEvidence = useCallback(() => runEvidence(projectId, nodeId), [runEvidence, projectId, nodeId]);

  useEffect(() => {
    if (sessionBlocked) return;
    startEvidence();
    return () => {
      evidenceControllerRef.current?.abort();
      evidenceControllerRef.current = null;
    };
  }, [startEvidence, revisionId, evidenceLoadKey, sessionBlocked]);

  /** Reads the list, the detail and the evidence of what is open now. A caller from another project is ignored. */
  const refresh = useCallback(
    (from?: { projectId: string }) => {
      const live = liveRef.current;
      if (coordinator.isSessionBlocked() || (from && from.projectId !== live.projectId)) return;
      runBrowse(live.projectId, { q: live.q, type: live.type, status: live.status }, 0);
      runDetail(live.projectId, live.nodeId);
      runEvidence(live.projectId, live.nodeId);
    },
    [coordinator, runBrowse, runDetail, runEvidence],
  );

  /** The page returned or the open document was revalidated: reads the list and the evidence of what is open now. */
  const revalidate = useCallback(() => {
    const live = liveRef.current;
    if (coordinator.isSessionBlocked()) return;
    runBrowse(live.projectId, { q: live.q, type: live.type, status: live.status }, 0);
    runEvidence(live.projectId, live.nodeId);
  }, [coordinator, runBrowse, runEvidence]);

  /** Reads the detail and the evidence of the node `from` names, only if it is still the open node. */
  const reloadSelected = useCallback(
    (from: { projectId: string; nodeId: string }) => {
      const live = liveRef.current;
      if (coordinator.isSessionBlocked() || from.projectId !== live.projectId || from.nodeId !== live.nodeId) return;
      runDetail(live.projectId, live.nodeId);
      runEvidence(live.projectId, live.nodeId);
    },
    [coordinator, runDetail, runEvidence],
  );

  const select = useCallback(
    (node: KnowledgeNode | null, id?: string) => {
      setNodeId(node?.id ?? id ?? '');
      // A node that is only named by its id keeps the copy the author already picked, if it is that node.
      setPicked(current => (node ? (node.projectId === projectId ? node : null) : current?.id === id ? current : null));
    },
    [projectId],
  );

  const draftKey = selectedNode ? JSON.stringify([authorScope, selectedNode.projectId, selectedNode.id]) : null;
  const updateDraft = useCallback(
    (update: (draft: KnowledgeDraft) => KnowledgeDraft) => {
      if (!draftKey) return;
      setDrafts(current => {
        const previous = current[draftKey] ?? emptyKnowledgeDraft;
        const next = update(previous);
        return next === previous ? current : { ...current, [draftKey]: next };
      });
    },
    [draftKey],
  );

  const confirm = useCallback(
    async (node: KnowledgeNode): Promise<boolean> => {
      if (!projectReady) return false;
      const epoch = projectEpochRef.current;
      try {
        const result = await api.savePersistenceNode(projectId, node.id, {
          type: node.type,
          name: node.name,
          attributes: node.attributes,
          status: 'confirmed',
          expectedVersion: node.version,
        });
        // The write is sent; what the author sees follows only the project that is still open.
        if (projectEpochRef.current !== epoch) return false;
        // The detail is read again by its own key when the version of the node changes.
        setPicked(current =>
          current ? (current.id === node.id ? result.node : current) : liveRef.current.nodeId === node.id ? result.node : current,
        );
        restartBrowse();
        setConfirmError(null);
        notice(`Knowledge「${result.node.name}」を確定しました。`);
        return true;
      } catch (cause) {
        if (projectEpochRef.current === epoch)
          setConfirmError({ projectId, message: cause instanceof Error ? cause.message : 'Knowledgeを確定できませんでした。' });
        return false;
      }
    },
    [projectReady, projectId, restartBrowse, notice],
  );

  // The inspector that wrote names its node; a write that finishes after the author moved on changes nothing shown.
  const nodeChanged = useCallback(
    (node: KnowledgeNode) => {
      const live = liveRef.current;
      if (node.projectId !== live.projectId || node.id !== live.nodeId) return;
      setPicked(node);
      restartBrowse();
    },
    [restartBrowse],
  );
  const merged = useCallback(
    (target: KnowledgeNode, source: KnowledgeNode) => {
      const live = liveRef.current;
      if (source.projectId !== live.projectId || source.id !== live.nodeId) return;
      setPicked(target);
      setNodeId(target.id);
      restartBrowse();
      notice('Knowledgeを統合しました。');
    },
    [restartBrowse, notice],
  );

  const submit = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      const trimmed = name.trim();
      if (!projectReady || !trimmed) return;
      const epoch = projectEpochRef.current;
      const stillHere = () => projectEpochRef.current === epoch;
      setCreateError(null);
      const currentIntent = createIntentRef.current;
      const intent: CreateIntent =
        currentIntent && currentIntent.projectId === projectId && currentIntent.type === type && currentIntent.name === trimmed
          ? currentIntent
          : { projectId, id: crypto.randomUUID() as KnowledgeNodeId, type, name: trimmed, needsReconciliation: false };
      createIntentRef.current = intent;
      setCreatePending(true);
      const complete = (node: KnowledgeNode): void => {
        if (!stillHere()) return;
        createIntentRef.current = null;
        setCreateUncertain(null);
        setNodeId(node.id);
        setPicked(node);
        restartBrowse();
        setName('');
        notice('Knowledge候補を保存しました。内容を確認してから確定してください。');
      };
      const matchesIntent = (node: KnowledgeNode): boolean =>
        node.projectId === intent.projectId &&
        node.id === intent.id &&
        node.type === intent.type &&
        node.name === intent.name &&
        node.status === 'proposed' &&
        Object.keys(node.attributes).length === 0;
      const reportCreateError = (message: string): void => {
        if (stillHere()) setCreateError({ projectId: intent.projectId, message });
      };
      const markUncertain = (): void => {
        if (stillHere()) setCreateUncertain({ projectId: intent.projectId, nodeId: intent.id });
      };
      const clearUncertain = (): void => {
        if (stillHere()) setCreateUncertain(null);
      };
      try {
        if (intent.needsReconciliation) {
          let existing: KnowledgeNode | null = null;
          try {
            ({ node: existing } = await api.persistenceNode(intent.projectId, intent.id));
          } catch (cause) {
            if (!(cause instanceof ApiError) || cause.status !== 404) {
              markUncertain();
              reportCreateError('保存結果を確認できません。入力を保ったまま、同じ候補の保存結果を再確認してください。');
              return;
            }
          }
          if (existing) {
            if (matchesIntent(existing)) complete(existing);
            else {
              markUncertain();
              reportCreateError('保存結果が入力内容と一致しません。候補を変更せず、保存結果を再確認してください。');
            }
            return;
          }
          intent.needsReconciliation = false;
          clearUncertain();
        }
        const result = await api.savePersistenceNode(intent.projectId, intent.id, {
          type: intent.type,
          name: intent.name,
          attributes: {},
          status: 'proposed',
          expectedVersion: null,
        });
        complete(result.node);
      } catch (cause) {
        intent.needsReconciliation = true;
        markUncertain();
        const saveMessage = cause instanceof Error ? cause.message : 'Knowledgeを保存できませんでした。';
        try {
          const { node } = await api.persistenceNode(intent.projectId, intent.id);
          if (matchesIntent(node)) complete(node);
          else reportCreateError('保存結果が入力内容と一致しません。候補を変更せず、保存結果を再確認してください。');
        } catch (readError) {
          if (readError instanceof ApiError && readError.status === 404) {
            intent.needsReconciliation = false;
            clearUncertain();
            reportCreateError(saveMessage);
          } else {
            reportCreateError('保存結果を確認できません。入力を保ったまま、同じ候補の保存結果を再確認してください。');
          }
        }
      } finally {
        setCreatePending(false);
      }
    },
    [name, type, projectId, projectReady, restartBrowse, notice],
  );

  const extraTypes = useMemo(
    () => [...new Set(list.nodes.map(node => node.type))].filter(candidate => !KNOWLEDGE_TYPES_WITH_LABELS.includes(candidate)).sort(),
    [list.nodes],
  );

  const evidenceHere = evidenceRead?.projectId === projectId && evidenceRead.nodeId === nodeId ? evidenceRead.evidence : null;
  const evidenceFailed = evidenceFailure?.projectId === projectId && evidenceFailure.nodeId === nodeId ? evidenceFailure.message : '';
  const detailFailed = detailFailure?.projectId === projectId && detailFailure.nodeId === nodeId ? detailFailure.message : '';

  return {
    nodes: list.nodes,
    query,
    typeFilter,
    statusFilter,
    setQuery,
    setTypeFilter,
    setStatusFilter,
    nextCursor: list.nextCursor,
    complete: list.complete,
    listLoading,
    pageLoading,
    listError,
    loadMore,
    extraTypes,
    nodeId,
    selectedNode,
    select,
    // A node that cannot be read is a failure only while nothing of it is known.
    selectionError: selectedNode ? '' : detailFailed,
    // While the detail is read again, the inspector shows none: a write must not use the version of the old read.
    detail: detailPending ? null : detailHere,
    detailError: detailFailed,
    linkedEvidence: evidenceHere,
    evidenceError: evidenceFailed,
    draftKey,
    draft: draftKey ? drafts[draftKey] : undefined,
    updateDraft,
    confirm,
    refresh,
    revalidate,
    reloadSelected,
    nodeChanged,
    merged,
    writeError: confirmError?.projectId === projectId ? confirmError.message : '',
    create: {
      name,
      type,
      setName,
      setType,
      pending: createPending,
      uncertain: createUncertain?.projectId === projectId,
      error: createError?.projectId === projectId ? createError.message : '',
      submit,
    },
  };
}
