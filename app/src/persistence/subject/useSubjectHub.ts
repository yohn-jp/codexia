import type { SubjectReference } from '@codexia/contracts';
import type { KnowledgeNode } from '@codexia/persistence-contracts';
import { useCallback, useState } from 'react';
import type { Knowledge } from '../useKnowledge';
import { type SubjectTab, type SubjectVisit, sameSubject, visitSubject } from './subject';

interface HubState {
  readonly projectId: string;
  /** The open Story entity. A Knowledge selection, which the Knowledge feature owns, takes precedence. */
  readonly storyId: string;
  readonly tab: SubjectTab;
  readonly history: readonly SubjectVisit[];
}

const emptyState = (projectId: string): HubState => ({ projectId, storyId: '', tab: 'overview', history: [] });

/**
 * Which subject the reference surface shows, on which tab, and how the author came there. It holds identities only:
 * each owner reads and writes its own record.
 */
export function useSubjectHub(projectId: string, knowledge: Pick<Knowledge, 'nodeId' | 'select'>) {
  const [state, setState] = useState(() => emptyState(projectId));
  const here = state.projectId === projectId ? state : emptyState(projectId);
  const subject: SubjectReference | null = knowledge.nodeId
    ? { kind: 'knowledge', id: knowledge.nodeId }
    : here.storyId
      ? { kind: 'story', id: here.storyId }
      : null;
  const { nodeId, select } = knowledge;

  const show = useCallback(
    (next: SubjectReference, node?: KnowledgeNode) => {
      if (next.kind === 'knowledge') select(node ?? null, next.id);
      else select(null);
    },
    [select],
  );

  const open = (next: SubjectReference, node?: KnowledgeNode, returnTab?: SubjectTab): void => {
    setState(current => {
      const previous = current.projectId === projectId ? current : emptyState(projectId);
      const shown: SubjectReference | null = nodeId
        ? { kind: 'knowledge', id: nodeId }
        : previous.storyId
          ? { kind: 'story', id: previous.storyId }
          : null;
      return {
        projectId,
        storyId: next.kind === 'story' ? next.id : '',
        tab: returnTab ?? (sameSubject(shown, next) ? previous.tab : 'overview'),
        history: visitSubject(previous.history, shown && { subject: shown, tab: previous.tab }, next),
      };
    });
    show(next, node);
  };

  const back = (): void => {
    const visit = here.history.at(-1);
    if (!visit) return;
    setState({
      projectId,
      storyId: visit.subject.kind === 'story' ? visit.subject.id : '',
      tab: visit.tab,
      history: here.history.slice(0, -1),
    });
    show(visit.subject);
  };

  return {
    subject,
    tab: here.tab,
    setTab: (tab: SubjectTab) => setState({ ...here, tab }),
    /** Shows another identity of the same subject: the walk does not grow. */
    replace: (next: SubjectReference) => {
      setState({ ...here, storyId: next.kind === 'story' ? next.id : '' });
      show(next);
    },
    open,
    back,
    canGoBack: here.history.length > 0,
  };
}

export type SubjectHub = ReturnType<typeof useSubjectHub>;
