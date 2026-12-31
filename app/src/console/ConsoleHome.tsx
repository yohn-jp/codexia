import { useEffect, useState } from 'react';
import { fetchMembers } from '../settings/member-client';
import { listPasskeys, listSessions } from '../settings/owner-auth-client';
import { fetchMcpClients, fetchOwnerIdentity } from '../settings/owner-security-client';
import { backupConsoleClient } from './backup-client';
import * as styles from './console.css';
import { backupReadiness, consentReadiness, identityReadiness, memberReadiness, securityReadiness } from './console-readiness';
import { CONSOLE_SECTIONS } from './console-sections';
import { CONNECTION_STATE_LABELS, driveConnectionApi } from './drive-connection-client';

type Readiness = Partial<Record<(typeof CONSOLE_SECTIONS)[number]['key'], string>>;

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
      identity => ({ identity: identityReadiness(identity.provider), consents: consentReadiness(identity.consents.length) }),
      { identity: UNCONFIRMED, consents: UNCONFIRMED },
    );
    settle(fetchMcpClients(fetch, signal), list => ({ mcp: `許可した外部AI ${list.clients.length}件` }), { mcp: UNCONFIRMED });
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
      {CONSOLE_SECTIONS.map(group => (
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
