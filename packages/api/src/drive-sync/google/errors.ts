import { DriveError, type DriveErrorKind } from '../drive-client.js';

/** A boundary DriveError that also records what the adapter needs to decide on retries and conditional writes. */
export class GoogleDriveError extends DriveError {
  constructor(
    kind: DriveErrorKind,
    message: string,
    readonly status?: number,
    retryAfterSeconds?: number,
    /** Google definitely did not apply the request and repeating it may succeed. */
    readonly retryable = false,
    /** Tells apart causes that share a kind and status. */
    readonly reason?: 'service_disabled',
  ) {
    super(kind, message, retryAfterSeconds);
  }
}
