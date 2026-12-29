import type { ProjectDelegations } from '@codexia/contracts';
import { useId, useRef, useState } from 'react';
import { api } from '../api';
import { useSessionPrincipal } from '../session-access';
import { Button } from '../ui/Button';
import { dialog as dialogStyle } from '../ui/dialog.css';
import { Select } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import { DelegationEditor } from './DelegationEditor';
import { delegationSummary, delegationWire, limitDelegation } from './delegation-editor';
import * as styles from './identity-management.css';
import { mcpEndpointUrl } from './mcp-endpoint';
import { fetchMemberMcpClients, type MemberMcpList, removeMemberMcpClient, saveMemberMcpClient } from './member-client';

interface Draft {
  readonly clientId: string;
  readonly delegations: ProjectDelegations;
  readonly confirming: boolean;
}

const EMPTY: Draft = { clientId: '', delegations: {}, confirming: false };

/** An additional user's own delegation to the clients the owner has registered, within its current permissions. */
export function MemberMcpButton() {
  const id = useId();
  const principal = useSessionPrincipal();
  const member = principal?.role === 'member' ? principal : undefined;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [list, setList] = useState<MemberMcpList | null>(null);
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map());
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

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

  async function run(action: () => Promise<MemberMcpList>, done: string) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      setList(await action());
      setDraft(EMPTY);
      setMessage(done);
    } catch {
      setDraft(EMPTY);
      setMessage('操作できませんでした。権限と一覧を確認してください。');
      await load();
    }
    setBusy(false);
  }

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

  return (
    <>
      <Button
        type="button"
        tone="chrome"
        size="dense"
        onClick={() => {
          setDraft(EMPTY);
          setList(null);
          setMessage('');
          dialogRef.current?.showModal();
          void load();
        }}
      >
        外部AI
      </Button>
      <dialog ref={dialogRef} className={dialogStyle} aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`}>外部AI（MCP）</h2>
        <p className={styles.hint}>接続先URL: {mcpEndpointUrl(window.location.origin)}</p>
        {list?.clients.map(client => (
          <div className={styles.listItem} key={client.clientId}>
            <p className={styles.meta}>{client.clientId}</p>
            {Object.entries(client.delegations).map(([projectId, delegation]) => (
              <p className={styles.meta} key={projectId}>
                {titleOf(projectId)}（{delegationSummary(delegation)}）
              </p>
            ))}
            <Button tone="quiet" type="button" disabled={busy} onClick={() => edit(client.clientId)}>
              作品・権限を変更
            </Button>
            <Button
              tone="dangerOutline"
              type="button"
              disabled={busy}
              onClick={() => void run(() => removeMemberMcpClient(client.clientId), '許可を削除し、接続を失効しました。')}
            >
              許可を削除
            </Button>
          </div>
        ))}
        {list && list.availableClientIds.length === 0 && <p className={styles.empty}>管理者が登録したクライアントはありません。</p>}
        {list && list.availableClientIds.length > 0 && !draft.confirming && (
          <form
            className={styles.providerForm}
            onSubmit={event => {
              event.preventDefault();
              if (!draft.clientId || Object.keys(draft.delegations).length === 0) setMessage('クライアントと作品を選んでください。');
              else {
                setMessage('');
                setDraft({ ...draft, confirming: true });
              }
            }}
          >
            <label htmlFor={`${id}-client`}>クライアント</label>
            <Select id={`${id}-client`} value={draft.clientId} onChange={event => edit(event.target.value)}>
              <option value="">選択してください</option>
              {list.availableClientIds.map(clientId => (
                <option key={clientId} value={clientId}>
                  {clientId}
                </option>
              ))}
            </Select>
            <DelegationEditor
              works={editableWorks}
              value={draft.delegations}
              disabled={busy}
              onChange={delegations => setDraft({ ...draft, delegations })}
            />
            <Button type="submit" disabled={busy}>
              内容を確認
            </Button>
          </form>
        )}
        {draft.confirming === true && (
          <div className={styles.providerForm}>
            <p className={styles.confirmText}>{draft.clientId} に次の権限を許可します:</p>
            <ul>
              {Object.entries(draft.delegations).map(([projectId, delegation]) => (
                <li key={projectId}>
                  {titleOf(projectId)}（{delegationSummary(delegation)}）
                </li>
              ))}
            </ul>
            {Object.values(draft.delegations).some(delegation => Object.values(delegation.effects).includes('apply')) && (
              <p className={styles.confirmText}>直接反映を許可した操作は個別承認なしで変更できます。</p>
            )}
            <p className={styles.hint}>権限の変更により既存の接続は失効します。</p>
            <div className={styles.providerActions}>
              <Button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(
                    () => saveMemberMcpClient({ clientId: draft.clientId, delegations: delegationWire(draft.delegations) }),
                    '許可を保存しました。',
                  )
                }
              >
                保存
              </Button>
              <Button tone="quiet" type="button" disabled={busy} onClick={() => setDraft({ ...draft, confirming: false })}>
                戻る
              </Button>
            </div>
          </div>
        )}
        {Boolean(message) && <StatusMessage role="status">{message}</StatusMessage>}
        <Button tone="quiet" type="button" disabled={busy} onClick={() => dialogRef.current?.close()}>
          閉じる
        </Button>
      </dialog>
    </>
  );
}
