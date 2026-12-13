import { useMemo, useSyncExternalStore } from 'react';
import type { PersistenceSaveSnapshot } from '../application/persistence-save-machine';
import { type PersistenceSaveProjection, selectPersistenceSaveProjection } from '../application/persistence-save-machine';
import type { ActiveDocument } from '../application/persistence-save-state';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import { extractMarkdownHeadings, type MarkdownHeading } from './markdownOutline';
import { savedEvidenceFor, type WorkspaceEvidence } from './saved-evidence';

/**
 * Views of the coordinator's session projection for the display layer. The coordinator publishes the open document
 * at a bounded rate while the author types; most readers only need what a keystroke does not change. Each hook
 * subscribes to one slice and keeps the slice's reference while the slice is unchanged, so a typed text renders
 * the components that show it and nothing else. None of them holds state of its own.
 */

type ActiveProjection = ActiveDocument<WorkspaceEvidence>;

/** The open document without what editing changes: its text, edit generation and the evidence that follows the text. */
export type ActiveStructure = Omit<ActiveProjection, 'markdown' | 'textChanges' | 'generation' | 'evidence'> & {
  savedEvidence: WorkspaceEvidence['saved'];
};

function structureOf(active: ActiveProjection): ActiveStructure {
  const { document, revision, baseRevisionId, baseMarkdown, remoteHead, evidenceLoadKey } = active;
  return { document, revision, baseRevisionId, baseMarkdown, remoteHead, evidenceLoadKey, savedEvidence: savedEvidenceFor(active) };
}

function sameStructure(left: ActiveStructure | null, right: ActiveStructure | null): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.document === right.document &&
    left.revision === right.revision &&
    left.baseRevisionId === right.baseRevisionId &&
    left.baseMarkdown === right.baseMarkdown &&
    left.remoteHead === right.remoteHead &&
    left.evidenceLoadKey === right.evidenceLoadKey &&
    left.savedEvidence === right.savedEvidence
  );
}

export function createStructureSnapshot(
  coordinator: Pick<WorkspaceAuthoringCoordinator, 'getSessionProjection'>,
): () => ActiveStructure | null {
  let source: ActiveProjection | null | undefined;
  let structure: ActiveStructure | null = null;
  return () => {
    const projected = coordinator.getSessionProjection();
    if (projected === source) return structure;
    source = projected;
    const next = projected && structureOf(projected);
    if (!sameStructure(structure, next)) structure = next;
    return structure;
  };
}

/** The open document, re-rendering the reader only when something other than the typed text changes. */
export function useActiveStructure(coordinator: WorkspaceAuthoringCoordinator): ActiveStructure | null {
  const snapshot = useMemo(() => createStructureSnapshot(coordinator), [coordinator]);
  return useSyncExternalStore(coordinator.subscribe, snapshot);
}

function sameHeadings(left: readonly MarkdownHeading[], right: readonly MarkdownHeading[]): boolean {
  return (
    left.length === right.length &&
    left.every((heading, index) => {
      const other = right[index];
      return (
        other &&
        heading.offset === other.offset &&
        heading.line === other.line &&
        heading.level === other.level &&
        heading.title === other.title
      );
    })
  );
}

const noHeadings: readonly MarkdownHeading[] = [];

export function createHeadingsSnapshot(
  coordinator: Pick<WorkspaceAuthoringCoordinator, 'getSessionProjection'>,
): () => readonly MarkdownHeading[] {
  let markdown: string | undefined;
  let documentId: string | undefined;
  let headings: readonly MarkdownHeading[] = noHeadings;
  return () => {
    const projected = coordinator.getSessionProjection();
    if (!projected) {
      markdown = documentId = undefined;
      headings = noHeadings;
      return headings;
    }
    if (projected.document.id === documentId && projected.markdown === markdown) return headings;
    documentId = projected.document.id;
    markdown = projected.markdown;
    const next = extractMarkdownHeadings(projected.markdown);
    if (!sameHeadings(headings, next)) headings = next;
    return headings;
  };
}

/** The headings of the open document's projected text. The reference changes only when a heading does. */
export function useActiveHeadings(coordinator: WorkspaceAuthoringCoordinator): readonly MarkdownHeading[] {
  const snapshot = useMemo(() => createHeadingsSnapshot(coordinator), [coordinator]);
  return useSyncExternalStore(coordinator.subscribe, snapshot);
}

/** The open document including its text, for the components that show the text. */
export function useActiveText(coordinator: WorkspaceAuthoringCoordinator): ActiveProjection | null {
  return useSyncExternalStore(coordinator.subscribe, coordinator.getSessionProjection);
}

/**
 * The machine's projection as the Workspace reads it. `protection` is `pending` from every keystroke until the
 * journal write completes, and `canSaveManually` follows it; no Workspace decision depends on either. Only a failed or
 * foreign recovery record does.
 * The components that show the journal's progress read the full projection (`SaveStateDisclosure`).
 */
export type WorkspaceSaveProjection = Omit<PersistenceSaveProjection, 'protection' | 'canSaveManually'> & {
  protection: 'recorded' | 'failed' | 'other-tab';
};

export function selectWorkspaceSaveProjection(snapshot: PersistenceSaveSnapshot): WorkspaceSaveProjection {
  const { canSaveManually: _canSaveManually, ...projection } = selectPersistenceSaveProjection(snapshot);
  return {
    ...projection,
    protection: projection.protection === 'failed' || projection.protection === 'other-tab' ? projection.protection : 'recorded',
  };
}

export function workspaceSaveProjectionEqual(left: WorkspaceSaveProjection, right: WorkspaceSaveProjection): boolean {
  return (
    (left.identity === right.identity ||
      (left.identity !== null &&
        right.identity !== null &&
        left.identity.projectId === right.identity.projectId &&
        left.identity.documentId === right.identity.documentId)) &&
    left.dirty === right.dirty &&
    left.save === right.save &&
    left.protection === right.protection &&
    left.conflictRevisionId === right.conflictRevisionId &&
    left.error === right.error &&
    left.explicitSaveRequired === right.explicitSaveRequired &&
    left.operationPending === right.operationPending &&
    left.exclusive === right.exclusive &&
    left.settled === right.settled
  );
}
