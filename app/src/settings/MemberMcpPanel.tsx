import type { ProjectDelegations } from '@codexia/contracts';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { api } from '../api';
import { useSessionPrincipal } from '../session-access';
import { Button } from '../ui/Button';
import { Select } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { StatusMessage } from '../ui/StatusMessage';
import * as stepStyles from '../ui/steps.css';
import { DelegationEditor, DelegationReview } from './DelegationEditor';
import { delegationSummary, delegationWire, limitDelegation } from './delegation-editor';
import * as styles from './identity-management.css';
import { McpConnectionGuide } from './McpConnectionGuide';
import { mcpClientGuide, mcpClientName } from './mcp-client-presets';
import { probeMcpPublication } from './mcp-endpoint';
import { fetchMemberMcpClients, type MemberMcpList, removeMemberMcpClient, saveMemberMcpClient } from './member-client';

interface Draft {
  readonly clientId: string;
  readonly delegations: ProjectDelegations;
  readonly confirming: boolean;
}

const EMPTY: Draft = { clientId: '', delegations: {}, confirming: false };

/** An additional user's own delegation to the clients the owner has registered, within its current permissions. */
export function MemberMcpButton({ helpLink }: { helpLink?: ReactNode } = {}) {
  const id = useId();
  const principal = useSessionPrincipal();
  const member = principal?.role === 'member' ? principal : undefined;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [list, setList] = useState<MemberMcpList | null>(null);
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map());
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [guide, setGuide] = useState<{ clientId: string; saved: boolean } | null>(null);
  const [published, setPublished] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const heading = useRef<HTMLHeadingElement>(null);
  // Set by the actions that move between the list, the confirmation and the guide, or remove the focused row.
  const moveFocus = useRef(false);
  useEffect(() => {
    if (!moveFocus.current || busy) return;
    moveFocus.current = false;
    heading.current?.focus();
  });

  async function load() {
    try {
      const [clients, page] = await Promise.all([fetchMemberMcpClients(), api.persistenceProjectPage(200)]);
      setList(clients);
      setTitles(new Map(page.projects.map(project => [project.id, project.title])));
    } catch {
      setList(null);
      setMessage('外部AIの許可を読み込めませんでした。');
    }
  }

  async function run(action: () => Promise<MemberMcpList>, done: string, onDone?: () => void) {
    if (busy) return;
    // The focused control is disabled or removed by this; the heading takes over once it settles.
    moveFocus.current = true;
    setBusy(true);
    setMessage('');
    try {
      setList(await action());
      setDraft(EMPTY);
      setMessage(done);
      onDone?.();
    } catch {
      setDraft(EMPTY);
      setMessage('操作できませんでした。権限と一覧を確認してください。');
      await load();
    }
    setBusy(false);
  }

  const save = () => {
    const { clientId, delegations } = draft;
    return run(
      () => saveMemberMcpClient({ clientId, delegations: delegationWire(delegations) }),
      '許可を保存しました。',
      () => setGuide({ clientId, saved: true }),
    );
  };
  const remove = (clientId: string) => run(() => removeMemberMcpClient(clientId), '許可を削除し、接続を失効しました。');
  const showGuide = (next: { clientId: string; saved: boolean } | null) => {
    moveFocus.current = true;
    setGuide(next);
  };
  const showConfirmation = (confirming: boolean) => {
    moveFocus.current = true;
    setDraft({ ...draft, confirming });
  };

  const works = member?.projects ?? [];
  const titleOf = (projectId: string) => titles.get(projectId) ?? '作品';
  const editableWorks = works.map(({ projectId, permissions }) => ({ id: projectId, title: titleOf(projectId), permissions }));
  const edit = (clientId: string) => {
    const existing = list?.clients.find(client => client.clientId === clientId)?.delegations ?? {};
    const delegations = Object.fromEntries(
      works.flatMap(({ projectId, permissions }) =>
        existing[projectId] ? [[projectId, limitDelegation(existing[projectId], permissions)] as const] : [],
      ),
    );
    setDraft({ clientId, delegations, confirming: false });
  };
  const review = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft.clientId || Object.keys(draft.delegations).length === 0) setMessage('クライアントと作品を選んでください。');
    else {
      setMessage('');
      showConfirmation(true);
    }
  };
  const editing = guide === null && Boolean(list?.availableClientIds.length) && !draft.confirming;

  return (
    <>
      <Button
        type="button"
        tone="chrome"
        size="dense"
        onClick={() => {
          setDraft(EMPTY);
          setGuide(null);
          setList(null);
          setMessage('');
          setPublished(null);
          dialogRef.current?.showModal();
          void load();
          void probeMcpPublication().then(setPublished);
        }}
      >
        外部AI
      </Button>
      <Modal
        ref={dialogRef}
        size="settings"
        title="外部AI（MCP）"
        dismiss={busy ? 'none' : 'request'}
        footer={
          <>
            <Button tone="quiet" type="button" disabled={busy} onClick={() => dialogRef.current?.close()}>
              閉じる
            </Button>
            {guide !== null && (
              <Button key="back" tone="outline" type="button" onClick={() => showGuide(null)}>
                一覧に戻る
              </Button>
            )}
            {guide === null && draft.confirming && (
              <>
                <Button tone="outline" type="button" disabled={busy} onClick={() => showConfirmation(false)}>
                  戻る
                </Button>
                <Button key="save" type="button" disabled={busy} onClick={() => void save()}>
                  保存
                </Button>
              </>
            )}
            {editing ? (
              <Button key="review" type="submit" form={`${id}-form`} disabled={busy}>
                内容を確認
              </Button>
            ) : null}
          </>
        }
      >
        {Boolean(message) && <StatusMessage role="status">{message}</StatusMessage>}
        {guide !== null ? (
          <>
            <h3 ref={heading} tabIndex={-1} className={stepStyles.stepHeading}>
              {guide.saved ? 'Codexiaでの許可が保存されました' : `${mcpClientName(guide.clientId)} の接続方法`}
            </h3>
            <McpConnectionGuide
              client={mcpClientGuide(guide.clientId)}
              published={published}
              publicationHelp="外部公開は管理者が行います。接続できない場合は管理者に確認してください。"
              helpLink={helpLink}
            />
          </>
        ) : (
          <>
            <h3 ref={heading} tabIndex={-1} className={stepStyles.stepHeading}>
              {draft.confirming ? '許可の内容を確認してください' : '許可の一覧と設定'}
            </h3>
            {!draft.clientId && !busy && helpLink}
            {list?.clients.map(client => (
              <div className={styles.listItem} key={client.clientId}>
                <div className={styles.itemMain}>
                  <h3 className={styles.heading({ level: 'h4' })}>{mcpClientName(client.clientId)}</h3>
                  <p className={styles.meta}>{client.clientId}</p>
                  {Object.entries(client.delegations).map(([projectId, delegation]) => (
                    <p className={styles.meta} key={projectId}>
                      {titleOf(projectId)}（{delegationSummary(delegation)}）
                    </p>
                  ))}
                </div>
                <div className={styles.providerActions}>
                  <Button tone="quiet" type="button" disabled={busy} onClick={() => edit(client.clientId)}>
                    作品・権限を変更
                  </Button>
                  <Button tone="quiet" type="button" disabled={busy} onClick={() => showGuide({ clientId: client.clientId, saved: false })}>
                    接続方法を表示
                  </Button>
                  <Button tone="dangerOutline" type="button" disabled={busy} onClick={() => void remove(client.clientId)}>
                    許可を削除
                  </Button>
                </div>
              </div>
            ))}
            {list && list.availableClientIds.length === 0 && <p className={styles.empty}>管理者が登録したクライアントはありません。</p>}
            {editing && list ? (
              <form id={`${id}-form`} className={styles.providerForm} onSubmit={review}>
                <label htmlFor={`${id}-client`}>クライアント</label>
                <Select id={`${id}-client`} value={draft.clientId} onChange={event => edit(event.target.value)}>
                  <option value="">選択してください</option>
                  {list.availableClientIds.map(clientId => (
                    <option key={clientId} value={clientId}>
                      {mcpClientName(clientId)}（{clientId}）
                    </option>
                  ))}
                </Select>
                <DelegationEditor
                  works={editableWorks}
                  value={draft.delegations}
                  disabled={busy}
                  onChange={delegations => setDraft({ ...draft, delegations })}
                />
              </form>
            ) : null}
            {draft.confirming === true && (
              <div className={styles.providerForm}>
                <p className={styles.confirmText}>{mcpClientName(draft.clientId)} に次の権限を許可します:</p>
                <p className={styles.meta}>{draft.clientId}</p>
                <DelegationReview delegations={draft.delegations} titleOf={titleOf} />
                <p className={styles.hint}>権限の変更により既存の接続は失効します。</p>
              </div>
            )}
          </>
        )}
      </Modal>
    </>
  );
}
