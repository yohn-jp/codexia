import { type FormEvent, useId, useState } from 'react';
import { Button } from '../ui/Button';
import { formatDateTime } from '../ui/date-time';
import { CheckInput, TextInput } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { StatusMessage } from '../ui/StatusMessage';
import * as stepStyles from '../ui/steps.css';
import * as styles from './identity-management.css';
import { CopyValue } from './McpConnectionGuide';
import { inviteMember, type MemberList } from './member-client';
import { useMemberDialog } from './member-dialog';
import { isRegistered, pendingInvitations } from './member-invitation';
import { type MemberWrite, writeMembers } from './member-write';

export type InvitationProvider =
  | { readonly state: 'active'; readonly issuer: string }
  | { readonly state: 'inactive'; readonly reason: string }
  /** The settings could not be read; the server still decides whether an invitation may be issued. */
  | { readonly state: 'unknown' };

type Kind = 'email' | 'subject';
type Step = 'target' | 'confirm' | 'issued' | 'unknown';

const HEADINGS: Record<Step, string> = {
  target: '招待する相手を指定してください',
  confirm: '内容を確認して招待を発行します',
  issued: '招待URLを本人に渡してください',
  unknown: '招待の発行結果を確認できません',
};

export function MemberInviteDialog({
  provider,
  members,
  onWritten,
  onClose,
}: {
  provider: InvitationProvider;
  members: MemberList;
  onWritten: (write: MemberWrite, done: string) => void;
  onClose: () => void;
}) {
  const id = useId();
  const [step, setStep] = useState<Step>('target');
  const [kind, setKind] = useState<Kind>('email');
  const [value, setValue] = useState('');
  const [issued, setIssued] = useState<{ url: string; expiresAt: string } | null>(null);
  const [refetched, setRefetched] = useState<MemberList | null>(null);
  const flow = useMemberDialog(step, false);
  const target = value.trim();
  // Without the issuer, nothing on the list can be said to name this person.
  const invited = provider.state === 'active' ? { issuer: provider.issuer, kind, value: target } : null;
  const pending = invited !== null && pendingInvitations(members, invited).length > 0;
  const member = invited !== null && isRegistered(members, invited);

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!target) return;
    flow.setError('');
    setStep('confirm');
  }

  async function issue() {
    if (flow.busy) return;
    flow.setBusy(true);
    flow.setError('');
    let created: { url: string; expiresAt: string } | undefined;
    const write = await writeMembers(async () => {
      created = await inviteMember(kind === 'email' ? { email: target } : { subject: target });
    });
    flow.setBusy(false);
    if (write.kind === 'saved' && created) {
      setIssued(created);
      setStep('issued');
    } else if (write.kind === 'unconfirmed') {
      setRefetched(write.members);
      setStep('unknown');
    } else if (write.kind !== 'saved') flow.setError(write.message);
    onWritten(write, '招待を発行しました。');
  }

  return (
    <Modal
      ref={flow.dialog}
      size="form"
      title="利用者を招待"
      {...flow.modalProps}
      onClose={onClose}
      footer={
        <>
          <Button tone="quiet" type="button" disabled={flow.busy} onClick={flow.close}>
            {step === 'issued' || step === 'unknown' ? '閉じる' : 'キャンセル'}
          </Button>
          {step === 'confirm' && (
            <Button tone="outline" type="button" disabled={flow.busy} onClick={() => setStep('target')}>
              戻る
            </Button>
          )}
          {step === 'target' && (
            <Button key="next" type="submit" form={`${id}-form`} disabled={!target}>
              内容を確認
            </Button>
          )}
          {step === 'confirm' && (
            <Button key="issue" type="button" disabled={flow.busy} onClick={() => void issue()}>
              {flow.busy ? '再認証・発行中…' : 'パスキーで認証して招待'}
            </Button>
          )}
        </>
      }
    >
      <ol className={stepStyles.steps} aria-label="招待の手順">
        {(['対象の指定', '確認・発行', '招待URLの共有'] as const).map((label, index) => {
          const current = index === Math.min(['target', 'confirm', 'issued', 'unknown'].indexOf(step), 2);
          return (
            <li key={label} className={current ? stepStyles.currentStep : undefined} aria-current={current ? 'step' : undefined}>
              {label}
            </li>
          );
        })}
      </ol>
      <h3 ref={flow.heading} tabIndex={-1} className={stepStyles.stepHeading}>
        {HEADINGS[step]}
      </h3>
      {Boolean(flow.error) && (
        <StatusMessage ref={flow.errorMessage} tabIndex={-1} tone="error" role="alert">
          {flow.error}
        </StatusMessage>
      )}
      {step === 'target' && (
        <form id={`${id}-form`} className={styles.fields} onSubmit={review}>
          <p className={styles.meta}>
            {provider.state === 'active' ? `外部IDプロバイダー: ${provider.issuer}` : '外部IDプロバイダーの状態を確認できません。'}
          </p>
          <label className={styles.fieldLabel} htmlFor={`${id}-value`}>
            {kind === 'email' ? 'メールアドレス' : 'IDプロバイダーのsubject'}
          </label>
          <TextInput
            key={kind}
            id={`${id}-value`}
            type={kind === 'email' ? 'email' : 'text'}
            required
            autoFocus
            maxCodePoints={kind === 'email' ? 320 : 255}
            aria-describedby={`${id}-hint`}
            value={value}
            onChange={event => setValue(event.target.value)}
          />
          <p className={styles.hint} id={`${id}-hint`}>
            {kind === 'email'
              ? 'IDプロバイダーで検証済みのメールアドレスと一致した場合だけ登録できます。'
              : '同じIDプロバイダー（issuer）が発行する識別子を、そのまま入力してください。'}
          </p>
          <details>
            <summary>詳細設定</summary>
            <fieldset className={styles.choices}>
              <legend className={styles.fieldLabel}>指定方法</legend>
              {(
                [
                  ['email', 'メールアドレス'],
                  ['subject', 'subject'],
                ] as const
              ).map(([option, label]) => (
                <label className={styles.choice} key={option}>
                  <CheckInput
                    type="radio"
                    name={`${id}-kind`}
                    checked={kind === option}
                    onChange={() => {
                      setKind(option);
                      setValue('');
                    }}
                  />
                  {label}
                </label>
              ))}
            </fieldset>
          </details>
        </form>
      )}
      {step === 'confirm' && (
        <>
          <dl className={styles.facts}>
            <dt>{kind === 'email' ? 'メールアドレス' : 'subject'}</dt>
            <dd>{target}</dd>
            <dt>IDプロバイダー</dt>
            <dd>{provider.state === 'active' ? provider.issuer : '確認できません（発行時にサーバーが確認します）'}</dd>
          </dl>
          {Boolean(pending) && <p role="status">同じ対象への未使用の招待があります。不要な招待は一覧で取り消してください。</p>}
          {Boolean(member) && <p role="status">このsubjectの利用者はすでに登録されています。</p>}
          <ul>
            <li>相手が招待URLからこのIDプロバイダーで認証すると登録されます。</li>
            <li>登録直後は作品の権限がありません。登録後に権限を割り当ててください。</li>
            <li>メールは送信されません。招待URLは本人へ安全な手段で渡してください。</li>
            <li>招待URLはこのモーダルを閉じると再表示できません。</li>
          </ul>
        </>
      )}
      {step === 'issued' && issued !== null && (
        <>
          <CopyValue label="招待URL" value={issued.url} />
          <p className={styles.meta}>期限: {formatDateTime(issued.expiresAt)}</p>
          <p>
            本人がこのURLを開き、IDプロバイダーで認証すると登録されます。その後、一覧の「作品権限を割り当てる」で作品を割り当ててください。
          </p>
          <p className={styles.hint}>このモーダルを閉じると、招待URLは再表示できません。</p>
        </>
      )}
      {step === 'unknown' && (
        <p role="alert">
          {refetched === null
            ? '一覧も取得できません。閉じて一覧を再取得し、招待の有無を確認してください。'
            : invited === null
              ? '招待の有無を一覧で確認してください。招待URLは表示できないため、発行されていた場合は取り消してから発行し直してください。'
              : pendingInvitations(refetched, invited).length > 0
                ? 'この対象の未使用の招待があります。招待URLは表示できないため、一覧で取り消してから発行し直してください。'
                : 'この対象の招待は一覧にありません。閉じてから、もう一度招待してください。'}
        </p>
      )}
    </Modal>
  );
}
