import type { ProjectDelegations } from '@codexia/contracts';
import { useEffect, useId, useState } from 'react';
import { api } from '../api';
import { Button } from '../ui/Button';
import { TextInput } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import { DelegationEditor } from './DelegationEditor';
import { delegationSummary, sameDelegation } from './delegation-editor';
import * as styles from './identity-management.css';
import { mcpEndpointUrl, probeMcpPublication } from './mcp-endpoint';
import { requireFreshOwnerPasskey } from './owner-reauthentication';
import {
  fetchMcpClients,
  type McpClientCommand,
  type McpClientList,
  OwnerSecurityRequestError,
  outcomeWasUnconfirmed,
  runMcpClientCommand,
} from './owner-security-client';

/** Published CIMD document URLs, offered so the owner does not have to copy them. Choosing one saves nothing. */
const KNOWN_CLIENTS = [
  { name: 'Claude', clientId: 'https://claude.ai/oauth/mcp-oauth-client-metadata' },
  { name: 'Claude Code', clientId: 'https://claude.ai/oauth/claude-code-client-metadata' },
  { name: 'ChatGPT', clientId: 'https://chatgpt.com/oauth/client.json' },
] as const;

interface Work {
  readonly id: string;
  readonly title: string;
}

/** The client being added or changed; `confirming` shows exactly what will be saved. */
interface Draft {
  readonly existing: boolean;
  readonly revision: number;
  readonly clientId: string;
  readonly delegations: ProjectDelegations;
  readonly previousDelegations: ProjectDelegations;
  readonly confirming: boolean;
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

function hostName(clientId: string): string {
  return URL.parse(clientId)?.hostname ?? clientId;
}

function failureText(error: unknown): string {
  if (outcomeWasUnconfirmed(error)) return '操作結果を確認できませんでした。再取得した一覧を確認してください。';
  if (!(error instanceof OwnerSecurityRequestError)) return 'パスキー認証を完了できませんでした。変更していません。';
  if (error.code === 'MCP_CLIENTS_REVISION_CHANGED') return '一覧が更新されていたため、変更していません。確認してやり直してください。';
  if (error.code === 'MCP_CLIENT_ID_INVALID') return 'このクライアントURLは登録できません。HTTPSのメタデータ文書URLを指定してください。';
  if (error.code === 'MCP_CLIENT_PROJECTS_INVALID') return '選択した作品を確認できませんでした。作品を選び直してください。';
  return `操作できませんでした（${error.code ?? error.status}）。`;
}

function EndpointUrl({ label, url }: { label: string; url: string }) {
  const [copied, setCopied] = useState('');
  return (
    <div className={styles.providerActions}>
      <span className={styles.meta}>
        {label}: {url}
      </span>
      <Button
        tone="quiet"
        type="button"
        aria-label={`${label}をコピー`}
        onClick={() => {
          navigator.clipboard.writeText(url).then(
            () => setCopied('コピーしました。'),
            () => setCopied('コピーできませんでした。URLを選択してコピーしてください。'),
          );
        }}
      >
        コピー
      </Button>
      <span className={styles.meta} role="status">
        {copied}
      </span>
    </div>
  );
}

export function McpClientPanel({ headingLevel = 2 }: { headingLevel?: 2 | 3 }) {
  const id = useId();
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  const [loaded, setLoaded] = useState<{ list: McpClientList; works: Work[] } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<{ clientId: string; revision: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [published, setPublished] = useState<boolean | null>(null);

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

  async function run(command: McpClientCommand, revision: number, done: string) {
    if (!loaded || busy) return;
    setBusy(true);
    setMessage('');
    let result = done;
    let listFailure = `${done}一覧を更新できませんでした。`;
    try {
      await requireFreshOwnerPasskey();
      await runMcpClientCommand(command, revision);
    } catch (error) {
      result = failureText(error);
      listFailure = outcomeWasUnconfirmed(error)
        ? '操作結果を確認できず、一覧も更新できませんでした。'
        : `${result}一覧を更新できませんでした。`;
    }
    // A confirmation belongs to its observed revision. Discard it on every outcome, including a conflict or response loss,
    // before reloading, so a stale grant can never be resubmitted with a newly observed revision.
    setDraft(null);
    setRemoving(null);
    setMessage((await reload()) ? result : listFailure);
    setBusy(false);
  }

  const modeChanged =
    draft !== null &&
    (Object.keys(draft.delegations).length !== Object.keys(draft.previousDelegations).length ||
      Object.entries(draft.delegations).some(
        ([projectId, delegation]) =>
          !draft.previousDelegations[projectId] || !sameDelegation(delegation, draft.previousDelegations[projectId]),
      ));
  const titleOf = (projectId: string) => loaded?.works.find(work => work.id === projectId)?.title ?? '削除された作品';

  return (
    <section className={styles.section} aria-labelledby={`${id}-title`}>
      <Heading className={styles.heading({ level: Heading })} id={`${id}-title`}>
        外部AI（MCP）
      </Heading>
      <p className={styles.intro}>
        許可したクライアントは作品ごとに閲覧・分析・提案・直接反映の範囲を設定できます。直接反映では作者の個別承認を待たずに作品を変更します。許可の追加だけでは外部公開は有効になりません。
      </p>
      <EndpointUrl label="接続先URL" url={mcpEndpointUrl(window.location.origin)} />
      <p className={styles.hint} role="status">
        {published === null && '接続先の公開状態を確認しています。'}
        {published === true && '接続先は外部に公開されています。'}
        {published === false && '接続先の外部公開を確認できません。公開されるまで外部AIは接続できません。'}
      </p>
      <p className={styles.hint}>先にこの画面でクライアントURLを登録してから、外部AI側でこの接続先URLを追加します。</p>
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
          <Button
            tone="quiet"
            type="button"
            onClick={() => {
              setMessage('');
              void reload();
            }}
          >
            外部AIの許可を再読み込み
          </Button>
        </>
      )}
      {loaded && loaded.list.clients.length === 0 && <p className={styles.empty}>許可したクライアントはありません。</p>}
      {loaded && loaded.list.clients.length > 0 && (
        <ul className={styles.list} aria-label="許可した外部AI">
          {loaded.list.clients.map(client => (
            <li className={styles.listItem} key={client.clientId}>
              <div className={styles.itemMain}>
                <h4 className={styles.heading({ level: 'h4' })}>{hostName(client.clientId)}</h4>
                <p className={styles.meta}>{client.clientId}</p>
                {Object.entries(client.delegations).map(([projectId, delegation]) => (
                  <p className={styles.meta} key={projectId}>
                    作品: {titleOf(projectId)}（{delegationSummary(delegation)}）
                  </p>
                ))}
              </div>
              {removing?.clientId === client.clientId ? (
                <div>
                  <p className={styles.hint}>
                    パスキーで再認証した後、{hostName(client.clientId)} の許可を削除します。接続と同意は失効します。
                  </p>
                  <Button
                    tone="dangerOutline"
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run({ type: 'remove', clientId: client.clientId }, removing.revision, '許可を削除し、接続と同意を失効しました。')
                    }
                  >
                    パスキーで認証して削除
                  </Button>
                  <Button tone="quiet" type="button" disabled={busy} onClick={() => setRemoving(null)}>
                    戻る
                  </Button>
                </div>
              ) : (
                <div className={styles.providerActions}>
                  <Button
                    tone="quiet"
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setMessage('');
                      setRemoving(null);
                      const delegations = Object.fromEntries(
                        Object.entries(client.delegations).filter(([projectId]) => loaded.works.some(work => work.id === projectId)),
                      );
                      setDraft({
                        existing: true,
                        revision: loaded.list.revision,
                        clientId: client.clientId,
                        delegations,
                        previousDelegations: client.delegations,
                        confirming: false,
                      });
                    }}
                  >
                    作品・権限を変更
                  </Button>
                  <Button
                    tone="quiet"
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setMessage('');
                      setDraft(null);
                      setRemoving({ clientId: client.clientId, revision: loaded.list.revision });
                    }}
                  >
                    許可を削除
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {loaded !== null && draft === null && (
        <Button
          tone="outline"
          type="button"
          disabled={busy}
          onClick={() => {
            setMessage('');
            setRemoving(null);
            setDraft({
              existing: false,
              revision: loaded.list.revision,
              clientId: '',
              delegations: {},
              previousDelegations: {},
              confirming: false,
            });
          }}
        >
          クライアントを追加
        </Button>
      )}
      {loaded !== null && draft !== null && !draft.confirming && (
        <form
          className={styles.providerForm}
          onSubmit={event => {
            event.preventDefault();
            if (Object.keys(draft.delegations).length === 0) setMessage('作品を1件以上選んでください。');
            else {
              setMessage('');
              setDraft({ ...draft, clientId: draft.clientId.trim(), confirming: true });
            }
          }}
        >
          {!draft.existing && (
            <fieldset className={styles.providerActions}>
              <legend>よく使うクライアント</legend>
              {KNOWN_CLIENTS.map(client => (
                <Button
                  key={client.clientId}
                  tone="outline"
                  type="button"
                  disabled={busy}
                  onClick={() => setDraft({ ...draft, clientId: client.clientId })}
                >
                  {client.name}
                </Button>
              ))}
            </fieldset>
          )}
          <label htmlFor={`${id}-client`}>クライアントURL</label>
          <TextInput
            id={`${id}-client`}
            type="url"
            required
            readOnly={draft.existing}
            value={draft.clientId}
            placeholder="https://example.com/oauth/client.json"
            onChange={event => setDraft({ ...draft, clientId: event.target.value })}
          />
          <DelegationEditor
            works={loaded.works}
            value={draft.delegations}
            disabled={busy}
            onChange={delegations => setDraft({ ...draft, delegations })}
          />
          <div className={styles.providerActions}>
            <Button type="submit" disabled={busy}>
              内容を確認
            </Button>
            <Button tone="quiet" type="button" disabled={busy} onClick={() => setDraft(null)}>
              キャンセル
            </Button>
          </div>
        </form>
      )}
      {loaded !== null && draft?.confirming === true && (
        <div className={styles.providerForm}>
          <p className={styles.confirmText}>{hostName(draft.clientId)} に次の作品を許可します:</p>
          <p className={styles.meta}>{draft.clientId}</p>
          <ul>
            {Object.entries(draft.delegations).map(([projectId, delegation]) => (
              <li key={projectId}>
                {titleOf(projectId)}（{delegationSummary(delegation)}）
              </li>
            ))}
          </ul>
          {Object.values(draft.delegations).some(delegation => Object.values(delegation.effects).includes('apply')) && (
            <p className={styles.confirmText}>直接反映を許可した操作は、外部AIが個別承認なしで変更できます。</p>
          )}
          {Boolean(modeChanged) && <p className={styles.hint}>権限の変更により既存の接続は失効します。外部AIで再接続してください。</p>}
          <div className={styles.providerActions}>
            <Button
              type="button"
              disabled={busy}
              onClick={() =>
                void run({ type: 'set', clientId: draft.clientId, delegations: draft.delegations }, draft.revision, '許可を保存しました。')
              }
            >
              {busy ? '再認証・保存中…' : 'パスキーで認証して保存'}
            </Button>
            <Button tone="quiet" type="button" disabled={busy} onClick={() => setDraft({ ...draft, confirming: false })}>
              戻る
            </Button>
          </div>
        </div>
      )}
      {loaded && Boolean(message) && (
        <p className={styles.intro} role="status">
          {message}
        </p>
      )}
    </section>
  );
}
