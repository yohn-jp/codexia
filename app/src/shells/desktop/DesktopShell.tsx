import { requestConsoleNavigation } from '../../console/console-navigation';
import { consoleLabels } from '../../console/labels';
import { useSessionPrincipal } from '../../session-access';
import { IdentityManagementPanel } from '../../settings/IdentityManagementPanel';
import { MemberMcpButton } from '../../settings/MemberMcpPanel';
import { Button } from '../../ui/Button';
import type { ApplicationShellProps } from '../../workspace/contracts';
import { Workspace } from '../../workspace/Workspace';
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
  commands,
}: ApplicationShellProps) {
  const role = useSessionPrincipal()?.role;
  return (
    <div className={`${styles.shell} st-desktop-shell st-studio-shell`}>
      <div className={styles.main}>
        <div className={`${styles.topbar} st-studio-topbar`}>
          <div className={styles.identity}>
            <a className={`${styles.wordmark} st-studio-wordmark`} href="/">
              codexia<span className={styles.wordmarkMark}>.</span>
            </a>
            <nav className={`${styles.breadcrumb} st-studio-breadcrumb`} aria-label="現在の原稿">
              <span className={styles.breadcrumbContext} title={documentContext || undefined}>
                {documentContext || '作品ライブラリ'}
              </span>
              {documentTitle ? (
                <>
                  <span aria-hidden="true">/</span>
                  <strong className={styles.breadcrumbCurrent} title={documentTitle}>
                    {documentTitle}
                  </strong>
                </>
              ) : null}
            </nav>
          </div>
          <div className={styles.mastheadActions}>
            {role === 'member' ? <MemberMcpButton /> : null}
            {role === 'owner' ? (
              <>
                <Button
                  type="button"
                  tone="chrome"
                  size="dense"
                  data-ux-control="PREF-01.A"
                  className={styles.consoleLink}
                  onClick={requestConsoleNavigation}
                >
                  {consoleLabels.title}
                </Button>
                <IdentityManagementPanel placement="desktop" />
              </>
            ) : null}
            <div className={`${styles.headerSlot} st-studio-header-slot`}>{header}</div>
          </div>
        </div>

        <Workspace scope={workspaceScope} mode="desktop" panels={panels} beforeLayoutChange={beforeLayoutChange} commands={commands} />
        <section className={`${styles.status} st-desktop-status`} aria-label="保存と接続の状態">
          {status}
        </section>
      </div>
    </div>
  );
}
