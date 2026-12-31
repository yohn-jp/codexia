import { useId, useState } from 'react';
import { Button } from '../ui/Button';
import { CheckInput, TextInput } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { StatusMessage } from '../ui/StatusMessage';
import * as stepStyles from '../ui/steps.css';
import * as styles from './identity-management.css';
import type { Work } from './McpClientDialog';
import {
  accessChanges,
  accessDraft,
  accessRequest,
  PERMISSIONS,
  type ProjectChange,
  permissionLabels,
  toggled,
} from './member-access-draft';
import { type Member, saveMemberAccess } from './member-client';
import { useMemberDialog } from './member-dialog';
import { type MemberWrite, writeMembers } from './member-write';

/** Above this many projects the list gets a title filter. */
const FILTER_FROM = 8;

function changeText({ added, removed }: ProjectChange): string {
  return [added.length ? `追加: ${permissionLabels(added)}` : '', removed.length ? `削除: ${permissionLabels(removed)}` : '']
    .filter(Boolean)
    .join(' / ');
}

export function MemberAccessDialog({
  member: opened,
  works,
  onWritten,
  onClose,
}: {
  member: Member;
  works: readonly Work[];
  onWritten: (write: MemberWrite, done: string) => void;
  onClose: () => void;
}) {
  const id = useId();
  // Replaced by the refetched record when a save could not be confirmed, so the changes are compared with the server.
  const [member, setMember] = useState(opened);
  const [draft, setDraft] = useState(() => accessDraft(opened, new Set(works.map(work => work.id))));
  const [step, setStep] = useState<'edit' | 'confirm'>('edit');
  const [filter, setFilter] = useState('');
  const changes = accessChanges(member, draft);
  const changed = changes.createProjects || changes.projects.length > 0;
  const flow = useMemberDialog(step, changed);
  const titleOf = (projectId: string) => works.find(work => work.id === projectId)?.title ?? '削除された作品';
  const shown = works.filter(work => work.title.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));

  async function save() {
    if (flow.busy) return;
    flow.setBusy(true);
    flow.setError('');
    const write = await writeMembers(() => saveMemberAccess(accessRequest(member.userId, draft)));
    flow.setBusy(false);
    onWritten(write, `${member.name || member.email} の権限を保存しました。`);
    if (write.kind === 'saved') return flow.dialog.current?.close();
    flow.setError(write.message);
    if (write.kind === 'unconfirmed') {
      const current = write.members?.members.find(item => item.userId === member.userId);
      if (current) setMember(current);
      // Without the current record there is nothing to compare against, so the draft is not offered for resending.
      else return flow.dialog.current?.close();
      setStep('edit');
    }
  }

  return (
    <Modal
      ref={flow.dialog}
      size="settings"
      title={`${member.name || member.email} の権限`}
      {...flow.modalProps}
      onClose={onClose}
      footer={
        flow.discarding ? (
          <>
            <span role="alert">変更を保存していません。</span>
            <Button tone="quiet" type="button" autoFocus onClick={flow.keepEditing}>
              編集を続ける
            </Button>
            <Button tone="dangerOutline" type="button" onClick={flow.close}>
              破棄して閉じる
            </Button>
          </>
        ) : (
          <>
            <Button tone="quiet" type="button" disabled={flow.busy} onClick={flow.close}>
              キャンセル
            </Button>
            {step === 'confirm' && (
              <Button tone="outline" type="button" disabled={flow.busy} onClick={() => setStep('edit')}>
                戻る
              </Button>
            )}
            {step === 'edit' ? (
              <Button key="review" type="button" disabled={!changed} onClick={() => setStep('confirm')}>
                変更内容を確認
              </Button>
            ) : (
              <Button key="save" type="button" disabled={flow.busy || !changed} onClick={() => void save()}>
                {flow.busy ? '再認証・保存中…' : 'パスキーで認証して保存'}
              </Button>
            )}
          </>
        )
      }
    >
      <p className={styles.meta}>{member.email}</p>
      <h3 ref={flow.heading} tabIndex={-1} className={stepStyles.stepHeading}>
        {step === 'edit' ? '作品ごとの権限を選んでください' : '次の変更を保存します'}
      </h3>
      {Boolean(flow.error) && (
        <StatusMessage ref={flow.errorMessage} tabIndex={-1} tone="error" role="alert">
          {flow.error}
        </StatusMessage>
      )}
      {step === 'edit' ? (
        <div className={styles.fields}>
          <label className={styles.choice}>
            <CheckInput
              type="checkbox"
              checked={draft.createProjects}
              onChange={event => setDraft({ ...draft, createProjects: event.target.checked })}
            />
            新しい作品を作成できる
          </label>
          {works.length >= FILTER_FROM && (
            <>
              <label className={styles.fieldLabel} htmlFor={`${id}-filter`}>
                作品名で絞り込み
              </label>
              <TextInput id={`${id}-filter`} type="search" value={filter} onChange={event => setFilter(event.target.value)} />
            </>
          )}
          {works.length === 0 && <p className={styles.empty}>作品はありません。</p>}
          {shown.map(work => {
            const held = draft.projects.get(work.id);
            return (
              <details className={styles.work} key={work.id}>
                <summary>
                  {work.title}
                  <span className={styles.workSummary}>{held ? permissionLabels(held) : '利用しない'}</span>
                </summary>
                <fieldset className={styles.choices}>
                  <legend className={styles.fieldLabel}>{work.title} の権限</legend>
                  {PERMISSIONS.map(({ value, label }) => (
                    <label className={styles.choice} key={value}>
                      <CheckInput
                        type="checkbox"
                        checked={held?.has(value) ?? false}
                        onChange={event => setDraft(toggled(draft, work.id, value, event.target.checked))}
                      />
                      {label}
                    </label>
                  ))}
                </fieldset>
              </details>
            );
          })}
        </div>
      ) : (
        <>
          <dl className={styles.facts}>
            {Boolean(changes.createProjects) && (
              <>
                <dt>作品の作成</dt>
                <dd>{draft.createProjects ? '許可する' : '許可しない'}</dd>
              </>
            )}
            {changes.projects.map(change => (
              <div className={styles.fact} key={change.projectId}>
                <dt>{titleOf(change.projectId)}</dt>
                <dd>{changeText(change)}</dd>
              </div>
            ))}
          </dl>
          <p className={styles.hint}>保存すると、この利用者の外部AI接続は失効し、再接続が必要になります。サインインは維持します。</p>
        </>
      )}
    </Modal>
  );
}
