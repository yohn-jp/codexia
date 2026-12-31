import { helpPath, LIBRARY_PATH } from '../../application/navigation';
import { DesktopLink } from '../../ui/DesktopLink';
import type { ApplicationShellProps } from '../../workspace/contracts';
import { Workspace } from '../../workspace/Workspace';
import { AccountActions } from './AccountActions';
import * as styles from './DesktopShell.css';

/** Desktop manuscript surface; panels and commands remain owned by the shared workspace. */
export function DesktopShell({
  header,
  documentTitle,
  documentContext,
  status,
  workspaceScope,
  referenceScope,
  panels,
  beforeLayoutChange,
  commands,
  onHome,
  onHelp,
  driveSync,
}: ApplicationShellProps & { onHome: () => void; onHelp: () => void; driveSync?: { href: string; onOpen: () => void } }) {
  return (
    <div className={`${styles.shell} st-desktop-shell st-studio-shell`}>
      <div className={styles.main}>
        <div className={`${styles.topbar} st-studio-topbar`}>
          <div className={styles.identity}>
            <DesktopLink className={`${styles.wordmark} st-studio-wordmark`} href={LIBRARY_PATH} onNavigate={onHome}>
              codexia<span className={styles.wordmarkMark}>.</span>
            </DesktopLink>
            {/* Beside the wordmark: the action row has no room for them in a narrow or zoomed window. */}
            <nav className={styles.places} aria-label="画面の移動">
              <DesktopLink className={styles.place} href={LIBRARY_PATH} onNavigate={onHome}>
                ホームへ
              </DesktopLink>
              <DesktopLink className={styles.place} href={helpPath()} onNavigate={onHelp}>
                ヘルプ
              </DesktopLink>
              {driveSync ? (
                <DesktopLink className={styles.place} href={driveSync.href} onNavigate={driveSync.onOpen}>
                  Drive同期
                </DesktopLink>
              ) : null}
            </nav>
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

        <Workspace
          scope={workspaceScope}
          referenceScope={referenceScope}
          mode="desktop"
          panels={panels}
          beforeLayoutChange={beforeLayoutChange}
          commands={commands}
        />
        <section className={`${styles.status} st-desktop-status`} aria-label="保存と接続の状態">
          {status}
        </section>
      </div>
    </div>
  );
}
