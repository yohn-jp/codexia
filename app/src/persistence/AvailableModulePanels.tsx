import type {
  BrowserEditorDocument,
  BrowserModuleContext,
  BrowserSelectionRevisionRequest,
  ModuleStatus,
  SnapshotId,
  SubjectReference,
  UiContribution,
} from '@codexia/contracts';
import { WorkspaceContribution } from '../contributions/ContributionHost';
import type { WorkspacePanel } from '../workspace/contracts';
import { panelGroupLabels } from '../workspace/labels';

export function availableModulePanels({
  items,
  contributions,
  modules,
  projectId,
  snapshot,
  memory,
  refresh,
  onNativeChangeSetProposed,
  readCurrentEditor,
  readManuscript,
  revealManuscript,
  readDocumentTitle,
  navigateDocument,
  openKnowledgeSearch,
  listDocuments,
  resolveDocumentPath,
  mountProposalMarker,
  openSubject,
  entityRequest,
  selectionRevision,
  consumeSelectionRevision,
}: {
  items: UiContribution[];
  contributions: UiContribution[];
  modules: ModuleStatus[];
  projectId: string | null;
  snapshot: SnapshotId | null;
  /** Held for this project and author only; see `ModuleFeature.memory`. */
  memory: Map<string, unknown>;
  refresh: () => Promise<void>;
  onNativeChangeSetProposed: (projectId: string, changeSetId: string) => void;
  readCurrentEditor: () => BrowserEditorDocument | null;
  readManuscript: BrowserModuleContext['readManuscript'];
  revealManuscript: BrowserModuleContext['revealManuscript'];
  readDocumentTitle?: BrowserModuleContext['readDocumentTitle'];
  navigateDocument: NonNullable<BrowserModuleContext['navigateDocument']>;
  openKnowledgeSearch?: BrowserModuleContext['openKnowledgeSearch'];
  listDocuments?: BrowserModuleContext['listDocuments'];
  resolveDocumentPath?: BrowserModuleContext['resolveDocumentPath'];
  mountProposalMarker?: BrowserModuleContext['mountProposalMarker'];
  openSubject?: (subject: SubjectReference) => void;
  entityRequest?: { readonly entityId: string };
  selectionRevision?: BrowserSelectionRevisionRequest;
  consumeSelectionRevision?: (request: BrowserSelectionRevisionRequest) => void;
}): WorkspacePanel[] {
  return items.map(item => {
    // Local inference belongs to the placed project panel, not to the active manuscript revision.
    // Search conditions and results also survive a navigation or a save; the host says when they may be old.
    const flagStaleResults = item.id === 'search.panel' || ['semantic.search', 'semantic.expressions'].includes(item.id);
    const keepAcrossSnapshots = item.id === 'assistant.context' || flagStaleResults;
    // These fill forms and lists from the work and write them back, so they act only on the version they read.
    const writesFromRead = item.module === 'story' || ['publishing.episode-map', 'speaker.attribution', 'speaker.review'].includes(item.id);
    const openedKey = `opened:${item.id}`;
    return {
      id: `module:${item.id}`,
      title: item.title,
      group: panelGroupLabels[item.category],
      summary: item.summary,
      ...(item.id === 'search.panel'
        ? {
            destination: {
              label: '原稿検索',
              focusTarget: (panel: HTMLElement) => panel.querySelector<HTMLInputElement>('input[type="search"]') ?? panel,
            },
          }
        : {}),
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
            snapshot={snapshot}
            keepAcrossSnapshots={keepAcrossSnapshots}
            flagStaleResults={flagStaleResults}
            writesFromRead={writesFromRead}
            memory={memory}
            refresh={refresh}
            onNativeChangeSetProposed={onNativeChangeSetProposed}
            readCurrentEditor={readCurrentEditor}
            readManuscript={readManuscript}
            revealManuscript={revealManuscript}
            readDocumentTitle={readDocumentTitle}
            navigateDocument={navigateDocument}
            openKnowledgeSearch={openKnowledgeSearch}
            listDocuments={listDocuments}
            resolveDocumentPath={resolveDocumentPath}
            mountProposalMarker={mountProposalMarker}
            openSubject={openSubject}
            entityRequest={item.id === 'story.inspector' ? entityRequest : undefined}
            selectionRevision={item.id === 'assistant.context' ? selectionRevision : undefined}
            consumeSelectionRevision={consumeSelectionRevision}
          />
        ) : (
          <p>作品を選択してください。</p>
        );
      },
    };
  });
}
