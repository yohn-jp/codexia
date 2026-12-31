/** Failures of Google calls, classified by what the caller may safely do next. Messages never carry tokens or content. */
export type GoogleDriveErrorKind =
  /** The grant is revoked or expired; the Owner has to connect again. */
  | 'authorization'
  | 'permission'
  | 'not_found'
  /** A conditional write was rejected: the remote file changed. */
  | 'precondition'
  | 'conflict'
  | 'rate_limited'
  | 'transient'
  /** A write may or may not have been applied; reconcile with the remote state before sending again. */
  | 'ambiguous'
  | 'invalid';

export class GoogleDriveError extends Error {
  override readonly name = 'GoogleDriveError';

  constructor(
    readonly kind: GoogleDriveErrorKind,
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}
