import { useCallback, useId, useState } from 'react';
import { BackupOverview } from './BackupOverview';
import { BackupSetupDialog, type BackupSetupStart } from './BackupSetupDialog';
import { useBackupRead } from './backup-actions';
import { type BackupRun, backupConsoleClient, backupId } from './backup-client';
import * as styles from './backup-console.css';
import { providerLabels, repositoryPath } from './backup-destination';
import {
  BackupDetails,
  BackupFeedback,
  type BackupHref,
  BackupRefresh,
  backupQuery,
  backupStateLabel,
  backupTime,
  backupValue,
} from './backup-view';
import * as consoleStyles from './console.css';

const root = '/console/backups';
const pages = [
  [root, '保全状況'],
  [`${root}/history`, '保全履歴'],
  [`${root}/recovery`, '復旧の証拠'],
] as const;
const setupPaths: Readonly<Record<string, BackupSetupStart>> = {
  [`${root}/destination`]: 'destination',
  [`${root}/verification`]: 'verification',
};

export function BackupConsole({ href, onReauthenticate }: { href: BackupHref; onReauthenticate: () => void }) {
  const pathname = window.location.pathname.replace(/\/$/u, '');
  const requested = setupPaths[pathname] ?? null;
  const [setup, setSetup] = useState<BackupSetupStart | null>(requested);
  const [closed, setClosed] = useState(0);
  // The setup dialog opens over the overview; its two URLs stay as entry points to it.
  const page = requested ? root : pathname;

  function close() {
    setSetup(null);
    setClosed(count => count + 1);
    window.history.replaceState(window.history.state, '', href(root));
  }

  return (
    <div className={styles.content}>
      <nav className={styles.navigation} aria-label="バックアップ管理">
        {pages.map(([path, name]) => (
          <a key={path} href={href(path)} aria-current={path === page ? 'page' : undefined} className={styles.navLink}>
            {name}
          </a>
        ))}
      </nav>
      {page === `${root}/history` ? (
        <BackupHistory href={href} onReauthenticate={onReauthenticate} />
      ) : page === `${root}/recovery` ? (
        <BackupRecovery onReauthenticate={onReauthenticate} />
      ) : (
        <BackupOverview key={closed} href={href} onReauthenticate={onReauthenticate} onSetup={setSetup} />
      )}
      {setup != null && <BackupSetupDialog start={setup} onReauthenticate={onReauthenticate} onClose={close} />}
    </div>
  );
}

function BackupHistory({ href, onReauthenticate }: { href: BackupHref; onReauthenticate: () => void }) {
  const query = new URLSearchParams(window.location.search);
  const selected = backupId.safeParse(query.get('run')).data;
  const cursor = backupId.safeParse(query.get('cursor')).data;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [page, runDetail] = await Promise.all([
        backupConsoleClient.runs(cursor, signal),
        selected
          ? backupConsoleClient.run(selected, signal).then(
              value => ({ value, error: null }),
              error => ({ value: null, error }),
            )
          : null,
      ]);
      return { page, runDetail };
    },
    [cursor, selected],
  );
  const { read, refresh } = useBackupRead(load);
  return (
    <>
      <h2>保全履歴</h2>
      <BackupRefresh refresh={refresh} disabled={read.state === 'loading'} />
      <BackupFeedback
        busy={read.state === 'loading'}
        error={read.state === 'error' ? read.error : null}
        onReauthenticate={onReauthenticate}
      />
      {query.has('run') && !selected && <p role="alert">指定された実行 ID を確認できません。</p>}
      {read.state === 'ready' && (
        <>
          {read.value.runDetail?.value != null && <RunResults run={read.value.runDetail.value} />}
          {read.value.runDetail?.error ? <BackupFeedback error={read.value.runDetail.error} onReauthenticate={onReauthenticate} /> : null}
          {read.value.page.runs.length ? (
            <ul className={styles.list}>
              {read.value.page.runs.map(run => (
                <li className={styles.listItem} key={run.runId}>
                  <a
                    className={`codexia-console__link ${consoleStyles.link}`}
                    href={backupQuery(href, 'history', { run: run.runId, cursor })}
                    aria-current={run.runId === selected ? 'true' : undefined}
                  >
                    {backupTime(run.createdAt)} <span className={styles.runId}>{run.runId}</span>
                  </a>
                  <span>{backupStateLabel(run.status)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p>このページにバックアップの実行記録はありません。</p>
          )}
          {Boolean(cursor) && (
            <a className={`codexia-console__link ${consoleStyles.link}`} href={backupQuery(href, 'history', {})}>
              最新の履歴
            </a>
          )}
          {read.value.page.nextCursor != null && read.value.page.nextCursor.length > 0 && (
            <a
              className={`codexia-console__link ${consoleStyles.link}`}
              href={backupQuery(href, 'history', { cursor: read.value.page.nextCursor })}
            >
              以前の履歴
            </a>
          )}
          <p>
            <a className={`codexia-console__link ${consoleStyles.link}`} href={href(`${root}/recovery`)}>
              独立した復元試験の証拠
            </a>
          </p>
        </>
      )}
    </>
  );
}

function RunResults({ run }: { run: BackupRun }) {
  const uniqueElementId = useId();
  return (
    <section className={styles.section} aria-labelledby={`${uniqueElementId}-backup-run-heading`}>
      <h3 id={`${uniqueElementId}-backup-run-heading`}>実行の詳細</h3>
      <BackupDetails
        items={[
          ['実行 ID', backupValue(run.runId)],
          ['照合状態', backupStateLabel(run.status)],
          ['実行段階', run.phase],
          ['設定リビジョン', run.revision ?? '未確認'],
          ['ソース', run.sourceSha ? backupValue(run.sourceSha) : '未確認'],
          ['イメージダイジェスト', run.imageDigest ? backupValue(run.imageDigest) : '未確認'],
          ['バックアップデータ SHA-256', run.manifestSha256 ? backupValue(run.manifestSha256) : '未確認'],
          ...(run.offVmConfirmation?.offVmMethod === 'restic'
            ? ([
                ['Restic repository ID', backupValue(run.offVmConfirmation.repositoryId ?? '未確認')],
                ['Restic snapshot ID', backupValue(run.offVmConfirmation.snapshotId ?? '未確認')],
                ['DB 論理 fingerprint', backupValue(run.offVmConfirmation.databaseFingerprint ?? '未確認')],
              ] as const)
            : run.offVmConfirmation?.offVmMethod === 's3'
              ? ([
                  ['遠隔照合', 'S3'],
                  ['独立した保全証拠の SHA-256', backupValue(run.offVmConfirmation.receiptSha256 ?? '未確認')],
                  ['コミットマーカーの SHA-256', backupValue(run.offVmConfirmation.markerSha256 ?? '未確認')],
                ] as const)
              : run.offVmConfirmation?.offVmMethod === 'independent_mount'
                ? ([
                    ['遠隔照合', '独立マウントの照合。S3 では保全失敗'],
                    ['独立保管物の SHA-256', backupValue(run.offVmConfirmation.independentArtifactSha256 ?? '未確認')],
                  ] as const)
                : []),
          ['観測日時', backupTime(run.observedAt)],
          ...(run.reasonCode ? ([['理由コード', backupValue(run.reasonCode)]] as const) : []),
        ]}
      />
    </section>
  );
}

const missingConditions: Readonly<Record<string, string>> = {
  verified_off_vm_backup: '遠隔暗号文の照合',
  independent_restore_drill_for_latest_backup: '最新の保全点からの独立した復元試験',
  candidate_api_readiness: '復元したデータでの API 起動確認',
};

function BackupRecovery({ onReauthenticate }: { onReauthenticate: () => void }) {
  const load = useCallback(async (signal: AbortSignal) => {
    const [recovery, status, config] = await Promise.all([
      backupConsoleClient.recovery(signal),
      backupConsoleClient.status(undefined, signal),
      backupConsoleClient.config(signal),
    ]);
    return { recovery, status, config };
  }, []);
  const { read, refresh } = useBackupRead(load);
  return (
    <>
      <h2>復旧の証拠</h2>
      <BackupRefresh refresh={refresh} disabled={read.state === 'loading'} />
      <BackupFeedback
        busy={read.state === 'loading'}
        error={read.state === 'error' ? read.error : null}
        onReauthenticate={onReauthenticate}
      />
      {read.state === 'ready' && (
        <BackupDetails
          items={[
            [
              '復元試験',
              read.value.recovery.status === 'DRILL_PASSED'
                ? '最新の保全点で合格'
                : read.value.recovery.status === 'stale'
                  ? '以前の保全点の記録。最新の保全点は未確認'
                  : read.value.recovery.status === 'partial'
                    ? '確認が一部未完了'
                    : '未確認',
            ],
            [
              '最新の遠隔保全',
              read.value.recovery.lastVerifiedOffVmBackup === 'unknown'
                ? '未確認'
                : backupValue(read.value.recovery.lastVerifiedOffVmBackup.runId),
            ],
            [
              '最新の検証済み Restic repository ID',
              read.value.status.lastVerifiedOffVmBackup === 'unknown'
                ? '未確認'
                : backupValue(read.value.status.lastVerifiedOffVmBackup.offVmConfirmation?.repositoryId ?? '未確認'),
            ],
            [
              'Restic復旧パスワードのVM外保管',
              read.value.config.active?.resticPasswordStoredExternally === true ? '利用者が保管を確認' : '未確認',
            ],
            ...(read.value.config.active
              ? ([
                  [
                    '保存先',
                    `${providerLabels[read.value.config.active.provider]} · ${backupValue(
                      repositoryPath(read.value.config.active.provider, read.value.config.active),
                    )}`,
                  ],
                  ...(read.value.config.active.provider === 'sftp'
                    ? ([
                        [
                          'SFTP 接続先',
                          `${read.value.config.active.username}@${read.value.config.active.host}:${read.value.config.active.port}`,
                        ],
                        ['SSH host-key fingerprint', read.value.config.active.hostKeyFingerprint ?? '未確認'],
                      ] as const)
                    : []),
                ] as const)
              : []),
            ...(read.value.recovery.restoreDrill === 'unknown'
              ? []
              : ([
                  ['試験対象の実行 ID', backupValue(read.value.recovery.restoreDrill.runId)],
                  ['試験日時', backupTime(read.value.recovery.restoreDrill.observedAt)],
                  ['マニフェスト SHA-256', backupValue(read.value.recovery.restoreDrill.manifestSha256)],
                  ['復元証拠の SHA-256', backupValue(read.value.recovery.restoreDrill.receiptSha256)],
                ] as const)),
            ...(read.value.recovery.missingConditions.length
              ? ([
                  [
                    '不足している確認',
                    <ul key="conditions">
                      {read.value.recovery.missingConditions.map(condition => (
                        <li key={condition}>
                          {Object.hasOwn(missingConditions, condition) ? missingConditions[condition] : '運用担当者による確認'}
                        </li>
                      ))}
                    </ul>,
                  ],
                ] as const)
              : []),
          ]}
        />
      )}
      <p className={styles.hint}>
        独立復元には保存先への資格情報、repository ID の照合、SFTPでは独立経路で確認した host key、Restic 復旧パスワードが必要です。SFTP
        鍵は保存先の管理権限が残っていれば再発行できますが、復旧パスワードはVM外の保管先から回収してください。VM
        を失った場合は保護された運用環境から標準 Restic で復元してください。復旧パスワードの保管申告は復元成功を示しません。
      </p>
      <p className={styles.hint}>本番の復元は、復旧担当者が承認を受けて実施します。</p>
      <a
        className={`codexia-console__link ${consoleStyles.link}`}
        href="https://github.com/yohn-jp/codexia/blob/main/docs/deployment/BACKUP.sdoc"
      >
        復旧担当者向けの手順
      </a>
    </>
  );
}
