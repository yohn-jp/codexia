import { Button } from './Button';
import { Modal, useShownModal } from './Modal';

export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const ref = useShownModal();
  return (
    <Modal
      ref={ref}
      size="confirm"
      title={title}
      description={description}
      onClose={onClose}
      footer={
        <>
          <Button type="button" tone="outline" size="control" onClick={() => ref.current?.close()}>
            キャンセル
          </Button>
          <Button
            type="button"
            tone="dangerOutline"
            size="control"
            onClick={() => {
              onConfirm();
              ref.current?.close();
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {null}
    </Modal>
  );
}
