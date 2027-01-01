import { type ProjectDelegations, sameDelegations } from '@codexia/contracts';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { CheckInput, TextInput } from '../ui/Field';
import { Modal, useShownModal } from '../ui/Modal';
import { StatusMessage } from '../ui/StatusMessage';
import * as stepStyles from '../ui/steps.css';
import { DelegationEditor, DelegationReview } from './DelegationEditor';
import * as styles from './identity-management.css';
import { McpConnectionGuide } from './McpConnectionGuide';
import { isHttpsUrl, MCP_CLIENT_PRESETS, type McpClientPreset, mcpClientGuide, mcpClientName } from './mcp-client-presets';
import { requireFreshOwnerPasskey } from './owner-reauthentication';
import { type McpClientCommand, type McpClientList, OwnerSecurityRequestError, outcomeWasUnconfirmed } from './owner-security-client';

export interface Work {
  readonly id: string;
  readonly title: string;
}

/** What the owner saw when the modal was opened. A save is bound to this revision. */
export interface McpClientSnapshot {
  readonly list: McpClientList;
  readonly works: readonly Work[];
}

export type McpClientStart = { readonly type: 'add' } | { readonly type: 'edit' | 'guide'; readonly clientId: string };

interface Draft {
  readonly existing: boolean;
  readonly preset: McpClientPreset['id'] | null;
  readonly clientId: string;
  readonly delegations: ProjectDelegations;
  readonly previousDelegations: ProjectDelegations;
}

type Step = 'client' | 'works' | 'confirm' | 'guide';

const EMPTY: Draft = { existing: false, preset: null, clientId: '', delegations: {}, previousDelegations: {} };
const STEPS: readonly { readonly steps: readonly Step[]; readonly label: string }[] = [
  { steps: ['client'], label: 'クライアント選択' },
  { steps: ['works', 'confirm'], label: '作品・権限' },
  { steps: ['guide'], label: '接続方法' },
];
const PUBLICATION_HELP =
  '外部公開は、導入先のVMで sudo codexia-bootstrap run を実行し、公開の確認を承認して行います。この画面で許可を追加しても公開は変わりません。';

export function failureText(error: unknown): string {
  if (outcomeWasUnconfirmed(error)) return '操作結果を確認できませんでした。再取得した一覧を確認してください。';
  if (!(error instanceof OwnerSecurityRequestError)) return 'パスキー認証を完了できませんでした。変更していません。';
  if (error.code === 'MCP_CLIENTS_REVISION_CHANGED') return '一覧が更新されていたため、変更していません。確認してやり直してください。';
  if (error.code === 'MCP_CLIENT_ID_INVALID') return 'このクライアントURLは登録できません。HTTPSのメタデータ文書URLを指定してください。';
  if (error.code === 'MCP_CLIENT_PROJECTS_INVALID') return '選択した作品を確認できませんでした。作品を選び直してください。';
  return `操作できませんでした（${error.code ?? error.status}）。`;
}

function existingDraft({ list, works }: McpClientSnapshot, clientId: string): Draft {
  const saved = list.clients.find(client => client.clientId === clientId)?.delegations ?? {};
  return {
    existing: true,
    preset: mcpClientGuide(clientId).id,
    clientId,
    delegations: Object.fromEntries(Object.entries(saved).filter(([projectId]) => works.some(work => work.id === projectId))),
    previousDelegations: saved,
  };
}

/**
 * One modal for adding a client (choose, permit, connect), changing a permission and showing how to connect again.
 * Nothing is saved until the confirmed permission passes passkey re-authentication.
 */
export function McpClientDialog({
  snapshot,
  start,
  published,
  helpLink,
  onCommand,
  onClose,
}: {
  snapshot: McpClientSnapshot;
  start: McpClientStart;
  published: boolean | null;
  helpLink?: ReactNode;
  /** Sends the command and reloads the list; reports what happened in the panel. Resolves to whether it was saved. */
  onCommand: (command: McpClientCommand, revision: number) => Promise<boolean>;
  onClose: () => void;
}) {
  const id = useId();
  const dialog = useShownModal();
  const heading = useRef<HTMLHeadingElement>(null);
  const [draft, setDraft] = useState<Draft>(() => (start.type === 'add' ? EMPTY : existingDraft(snapshot, start.clientId)));
  const [step, setStep] = useState<Step>(start.type === 'add' ? 'client' : start.type === 'edit' ? 'works' : 'guide');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const opened = useRef(step);

  // A step change moves the reader to the new step; the first step keeps the browser's initial focus.
  useEffect(() => {
    if (step === opened.current) return;
    opened.current = step;
    heading.current?.focus();
  }, [step]);

  const errorMessage = useRef<HTMLParagraphElement>(null);
  // Buttons are disabled while in flight, so a failure takes the focus back to what happened.
  useEffect(() => {
    if (!busy && error) errorMessage.current?.focus();
  }, [busy, error]);

  const preset = MCP_CLIENT_PRESETS.find(item => item.id === draft.preset);
  const clientId = draft.clientId.trim();
  const registered = !draft.existing && snapshot.list.clients.some(client => client.clientId === clientId);
  const titleOf = (projectId: string) => snapshot.works.find(work => work.id === projectId)?.title ?? '削除された作品';
  const go = (next: Step) => {
    setError('');
    setStep(next);
  };
  const close = () => dialog.current?.close();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (step === 'client') {
      if (!preset || preset.unsupported || registered) return;
      if (!isHttpsUrl(clientId)) setError('HTTPSの識別URLを入力してください。');
      else {
        setDraft({ ...draft, clientId });
        go('works');
      }
    } else if (Object.keys(draft.delegations).length === 0) setError('作品を1件以上選んでください。');
    else go('confirm');
  }

  async function save() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await requireFreshOwnerPasskey();
    } catch (failure) {
      // Nothing was sent, so the confirmation and its revision still hold.
      setError(failureText(failure));
      setBusy(false);
      return;
    }
    const done = await onCommand({ type: 'set', clientId, delegations: draft.delegations }, snapshot.list.revision);
    setBusy(false);
    // Any other failure discards the confirmation, so it is never resubmitted against a newer revision.
    if (!done) close();
    else {
      setSaved(true);
      go('guide');
    }
  }

  const title = start.type === 'add' && !draft.existing ? '外部AIを追加' : mcpClientName(clientId);
  const formId = `${id}-form`;
  const modeChanged = draft.existing && !sameDelegations(draft.delegations, draft.previousDelegations);

  return (
    <Modal
      ref={dialog}
      size="settings"
      title={title}
      dismiss={busy ? 'none' : step === 'guide' ? 'any' : 'request'}
      onClose={onClose}
      footer={
        <>
          <Button tone="quiet" type="button" disabled={busy} onClick={close}>
            {step === 'guide' ? '閉じる' : 'キャンセル'}
          </Button>
          {step === 'works' && !draft.existing && (
            <Button tone="outline" type="button" onClick={() => go('client')}>
              戻る
            </Button>
          )}
          {step === 'confirm' && (
            <Button tone="outline" type="button" disabled={busy} onClick={() => go('works')}>
              戻る
            </Button>
          )}
          {step === 'client' && (
            <Button key="next" type="submit" form={formId} disabled={!preset || Boolean(preset.unsupported) || registered}>
              次へ
            </Button>
          )}
          {step === 'works' && (
            <Button key="review" type="submit" form={formId}>
              内容を確認
            </Button>
          )}
          {step === 'confirm' && (
            // Keyed so that the submit button of the previous step never turns into this one mid-click.
            <Button key="save" type="button" disabled={busy} onClick={() => void save()}>
              {busy ? '再認証・保存中…' : 'パスキーで認証して保存'}
            </Button>
          )}
        </>
      }
    >
      {start.type === 'add' && !draft.existing && (
        <ol className={stepStyles.steps} aria-label="追加の手順">
          {STEPS.map(item => (
            <li
              key={item.label}
              className={item.steps.includes(step) ? stepStyles.currentStep : undefined}
              aria-current={item.steps.includes(step) ? 'step' : undefined}
            >
              {item.label}
            </li>
          ))}
        </ol>
      )}
      <h3 ref={heading} tabIndex={-1} className={stepStyles.stepHeading}>
        {step === 'client' && '使う外部AIを選んでください'}
        {step === 'works' && '作品ごとの許可を設定してください'}
        {step === 'confirm' && `${mcpClientName(clientId)} に次の作品を許可します`}
        {step === 'guide' && (saved ? 'Codexiaでの許可が保存されました' : '外部AIでの接続方法')}
      </h3>
      {Boolean(error) && (
        <StatusMessage ref={errorMessage} tabIndex={-1} tone="error" role="alert">
          {error}
        </StatusMessage>
      )}
      {step === 'client' && (
        <form id={formId} onSubmit={submit} noValidate>
          <fieldset className={stepStyles.tiles}>
            <legend className={styles.fieldLabel}>クライアント</legend>
            {MCP_CLIENT_PRESETS.map(item => (
              <label key={item.id} className={stepStyles.tile}>
                <CheckInput
                  type="radio"
                  name={`${id}-preset`}
                  aria-label={item.name}
                  aria-describedby={`${id}-${item.id}`}
                  checked={draft.preset === item.id}
                  onChange={() => {
                    setError('');
                    setDraft({ ...draft, preset: item.id, clientId: item.clientId });
                  }}
                />
                <strong>{item.name}</strong>
                <span className={`${styles.meta} ${stepStyles.tileText}`} id={`${id}-${item.id}`}>
                  {item.summary}
                </span>
              </label>
            ))}
          </fieldset>
          {preset?.unsupported ? (
            <>
              <StatusMessage tone="error" role="status">
                {preset.unsupported}
              </StatusMessage>
              {preset.help ? (
                <a href={preset.help.url} target="_blank" rel="noreferrer">
                  {preset.help.label}
                </a>
              ) : null}
            </>
          ) : preset ? (
            // A known URL stays folded until the owner wants to check or correct it.
            <details key={preset.id} open={preset.clientId === '' || undefined}>
              <summary>識別URLを確認・修正</summary>
              <label className={styles.fieldLabel} htmlFor={`${id}-client`}>
                クライアントの識別URL
              </label>
              <TextInput
                id={`${id}-client`}
                type="url"
                value={draft.clientId}
                placeholder="https://example.com/oauth/client.json"
                onChange={event => {
                  setError('');
                  setDraft({ ...draft, clientId: event.target.value });
                }}
              />
              <p className={styles.hint}>クライアントを識別するURLです。外部AIに設定するCodexiaの接続先URLではありません。</p>
            </details>
          ) : null}
          {Boolean(registered) && (
            <div role="status">
              <p>この識別URLは登録済みです。</p>
              <div className={styles.providerActions}>
                <Button
                  tone="outline"
                  type="button"
                  onClick={() => {
                    setDraft(existingDraft(snapshot, clientId));
                    go('works');
                  }}
                >
                  登録済みの作品・権限を変更
                </Button>
                <Button
                  tone="quiet"
                  type="button"
                  onClick={() => {
                    setDraft(existingDraft(snapshot, clientId));
                    go('guide');
                  }}
                >
                  接続方法を表示
                </Button>
              </div>
            </div>
          )}
        </form>
      )}
      {step === 'works' && (
        <form id={formId} onSubmit={submit}>
          <p className={styles.meta}>{clientId}</p>
          <DelegationEditor
            works={snapshot.works}
            value={draft.delegations}
            disabled={false}
            onChange={delegations => {
              setError('');
              setDraft({ ...draft, delegations });
            }}
          />
        </form>
      )}
      {step === 'confirm' && (
        <>
          <p className={styles.meta}>{clientId}</p>
          <DelegationReview delegations={draft.delegations} titleOf={titleOf} />
          {Boolean(modeChanged) && <p className={styles.hint}>権限の変更により既存の接続は失効します。外部AIで再接続してください。</p>}
        </>
      )}
      {step === 'guide' && (
        <McpConnectionGuide
          client={mcpClientGuide(clientId)}
          published={published}
          publicationHelp={PUBLICATION_HELP}
          helpLink={helpLink}
        />
      )}
    </Modal>
  );
}
