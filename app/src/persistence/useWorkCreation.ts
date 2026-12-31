import type { DocumentId, ProjectId } from '@codexia/persistence-contracts';
import { type FormEvent, type RefObject, useRef, useState } from 'react';
import { api } from '../api';
import { ApiError } from '../api-error';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import type { Outline } from './useOutline';
import type { Library } from './useProjectLibrary';

/**
 * Creation of a work and of a document. It owns the form drafts, the busy flag, and the creation intent that makes a
 * resubmission after an ambiguous response replay the same request. A transition is protected through the
 * workspace's `protectTransition` before the selection moves; the selection itself is applied through the callbacks.
 */
export interface WorkCreationScope {
  readonly project: { readonly id: string } | null;
  readonly canCreateDocument: boolean;
  /** The documents a new one can be added under. */
  readonly documents: readonly { readonly id: string; readonly projectId: string }[];
  /** The project an asynchronous result is applied for, compared after an await. */
  readonly projectIdRef: RefObject<string>;
}

export interface WorkCreationCommands {
  readonly protectTransition: (isCurrent?: () => boolean, intent?: number) => Promise<boolean>;
  readonly setPageError: (message: string) => void;
  readonly commitSelection: (next: { projectId: string; documentId: string }, replaceRoute: boolean) => void;
  readonly setProjectId: (projectId: string) => void;
  readonly setDocumentId: (documentId: string) => void;
  readonly upsertProject: Library['upsert'];
  readonly readOutline: Outline['read'];
}

export interface WorkCreation {
  readonly busy: boolean;
  readonly projectTitle: string;
  readonly setProjectTitle: (value: string) => void;
  readonly documentTitle: string;
  readonly setDocumentTitle: (value: string) => void;
  readonly documentKind: string;
  readonly setDocumentKind: (value: string) => void;
  readonly newDocumentParent: string;
  readonly setNewDocumentParent: (value: string) => void;
  readonly createProject: (event: FormEvent<HTMLFormElement>) => Promise<void>;
  readonly createDocument: (event: FormEvent<HTMLFormElement>) => Promise<void>;
}

export function useWorkCreation(
  coordinator: WorkspaceAuthoringCoordinator,
  { project, canCreateDocument, documents, projectIdRef }: WorkCreationScope,
  { protectTransition, setPageError, commitSelection, setProjectId, setDocumentId, upsertProject, readOutline }: WorkCreationCommands,
): WorkCreation {
  const creationInFlightRef = useRef(false);
  const projectCreationIntentRef = useRef<{ id: ProjectId; title: string } | null>(null);
  const documentCreationIntentRef = useRef<{
    projectId: string;
    documentId: DocumentId;
    parentId: DocumentId | null;
    kind: string;
    title: string;
    appendToEnd: true;
    markdown: string;
    idempotencyKey: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [projectTitle, setProjectTitle] = useState('');
  const [documentKind, setDocumentKind] = useState('scene');
  const [documentTitle, setDocumentTitle] = useState('');
  const [chosenParent, setNewDocumentParent] = useState('');
  // Counts the author's edits to the new-document form, so a late response can tell whether the form is still the one it sent.
  const documentInputRef = useRef(0);
  const editDocumentInput = (set: (value: string) => void) => (value: string) => {
    documentInputRef.current += 1;
    set(value);
  };
  // An invalidated row destination must not silently turn into a root creation.
  const newDocumentParent = chosenParent;

  async function createProject(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const title = projectTitle.trim();
    if (!title || creationInFlightRef.current) return;
    const selectionIntent = coordinator.currentSelectionIntent();
    const guard = coordinator.capture();
    const isCurrent = () => guard.isCurrent() && coordinator.isSelectionCurrent(selectionIntent);
    creationInFlightRef.current = true;
    let creationStarted = false;
    try {
      if (!(await protectTransition(isCurrent, selectionIntent)) || !isCurrent()) return;
      creationStarted = true;
    } finally {
      if (!creationStarted) creationInFlightRef.current = false;
    }
    const previousIntent = projectCreationIntentRef.current;
    const intent = previousIntent?.title === title ? previousIntent : { id: crypto.randomUUID() as ProjectId, title };
    projectCreationIntentRef.current = intent;
    setBusy(true);
    setPageError('');
    try {
      let result: Awaited<ReturnType<typeof api.createPersistenceProject>>;
      try {
        result = await api.createPersistenceProject({ id: intent.id, title: intent.title });
      } catch (createError) {
        // A timed-out response may have committed the project. Read the exact
        // client id before allowing another submission to allocate a project.
        try {
          const existing = await api.persistenceProject(intent.id);
          if (existing.project.title !== intent.title) {
            throw new Error('同じ作品IDに別の作品が存在するため、作成を完了できませんでした。作品名を確認してください。');
          }
          result = existing;
        } catch (readError) {
          throw readError instanceof Error && !(readError instanceof ApiError && readError.status === 404) ? readError : createError;
        }
      }
      if (result.project.id !== intent.id || result.project.title !== intent.title) {
        throw new Error('作成応答が要求した作品と一致しませんでした。作品名を確認してください。');
      }
      upsertProject(result.project);
      // Completion adds a work to the library, but must not override a later navigation decision.
      const protectedSelection = isCurrent() && (await protectTransition(isCurrent, selectionIntent));
      if (isCurrent()) {
        if (!protectedSelection || !coordinator.confirmTransition()) return;
        commitSelection({ projectId: result.project.id, documentId: '' }, false);
        setProjectId(result.project.id);
        setDocumentId('');
      }
      setProjectTitle(current => (current.trim() === title ? '' : current));
      projectCreationIntentRef.current = null;
    } catch (error) {
      setPageError(error instanceof Error ? error.message : '作品を作成できませんでした。');
    } finally {
      creationInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function createDocument(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!project) return;
    const title = documentTitle.trim();
    if (!title || creationInFlightRef.current) return;
    const submittedInput = documentInputRef.current;
    const selectionIntent = coordinator.currentSelectionIntent();
    const guard = coordinator.capture();
    const isCurrent = () => guard.isCurrent() && coordinator.isSelectionCurrent(selectionIntent);
    creationInFlightRef.current = true;
    let creationStarted = false;
    try {
      if (!(await protectTransition(isCurrent, selectionIntent)) || !isCurrent()) return;
      if (!canCreateDocument) {
        setPageError('完全な目次を取得できていないか、文書数が現在の作品構成上限に達しています。');
        return;
      }
      if (newDocumentParent && !documents.some(item => item.id === newDocumentParent && item.projectId === project.id)) {
        setPageError('追加先の文書が見つかりません。目次で追加先を選び直してください。');
        return;
      }
      creationStarted = true;
    } finally {
      if (!creationStarted) creationInFlightRef.current = false;
    }
    const parentId = (newDocumentParent || null) as DocumentId | null;
    const previousIntent = documentCreationIntentRef.current;
    const intent =
      previousIntent &&
      previousIntent.projectId === project.id &&
      previousIntent.parentId === parentId &&
      previousIntent.kind === documentKind &&
      previousIntent.title === title
        ? previousIntent
        : {
            projectId: project.id,
            documentId: crypto.randomUUID() as DocumentId,
            parentId,
            kind: documentKind,
            title,
            // PostgreSQL assigns the order key inside the project transaction.
            appendToEnd: true as const,
            markdown: '',
            idempotencyKey: crypto.randomUUID(),
          };
    documentCreationIntentRef.current = intent;
    setBusy(true);
    setPageError('');
    try {
      let result: Awaited<ReturnType<typeof api.createPersistenceDocument>>;
      try {
        result = await api.createPersistenceDocument(project.id, intent);
      } catch (createError) {
        // Recover a committed document after an ambiguous timeout or a
        // canonical duplicate response, using the exact document id.
        try {
          const existing = await api.persistenceDocument(project.id, intent.documentId);
          if (existing.document.title !== intent.title) {
            // A confirmed ID collision cannot be retried with the same intent.
            // Keep the intent for unknown outcomes such as timeouts and 404s.
            if (documentCreationIntentRef.current === intent) documentCreationIntentRef.current = null;
            throw new Error('同じ文書IDに別の文書が存在するため、作成を完了できませんでした。文書名を確認してください。');
          }
          if (!existing.revision) throw new Error('作成済み文書のRevisionを確認できませんでした。');
          result = { document: existing.document, revision: existing.revision, replayed: true };
        } catch (readError) {
          throw readError instanceof Error && !(readError instanceof ApiError && readError.status === 404) ? readError : createError;
        }
      }
      if (
        result.document.id !== intent.documentId ||
        result.document.projectId !== intent.projectId ||
        result.document.title !== intent.title
      ) {
        throw new Error('作成応答が要求した文書と一致しませんでした。文書名を確認してください。');
      }
      // Refresh the canonical outline instead of assuming local order.
      if (projectIdRef.current !== project.id) return;
      // Anything entered for the next document while this request was in flight is the author's, even the same name.
      if (documentInputRef.current === submittedInput) setDocumentTitle('');
      const created = await readOutline(project.id, {
        failurePrefix: '文書は作成済みですが、目次を再取得できませんでした。',
        apply: false,
      });
      if (!created) return;
      // Completion adds the document to the outline, but must not override a later navigation decision.
      const protectedSelection = isCurrent() && (await protectTransition(isCurrent, selectionIntent));
      if (projectIdRef.current !== project.id || (isCurrent() && !protectedSelection)) return;
      // The list is adopted only if no newer read of the outline replaced this one while the manuscript was protected.
      if (!created.commit()) return;
      const createdOutline = created.documents;
      if (!createdOutline.some(item => item.id === result.document.id)) {
        setPageError('文書は作成済みですが、現在の目次取得範囲に含まれていません。');
        return;
      }
      if (isCurrent()) {
        commitSelection({ projectId: project.id, documentId: result.document.id }, false);
        setDocumentId(result.document.id);
      }
      documentCreationIntentRef.current = null;
    } catch (error) {
      setPageError(error instanceof Error ? error.message : '文書を作成できませんでした。');
    } finally {
      creationInFlightRef.current = false;
      setBusy(false);
    }
  }

  return {
    busy,
    projectTitle,
    setProjectTitle,
    documentTitle,
    setDocumentTitle: editDocumentInput(setDocumentTitle),
    documentKind,
    setDocumentKind: editDocumentInput(setDocumentKind),
    newDocumentParent,
    setNewDocumentParent: editDocumentInput(setNewDocumentParent),
    createProject,
    createDocument,
  };
}
