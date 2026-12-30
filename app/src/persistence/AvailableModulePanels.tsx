import type {
  BrowserEditorDocument,
  BrowserModuleContext,
  ModuleStatus,
  SnapshotId,
  SubjectReference,
  UiContribution,
} from '@codexia/contracts';
import { WorkspaceContribution } from '../contributions/ContributionHost';
import type { BrowserJournal } from '../storage/journal';
import type { WorkspacePanel } from '../workspace/contracts';
import { panelGroupLabels } from '../workspace/labels';

export function availableModulePanels({
  items,
  contributions,
  modules,
  projectId,
  authorScope,
  snapshot,
  memory,
  journal,
  refresh,
  onProposalStored,
  onNativeChangeSetProposed,
  readCurrentEditor,
  readManuscript,
  revealManuscript,
  readDocumentTitle,
  navigateDocument,
  listDocuments,
  resolveDocumentPath,
  openSubject,
  entityRequest,
}: {
  items: UiContribution[];
  contributions: UiContribution[];
  modules: ModuleStatus[];
  projectId: string | null;
  authorScope: string;
  snapshot: SnapshotId | null;
  /** Held for this project and author only; see `ModuleFeature.memory`. */
  memory: Map<string, unknown>;
  journal: BrowserJournal | null;
  refresh: () => Promise<void>;
  onProposalStored: () => void;
  onNativeChangeSetProposed: (projectId: string, changeSetId: string) => void;
  readCurrentEditor: () => BrowserEditorDocument | null;
  readManuscript: BrowserModuleContext['readManuscript'];
  revealManuscript: BrowserModuleContext['revealManuscript'];
  readDocumentTitle?: BrowserModuleContext['readDocumentTitle'];
  navigateDocument: (path: string) => Promise<void>;
  listDocuments?: BrowserModuleContext['listDocuments'];
  resolveDocumentPath?: BrowserModuleContext['resolveDocumentPath'];
  openSubject?: (subject: SubjectReference) => void;
  entityRequest?: { readonly entityId: string };
}): WorkspacePanel[] {
  return items.map(item => {
    // Local inference belongs to the placed project panel, not to the active manuscript revision.
    // Search conditions and results also survive a navigation or a save; the host says when they may be old.
    const flagStaleResults = item.id === 'search.panel';
    const keepAcrossSnapshots = item.id === 'assistant.context' || flagStaleResults;
    // These fill forms and lists from the work and write them back, so they act only on the version they read.
    const writesFromRead = item.module === 'story' || ['publishing.episode-map', 'speaker.attribution', 'speaker.review'].includes(item.id);
    const openedKey = `opened:${item.id}`;
    return {
      id: `module:${item.id}`,
      title: item.title,
      group: panelGroupLabels[item.category],
      summary: item.summary,
      // A panel that was opened keeps its inputs and results while another tab is in front.
      get keepMountedWhilePlaced() {
        return keepAcrossSnapshots || memory.has(openedKey);
      },
      render: () => {
        if (projectId !== null) memory.set(openedKey, true);
        return projectId !== null ? (
          <WorkspaceContribution
            key={projectId}
            item={item}
            contributions={contributions}
            modules={modules}
            projectId={projectId}
            authorScope={authorScope}
            snapshot={snapshot}
            keepAcrossSnapshots={keepAcrossSnapshots}
            flagStaleResults={flagStaleResults}
            writesFromRead={writesFromRead}
            memory={memory}
            refresh={refresh}
            journal={journal}
            onProposalStored={onProposalStored}
            onNativeChangeSetProposed={onNativeChangeSetProposed}
            readCurrentEditor={readCurrentEditor}
            readManuscript={readManuscript}
            revealManuscript={revealManuscript}
            readDocumentTitle={readDocumentTitle}
            navigateDocument={navigateDocument}
            listDocuments={listDocuments}
            resolveDocumentPath={resolveDocumentPath}
            openSubject={openSubject}
            entityRequest={item.id === 'story.inspector' ? entityRequest : undefined}
          />
        ) : (
          <p>作品を選択してください。</p>
        );
      },
    };
  });
}
