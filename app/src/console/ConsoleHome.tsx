import { useEffect, useState } from 'react';
import { fetchMembers } from '../settings/member-client';
import { listPasskeys, listSessions } from '../settings/owner-auth-client';
import { fetchOwnerIdentity } from '../settings/owner-security-client';
import { backupConsoleClient } from './backup-client';
import * as styles from './console.css';
import { backupReadiness, consentReadiness, identityReadiness, memberReadiness, securityReadiness } from './console-readiness';
import { CONNECTION_STATE_LABELS, driveConnectionApi } from './drive-connection-client';

const GROUPS = [
  { key: 'security', path: '/console/security', title: 'セキュリティ', description: 'パスキーとセッションを管理します。' },
  { key: 'members', path: '/console/members', title: '利用者', description: '招待と作品ごとの権限を管理します。' },
  { key: 'identity', path: '/console/identity', title: '連携ID', description: '外部IDプロバイダーの設定を管理します。' },
  { key: 'apps', path: '/console/identity', title: 'アプリのアクセス', description: 'アプリの同意と外部AIの許可を管理します。' },
  { key: 'drive', path: '/console/drive-sync', title: '原稿の外部公開', description: '公開先のGoogleアカウントを接続します。' },
  { key: 'backups', path: '/console/backups', title: 'バックアップ', description: '保管先と保全状況を確認します。' },
] as const;

type Readiness = Partial<Record<(typeof GROUPS)[number]['key'], string>>;

const UNCONFIRMED = '準備状況を確認できません。';

/** Each read settles on its own, so one unavailable source leaves the other groups readable. */
function useReadiness(): Readiness {
  const [readiness, setReadiness] = useState<Readiness>({});
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
    const settle = <T,>(read: Promise<T>, describe: (value: T) => Readiness, unavailable: Readiness) => {
      void read
        .then(describe, () => unavailable)
        .then(next => {
          if (!controller.signal.aborted) setReadiness(current => ({ ...current, ...next }));
        });
    };
    settle(
      Promise.all([listPasskeys(), listSessions()]),
      ([passkeys, sessions]) => ({ security: securityReadiness(passkeys.length, sessions.length) }),
      { security: UNCONFIRMED },
    );
    settle(fetchMembers(), members => ({ members: memberReadiness(members) }), { members: UNCONFIRMED });
    settle(
      fetchOwnerIdentity(fetch, signal),
      identity => ({ identity: identityReadiness(identity.provider), apps: consentReadiness(identity.consents.length) }),
      { identity: UNCONFIRMED, apps: UNCONFIRMED },
    );
    settle(driveConnectionApi.connection(signal), connection => ({ drive: CONNECTION_STATE_LABELS[connection.state] }), {
      drive: UNCONFIRMED,
    });
    settle(backupConsoleClient.status(undefined, signal), status => ({ backups: backupReadiness(status) }), { backups: UNCONFIRMED });
    return () => controller.abort();
  }, []);
  return readiness;
}

export function ConsoleHome({ href }: { href: (path: string) => string }) {
  const readiness = useReadiness();
  return (
    <nav className={styles.cards} aria-label="設定項目">
      {GROUPS.map(group => (
        <a className={styles.card} key={group.key} href={href(group.path)}>
          <span className={styles.cardTitle}>{group.title}</span>
          <span>{group.description}</span>
          <span className={styles.cardStatus}>{readiness[group.key] ?? '準備状況を確認しています。'}</span>
          <span className={styles.cardChevron} aria-hidden="true">
            ›
          </span>
        </a>
      ))}
    </nav>
  );
}
