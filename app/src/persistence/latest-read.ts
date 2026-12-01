/**
 * Decides which of several reads of the same data may still be adopted. Only the newest read counts, and only
 * while nothing invalidated it: a key change, a lost session, an unmount. A read that has settled stays the
 * newest until another read starts or the sequence is invalidated, so a result that was held back (for example
 * until the open manuscript was protected) can still be adopted afterwards, but not after something newer began.
 */
export interface ReadTicket {
  /** The read is still the newest and was not invalidated. */
  isCurrent(): boolean;
}

export interface LatestRead {
  /** Starts a read. Every earlier ticket stops being current. */
  begin(): ReadTicket;
  /** Ends every ticket issued so far (the key changed, the session was lost, the owner unmounted). */
  invalidate(): void;
}

export function createLatestRead(): LatestRead {
  let newest = 0;
  return {
    begin() {
      const own = ++newest;
      return { isCurrent: () => own === newest };
    },
    invalidate() {
      newest += 1;
    },
  };
}
