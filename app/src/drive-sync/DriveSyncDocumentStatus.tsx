import { useEffect, useState } from 'react';
import { useSessionPrincipal } from '../session-access';
import { Button } from '../ui/Button';
import * as styles from './drive-sync.css';
import { type DriveFileView, driveSyncApi } from './drive-sync-client';
import { FILE_STATE_LABELS } from './drive-sync-labels';

/**
 * Drive reflection of the open document, shown apart from the save state: a confirmed save says nothing about
 * Drive. Nothing is shown for a work that is not linked or while the state cannot be read.
 */
export function DriveSyncDocumentStatus({
  projectId,
  documentId,
  revisionId,
  sessionBlocked,
  onOpen,
}: {
  projectId: string;
  documentId: string;
  revisionId: string;
  sessionBlocked: boolean;
  onOpen: () => void;
}) {
  const owner = useSessionPrincipal()?.role === 'owner';
  const [shown, setShown] = useState<{ key: string; file: DriveFileView }>();
  const key = `${projectId}/${documentId}`;
  useEffect(() => {
    if (!owner || sessionBlocked) return;
    const controller = new AbortController();
    const read = () =>
      driveSyncApi
        .work(projectId, controller.signal)
        .then(({ link }) => {
          if (controller.signal.aborted) return;
          const file = link?.files.find(candidate => candidate.documentId === documentId);
          setShown(file && { key: `${projectId}/${documentId}`, file });
        })
        .catch(() => {
          if (!controller.signal.aborted) setShown(undefined);
        });
    void read();
    window.addEventListener('focus', read);
    return () => {
      controller.abort();
      window.removeEventListener('focus', read);
    };
  }, [documentId, owner, projectId, revisionId, sessionBlocked]);
  if (!owner || shown?.key !== key) return null;
  return (
    <p className={styles.statusLine}>
      <span>Drive: {FILE_STATE_LABELS[shown.file.state]}</span>
      <Button type="button" tone="outline" size="dense" onClick={onOpen}>
        同期の管理
      </Button>
    </p>
  );
}
