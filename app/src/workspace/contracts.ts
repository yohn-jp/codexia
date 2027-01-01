import type { ReactNode, Ref, RefObject } from 'react';
import type { CommandSource } from '../ui/CommandSearch';

/* Normal elements and editor adapters both own focus; a rich editor must synchronize its own selection. */
type PanelFocusTarget = (panel: HTMLElement) => Pick<HTMLElement, 'focus'> | undefined;

/** A host-approved panel definition. The workspace stores its ID, never its renderer. */
export interface WorkspacePanel {
  id: string;
  title: string;
  /** Heading the panel list files this panel under, and its one-line description there. */
  group?: string;
  summary?: string;
  /** Optional in-place writing destination; its host owns which content should receive focus. */
  destination?: { label: string; focusTarget: PanelFocusTarget };
  /** Keep the panel mounted while placed, including when parked behind another tab. */
  keepMountedWhilePlaced?: boolean;
  /** Reparent this stable portal container into the panel's active slot. */
  preserveContainer?: HTMLElement;
  preserveParkingRef?: RefObject<HTMLDivElement | null>;
  /** Identifies what a preserved panel shows. Its scroll offset follows a move only while this is unchanged. */
  scrollKey?: string;
  render(): ReactNode;
}

export interface WorkspacePanelRequest {
  id: string;
  /** Choose the focus target after the requested panel is revealed. */
  getFocusTarget?: PanelFocusTarget;
  /** Hide but keep the one temporary reference mounted when navigating to a result. */
  keepReference?: boolean;
}

/** What the Workspace layout lets its host do. A request is a call, not state that the layout has to notice. */
export interface WorkspaceCommands {
  /** Reveals a panel without persisting reference placement. A newer request replaces an older one. */
  revealPanel(request: WorkspacePanelRequest): Promise<boolean> | undefined;
  /** Uses the host-declared writing destination without changing an existing floating placement. */
  focusDestination(id: string): void;
}

/** Production Desktop UI assembled by the application controller. */
export interface ApplicationShellProps {
  header: ReactNode;
  documentTitle?: string;
  documentContext?: string;
  status: ReactNode;
  /** Stable author and device scope for the Desktop layout. */
  workspaceScope: string;
  /** Transient reference scope only; never used for persisted layout identity. */
  referenceScope?: string;
  /** Host-approved core and activated module panels available in this workspace. */
  panels: readonly WorkspacePanel[];
  /** Flush and validate the active editor before a panel switch can unmount it. */
  beforeLayoutChange?: () => Promise<boolean>;
  /** Filled with the workspace's commands once it is mounted (reveal and focus a panel, for example History). */
  commands?: Ref<WorkspaceCommands>;
  commandSource?: CommandSource;
}
