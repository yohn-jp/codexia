import { helpPath, parseApplicationLocation } from '../../application/navigation';
import { requestConsoleNavigation } from '../../console/console-navigation';
import { consoleLabels } from '../../console/labels';
import { useSessionPrincipal } from '../../session-access';
import { IdentityManagementPanel } from '../../settings/IdentityManagementPanel';
import { MemberMcpButton } from '../../settings/MemberMcpPanel';
import { Button } from '../../ui/Button';
import { buttonStyle } from '../../ui/button.css';
import { DesktopLink } from '../../ui/DesktopLink';
import * as styles from './DesktopShell.css';

/** The entries of the signed-in person's own settings and, for the owner, the console. */
export function AccountActions({
  onSignOut,
  helpHref,
  onHelp,
}: {
  onSignOut: () => void;
  helpHref: string;
  onHelp: (path: string) => void;
}) {
  const role = useSessionPrincipal()?.role;
  return (
    <details className={styles.account}>
      <summary className={buttonStyle({ tone: 'chrome', size: 'dense' })}>アカウント</summary>
      <div className={styles.accountMenu}>
        {role === 'owner' && (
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
        )}
        {role === 'member' && (
          <MemberMcpButton
            helpLink={
              <DesktopLink href={helpPath('external-and-local-ai', parseApplicationLocation(helpHref)?.resource)} onNavigate={onHelp}>
                外部AIの利用ガイド
              </DesktopLink>
            }
          />
        )}
        <Button type="button" tone="chrome" size="dense" onClick={onSignOut}>
          ログアウト
        </Button>
      </div>
    </details>
  );
}
