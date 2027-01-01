import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { type CommandCandidate, createCommandGate } from './command-contract';

interface ScreenCommand {
  /** The screen-catalog control this operation belongs to; `action` tells its operations apart. */
  id: string;
  action: string;
  label: string;
  blocked?: string | null;
  /** The owner's existing handler. */
  request(): unknown;
}

/**
 * Binds one operation of a screen to the shared command contract, so every control that offers it requests the same
 * candidate and its availability is checked again at the time of the request.
 */
export function useCommand({ id, action, label, blocked = null, request }: ScreenCommand): () => void {
  const current = useRef<readonly CommandCandidate[]>([]);
  const gate = useMemo(() => createCommandGate(() => current.current), []);
  const candidate = gate.bind({
    id,
    scope: {},
    args: { action },
    label,
    isCurrent: () => current.current.length > 0,
    blocked: () => blocked,
    request: async () => {
      await request();
    },
  });
  const latest = useRef(candidate);
  useLayoutEffect(() => {
    latest.current = candidate;
    current.current = [candidate];
  });
  useLayoutEffect(
    () => () => {
      current.current = [];
    },
    [],
  );
  return useCallback(() => void latest.current.request(), []);
}
