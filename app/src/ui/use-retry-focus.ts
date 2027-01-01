import { useCallback, useEffect, useRef } from 'react';

/**
 * A retry replaces or disables the button that started it, which drops keyboard focus on the body. Once the screen
 * has settled after such a request, focus goes to the heading that now describes it.
 */
export function useRetryFocus(settled: boolean) {
  const heading = useRef<HTMLHeadingElement>(null);
  const requested = useRef(false);
  useEffect(() => {
    if (!settled || !requested.current) return;
    requested.current = false;
    heading.current?.focus();
  }, [settled]);
  const request = useCallback(() => {
    requested.current = true;
  }, []);
  return { heading, request };
}
