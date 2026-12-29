import { COAUTHOR_PERMISSIONS } from '@codexia/contracts';
import { useId, useRef, useState } from 'react';
import { api } from '../api';
import { useSessionPrincipal } from '../session-access';
import { Button } from '../ui/Button';
import { dialog as dialogStyle } from '../ui/dialog.css';
import { CheckInput, Select } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './identity-management.css';
import { mcpEndpointUrl } from './mcp-endpoint';
import { fetchMemberMcpClients, type MemberMcpList, removeMemberMcpClient, saveMemberMcpClient } from './member-client';

interface Draft {
  readonly clientId: string;
  readonly projectIds: readonly string[];
  readonly coauthorProjectIds: readonly string[];
}

const EMPTY: Draft = { clientId: '', projectIds: [], coauthorProjectIds: [] };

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
    setBusy(true);
    setMessage('');
    try {
      setList(await action());
      setDraft(EMPTY);
      setMessage(done);
    } catch {
      setMessage('操作できませんでした。権限と一覧を確認してください。');
      await load();
    }
    setBusy(false);
  }

  const toggle = (values: readonly string[], value: string, on: boolean) =>
    on ? [...values, value] : values.filter(item => item !== value);
  const works = member?.projects ?? [];
  const titleOf = (projectId: string) => titles.get(projectId) ?? '作品';

  return (
    <>
      <Button
        type="button"
        tone="chrome"
        size="dense"
        onClick={() => {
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
            {client.projectIds.map(projectId => (
              <p className={styles.meta} key={projectId}>
                {titleOf(projectId)}（{client.coauthorProjectIds.includes(projectId) ? '共同執筆モード' : '提案モード'}）
              </p>
            ))}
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
        {list && list.availableClientIds.length > 0 && (
          <form
            className={styles.providerForm}
            onSubmit={event => {
              event.preventDefault();
              if (!draft.clientId || draft.projectIds.length === 0) setMessage('クライアントと作品を選んでください。');
              else
                void run(
                  () =>
                    saveMemberMcpClient({
                      clientId: draft.clientId,
                      projectIds: [...draft.projectIds],
                      coauthorProjectIds: [...draft.coauthorProjectIds],
                    }),
                  '許可を保存しました。',
                );
            }}
          >
            <label htmlFor={`${id}-client`}>クライアント</label>
            <Select id={`${id}-client`} value={draft.clientId} onChange={event => setDraft({ ...EMPTY, clientId: event.target.value })}>
              <option value="">選択してください</option>
              {list.availableClientIds.map(clientId => (
                <option key={clientId} value={clientId}>
                  {clientId}
                </option>
              ))}
            </Select>
            <fieldset>
              <legend>利用できる作品</legend>
              {works.map(({ projectId, permissions }) => (
                <div key={projectId}>
                  <label className={styles.meta}>
                    <CheckInput
                      type="checkbox"
                      checked={draft.projectIds.includes(projectId)}
                      onChange={event =>
                        setDraft({
                          ...draft,
                          projectIds: toggle(draft.projectIds, projectId, event.target.checked),
                          coauthorProjectIds: toggle(draft.coauthorProjectIds, projectId, false),
                        })
                      }
                    />{' '}
                    {titleOf(projectId)}
                  </label>
                  {COAUTHOR_PERMISSIONS.every(permission => permissions.includes(permission)) && (
                    <label className={styles.meta}>
                      <CheckInput
                        type="checkbox"
                        disabled={!draft.projectIds.includes(projectId)}
                        checked={draft.coauthorProjectIds.includes(projectId)}
                        onChange={event =>
                          setDraft({
                            ...draft,
                            coauthorProjectIds: toggle(draft.coauthorProjectIds, projectId, event.target.checked),
                          })
                        }
                      />{' '}
                      共同執筆を許可（個別承認なしで変更）
                    </label>
                  )}
                </div>
              ))}
            </fieldset>
            <Button type="submit" disabled={busy}>
              保存
            </Button>
          </form>
        )}
        {Boolean(message) && <StatusMessage role="status">{message}</StatusMessage>}
        <Button tone="quiet" type="button" onClick={() => dialogRef.current?.close()}>
          閉じる
        </Button>
      </dialog>
    </>
  );
}
