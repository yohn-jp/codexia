import type { ReactNode } from 'react';
import { helpPath, LIBRARY_PATH } from '../../application/navigation';
import { JobInbox } from '../../components/JobInbox';
import { ThemeControl, useThemeSetting } from '../../components/ThemeControl';
import { Button } from '../../ui/Button';
import { DesktopLink } from '../../ui/DesktopLink';
import { AccountActions } from './AccountActions';
import * as styles from './DesktopPage.css';
import * as shell from './DesktopShell.css';

export interface DesktopPageProps {
  current: 'library' | 'help' | null;
  navigate: (path: string) => void;
  /** The manuscript this visit left, when it left one. */
  returnPath: string | null;
  sessionBlocked: boolean;
  onSignOut: () => void;
  children: ReactNode;
}

export function DesktopPage({ current, navigate, returnPath, sessionBlocked, onSignOut, children }: DesktopPageProps) {
  const { theme, themeError, changeTheme } = useThemeSetting();
  return (
    <div className={styles.page}>
      <header className={shell.topbar}>
        <nav className={styles.nav} aria-label="Codexia">
          <DesktopLink className={shell.wordmark} href={LIBRARY_PATH} onNavigate={navigate}>
            codexia<span className={shell.wordmarkMark}>.</span>
          </DesktopLink>
          <DesktopLink
            className={styles.navLink}
            href={LIBRARY_PATH}
            onNavigate={navigate}
            aria-current={current === 'library' ? 'page' : undefined}
          >
            マイライブラリ
          </DesktopLink>
          <DesktopLink
            className={styles.navLink}
            href={helpPath()}
            onNavigate={navigate}
            aria-current={current === 'help' ? 'page' : undefined}
          >
            ヘルプ
          </DesktopLink>
          {returnPath !== null && (
            <DesktopLink className={styles.navLink} href={returnPath} onNavigate={navigate}>
              原稿へ戻る
            </DesktopLink>
          )}
        </nav>
        <div className={shell.mastheadActions}>
          <AccountActions />
          <JobInbox sessionBlocked={sessionBlocked} />
          <ThemeControl mode={theme} placement="header" error={themeError} onChange={changeTheme} />
          <Button type="button" tone="chrome" size="dense" onClick={onSignOut}>
            ログアウト
          </Button>
        </div>
      </header>
      <main className={styles.body}>
        <div className={styles.column}>{children}</div>
      </main>
    </div>
  );
}
