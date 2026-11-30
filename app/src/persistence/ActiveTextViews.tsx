import { forwardRef, type ReactNode } from 'react';
import type { DocumentEvidenceState } from '../editor/evidence';
import { ManuscriptInput, type ManuscriptInputHandle, type ManuscriptInputProps } from '../editor/ManuscriptInput';
import { TermAwareRubyText } from '../editor/TermAwareRubyText';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import { useActiveText } from './useAuthoringProjection';

/**
 * The components that show the typed text. Each subscribes to the coordinator's bounded projection itself, so the
 * Workspace around them renders when something other than the text changes (INTERNAL-BOUNDARIES: subscription
 * follows the component that needs the state).
 */

interface CoordinatorProps {
  coordinator: WorkspaceAuthoringCoordinator;
}

type ActiveManuscriptInputProps = CoordinatorProps &
  Omit<
    ManuscriptInputProps,
    'value' | 'externalTextRevision' | 'documentRevision' | 'evidenceState' | 'evidenceLoadKey' | 'evidenceSourceText'
  >;

/** The editor, given the open document's text, generation and evidence as the coordinator projects them. */
export const ActiveManuscriptInput = forwardRef<ManuscriptInputHandle, ActiveManuscriptInputProps>(function ActiveManuscriptInput(
  { coordinator, ...props },
  ref,
) {
  const active = useActiveText(coordinator);
  if (!active) return null;
  return (
    <ManuscriptInput
      {...props}
      ref={ref}
      value={active.markdown}
      externalTextRevision={active.generation}
      documentRevision={active.revision.id}
      evidenceState={active.evidence}
      evidenceLoadKey={active.evidenceLoadKey}
      evidenceSourceText={active.revision.markdown}
    />
  );
});

export function ActiveCharacterCount({ coordinator }: CoordinatorProps): ReactNode {
  return useActiveText(coordinator)?.markdown.length ?? 0;
}

export function ActiveDraftText({ coordinator }: CoordinatorProps): ReactNode {
  return useActiveText(coordinator)?.markdown ?? '';
}

export function ActiveReadingText({ coordinator, ...props }: CoordinatorProps & Omit<Parameters<typeof TermAwareRubyText>[0], 'text'>) {
  return <TermAwareRubyText {...props} text={useActiveText(coordinator)?.markdown ?? ''} />;
}

/** What is printed: the text read from the editor at the print request, otherwise the projected text. */
export function ActivePrintText({
  coordinator,
  snapshot,
}: CoordinatorProps & { snapshot: { documentId: string; generation: number; markdown: string } | null }): ReactNode {
  const active = useActiveText(coordinator);
  if (!active) return '';
  return snapshot?.documentId === active.document.id && snapshot.generation === active.generation ? snapshot.markdown : active.markdown;
}

/** The evidence of the open document, which follows the text while the author types. */
export function ActiveEvidence({
  coordinator,
  children,
}: CoordinatorProps & { children: (evidence: DocumentEvidenceState) => ReactNode }): ReactNode {
  const active = useActiveText(coordinator);
  return active ? children(active.evidence) : null;
}
