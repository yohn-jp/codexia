import { type ComponentProps, useCallback, useEffect, useState } from 'react';
import { LIBRARY_PATH, parseDesktopView } from '../application/navigation';
import { DriveSyncPage } from '../drive-sync/DriveSyncPage';
import { driveSummaryLabel, useDriveSyncWorks } from '../drive-sync/useDriveSyncWorks';
import { HelpView } from '../help/HelpView';
import { requireFreshOwnerPasskey } from '../settings/owner-reauthentication';
import { DesktopPage } from '../shells/desktop/DesktopPage';
import { DesktopLink } from '../ui/DesktopLink';
import * as page from '../ui/desktop-page.css';
import { storedSelection, type WorkspaceAuthoringCoordinator } from './authoring-composition';
import { LibraryHome } from './library/LibraryHome';
import { PersistenceWorkspace } from './PersistenceWorkspace';

/**
 * The screen an address shows. While a manuscript is open the workspace owns leaving it, so that every way out
 * passes its guard; the router moves between the screens that hold no manuscript and back into a work.
 */
export function DesktopRouter({
  coordinator,
  sessionBlocked,
  onSignOut,
}: {
  coordinator: WorkspaceAuthoringCoordinator;
  sessionBlocked: boolean;
  onSignOut: () => void;
}) {
  const [view, setView] = useState(() => parseDesktopView(window.location.href));
  const [returnPath, setReturnPath] = useState<string | null>(null);

  // Shows the address now in the address bar. Anything still in flight for the previous screen is outdated.
  const arrive = useCallback(() => {
    coordinator.beginSelection();
    const next = parseDesktopView(window.location.href);
    if (next.view === 'work') coordinator.confirmSelection(storedSelection(coordinator.authorScope));
    setView(next);
  }, [coordinator]);

  const navigate = useCallback(
    (path: string) => {
      window.history.pushState(null, '', path);
      arrive();
    },
    [arrive],
  );

  const leaveWork = useCallback((workPath: string) => {
    setReturnPath(workPath);
    setView(parseDesktopView(window.location.href));
  }, []);

  useEffect(() => {
    if (view.view === 'work') return;
    window.addEventListener('popstate', arrive);
    return () => window.removeEventListener('popstate', arrive);
  }, [arrive, view.view]);

  if (view.view === 'work')
    return <PersistenceWorkspace coordinator={coordinator} sessionBlocked={sessionBlocked} onSignOut={onSignOut} onLeaveWork={leaveWork} />;
  return (
    <DesktopPage
      current={view.view === 'library' || view.view === 'help' ? view.view : null}
      navigate={navigate}
      returnPath={returnPath}
      sessionBlocked={sessionBlocked}
      onSignOut={onSignOut}
    >
      {view.view === 'library' && <LibraryRoute coordinator={coordinator} sessionBlocked={sessionBlocked} navigate={navigate} />}
      {view.view === 'drive-sync' && (
        <DriveSyncPage
          projectId={view.projectId}
          focusDocumentId={view.documentId}
          sessionBlocked={sessionBlocked}
          navigate={navigate}
          reauthenticate={requireFreshOwnerPasskey}
        />
      )}
      {view.view === 'help' && <HelpView article={view.article} navigate={navigate} returnPath={returnPath} />}
      {view.view === 'unknown' && (
        <>
          <h1 className={page.title}>ページが見つかりません</h1>
          <p>
            <DesktopLink href={LIBRARY_PATH} onNavigate={navigate}>
              マイライブラリを開く
            </DesktopLink>
          </p>
        </>
      )}
    </DesktopPage>
  );
}

function LibraryRoute(props: Omit<ComponentProps<typeof LibraryHome>, 'drive'>) {
  const { owner, works } = useDriveSyncWorks(props.sessionBlocked);
  const summaries = new Map(Array.from(works, ([projectId, work]) => [projectId, `: ${driveSummaryLabel(work)}`]));
  return <LibraryHome {...props} drive={{ owner, summaries }} />;
}
