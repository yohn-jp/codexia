import type { PersistenceDraftEntry } from '../storage/journal';
import type {
  AuthoringCoordinatorInput,
  AuthoringDocumentRead,
  AuthoringEvent,
  AuthoringJournal,
  AuthoringSaveActor,
  AuthoringSelection,
  OpenDocumentCommand,
  OpenDocumentResult,
  RevalidateDocumentResult,
  SelectDocumentCommand,
  SessionGuard,
} from './authoring-coordinator-contracts';
import { assertDocumentHead, type createSessionCommands, deriveOpenedSession, pendingSaveKey, sameDocument } from './authoring-session';
import type { PendingSave } from './draft-changes';
import type { PersistenceNavigationBlockReason, PersistenceSaveIdentity, PersistenceSaveProjection } from './persistence-save-machine';
import type { ActiveDocument } from './persistence-save-state';
import { EditedDuringProtectionError, readyTargetForApply } from './recovery-read';
import type { TransitionProtectionCommands } from './transition-protection';

type Writer = { key: string; release(): void; users: number };

export function createDocumentNavigation<TEvidence, TJournal extends AuthoringJournal>(dependencies: {
  authorScope: string;
  input: AuthoringCoordinatorInput<TEvidence, TJournal>;
  readJournal(): TJournal | null;
  readSession(): ActiveDocument<TEvidence> | null;
  writeSession(next: ActiveDocument<TEvidence> | null): void;
  readProjection(): PersistenceSaveProjection;
  isBlocked(): boolean;
  isDisposed(): boolean;
  capture(): SessionGuard;
  advanceSessionEpoch(): void;
  sessionCommands: ReturnType<typeof createSessionCommands<TEvidence>>;
  protection: TransitionProtectionCommands;
  machine: AuthoringSaveActor;
  pendingSaves: Map<string, PendingSave>;
  setSelection(next: AuthoringSelection | null): void;
  notify(): void;
  emit(event: AuthoringEvent): void;
  writer: {
    writerKey(identity: AuthoringSelection): string;
    getWriter(): Writer | null;
    setWriter(next: Writer | null): void;
    borrowWriter(key: string): Promise<Writer | null>;
    releaseWriterIfUnused(lease: Writer): void;
    canWriteDocument(): boolean;
  };
}) {
  const {
    authorScope,
    input,
    readJournal,
    readSession,
    writeSession,
    readProjection,
    isBlocked,
    isDisposed,
    capture,
    protection,
    machine,
    pendingSaves,
    setSelection,
    notify,
    emit,
    writer,
  } = dependencies;
  let selectionIntent = 0;
  let documentRead = 0;
  let pendingSelection: number | undefined;
  let loadingDocument = false;
  let releaseOpeningWriter: (() => void) | undefined;

  function setLoading(value: boolean): void {
    if (loadingDocument === value) return;
    loadingDocument = value;
    notify();
  }

  function releaseOpenWriter(): void {
    releaseOpeningWriter?.();
  }

  function beginSelection(): number {
    releaseOpenWriter();
    const intent = ++selectionIntent;
    if (pendingSelection !== undefined) {
      pendingSelection = undefined;
      setLoading(false);
    }
    return intent;
  }

  async function openDocument(
    command: OpenDocumentCommand,
    options: { isProjectCurrent(): boolean; signal?: AbortSignal },
    observed?: AuthoringDocumentRead,
  ): Promise<OpenDocumentResult> {
    const currentJournal = readJournal();
    const { projectId, documentId } = command;
    if (isDisposed() || isBlocked() || !currentJournal || !documentId) return { kind: 'dropped', blocked: null };
    if (!command.selection && pendingSelection !== undefined) return { kind: 'dropped', blocked: null };
    const intent = command.selection?.intent ?? selectionIntent;
    const readSequence = ++documentRead;
    const guard = capture();
    const isCurrent = () =>
      !isDisposed() &&
      !isBlocked() &&
      !options.signal?.aborted &&
      options.isProjectCurrent() &&
      readJournal() === currentJournal &&
      guard.isCurrent() &&
      intent === selectionIntent &&
      readSequence === documentRead;
    const source = readSession();
    let candidate: Writer | null = null;
    const releaseCandidate = () => {
      const lease = candidate;
      candidate = null;
      if (!lease) return;
      lease.users -= 1;
      writer.releaseWriterIfUnused(lease);
    };
    releaseOpenWriter();
    releaseOpeningWriter = releaseCandidate;
    options.signal?.addEventListener('abort', releaseCandidate, { once: true });
    const previousWriter = writer.getWriter();
    let blocked: PersistenceNavigationBlockReason | null = null;
    setLoading(true);
    emit({ type: 'document-read-started' });
    try {
      candidate = await writer.borrowWriter(writer.writerKey({ projectId, documentId }));
      if (!isCurrent()) return { kind: 'dropped', blocked: null };
      const readRecovery = () =>
        candidate ? currentJournal.getPersistenceDraft(projectId, documentId, authorScope) : Promise.resolve(undefined);
      const toTarget = (read: AuthoringDocumentRead, draft: PersistenceDraftEntry | undefined) => {
        if (!isCurrent()) return null;
        if (!read.revision) throw new Error('この文書にRevisionがありません。');
        assertDocumentHead(read, projectId, documentId);
        return { read, revision: read.revision, draft };
      };
      const readTarget = async () => {
        const [read, draft] = await Promise.all([input.readDocument(projectId, documentId, options.signal), readRecovery()]);
        return toTarget(read, draft);
      };
      const target = observed && candidate === previousWriter ? toTarget(observed, await readRecovery()) : await readTarget();
      if (!target) return { kind: 'dropped', blocked: null };
      const apply = (ready: typeof target): true => {
        const { read, revision, draft } = ready;
        const opened = deriveOpenedSession(read, revision, draft, input.initialEvidence(revision));
        writer.setWriter(candidate);
        dependencies.advanceSessionEpoch();
        setSelection({ projectId, documentId });
        if (opened.pending) pendingSaves.set(pendingSaveKey({ projectId, documentId }), opened.pending);
        else pendingSaves.delete(pendingSaveKey({ projectId, documentId }));
        machine.send({ type: 'RECOVERY.READY', identity: { projectId, documentId }, ...opened.ready });
        writeSession(opened.active);
        emit({
          type: 'document-opened',
          projectId,
          documentId,
          revision,
          intent: command.selection?.intent,
          replaceRoute: !command.selection || command.selection.replaceRoute,
          sameDocument: sameDocument(source, projectId, documentId),
          recovery: opened.recovery,
        });
        return true;
      };
      const applied = await readyTargetForApply({
        target,
        protect: command.selection
          ? async () => {
              const result = await protection.protectTransition({ intent, isCurrent });
              if (!result.allowed) blocked = result.reason;
              return result.allowed;
            }
          : undefined,
        confirm: () => {
          if (command.selection) return protection.confirmTransition();
          if (!source || source.document.id !== documentId) return true;
          const current = readSession();
          return Boolean(
            current &&
              (observed ? readProjection().settled : !readProjection().dirty) &&
              current.generation === source.generation &&
              current.revision.id === source.revision.id,
          );
        },
        readDraft: readRecovery,
        readTarget,
        isCurrent,
        apply,
      });
      return applied ? { kind: 'opened' } : { kind: 'dropped', blocked };
    } catch (error) {
      if (error instanceof EditedDuringProtectionError) return { kind: 'dropped', blocked: 'edited-during-protection' };
      return isCurrent() ? { kind: 'failed', error } : { kind: 'dropped', blocked };
    } finally {
      options.signal?.removeEventListener('abort', releaseCandidate);
      if (releaseOpeningWriter === releaseCandidate) releaseOpeningWriter = undefined;
      releaseCandidate();
      if (readSequence === documentRead) setLoading(false);
    }
  }

  async function revalidateOpenDocument(signal: AbortSignal, isProjectCurrent = () => true): Promise<RevalidateDocumentResult> {
    const captured = readSession();
    const currentJournal = readJournal();
    if (isDisposed() || isBlocked() || pendingSelection !== undefined || !captured) return { kind: 'dropped' };
    const guard = capture();
    const intent = selectionIntent;
    const readSequence = documentRead;
    const isCurrent = () =>
      !signal.aborted &&
      isProjectCurrent() &&
      guard.isCurrent() &&
      readJournal() === currentJournal &&
      intent === selectionIntent &&
      readSession()?.revision.id === captured.revision.id;
    const identity = { projectId: captured.document.projectId, documentId: captured.document.id };
    try {
      const read = await input.readDocument(identity.projectId, identity.documentId, signal);
      if (isBlocked() || !isCurrent() || readSequence !== documentRead || !read.revision) return { kind: 'dropped' };
      assertDocumentHead(read, identity.projectId, identity.documentId);
      const latest = readSession();
      if (!latest || latest.document.id !== identity.documentId) return { kind: 'dropped' };
      if (latest.revision.id === read.revision.id) {
        if (latest.document.version !== read.document.version) dependencies.sessionCommands.refreshDocument(read.document);
        return { kind: 'unchanged' };
      }
      machine.send({ type: 'REMOTE.HEAD.OBSERVED', identity, revisionId: read.revision.id });
      const answer = readProjection();
      if (answer.conflictRevisionId === read.revision.id) {
        dependencies.sessionCommands.holdRemoteHead(read.revision, read.document);
        return { kind: 'conflict' };
      }
      if (!answer.settled) return { kind: 'unsettled' };
      const result = await openDocument(identity, { isProjectCurrent: isCurrent, signal }, read);
      return result.kind === 'dropped' ? { kind: 'dropped' } : result;
    } catch (error) {
      return isCurrent() && readSequence === documentRead ? { kind: 'failed', error } : { kind: 'dropped' };
    }
  }

  function syncDocument(
    target: PersistenceSaveIdentity,
    options: { isProjectCurrent(): boolean; signal: AbortSignal },
  ): Promise<RevalidateDocumentResult | OpenDocumentResult> {
    return sameDocument(readSession(), target.projectId, target.documentId)
      ? revalidateOpenDocument(options.signal, options.isProjectCurrent)
      : openDocument(target, options);
  }

  async function selectDocument(
    command: SelectDocumentCommand,
  ): Promise<{ opened: boolean; current: boolean; error?: unknown; blocked: PersistenceNavigationBlockReason | null }> {
    const { intent } = command;
    const isCurrent = () => intent === selectionIntent && command.isProjectCurrent() && !isBlocked() && !isDisposed();
    if (!isCurrent()) return { opened: false, current: false, blocked: null };
    if (command.alreadyOpen && !command.force) return { opened: true, current: true, blocked: null };
    const guard = capture();
    pendingSelection = intent;
    try {
      const result = await protection.protectTransition({ intent, isCurrent });
      if (!guard.isCurrent()) return { opened: false, current: false, blocked: null };
      if (!result.allowed || !isCurrent()) return { opened: false, current: isCurrent(), blocked: result.allowed ? null : result.reason };
      command.onProtected?.(intent);
      if (command.alreadyOpen) return { opened: true, current: isCurrent(), blocked: null };
      const opened = await openDocument(
        {
          projectId: command.projectId,
          documentId: command.documentId,
          selection: { intent, replaceRoute: command.replaceRoute === true },
        },
        { isProjectCurrent: command.isProjectCurrent },
      );
      return {
        opened: opened.kind === 'opened',
        current: isCurrent(),
        blocked: opened.kind === 'dropped' ? opened.blocked : null,
        ...(opened.kind === 'failed' ? { error: opened.error } : {}),
      };
    } finally {
      if (pendingSelection === intent) pendingSelection = undefined;
      command.onSettled?.(intent);
    }
  }

  function retryDocumentWriter(): void {
    const opened = readSession();
    if (!opened || writer.canWriteDocument()) return;
    void openDocument(
      { projectId: opened.document.projectId, documentId: opened.document.id },
      { isProjectCurrent: () => readSession() === opened },
    );
  }

  return {
    getLoadingDocument: (): boolean => loadingDocument,
    isSelectionCurrent: (intent: number): boolean => intent === selectionIntent,
    currentSelectionIntent: (): number => selectionIntent,
    hasPendingSelection: (): boolean => pendingSelection !== undefined,
    beginSelection,
    openDocument,
    revalidateOpenDocument,
    syncDocument,
    selectDocument,
    retryDocumentWriter,
    releaseOpeningWriter: releaseOpenWriter,
  };
}
