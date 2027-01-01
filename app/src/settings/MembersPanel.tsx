import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../api';
import { CommandButton } from '../ui/CommandButton';
import { formatDateTime } from '../ui/date-time';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './identity-management.css';
import type { Work } from './McpClientDialog';
import { MemberAccessDialog } from './MemberAccessDialog';
import { type MemberAction, MemberActionDialog } from './MemberActionDialog';
import { type InvitationProvider, MemberInviteDialog } from './MemberInviteDialog';
import { permissionLabels } from './member-access-draft';
import { fetchMembers, type Member, type MemberList, revokeInvitation, revokeMemberSessions, setMemberActive } from './member-client';
import type { MemberWrite } from './member-write';
import { currentAccountProfile } from './owner-auth-client';
import { fetchOwnerOidc, type OwnerOidcSummary } from './owner-security-client';

/** `undefined` while reading, `null` when the read failed. */
type Read<T> = T | null | undefined;

type View =
  | { readonly type: 'invite'; readonly members: MemberList }
  | { readonly type: 'access'; readonly member: Member; readonly works: readonly Work[] }
  | { readonly type: 'action'; readonly action: MemberAction };

interface Owner {
  readonly name: string;
  readonly email: string;
}

async function allWorks(): Promise<Work[]> {
  const works: Work[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.persistenceProjectPage(200, cursor, AbortSignal.timeout(10_000));
    works.push(...page.projects.map(({ id, title }) => ({ id, title })));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return works;
}

function invitationProvider(summary: OwnerOidcSummary): InvitationProvider {
  if (summary.active && !summary.disabled) return { state: 'active', issuer: summary.active.issuer };
  if (summary.disabled) return { state: 'inactive', reason: '外部IDプロバイダーが無効なため、招待できません。' };
  if (summary.candidate) return { state: 'inactive', reason: '外部IDプロバイダーが有効化前のため、招待できません。' };
  if (summary.status === 'unconfigured') return { state: 'inactive', reason: '外部IDプロバイダーが未設定のため、招待できません。' };
  return { state: 'inactive', reason: '管理画面で有効化した外部IDプロバイダーを利用できないため、招待できません。' };
}

function sessionsAction(member: Member): MemberAction {
  return {
    title: 'セッションを失効',
    target: member.name || member.email,
    effects: [
      'この利用者のすべてのサインインと、外部AI・アプリの接続と同意を失効します。',
      member.active ? '利用者は再びサインインできます。接続には再同意が必要です。' : '停止中のため、再開するまでサインインできません。',
      '他の利用者と所有者には影響しません。',
    ],
    confirm: 'パスキーで認証して失効',
    danger: true,
    done: 'セッションと外部AIの接続を失効しました。',
    run: () => revokeMemberSessions(member.userId),
  };
}

function statusAction(member: Member): MemberAction {
  const target = member.name || member.email;
  return member.active
    ? {
        title: '利用者を停止',
        target,
        effects: [
          'ただちに利用を拒否し、サインインと外部AI・アプリの接続と同意を失効します。',
          '再開するまでサインインできません。作品は削除しません。',
          'IDプロバイダー側で停止するだけでは、Codexiaの既存セッションは終了しません。',
        ],
        confirm: 'パスキーで認証して停止',
        danger: true,
        done: '利用者を停止しました。',
        run: () => setMemberActive(member.userId, false),
      }
    : {
        title: '利用者を再開',
        target,
        effects: ['割り当て済みの権限で再びサインインできます。', '外部AI・アプリは再接続が必要です。'],
        confirm: 'パスキーで認証して再開',
        danger: false,
        done: '利用者を再開しました。',
        run: () => setMemberActive(member.userId, true),
      };
}

/** Owner-only management of additional users. The server requires a fresh passkey for every change. */
export function MembersPanel({ identityHref }: { identityHref: string }) {
  const id = useId();
  const [members, setMembers] = useState<Read<MemberList>>(undefined);
  const [works, setWorks] = useState<Read<readonly Work[]>>(undefined);
  const [provider, setProvider] = useState<InvitationProvider>();
  const [owner, setOwner] = useState<Owner | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [message, setMessage] = useState('');
  const inviteButton = useRef<HTMLButtonElement>(null);

  // Each read settles on its own, so a failed one does not take the other operations away.
  const loadMembers = () => {
    setMembers(undefined);
    void fetchMembers().then(setMembers, () => setMembers(null));
  };
  const loadWorks = () => {
    setWorks(undefined);
    void allWorks().then(setWorks, () => setWorks(null));
  };

  useEffect(() => {
    loadMembers();
    loadWorks();
    void fetchOwnerOidc().then(
      summary => setProvider(invitationProvider(summary)),
      () => setProvider({ state: 'unknown' }),
    );
    void currentAccountProfile().then(setOwner, () => setOwner(null));
  }, []);

  // The browser returns focus to the invoker. A changed row can leave none, which is only settled once it is redrawn.
  const shown = useRef(false);
  useEffect(() => {
    if (view === null && shown.current && document.activeElement === document.body) inviteButton.current?.focus();
    shown.current = view !== null;
  }, [view]);

  function written(write: MemberWrite, done: string) {
    if (write.kind === 'not-sent') return;
    setMembers(write.members);
    const result = write.kind === 'saved' ? done : write.message;
    setMessage(write.members === null ? `${result}一覧を更新できませんでした。` : result);
  }

  const open = (next: View) => {
    setMessage('');
    setView(next);
  };
  const closed = () => setView(null);

  const assignment = (projectId: string) => {
    if (works === undefined) return '作品名を確認しています';
    if (works === null) return '作品名を取得できません';
    return works.find(work => work.id === projectId)?.title ?? '削除された作品';
  };

  return (
    <div className={styles.content}>
      <section className={styles.section} aria-labelledby={`${id}-members`}>
        <div className={styles.titleRow}>
          <h2 className={styles.heading({ level: 'h2' })} id={`${id}-members`}>
            登録済みの利用者
          </h2>
          <CommandButton
            command="CON-22.A"
            action="open-invite"
            ref={inviteButton}
            disabled={!members || provider === undefined || provider.state === 'inactive'}
            onRequest={() => members && open({ type: 'invite', members })}
          >
            利用者を招待
          </CommandButton>
        </div>
        <p className={styles.intro}>
          招待した相手だけがサインインできます。登録直後は何も利用できないため、作品ごとに権限を割り当ててください。
        </p>
        {provider?.state === 'inactive' && (
          <p className={styles.hint} role="status">
            {provider.reason} <a href={identityHref}>ログイン方式を設定</a>
          </p>
        )}
        {provider?.state === 'unknown' && (
          <p className={styles.hint} role="status">
            外部IDプロバイダーの状態を確認できません。招待の可否は発行時に確認します。
          </p>
        )}
        {Boolean(message) && <StatusMessage role="status">{message}</StatusMessage>}
        {owner !== null && (
          <ul className={styles.list} aria-label="所有者">
            <li className={styles.listItem}>
              <div className={styles.itemMain}>
                <h3 className={styles.heading({ level: 'h3' })}>{owner.name || owner.email}（所有者）</h3>
                <p className={styles.meta}>{owner.email}</p>
                <p className={styles.meta}>この配備の唯一の管理者です。停止や招待の対象ではありません。</p>
              </div>
            </li>
          </ul>
        )}
        {members === undefined && (
          <p className={styles.hint} role="status">
            利用者を確認しています。
          </p>
        )}
        {members === null && (
          <>
            <StatusMessage tone="error" className={styles.errorBox} role="alert">
              利用者と招待を読み込めませんでした。
            </StatusMessage>
            <CommandButton command="CON-22.A" action="reload-members" tone="quiet" onRequest={loadMembers}>
              利用者を再読み込み
            </CommandButton>
          </>
        )}
        {works === null && (
          <>
            <StatusMessage tone="error" className={styles.errorBox} role="alert">
              作品一覧を読み込めないため、権限は変更できません。停止とセッションの失効は利用できます。
            </StatusMessage>
            <CommandButton command="CON-22.B" action="reload-works" tone="quiet" onRequest={loadWorks}>
              作品一覧を再読み込み
            </CommandButton>
          </>
        )}
        {members && members.members.length === 0 && <p className={styles.empty}>追加の利用者はいません。</p>}
        {members && members.members.length > 0 && (
          <ul className={styles.list} aria-label="追加の利用者">
            {members.members.map(member => (
              <li className={styles.listItem} key={member.userId}>
                <div className={styles.itemMain}>
                  <h3 className={styles.heading({ level: 'h3' })}>
                    {member.name || member.email}（{member.active ? '登録済み' : '停止中'}）
                  </h3>
                  {/* The server stores a placeholder under `.invalid` when another identity already holds the address. */}
                  {Boolean(member.email) && !member.email.endsWith('.invalid') && <p className={styles.meta}>{member.email}</p>}
                  <p className={styles.meta}>
                    {member.projects.length === 0 ? '作品権限：未割当' : `割り当てた作品 ${member.projects.length}件`}・作品の作成
                    {member.createProjects ? 'を許可' : 'は不可'}
                  </p>
                  {member.projects.map(project => (
                    <p className={styles.meta} key={project.projectId}>
                      {assignment(project.projectId)}: {permissionLabels(project.permissions)}
                    </p>
                  ))}
                  <details>
                    <summary>識別情報</summary>
                    <p className={styles.meta}>issuer: {member.issuer}</p>
                    <p className={styles.meta}>subject: {member.subject}</p>
                  </details>
                </div>
                <div className={styles.providerActions}>
                  <CommandButton
                    command="CON-22.B"
                    action={`access:${member.userId}`}
                    tone="quiet"
                    disabled={!works}
                    onRequest={() => works && open({ type: 'access', member, works })}
                  >
                    {member.projects.length === 0 ? '作品権限を割り当てる' : '権限を変更'}
                  </CommandButton>
                  <CommandButton
                    command="CON-22.B"
                    action={`open-sessions:${member.userId}`}
                    tone="quiet"
                    onRequest={() => open({ type: 'action', action: sessionsAction(member) })}
                  >
                    セッションを失効
                  </CommandButton>
                  <CommandButton
                    command="CON-22.B"
                    action={`open-status:${member.userId}`}
                    tone={member.active ? 'dangerOutline' : 'quiet'}
                    onRequest={() => open({ type: 'action', action: statusAction(member) })}
                  >
                    {member.active ? '停止' : '再開'}
                  </CommandButton>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      {members ? (
        <section className={styles.section} aria-labelledby={`${id}-invitations`}>
          <h2 className={styles.heading({ level: 'h2' })} id={`${id}-invitations`}>
            招待中
          </h2>
          {members.invitations.length === 0 ? (
            <p className={styles.empty}>未使用の招待はありません。</p>
          ) : (
            <ul className={styles.list} aria-label="未使用の招待">
              {members.invitations.map(invitation => (
                <li className={styles.listItem} key={invitation.invitationId}>
                  <div className={styles.itemMain}>
                    <p className={styles.meta}>{invitation.email ?? `subject: ${invitation.subject}`}</p>
                    <p className={styles.meta}>issuer: {invitation.issuer}</p>
                    <p className={styles.meta}>未使用・期限 {formatDateTime(invitation.expiresAt)}</p>
                  </div>
                  <div className={styles.providerActions}>
                    <CommandButton
                      command="CON-22.A"
                      action={`open-revoke:${invitation.invitationId}`}
                      tone="dangerOutline"
                      onRequest={() =>
                        open({
                          type: 'action',
                          action: {
                            title: '招待を取り消す',
                            target: invitation.email ?? `subject: ${invitation.subject}`,
                            effects: [`issuer: ${invitation.issuer}`, 'この招待URLからは登録できなくなります。'],
                            confirm: 'パスキーで認証して取り消す',
                            danger: true,
                            done: '招待を取り消しました。',
                            run: () => revokeInvitation(invitation.invitationId),
                          },
                        })
                      }
                    >
                      取り消す
                    </CommandButton>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
      {view?.type === 'invite' && provider !== undefined && (
        <MemberInviteDialog provider={provider} members={view.members} onWritten={written} onClose={closed} />
      )}
      {view?.type === 'access' && <MemberAccessDialog member={view.member} works={view.works} onWritten={written} onClose={closed} />}
      {view?.type === 'action' && <MemberActionDialog action={view.action} onWritten={written} onClose={closed} />}
    </div>
  );
}
