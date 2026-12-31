import { type RefObject, type SyntheticEvent, useEffect, useRef, useState } from 'react';
import { useShownModal } from '../ui/Modal';

/**
 * Shared state of one member modal: it cannot be dismissed while a change is in flight, asks before discarding unsaved
 * input, and moves focus to the error or to the heading of a new step.
 */
export function useMemberDialog(step: string, unsaved: boolean) {
  const dialog = useShownModal();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [discarding, setDiscarding] = useState(false);
  const errorMessage: RefObject<HTMLParagraphElement | null> = useRef(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const opened = useRef(step);

  useEffect(() => {
    if (step === opened.current) return;
    opened.current = step;
    heading.current?.focus();
  }, [step]);
  useEffect(() => {
    if (!busy && error) errorMessage.current?.focus();
  }, [busy, error]);

  return {
    dialog,
    heading,
    errorMessage,
    busy,
    setBusy,
    error,
    setError,
    discarding,
    keepEditing: () => setDiscarding(false),
    close: () => {
      if (unsaved && !discarding) setDiscarding(true);
      else dialog.current?.close();
    },
    modalProps: {
      dismiss: busy || unsaved ? ('none' as const) : ('request' as const),
      // Engines without `closedby` still deliver Escape as a cancel event.
      onCancel: (event: SyntheticEvent) => {
        if (busy) event.preventDefault();
        else if (unsaved) {
          event.preventDefault();
          setDiscarding(true);
        }
      },
    },
  };
}
