import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { api } from '../api';
import { Button } from '../ui/Button';
import { CommandButton } from '../ui/CommandButton';
import { Modal, useShownModal } from '../ui/Modal';
import { StatusMessage } from '../ui/StatusMessage';
import { delegationSummary } from './delegation-editor';
import * as styles from './identity-management.css';
import { failureText, McpClientDialog, type McpClientSnapshot, type McpClientStart, type Work } from './McpClientDialog';
import { CopyValue, McpPublicationStatus } from './McpConnectionGuide';
import { mcpClientName } from './mcp-client-presets';
import { probeMcpPublication } from './mcp-endpoint';
import { requireFreshOwnerPasskey } from './owner-reauthentication';
import { fetchMcpClients, type McpClientCommand, outcomeWasUnconfirmed, runMcpClientCommand } from './owner-security-client';

type View = { readonly snapshot: McpClientSnapshot } & (McpClientStart | { readonly type: 'remove'; readonly clientId: string });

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

export function McpClientPanel({ headingLevel = 2, helpLink }: { headingLevel?: 2 | 3; helpLink?: ReactNode }) {
  const id = useId();
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  const [loaded, setLoaded] = useState<McpClientSnapshot | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [message, setMessage] = useState('');
  const [published, setPublished] = useState<boolean | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);

  const reload = async () => {
    try {
      const [list, works] = await Promise.all([fetchMcpClients(), allWorks()]);
      setLoaded({ list, works });
      return true;
    } catch {
      setLoaded(null);
      setMessage('外部AIの許可を読み込めませんでした。');
      return false;
    }
  };

  useEffect(() => {
    void reload();
    void probeMcpPublication().then(setPublished);
  }, []);

  // The browser returns focus to the invoker. A removed row leaves none, which is only settled once the list is redrawn.
  const shown = useRef(false);
  useEffect(() => {
    if (view === null && shown.current && document.activeElement === document.body) addButton.current?.focus();
    shown.current = view !== null;
  }, [view]);

  async function run(command: McpClientCommand, revision: number): Promise<boolean> {
    const done = command.type === 'remove' ? '許可を削除し、接続と同意を失効しました。' : '許可を保存しました。';
    setMessage('');
    let saved = true;
    let result = done;
    let listFailure = `${done}一覧を更新できませんでした。`;
    try {
      await runMcpClientCommand(command, revision);
    } catch (error) {
      saved = false;
      result = failureText(error);
      listFailure = outcomeWasUnconfirmed(error)
        ? '操作結果を確認できず、一覧も更新できませんでした。'
        : `${result}一覧を更新できませんでした。`;
    }
    setMessage((await reload()) ? result : listFailure);
    return saved;
  }

  const closed = () => setView(null);
  const open = (next: McpClientStart | { type: 'remove'; clientId: string }) => {
    if (!loaded) return;
    setMessage('');
    setView({ ...next, snapshot: loaded });
  };
  const titleOf = (projectId: string) => loaded?.works.find(work => work.id === projectId)?.title ?? '削除された作品';

  return (
    <section className={styles.section} aria-labelledby={`${id}-title`}>
      <div className={styles.titleRow}>
        <Heading className={styles.heading({ level: Heading })} id={`${id}-title`}>
          外部AIの許可
        </Heading>
        {loaded !== null && (
          <CommandButton command="CON-24" action="open-add" ref={addButton} onRequest={() => open({ type: 'add' })}>
            外部AIを追加
          </CommandButton>
        )}
      </div>
      <p className={styles.intro}>
        ChatGPTやClaudeなどの外部AIに、作品ごとに閲覧・分析・提案・直接反映の範囲を許可します。許可の追加だけでは外部公開は有効になりません。
      </p>
      {Boolean(helpLink) && <p className={styles.hint}>{helpLink}</p>}
      <McpPublicationStatus published={published} />
      {loaded === null && !message && (
        <p className={styles.hint} role="status">
          外部AIの許可を確認しています。
        </p>
      )}
      {loaded === null && message && (
        <>
          <StatusMessage tone="error" className={styles.errorBox} role="alert">
            {message}
          </StatusMessage>
          <CommandButton
            command="CON-24"
            action="reload"
            tone="quiet"
            onRequest={() => {
              setMessage('');
              return reload();
            }}
          >
            外部AIの許可を再読み込み
          </CommandButton>
        </>
      )}
      {loaded && loaded.list.clients.length === 0 && (
        <p className={styles.empty}>許可した外部AIはありません。「外部AIを追加」から最初の外部AIを許可してください。</p>
      )}
      {loaded && loaded.list.clients.length > 0 && (
        <ul className={styles.list} aria-label="許可した外部AI">
          {loaded.list.clients.map(client => (
            <li className={styles.listItem} key={client.clientId}>
              <div className={styles.itemMain}>
                <h4 className={styles.heading({ level: 'h4' })}>{mcpClientName(client.clientId)}</h4>
                {Object.entries(client.delegations).map(([projectId, delegation]) => (
                  <p className={styles.meta} key={projectId}>
                    作品: {titleOf(projectId)}（{delegationSummary(delegation)}）
                  </p>
                ))}
                <details>
                  <summary>識別URL</summary>
                  <CopyValue label={`${mcpClientName(client.clientId)}の識別URL`} value={client.clientId} />
                </details>
              </div>
              <div className={styles.providerActions}>
                <CommandButton
                  command="CON-24"
                  action={`edit:${client.clientId}`}
                  tone="quiet"
                  onRequest={() => open({ type: 'edit', clientId: client.clientId })}
                >
                  作品・権限を変更
                </CommandButton>
                <CommandButton
                  command="CON-24"
                  action={`guide:${client.clientId}`}
                  tone="quiet"
                  onRequest={() => open({ type: 'guide', clientId: client.clientId })}
                >
                  接続方法を表示
                </CommandButton>
                <CommandButton
                  command="CON-24"
                  action={`open-remove:${client.clientId}`}
                  tone="quiet"
                  onRequest={() => open({ type: 'remove', clientId: client.clientId })}
                >
                  許可を削除
                </CommandButton>
              </div>
            </li>
          ))}
        </ul>
      )}
      {loaded && Boolean(message) && (
        <p className={styles.intro} role="status">
          {message}
        </p>
      )}
      {view?.type === 'remove' && <McpClientRemoveDialog view={view} onCommand={run} onClose={closed} />}
      {view !== null && view.type !== 'remove' && (
        <McpClientDialog helpLink={helpLink} snapshot={view.snapshot} start={view} published={published} onCommand={run} onClose={closed} />
      )}
    </section>
  );
}

function McpClientRemoveDialog({
  view,
  onCommand,
  onClose,
}: {
  view: { readonly clientId: string; readonly snapshot: McpClientSnapshot };
  onCommand: (command: McpClientCommand, revision: number) => Promise<boolean>;
  onClose: () => void;
}) {
  const dialog = useShownModal();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const errorMessage = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!busy && error) errorMessage.current?.focus();
  }, [busy, error]);

  async function remove() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await requireFreshOwnerPasskey();
    } catch (failure) {
      setError(failureText(failure));
      setBusy(false);
      return;
    }
    await onCommand({ type: 'remove', clientId: view.clientId }, view.snapshot.list.revision);
    setBusy(false);
    dialog.current?.close();
  }

  return (
    <Modal
      ref={dialog}
      size="confirm"
      title={`${mcpClientName(view.clientId)} の許可を削除`}
      dismiss={busy ? 'none' : 'request'}
      onClose={onClose}
      footer={
        <>
          <CommandButton command="CON-24" action="cancel-remove" tone="quiet" disabled={busy} onRequest={() => dialog.current?.close()}>
            キャンセル
          </CommandButton>
          <Button tone="dangerOutline" type="button" disabled={busy} onClick={() => void remove()}>
            {busy ? '再認証・削除中…' : 'パスキーで認証して削除'}
          </Button>
        </>
      }
    >
      <p>パスキーで再認証した後、この外部AIの許可を削除します。接続と同意は失効します。</p>
      <p className={styles.meta}>{view.clientId}</p>
      {Boolean(error) && (
        <StatusMessage ref={errorMessage} tabIndex={-1} tone="error" role="alert">
          {error}
        </StatusMessage>
      )}
    </Modal>
  );
}
