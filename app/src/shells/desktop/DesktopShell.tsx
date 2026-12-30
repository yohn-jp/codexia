import { LIBRARY_PATH } from '../../application/navigation';
import type { ApplicationShellProps } from '../../workspace/contracts';
import { Workspace } from '../../workspace/Workspace';
import { AccountActions } from './AccountActions';
import { DesktopLink } from './DesktopLink';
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
  onHome,
}: ApplicationShellProps & { onHome: () => void }) {
  return (
    <div className={`${styles.shell} st-desktop-shell st-studio-shell`}>
      <div className={styles.main}>
        <div className={`${styles.topbar} st-studio-topbar`}>
          <div className={styles.identity}>
            <DesktopLink className={`${styles.wordmark} st-studio-wordmark`} href={LIBRARY_PATH} onNavigate={onHome}>
              codexia<span className={styles.wordmarkMark}>.</span>
            </DesktopLink>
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
            <AccountActions />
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
