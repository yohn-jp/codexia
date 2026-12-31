import { Button } from '../ui/Button';
import { Modal } from '../ui/Modal';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './identity-management.css';
import { useMemberDialog } from './member-dialog';
import { type MemberWrite, writeMembers } from './member-write';

export interface MemberAction {
  readonly title: string;
  readonly target: string;
  readonly effects: readonly string[];
  readonly confirm: string;
  readonly danger: boolean;
  readonly done: string;
  readonly run: () => Promise<unknown>;
}

/** Confirms one owner action on a named invitation or user before the passkey ceremony. */
export function MemberActionDialog({
  action,
  onWritten,
  onClose,
}: {
  action: MemberAction;
  onWritten: (write: MemberWrite, done: string) => void;
  onClose: () => void;
}) {
  const flow = useMemberDialog('confirm', false);

  async function confirm() {
    if (flow.busy) return;
    flow.setBusy(true);
    flow.setError('');
    const write = await writeMembers(action.run);
    flow.setBusy(false);
    onWritten(write, action.done);
    // An unconfirmed result is read from the refetched list; it is not offered for resending here.
    if (write.kind === 'saved' || write.kind === 'unconfirmed') flow.dialog.current?.close();
    else flow.setError(write.message);
  }

  return (
    <Modal
      ref={flow.dialog}
      size="confirm"
      title={action.title}
      {...flow.modalProps}
      onClose={onClose}
      footer={
        <>
          <Button tone="quiet" type="button" autoFocus disabled={flow.busy} onClick={flow.close}>
            キャンセル
          </Button>
          <Button tone={action.danger ? 'dangerOutline' : undefined} type="button" disabled={flow.busy} onClick={() => void confirm()}>
            {flow.busy ? '再認証・処理中…' : action.confirm}
          </Button>
        </>
      }
    >
      <p className={styles.confirmText}>{action.target}</p>
      <ul>
        {action.effects.map(effect => (
          <li key={effect}>{effect}</li>
        ))}
      </ul>
      {Boolean(flow.error) && (
        <StatusMessage ref={flow.errorMessage} tabIndex={-1} tone="error" role="alert">
          {flow.error}
        </StatusMessage>
      )}
    </Modal>
  );
}
