/** Observe native document departure and restoration without owning caller state. */
export function observePageDeparture(
  depart: (event: BeforeUnloadEvent | PageTransitionEvent) => void,
  resume: () => void,
  capture = false,
): () => void {
  const subscription = new AbortController();
  const { signal } = subscription;
  const options = { capture, signal };

  window.addEventListener(
    'beforeunload',
    event => {
      queueMicrotask(() => {
        if (!signal.aborted && !event.defaultPrevented) depart(event);
      });
    },
    options,
  );
  window.addEventListener('pagehide', depart, options);
  window.addEventListener('pageshow', resume, options);

  return () => subscription.abort();
}
