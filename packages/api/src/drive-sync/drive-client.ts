/**
 * Boundary between the sync engine and Google (#2508). The engine never calls Google directly; the adapter under
 * `google/` implements this module's interfaces and owns OAuth, credential sealing, retries and quota handling.
 */

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  /** Drive's monotonically increasing file version, as a decimal string. */
  version: string;
  /** Opaque value the adapter needs for a conditional update; undefined when Drive offers none. */
  validator?: string;
  trashed: boolean;
  parents: readonly string[];
  /** The content revision Drive currently serves; absent for items without one. */
  headRevisionId?: string;
  appProperties: Readonly<Record<string, string>>;
}

export interface DriveRevision {
  id: string;
  md5Checksum?: string;
}

export interface DriveContent {
  file: DriveFile;
  bytes: Uint8Array;
}

export interface DriveChange {
  fileId: string;
  removed: boolean;
  file?: DriveFile;
}

export interface DriveChangePage {
  changes: readonly DriveChange[];
  nextPageToken?: string;
  /** Present on the last page only: the cursor for the next poll. */
  newStartPageToken?: string;
}

export interface DriveChannel {
  channelId: string;
  resourceId: string;
  expiresAt: string;
}

export const operationProperty = 'codexiaOperation';

export type DriveUpdateResult = { updated: true; file: DriveFile } | { updated: false; reason: 'precondition_failed' };

export type DriveErrorKind =
  /** The credential was revoked or expired; the owner must reconnect. */
  | 'unauthorized'
  | 'not_found'
  | 'forbidden'
  | 'rate_limited'
  /** The request did not reach Drive or Drive refused it without applying it. */
  | 'unavailable'
  /** A write may or may not have been applied. Read the file before sending again. */
  | 'ambiguous';

export class DriveError extends Error {
  constructor(
    readonly kind: DriveErrorKind,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'DriveError';
  }
}

/** Revalidate permission immediately before initiating each external write attempt. */
export type DriveWriteAdmission = (send: () => Promise<Response>) => Promise<Response>;

export interface DriveClient {
  createFolder(name: string, appProperties: Record<string, string>): Promise<DriveFile>;
  /** A server-generated ID, so that a create whose response was lost can be found again instead of repeated. */
  generateFileId(): Promise<string>;
  createMarkdownFile(
    input: {
      id: string;
      name: string;
      parentId: string;
      markdown: string;
      appProperties: Record<string, string>;
    },
    admitWrite?: DriveWriteAdmission,
  ): Promise<DriveFile>;
  getFile(fileId: string): Promise<DriveFile | undefined>;
  /** Files directly inside a folder that are not in the trash. */
  listFolder(folderId: string): Promise<readonly DriveFile[]>;
  readFile(fileId: string): Promise<DriveContent>;
  /**
   * Replace the content. `validator` is sent as an auxiliary condition; Drive is not proven to enforce it, so the
   * caller verifies the result by reading the file. `operationId` is stored on the file by the same request, under
   * `appProperties[operationProperty]`, so that a later read shows whether this request was applied.
   */
  updateMarkdownFile(
    fileId: string,
    markdown: string,
    validator: string | undefined,
    operationId: string,
    admitWrite?: DriveWriteAdmission,
  ): Promise<DriveUpdateResult>;
  /** Change the file name only. */
  renameFile(fileId: string, name: string, admitWrite?: DriveWriteAdmission): Promise<DriveFile>;
  /** Content revisions of a file, oldest first. Drive may have discarded older ones. */
  listRevisions(fileId: string): Promise<readonly DriveRevision[]>;
  readRevision(fileId: string, revisionId: string): Promise<Uint8Array>;
  /** Ask Drive not to discard one revision. Drive allows 200 per file, and Codexia never removes the mark. */
  keepRevision(fileId: string, revisionId: string): Promise<void>;
  getStartPageToken(): Promise<string>;
  listChanges(pageToken: string): Promise<DriveChangePage>;
  watchChanges(input: { pageToken: string; channelId: string; token: string; address: string }): Promise<DriveChannel>;
  stopChannel(channel: Pick<DriveChannel, 'channelId' | 'resourceId'>): Promise<void>;
}

/** Sealed credential as stored in `codexia_drive_sync.connection.credential`. The engine treats it as opaque. */
export type SealedDriveCredential = Record<string, unknown>;

export interface DriveAuthorizationStart {
  flowId: string;
  verificationUrl: string;
  userCode: string;
  expiresAt: string;
  intervalSeconds: number;
}

export type DriveAuthorizationPoll =
  | { state: 'pending'; retryAfterSeconds: number }
  | { state: 'authorized'; credential: SealedDriveCredential }
  | { state: 'denied' | 'failed' | 'expired' };

export type ConditionalUpdateSupport = 'enforced' | 'unenforced';

export interface DriveProvider {
  /** False when no OAuth client is configured and none can be supplied. */
  readonly clientConfigured: boolean;
  startAuthorization(ownerBinding: string, client?: { clientId: string; clientSecret: string }): Promise<DriveAuthorizationStart>;
  /** `authorized` is returned once; the flow is consumed by it. */
  pollAuthorization(ownerBinding: string, flowId: string): Promise<DriveAuthorizationPoll>;
  cancelAuthorization(ownerBinding: string, flowId: string): void;
  /** `persist` receives the credential again whenever the adapter rotates it. */
  client(credential: SealedDriveCredential, persist: (next: SealedDriveCredential) => Promise<void>): DriveClient;
  /**
   * Observe, on a disposable file inside `folderId`, whether Drive rejects an update carrying a stale validator
   * (#2508 §2.2). Anything other than an observed rejection is `unenforced`.
   */
  probeConditionalUpdate(client: DriveClient, folderId: string): Promise<ConditionalUpdateSupport>;
}
