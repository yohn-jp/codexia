import { type ComponentPropsWithRef, type ReactNode, useId, useLayoutEffect, useRef } from 'react';
import * as styles from './dialog.css';

export type ModalProps = Omit<ComponentPropsWithRef<'dialog'>, 'title' | 'open' | 'closedby'> & {
  size?: 'confirm' | 'form' | 'settings';
  /**
   * Which user gestures may close it: nothing (while a write or re-authentication is in flight), Esc, or Esc and a
   * click on the backdrop. Explicit close buttons are the caller's and are disabled by the caller.
   */
  dismiss?: 'none' | 'request' | 'any';
  title: ReactNode;
  description?: ReactNode;
  headerActions?: ReactNode;
  footer?: ReactNode;
};

const CLOSED_BY = { none: 'none', request: 'closerequest', any: 'any' } as const;

/**
 * The one modal: a native `<dialog>` opened with `showModal()`, so the browser owns the top layer, inertness, focus
 * containment, initial focus and returning focus to the invoker. Whoever renders it owns its state: they open and
 * close it through `ref` and learn that it closed from `onClose`.
 */
export function Modal({ size, dismiss = 'request', title, description, headerActions, footer, className, children, ...props }: ModalProps) {
  const id = useId();
  const variant = styles.modal({ size });
  return (
    <dialog
      {...props}
      className={className ? `${variant} ${className}` : variant}
      closedby={CLOSED_BY[dismiss]}
      aria-labelledby={`${id}-title`}
      aria-describedby={description ? `${id}-description` : undefined}
    >
      <div className={styles.header}>
        <h2 className={styles.title} id={`${id}-title`}>
          {title}
        </h2>
        {headerActions}
      </div>
      {description ? (
        <p className={styles.description} id={`${id}-description`}>
          {description}
        </p>
      ) : null}
      <div className={styles.body}>{children}</div>
      {footer ? <div className={styles.footer}>{footer}</div> : null}
    </dialog>
  );
}

/** For a modal that exists only while it is shown: opens it when mounted. Close it with `close()`, then unmount. */
export function useShownModal() {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    ref.current?.showModal();
  }, []);
  return ref;
}
