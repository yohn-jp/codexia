import type { DocumentRevision } from '@codexia/persistence-contracts';
import type {
  AuthoringCoordinatorInput,
  AuthoringJournal,
  AuthoringSelection,
  AuthoringView,
  SessionGuard,
} from './authoring-coordinator-contracts';
import { assertDocumentHead, type createSessionCommands, sameDocument } from './authoring-session';
import type { PersistenceNavigationBlockReason, PersistenceSaveProjection } from './persistence-save-machine';
import type { ActiveDocument } from './persistence-save-state';
import type { TransitionProtectionCommands } from './transition-protection';

export function createProtectedDocumentOperations<TEvidence, TJournal extends AuthoringJournal>(dependencies: {
  input: AuthoringCoordinatorInput<TEvidence, TJournal>;
  authorScope: string;
  readSession(): ActiveDocument<TEvidence> | null;
  readJournal(): TJournal | null;
  readView(): AuthoringView | null;
  readProjection(): PersistenceSaveProjection;
  isBlocked(): boolean;
  isSelectionCurrent(intent: number): boolean;
  canWriteDocument(): boolean;
  createId(): string;
  capture(): SessionGuard;
  closeDocument(): void;
  setSelection(next: AuthoringSelection | null): void;
  sessionCommands: ReturnType<typeof createSessionCommands<TEvidence>>;
  protection: TransitionProtectionCommands;
}) {
  const {
    input,
    authorScope,
    readSession,
    readJournal,
    readView,
    readProjection,
    isBlocked,
    isSelectionCurrent,
    canWriteDocument,
    createId,
    capture,
    closeDocument,
    setSelection,
    sessionCommands,
    protection,
  } = dependencies;

  async function transitionTo(command: {
    intent: number;
    selection: AuthoringSelection | null;
    isCurrent?(): boolean;
  }): Promise<{ transitioned: boolean; blocked: PersistenceNavigationBlockReason | null }> {
    const guard = capture();
    const isCurrent = () => isSelectionCurrent(command.intent) && (command.isCurrent?.() ?? true);
    const result = await protection.protectTransition({ intent: command.intent, isCurrent });
    if (!result.allowed) return { transitioned: false, blocked: result.reason };
    if (!isCurrent() || !guard.isCurrent() || !protection.confirmTransition()) return { transitioned: false, blocked: null };
    closeDocument();
    setSelection(command.selection);
    return { transitioned: true, blocked: null };
  }

  function sameIdentities(left: ActiveDocument<TEvidence> | null, right: ActiveDocument<TEvidence>): boolean {
    return Boolean(
      left &&
        left.document.id === right.document.id &&
        left.document.projectId === right.document.projectId &&
        left.generation === right.generation &&
        left.revision.id === right.revision.id &&
        left.remoteHead?.id === right.remoteHead?.id &&
        left.markdown === right.markdown,
    );
  }

  type RestoreResult =
    | { kind: 'restored' }
    | { kind: 'reload'; newerHead: boolean }
    | { kind: 'conflict' }
    | { kind: 'refused'; blocked: PersistenceNavigationBlockReason | null }
    | { kind: 'dropped' }
    | { kind: 'failed'; phase: 'restore' | 'conflict-readback'; error: unknown };

  async function restoreRevision(source: DocumentRevision): Promise<RestoreResult> {
    const captured = readSession();
    if (!captured || isBlocked()) return { kind: 'refused', blocked: null };
    if (source.projectId !== captured.document.projectId || source.documentId !== captured.document.id)
      return { kind: 'refused', blocked: null };
    const guard = capture();
    const result = await protection.protectTransition();
    if (!result.allowed) return { kind: 'refused', blocked: result.reason };
    if (readSession() !== captured || !guard.isCurrent()) return { kind: 'refused', blocked: null };
    const { projectId } = captured.document;
    const documentId = captured.document.id;
    const identity = { projectId, documentId };
    if (!sessionCommands.requestExclusive('restore', identity)) return { kind: 'refused', blocked: null };
    const stillSelected = () => guard.isCurrent() && sameDocument(readSession(), projectId, documentId);
    const unchanged = () =>
      stillSelected() &&
      readSession()?.generation === captured.generation &&
      readSession()?.revision.id === captured.revision.id &&
      readSession()?.markdown === captured.markdown;
    const supersededBy = (head: DocumentRevision): RestoreResult =>
      stillSelected() && sessionCommands.observeConflict(identity, head) ? { kind: 'conflict' } : { kind: 'reload', newerHead: false };
    try {
      const operation = { baseRevisionId: captured.revision.id, sourceRevisionId: source.id, idempotencyKey: createId() };
      const send = () => input.restoreRevision(projectId, documentId, operation);
      const restored = await send().catch((error: unknown) => {
        if (input.classifyFailure(error) !== 'unknown' || !unchanged() || isBlocked()) throw error;
        return send();
      });
      if (
        restored.document.projectId !== projectId ||
        restored.document.id !== documentId ||
        restored.revision.projectId !== projectId ||
        restored.revision.documentId !== documentId ||
        restored.revision.parentRevisionId !== operation.baseRevisionId ||
        restored.revision.sha256 !== source.sha256 ||
        restored.document.headRevisionId !== restored.revision.id
      )
        throw new Error('復元結果の識別子が一致しません。');
      if (restored.replayed && unchanged()) {
        const live = await input.readDocument(projectId, documentId);
        assertDocumentHead(live, projectId, documentId);
        if (live.revision?.id !== restored.revision.id) return { kind: 'reload', newerHead: stillSelected() };
      }
      if (!unchanged()) return supersededBy(restored.revision);
      const evidence = await input.readEvidence(restored.revision);
      if (!unchanged()) return supersededBy(restored.revision);
      return sessionCommands.applyRevision({ document: restored.document, revision: restored.revision, evidence, resolveConflict: false })
        ? { kind: 'restored' }
        : { kind: 'dropped' };
    } catch (error) {
      if (!stillSelected()) return { kind: 'reload', newerHead: false };
      if (input.classifyFailure(error) === 'conflict') {
        try {
          const latest = await input.readDocument(projectId, documentId);
          if (!stillSelected()) return { kind: 'dropped' };
          if (!latest.revision) throw new Error('競合した最新Revisionを確認できませんでした。');
          assertDocumentHead(latest, projectId, documentId);
          sessionCommands.observeConflict(identity, latest.revision);
          return { kind: 'conflict' };
        } catch (cause) {
          return stillSelected() ? { kind: 'failed', phase: 'conflict-readback', error: cause } : { kind: 'dropped' };
        }
      }
      return { kind: 'failed', phase: 'restore', error };
    } finally {
      sessionCommands.releaseExclusive('restore');
    }
  }

  type AdoptDatabaseResult =
    | { kind: 'adopted' }
    | { kind: 'refused' }
    | { kind: 'dropped' }
    | { kind: 'other-tab' }
    | { kind: 'failed'; error: unknown };

  async function adoptDatabaseRevision(): Promise<AdoptDatabaseResult> {
    const current = readSession();
    const remote = current?.remoteHead;
    const currentJournal = readJournal();
    if (!current || !remote || !currentJournal || isBlocked()) return { kind: 'refused' };
    if (readProjection().conflictRevisionId !== remote.id) return { kind: 'refused' };
    const guard = capture();
    const { projectId } = current.document;
    const documentId = current.document.id;
    const stillCurrent = () => guard.isCurrent() && sameIdentities(readSession(), current);
    try {
      const read = await input.readDocument(projectId, documentId);
      if (!stillCurrent()) return { kind: 'dropped' };
      if (!read.revision) throw new Error('最新Revisionを読み込めませんでした。');
      assertDocumentHead(read, projectId, documentId);
      const evidence = await input.readEvidence(read.revision);
      if (!stillCurrent()) return { kind: 'dropped' };
      const existing = await currentJournal.getPersistenceDraft(projectId, documentId, authorScope);
      if (!stillCurrent()) return { kind: 'dropped' };
      const removed = existing
        ? existing.generation === current.generation &&
          existing.markdown === current.markdown &&
          existing.baseRevisionId === current.baseRevisionId &&
          (await currentJournal.removePersistenceDraft(projectId, documentId, authorScope, current.generation, current))
        : !readProjection().dirty;
      if (!stillCurrent()) return { kind: 'dropped' };
      if (!removed) return { kind: 'other-tab' };
      return sessionCommands.applyRevision({ document: read.document, revision: read.revision, evidence, resolveConflict: true })
        ? { kind: 'adopted' }
        : { kind: 'dropped' };
    } catch (error) {
      return stillCurrent() ? { kind: 'failed', error } : { kind: 'dropped' };
    }
  }

  let legacyImportTarget: {
    guard: SessionGuard;
    projectId: string;
    documentId: string;
    revisionId: string;
    generation: number;
    markdown: string;
  } | null = null;

  type PrepareLegacyImportResult =
    | { ok: true }
    | { ok: false; reason: 'journal-unavailable' | 'no-document' | 'unsettled' | 'editor-not-synced' }
    | { ok: false; reason: 'not-protected'; blocked: PersistenceNavigationBlockReason | null };

  async function prepareLegacyImport(projectId: string): Promise<PrepareLegacyImportResult> {
    legacyImportTarget = null;
    const guard = capture();
    if (!readJournal()) return { ok: false, reason: 'journal-unavailable' };
    if (!canWriteDocument()) return { ok: false, reason: 'not-protected', blocked: 'other-tab' };
    const result = await protection.protectTransition();
    if (!guard.isCurrent()) return { ok: false, reason: 'not-protected', blocked: 'superseded' };
    if (!result.allowed) return { ok: false, reason: 'not-protected', blocked: result.reason };
    const current = readSession();
    if (!current || !projectId || current.document.projectId !== projectId) return { ok: false, reason: 'no-document' };
    if (!readProjection().settled) return { ok: false, reason: 'unsettled' };
    const editorMarkdown = readView()?.readForNavigation();
    if (editorMarkdown !== undefined && editorMarkdown !== current.markdown) return { ok: false, reason: 'editor-not-synced' };
    legacyImportTarget = {
      guard,
      projectId,
      documentId: current.document.id,
      revisionId: current.revision.id,
      generation: current.generation,
      markdown: current.markdown,
    };
    return { ok: true };
  }

  type LegacyImportResult =
    | { kind: 'same' }
    | { kind: 'imported'; dirty: boolean }
    | { kind: 'changed-after-preview' }
    | { kind: 'edited-during-import' }
    | { kind: 'protection-failed'; error: PersistenceSaveProjection['error'] };

  async function importLegacyDraft(markdown: string, expected: { projectId: string; documentId: string }): Promise<LegacyImportResult> {
    const target = legacyImportTarget;
    legacyImportTarget = null;
    const current = readSession();
    if (
      !target?.guard.isCurrent() ||
      target.projectId !== expected.projectId ||
      target.documentId !== expected.documentId ||
      !current ||
      current.document.projectId !== target.projectId ||
      current.document.id !== target.documentId ||
      current.revision.id !== target.revisionId ||
      current.generation !== target.generation ||
      current.markdown !== target.markdown
    )
      return { kind: 'changed-after-preview' };
    const editorMarkdown = readView()?.readForNavigation();
    if (editorMarkdown !== undefined && editorMarkdown !== target.markdown) return { kind: 'edited-during-import' };
    if (markdown === current.markdown) return { kind: 'same' };
    const identity = { projectId: current.document.projectId, documentId: current.document.id };
    if (!sessionCommands.requestExclusive('legacy-import', identity)) return { kind: 'changed-after-preview' };
    try {
      await readView()?.settle();
      if (!target.guard.isCurrent()) return { kind: 'changed-after-preview' };
      const latest = readSession();
      const editorText = readView()?.readForNavigation();
      if (
        !latest ||
        latest.document.projectId !== target.projectId ||
        latest.document.id !== target.documentId ||
        latest.revision.id !== target.revisionId ||
        latest.generation !== target.generation ||
        latest.markdown !== target.markdown ||
        (editorText !== undefined && editorText !== target.markdown)
      )
        return { kind: 'edited-during-import' };
      const dirty = markdown !== latest.baseMarkdown;
      const generation = sessionCommands.replaceText(markdown, { dirty, protection: dirty ? 'pending' : 'protected' });
      if (generation === null) return { kind: 'edited-during-import' };
      const outcome = dirty ? await protection.protectionOutcome(identity) : { protected: true as const };
      if (!outcome.protected) {
        sessionCommands.revertText(target.markdown, generation);
        return { kind: 'protection-failed', error: outcome.error };
      }
      return { kind: 'imported', dirty };
    } finally {
      sessionCommands.releaseExclusive('legacy-import');
    }
  }

  return { transitionTo, restoreRevision, adoptDatabaseRevision, prepareLegacyImport, importLegacyDraft };
}
