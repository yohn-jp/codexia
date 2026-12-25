import { Button } from '../../ui/Button';
import { ActiveDraftText } from '../ActiveTextViews';
import type { WorkspaceAuthoringCoordinator } from '../authoring-composition';
import { persistenceLabels } from '../labels';
import * as conflict from '../PersistenceConflict.css';

/**
 * The comparison of the PostgreSQL head with the recovery draft while the save machine holds a conflict. Which
 * conflict, and whether it is resolved, is the machine's fact; the choices are sent back as commands.
 */
export function ConflictPanel({
  idPrefix,
  coordinator,
  head,
  adoptRecoveredDraft,
  discardRecoveredDraft,
}: {
  idPrefix: string;
  coordinator: WorkspaceAuthoringCoordinator;
  head: { markdown: string };
  adoptRecoveredDraft: () => void;
  discardRecoveredDraft: () => void;
}) {
  return (
    <section className={`pg-conflict ${conflict.panel}`} aria-labelledby={`${idPrefix}-pg-conflict-title`}>
      <h3 id={`${idPrefix}-pg-conflict-title`}>{persistenceLabels.revisionConflict}</h3>
      <p>ブラウザーDraftのbaseとPostgreSQLの最新版が違います。本文は上書きしていません。</p>
      <div className={`pg-conflict-comparison ${conflict.comparison}`}>
        <div className={conflict.comparisonColumn}>
          <h4>PostgreSQL最新版</h4>
          <pre className={conflict.text}>{head.markdown}</pre>
        </div>
        <div className={conflict.comparisonColumn}>
          <h4>回復Draft</h4>
          <pre className={conflict.text}>
            <ActiveDraftText coordinator={coordinator} />
          </pre>
        </div>
      </div>
      <Button
        tone="outline"
        size="control"
        type="button"
        className={conflict.action}
        data-ux-control="REC-01.C"
        onClick={adoptRecoveredDraft}
      >
        比較後、この回復Draftを最新版へ適用
      </Button>
      <Button tone="outline" size="control" type="button" className={conflict.action} onClick={() => discardRecoveredDraft()}>
        回復Draftを破棄してPostgreSQL最新版を開く
      </Button>
    </section>
  );
}
