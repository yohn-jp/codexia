import { useEffect, useId, useState } from 'react';
import { api } from '../api';
import { Button } from '../ui/Button';
import { formatDateTime } from '../ui/date-time';
import { CheckInput, TextInput } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './identity-management.css';
import {
  fetchMembers,
  inviteMember,
  type Member,
  type MemberList,
  type MemberPermission,
  revokeInvitation,
  revokeMemberSessions,
  saveMemberAccess,
  setMemberActive,
} from './member-client';
import { requireFreshOwnerPasskey } from './owner-reauthentication';
import { OwnerSecurityRequestError, outcomeWasUnconfirmed } from './owner-security-client';

const PERMISSIONS: readonly { readonly value: MemberPermission; readonly label: string }[] = [
  { value: 'read', label: '閲覧' },
  { value: 'write', label: '執筆・編集' },
  { value: 'propose', label: '提案' },
  { value: 'approve', label: '提案の承認・適用' },
  { value: 'publish', label: '公開' },
  { value: 'manage', label: '作品の管理' },
];

interface Work {
  readonly id: string;
  readonly title: string;
}

/** Permissions being edited for one user. Every grant includes read access. */
interface Draft {
  readonly userId: string;
  readonly createProjects: boolean;
  readonly projects: ReadonlyMap<string, ReadonlySet<MemberPermission>>;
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

function failureText(error: unknown): string {
  if (outcomeWasUnconfirmed(error)) return '操作結果を確認できませんでした。再取得した一覧を確認してください。';
  if (!(error instanceof OwnerSecurityRequestError)) return 'パスキー認証を完了できませんでした。変更していません。';
  if (error.code === 'MEMBER_INVITATION_PROVIDER_REQUIRED') return '先に外部IDプロバイダーを有効化してください。';
  if (error.code === 'MEMBER_ALREADY_EXISTS') return 'この対象はすでに利用者です。';
  return `操作できませんでした（${error.code ?? error.status}）。`;
}

function toggled(draft: Draft, projectId: string, permission: MemberPermission, on: boolean): Draft {
  const projects = new Map(draft.projects);
  const held = new Set(projects.get(projectId));
  if (on) held.add('read').add(permission);
  else if (permission === 'read') held.clear();
  else held.delete(permission);
  if (held.size === 0) projects.delete(projectId);
  else projects.set(projectId, held);
  return { ...draft, projects };
}

/** Owner-only management of additional users. The server requires a fresh passkey for every change. */
export function MembersPanel() {
  const id = useId();
  const [loaded, setLoaded] = useState<{ list: MemberList; works: Work[] } | null>(null);
  const [email, setEmail] = useState('');
  const [subject, setSubject] = useState('');
  const [issued, setIssued] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const reload = async () => {
    try {
      const [list, works] = await Promise.all([fetchMembers(), allWorks()]);
      setLoaded({ list, works });
      return true;
    } catch {
      setLoaded(null);
      setMessage('利用者を読み込めませんでした。');
      return false;
    }
  };

  useEffect(() => {
    void reload();
  }, []);

  async function run(action: () => Promise<unknown>, done: string) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    let result = done;
    try {
      await requireFreshOwnerPasskey();
      await action();
    } catch (error) {
      result = failureText(error);
    }
    setDraft(null);
    setMessage((await reload()) ? result : `${result}一覧を更新できませんでした。`);
    setBusy(false);
  }

  const edit = (member: Member) =>
    setDraft({
      userId: member.userId,
      createProjects: member.createProjects,
      projects: new Map(member.projects.map(project => [project.projectId, new Set(project.permissions)])),
    });
  const titleOf = (projectId: string) => loaded?.works.find(work => work.id === projectId)?.title ?? '削除された作品';

  return (
    <section className={styles.section} aria-labelledby={`${id}-title`}>
      <h2 className={styles.heading({ level: 'h2' })} id={`${id}-title`}>
        追加の利用者
      </h2>
      <p className={styles.intro}>
        招待した相手だけが、有効化済みの外部IDプロバイダーでサインインできます。追加直後は何も利用できないため、作品ごとに権限を割り当ててください。IDプロバイダー側で停止しても既存のセッションは残るため、ここでも停止してください。
      </p>
      <form
        className={styles.providerForm}
        onSubmit={event => {
          event.preventDefault();
          const target = subject.trim() ? { subject: subject.trim() } : { email: email.trim() };
          if (Boolean(subject.trim()) === Boolean(email.trim())) {
            setMessage('メールアドレスとsubjectのどちらか一方を入力してください。');
            return;
          }
          setIssued('');
          void run(async () => {
            const created = await inviteMember(target);
            setIssued(created.url);
            setEmail('');
            setSubject('');
          }, '招待を発行しました。URLを本人に安全な方法で渡してください。');
        }}
      >
        <label htmlFor={`${id}-email`}>確認済みメールアドレス</label>
        <TextInput id={`${id}-email`} type="email" value={email} onChange={event => setEmail(event.target.value)} />
        <label htmlFor={`${id}-subject`}>またはIDプロバイダーのsubject</label>
        <TextInput id={`${id}-subject`} value={subject} onChange={event => setSubject(event.target.value)} />
        <Button type="submit" disabled={busy}>
          パスキーで認証して招待
        </Button>
      </form>
      {Boolean(issued) && (
        <p className={styles.meta}>
          招待URL（この画面を離れると再表示できません）: <code>{issued}</code>
        </p>
      )}
      {loaded && loaded.list.invitations.length > 0 && (
        <ul className={styles.list} aria-label="未使用の招待">
          {loaded.list.invitations.map(invitation => (
            <li className={styles.listItem} key={invitation.invitationId}>
              <p className={styles.meta}>
                {invitation.email ?? invitation.subject}（期限 {formatDateTime(invitation.expiresAt)}）
              </p>
              <Button
                tone="dangerOutline"
                type="button"
                disabled={busy}
                onClick={() => void run(() => revokeInvitation(invitation.invitationId), '招待を取り消しました。')}
              >
                取り消す
              </Button>
            </li>
          ))}
        </ul>
      )}
      {loaded && loaded.list.members.length === 0 && <p className={styles.empty}>追加の利用者はいません。</p>}
      {loaded && loaded.list.members.length > 0 && (
        <ul className={styles.list} aria-label="追加の利用者">
          {loaded.list.members.map(member => (
            <li className={styles.listItem} key={member.userId}>
              <div className={styles.itemMain}>
                <h3 className={styles.heading({ level: 'h3' })}>
                  {member.name || member.email}
                  {member.active ? '' : '（停止中）'}
                </h3>
                <p className={styles.meta}>
                  {member.issuer} / {member.subject}
                </p>
                {member.projects.map(project => (
                  <p className={styles.meta} key={project.projectId}>
                    {titleOf(project.projectId)}:{' '}
                    {PERMISSIONS.filter(({ value }) => project.permissions.includes(value))
                      .map(({ label }) => label)
                      .join('、')}
                  </p>
                ))}
              </div>
              {draft?.userId === member.userId ? (
                <div className={styles.providerForm}>
                  <label className={styles.meta}>
                    <CheckInput
                      type="checkbox"
                      checked={draft.createProjects}
                      onChange={event => setDraft({ ...draft, createProjects: event.target.checked })}
                    />{' '}
                    新しい作品を作成できる
                  </label>
                  {loaded.works.map(work => (
                    <fieldset key={work.id}>
                      <legend>{work.title}</legend>
                      {PERMISSIONS.map(({ value, label }) => (
                        <label className={styles.meta} key={value}>
                          <CheckInput
                            type="checkbox"
                            checked={draft.projects.get(work.id)?.has(value) ?? false}
                            onChange={event => setDraft(toggled(draft, work.id, value, event.target.checked))}
                          />{' '}
                          {label}
                        </label>
                      ))}
                    </fieldset>
                  ))}
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () =>
                          saveMemberAccess({
                            userId: draft.userId,
                            createProjects: draft.createProjects,
                            projects: [...draft.projects].map(([projectId, permissions]) => ({
                              projectId,
                              permissions: [...permissions],
                            })),
                          }),
                        '権限を保存しました。',
                      )
                    }
                  >
                    パスキーで認証して保存
                  </Button>
                  <Button tone="quiet" type="button" disabled={busy} onClick={() => setDraft(null)}>
                    戻る
                  </Button>
                </div>
              ) : (
                <div className={styles.providerActions}>
                  <Button tone="quiet" type="button" disabled={busy} onClick={() => edit(member)}>
                    権限を変更
                  </Button>
                  <Button
                    tone="quiet"
                    type="button"
                    disabled={busy}
                    onClick={() => void run(() => revokeMemberSessions(member.userId), 'セッションと外部AIの接続を失効しました。')}
                  >
                    セッションを失効
                  </Button>
                  <Button
                    tone="dangerOutline"
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () => setMemberActive(member.userId, !member.active),
                        member.active ? '利用者を停止しました。' : '利用者を再開しました。',
                      )
                    }
                  >
                    {member.active ? 'パスキーで認証して停止' : 'パスキーで認証して再開'}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {Boolean(message) && <StatusMessage role="status">{message}</StatusMessage>}
    </section>
  );
}
