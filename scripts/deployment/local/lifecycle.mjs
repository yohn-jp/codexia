// One termination contract for a local Bootstrap session.
//
// A stop request (SIGINT/SIGTERM/SIGHUP) does exactly this, in order:
//   1. no new operation starts (assertRunning throws Interrupted at every gate);
//   2. waits that have no side effect end now: approval prompts, cf preparation, Device Flow, Cloudflare reads;
//   3. an operation that already changed something (a deployment transaction under the host lock, a token creation)
//      is not killed: it runs to its own safe end, because tokens and the lock must stay valid for it;
//   4. only then, in the session's `finally`, issued tokens are revoked, cf logs out and the credentials are removed.
// The lifecycle itself owns only the flag, the abort signal for step 2 and the approval guard.

export class Interrupted extends Error {
  constructor() {
    super('中断要求を受けたため、新しい操作を開始しません');
    this.code = 'INTERRUPTED';
  }
}

export function createLifecycle() {
  const controller = new AbortController();
  return {
    /** Aborts side-effect-free work (preparation, waits). */
    signal: controller.signal,
    get stopping() {
      return controller.signal.aborted;
    },
    assertRunning() {
      if (controller.signal.aborted) throw new Interrupted();
    },
    requestStop() {
      controller.abort();
    },
    /**
     * Waits for an operator answer without outliving a stop request. An answer that arrives after the stop was
     * requested is discarded, so an approval granted while shutting down never starts the approved operation.
     */
    async guard(start) {
      this.assertRunning();
      const pending = start();
      pending.catch(() => {});
      let release = () => {};
      const stopped = new Promise((_, reject) => {
        const onAbort = () => reject(new Interrupted());
        controller.signal.addEventListener('abort', onAbort, { once: true });
        release = () => controller.signal.removeEventListener('abort', onAbort);
      });
      stopped.catch(() => {});
      try {
        const answer = await Promise.race([pending, stopped]);
        this.assertRunning();
        return answer;
      } finally {
        release();
      }
    },
  };
}
