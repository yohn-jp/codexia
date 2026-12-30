import { useEffect, useState } from 'react';
import { api } from '../api';
import { ApiError } from '../api-error';
import { applicationPath } from '../application/navigation';
import { documentPlaceNames } from '../persistence/outline-projection';
import { readWorkspaceSelection } from '../persistence/selection';
import { DesktopLink } from '../shells/desktop/DesktopLink';
import type { BrowserJournal } from '../storage/journal';
import { Button } from '../ui/Button';
import { buttonStyle } from '../ui/button.css';
import { formatDateTime } from '../ui/date-time';
import * as styles from './library.css';

type LastWork =
  | { kind: 'loading' }
  | { kind: 'work'; projectId: string; documentId: string; title: string; place: string | null; activeAt: string | null }
  | { kind: 'document-gone'; projectId: string; title: string }
  | { kind: 'gone' | 'denied' | 'failed' };

const notFound = (error: unknown) => error instanceof ApiError && error.status === 404;

/** Confirms what this author last had open before offering it. Anything unconfirmed is left out, never guessed. */
async function readLastWork(projectId: string, documentId: string, signal: AbortSignal): Promise<LastWork> {
  const { project } = await api.persistenceProject(projectId, signal);
  const base = { projectId, title: project.title };
  if (!documentId) return { kind: 'work', ...base, documentId, place: null, activeAt: null };
  try {
    const { document } = await api.persistenceDocument(projectId, documentId, signal);
    const [outline, activity] = await Promise.all([
      api.persistenceDocuments(projectId, undefined, signal).catch(() => null),
      api.recentActivity(projectId, signal).catch(() => null),
    ]);
    const activeAt = activity?.items
      .filter(item => item.sceneId === documentId)
      .map(item => item.updatedAt)
      .sort()
      .at(-1);
    return {
      kind: 'work',
      ...base,
      documentId,
      place: (outline && documentPlaceNames(outline.documents).get(documentId)) ?? document.title,
      activeAt: activeAt ?? null,
    };
  } catch (error) {
    if (notFound(error)) return { kind: 'document-gone', ...base };
    throw error;
  }
}

export function ResumeCard({
  authorScope,
  journal,
  navigate,
}: {
  authorScope: string;
  journal: BrowserJournal | null;
  navigate: (path: string) => void;
}) {
  const [last] = useState(() => readWorkspaceSelection(window.localStorage, authorScope));
  const [state, setState] = useState<LastWork>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [hasDraft, setHasDraft] = useState(false);

  useEffect(() => {
    if (!last?.projectId) return;
    const controller = new AbortController();
    setState({ kind: 'loading' });
    void readLastWork(last.projectId, last.documentId, controller.signal)
      .then(next => {
        if (!controller.signal.aborted) setState(next);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({ kind: notFound(error) ? 'gone' : error instanceof ApiError && error.status === 403 ? 'denied' : 'failed' });
      });
    return () => controller.abort();
  }, [last, attempt]);

  useEffect(() => {
    if (!journal || !last?.documentId) return;
    let current = true;
    void journal
      .getPersistenceDraft(last.projectId, last.documentId, authorScope)
      .then(draft => {
        if (current) setHasDraft(draft !== undefined);
      })
      // An unreadable journal says nothing about a draft; opening the manuscript reports it.
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [journal, last, authorScope]);

  if (!last?.projectId || state.kind === 'loading') return null;
  return (
    <section className={styles.resume} aria-label="前回の執筆">
      {state.kind === 'work' && (
        <>
          <h2 className={styles.resumeTitle}>{state.title}</h2>
          {state.place !== null && <p className={styles.hint}>{state.place}</p>}
          {state.activeAt !== null && <p className={styles.hint}>最終活動: {formatDateTime(state.activeAt)}</p>}
          {Boolean(hasDraft) && <p className={styles.hint}>このブラウザーに回復用の下書きがあります。原稿を開いて確認してください。</p>}
          <DesktopLink
            className={`${buttonStyle({ tone: 'outline', size: 'control' })} ${styles.action}`}
            href={applicationPath('desktop', { projectId: state.projectId, sceneId: state.documentId || undefined })}
            onNavigate={navigate}
          >
            執筆を再開
          </DesktopLink>
        </>
      )}
      {state.kind === 'document-gone' && (
        <>
          <p role="status">前回開いた原稿は削除されたか、見つかりません。</p>
          <DesktopLink
            className={`${buttonStyle({ tone: 'outline', size: 'control' })} ${styles.action}`}
            href={applicationPath('desktop', { projectId: state.projectId })}
            onNavigate={navigate}
          >
            「{state.title}」を開く
          </DesktopLink>
        </>
      )}
      {state.kind === 'gone' && <p role="status">前回開いた作品は削除されたか、見つかりません。</p>}
      {state.kind === 'denied' && <p role="status">前回開いた作品を利用する権限がありません。</p>}
      {state.kind === 'failed' && (
        <>
          <p role="alert">前回の原稿を確認できませんでした。</p>
          <Button type="button" tone="outline" size="control" onClick={() => setAttempt(value => value + 1)}>
            再試行
          </Button>
        </>
      )}
    </section>
  );
}
