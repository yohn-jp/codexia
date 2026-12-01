import type { BrowserEditorDocument, ModuleStatus, SnapshotId, UiContribution } from '@codexia/contracts';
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
  navigateDocument,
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
  navigateDocument: (path: string) => Promise<void>;
}): WorkspacePanel[] {
  return items.map(item => ({
    id: `module:${item.id}`,
    title: item.title,
    render: () =>
      projectId !== null && snapshot ? (
        <WorkspaceContribution
          item={item}
          contributions={contributions}
          modules={modules}
          projectId={projectId}
          authorScope={authorScope}
          snapshot={snapshot}
          refresh={refresh}
          journal={journal}
          onProposalStored={onProposalStored}
          onNativeChangeSetProposed={onNativeChangeSetProposed}
          readCurrentEditor={readCurrentEditor}
          navigateDocument={navigateDocument}
        />
      ) : (
        <p>作品を選択してください。</p>
      ),
  }));
}
