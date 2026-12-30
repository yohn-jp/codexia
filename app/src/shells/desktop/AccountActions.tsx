import { requestConsoleNavigation } from '../../console/console-navigation';
import { consoleLabels } from '../../console/labels';
import { useSessionPrincipal } from '../../session-access';
import { IdentityManagementPanel } from '../../settings/IdentityManagementPanel';
import { MemberMcpButton } from '../../settings/MemberMcpPanel';
import { Button } from '../../ui/Button';
import * as styles from './DesktopShell.css';

/** The entries of the signed-in person's own settings and, for the owner, the console. */
export function AccountActions() {
  const role = useSessionPrincipal()?.role;
  if (role === 'member') return <MemberMcpButton />;
  if (role !== 'owner') return null;
  return (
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
  );
}
