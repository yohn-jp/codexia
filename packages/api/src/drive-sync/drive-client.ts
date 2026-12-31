/**
 * Boundary between the publication engine and Google (#2521). The engine never calls Google directly; the adapter
 * under `google/` implements this module's interfaces and owns OAuth, credential sealing, retries and quota handling.
 */

export const documentMimeType = 'application/vnd.google-apps.document';

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  /** Drive's monotonically increasing file version, as a decimal string. */
  version: string;
  trashed: boolean;
  parents: readonly string[];
  appProperties: Readonly<Record<string, string>>;
}

export interface DriveDocument {
  /** Docs revision of this read; a write made from it is refused once the document has moved on. */
  revisionId: string;
  /**
   * The body as literal text, including the final paragraph break Docs always keeps. Undefined when the document
   * holds anything that is not plain paragraphs of text in a single tab.
   */
  text: string | undefined;
  /** UTF-16 end index of the body, from which a replacement deletes. */
  endIndex: number;
}

export type DriveErrorKind =
  /** The credential was revoked or expired; the owner must reconnect. */
  | 'unauthorized'
  | 'not_found'
  | 'forbidden'
  | 'rate_limited'
  /** The request did not reach Google or Google refused it without applying it. */
  | 'unavailable'
  /** A write may or may not have been applied. Read the state before sending again. */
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
  createFolder(name: string, appProperties: Record<string, string>, admitWrite: DriveWriteAdmission): Promise<DriveFile>;
  /** Files, not in the trash, that carry all of these appProperties. */
  findFiles(appProperties: Readonly<Record<string, string>>): Promise<readonly DriveFile[]>;
  getFile(fileId: string): Promise<DriveFile | undefined>;
  /** Files directly inside a folder that are not in the trash. */
  listFolder(folderId: string): Promise<readonly DriveFile[]>;
  /** An empty native Google document. */
  createDocument(
    input: { name: string; parentId: string; appProperties: Record<string, string> },
    admitWrite: DriveWriteAdmission,
  ): Promise<DriveFile>;
  renameFile(fileId: string, name: string, admitWrite: DriveWriteAdmission): Promise<void>;
  getDocument(documentId: string): Promise<DriveDocument>;
  /**
   * Replace the whole body with `text`, inserted literally, on condition that the document is still at
   * `requiredRevisionId`. `text` must be publishable (see `isPublishableText`).
   */
  replaceDocumentText(
    documentId: string,
    input: { text: string; endIndex: number; requiredRevisionId: string },
    admitWrite: DriveWriteAdmission,
  ): Promise<void>;
}

/** Docs `InsertTextRequest` silently removes these, so a manuscript holding one cannot be published faithfully. */
export const isPublishableText = (text: string): boolean =>
  Array.from(text).every(character => {
    const code = character.codePointAt(0) as number;
    return !(code <= 0x08 || (code >= 0x0c && code <= 0x1f) || (code >= 0xe000 && code <= 0xf8ff));
  });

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

export interface DriveProvider {
  /** False when no OAuth client is configured and none can be supplied. */
  readonly clientConfigured: boolean;
  startAuthorization(ownerBinding: string, client?: { clientId: string; clientSecret: string }): Promise<DriveAuthorizationStart>;
  /** `authorized` is returned once; the flow is consumed by it. */
  pollAuthorization(ownerBinding: string, flowId: string): Promise<DriveAuthorizationPoll>;
  cancelAuthorization(ownerBinding: string, flowId: string): void;
  /** `persist` receives the credential again whenever the adapter rotates it. */
  client(credential: SealedDriveCredential, persist: (next: SealedDriveCredential) => Promise<void>): DriveClient;
}
