import { useEffect, useRef, useState } from 'react';
import type { ApplicationShellProps, WorkspacePanelRequest } from '../../application/contracts';
import { requestConsoleNavigation } from '../../console/console-navigation';
import { IdentityManagementPanel } from '../../settings/IdentityManagementPanel';
import { Button } from '../../ui/Button';
import { Workspace } from '../../workspace/Workspace';
import './desktop.css';
import '../editorial.css';
import './studio.css';
import '../authoring.css';
import './desktop-refinement.css';
import * as styles from './DesktopShell.css';

/** Desktop manuscript surface; panels and commands remain owned by the shared workspace. */
export function DesktopShell({
  header,
  documentTitle,
  documentContext,
  status,
  workspaceScope,
  panels,
  beforeLayoutChange,
  requestedPanel,
}: ApplicationShellProps) {
  const requestSeq = useRef(0);
  const [effectiveRequest, setEffectiveRequest] = useState<WorkspacePanelRequest>();

  useEffect(() => {
    if (!requestedPanel?.id || !requestedPanel.sequence) return;
    setEffectiveRequest({ ...requestedPanel, sequence: ++requestSeq.current });
  }, [requestedPanel]);

  return (
    <div className={`${styles.shell} st-desktop-shell st-studio-shell`}>
      <div className={`${styles.main} st-studio-main`}>
        <div className={`${styles.topbar} st-studio-topbar`}>
          <div className={`${styles.identity} st-studio-identity`}>
            <a className={`${styles.wordmark} st-studio-wordmark`} href="/">
              codexia<span className={styles.wordmarkMark}>.</span>
            </a>
            <nav className={`${styles.breadcrumb} st-studio-breadcrumb`} aria-label="現在の原稿">
              <span>{documentContext || '作品ライブラリ'}</span>
              {documentTitle ? (
                <>
                  <span aria-hidden="true">/</span>
                  <strong className={styles.breadcrumbCurrent}>{documentTitle}</strong>
                </>
              ) : null}
            </nav>
          </div>
          <div className={`${styles.mastheadActions} st-studio-masthead-actions`}>
            <Button type="button" tone="chrome" size="dense" data-ux-control="PREF-01.A" className={`${styles.consoleLink} st-studio-console-link`} onClick={requestConsoleNavigation}>
              管理コンソール
            </Button>
            <IdentityManagementPanel placement="desktop" />
            <div className={`${styles.headerSlot} st-studio-header-slot`}>{header}</div>
          </div>
        </div>

        <Workspace
          scope={workspaceScope}
          mode="desktop"
          panels={panels}
          beforeLayoutChange={beforeLayoutChange}
          requestedPanel={effectiveRequest}
        />
        <section className={`${styles.status} st-desktop-status`} aria-label="保存と接続の状態">
          {status}
        </section>
      </div>
    </div>
  );
}
