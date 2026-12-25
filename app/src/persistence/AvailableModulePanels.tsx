import type { BrowserEditorDocument, BrowserModuleContext, ModuleStatus, SnapshotId, UiContribution } from '@codexia/contracts';
import { WorkspaceContribution } from '../contributions/ContributionHost';
import type { BrowserJournal } from '../storage/journal';
import type { WorkspacePanel } from '../workspace/contracts';

export function availableModulePanels({
  items,
  contributions,
  modules,
  projectId,
  authorScope,
  snapshot,
  journal,
  refresh,
  onProposalStored,
  onNativeChangeSetProposed,
  readCurrentEditor,
  readDocumentTitle,
  navigateDocument,
  listDocuments,
  resolveDocumentPath,
}: {
  items: UiContribution[];
  contributions: UiContribution[];
  modules: ModuleStatus[];
  projectId: string | null;
  authorScope: string;
  snapshot: SnapshotId | null;
  journal: BrowserJournal | null;
  refresh: () => Promise<void>;
  onProposalStored: () => void;
  onNativeChangeSetProposed: (projectId: string, changeSetId: string) => void;
  readCurrentEditor: () => BrowserEditorDocument | null;
  readDocumentTitle?: BrowserModuleContext['readDocumentTitle'];
  navigateDocument: (path: string) => Promise<void>;
  listDocuments?: BrowserModuleContext['listDocuments'];
  resolveDocumentPath?: BrowserModuleContext['resolveDocumentPath'];
}): WorkspacePanel[] {
  return items.map(item => {
    // Local inference belongs to the placed project panel, not to the active manuscript revision.
    // Search conditions and results also survive a navigation or a save; the host says when they may be old.
    const flagStaleResults = item.id === 'search.panel';
    const keepAcrossSnapshots = item.id === 'assistant.context' || flagStaleResults;
    return {
      id: `module:${item.id}`,
      title: item.title,
      keepMountedWhilePlaced: keepAcrossSnapshots,
      render: () =>
        projectId !== null && (snapshot || keepAcrossSnapshots) ? (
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
            refresh={refresh}
            journal={journal}
            onProposalStored={onProposalStored}
            onNativeChangeSetProposed={onNativeChangeSetProposed}
            readCurrentEditor={readCurrentEditor}
            readDocumentTitle={readDocumentTitle}
            navigateDocument={navigateDocument}
            listDocuments={listDocuments}
            resolveDocumentPath={resolveDocumentPath}
          />
        ) : (
          <p>{projectId ? '作品の保存済みの版を読み込んでいます。' : '作品を選択してください。'}</p>
        ),
    };
  });
}
