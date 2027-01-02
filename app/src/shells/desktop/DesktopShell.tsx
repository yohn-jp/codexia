import type { ReactNode } from 'react';
import { LIBRARY_PATH } from '../../application/navigation';
import { DesktopLink } from '../../ui/DesktopLink';
import type { ApplicationShellProps } from '../../workspace/contracts';
import { Workspace } from '../../workspace/Workspace';
import { AccountActions, type SecurityDialogEntry } from './AccountActions';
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
  commandSource,
  onHome,
  onHelp,
  helpHref,
  onSignOut,
  security,
  accountExtras,
}: ApplicationShellProps & {
  onHome: () => void;
  onHelp: (path: string) => void;
  helpHref: string;
  onSignOut: () => void;
  security: SecurityDialogEntry;
  accountExtras?: ReactNode;
}) {
  return (
    <div className={`${styles.shell} st-desktop-shell st-studio-shell`}>
      <div className={styles.main}>
        <Workspace
          chrome={
            <>
              <div className={styles.identity}>
                <span className={`${styles.wordmark} st-studio-wordmark`}>
                  codexia<span className={styles.wordmarkMark}>.</span>
                </span>
                <nav className={styles.places} aria-label="画面の移動">
                  <DesktopLink className={styles.place} href={LIBRARY_PATH} onNavigate={onHome}>
                    マイライブラリ
                  </DesktopLink>
                  <DesktopLink className={styles.place} href={helpHref} onNavigate={onHelp}>
                    ヘルプ
                  </DesktopLink>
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
                <AccountActions security={security} onSignOut={onSignOut} helpHref={helpHref} onHelp={onHelp}>
                  {accountExtras}
                </AccountActions>
                <div className={`${styles.headerSlot} st-studio-header-slot`}>{header}</div>
              </div>
            </>
          }
          scope={workspaceScope}
          referenceScope={referenceScope}
          mode="desktop"
          panels={panels}
          beforeLayoutChange={beforeLayoutChange}
          commands={commands}
          commandSource={commandSource}
        />
        <section className={`${styles.status} st-desktop-status`} aria-label="保存と接続の状態">
          {status}
        </section>
      </div>
    </div>
  );
}
