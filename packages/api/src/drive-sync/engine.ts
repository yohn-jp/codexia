import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  ChangeSetId,
  Document,
  DocumentId,
  DocumentRevision,
  Persistence,
  ProjectId,
  RevisionId,
} from '@codexia/persistence-contracts';
import { DRIVE_SYNC_CHANGESET_SOURCE } from '@codexia/persistence-contracts';
import {
  type DriveAuthorizationStart,
  type DriveClient,
  type DriveContent,
  DriveError,
  type DriveFile,
  type DriveProvider,
  operationProperty,
  type SealedDriveCredential,
} from './drive-client.js';
import {
  type CandidateRow,
  type ConnectionRow,
  type DriveSyncStore,
  DriveSyncSupersededError,
  type FileRow,
  type RemoteState,
  type WorkRow,
} from './store.js';
import { decodeMarkdown, markdownFileName, replacementChanges, sha256Hex, titleForFileName } from './text.js';

/**
 * Drive sync (#2508). PostgreSQL is the only confirmed source: external content is first kept as a candidate and
 * becomes manuscript text only through the Core writer. Uploads are derived from the document head, so saving in
 * Codexia never depends on Google.
 */

/** Actor of Revisions, proposals and events that originate from the external file. */
export const DRIVE_SYNC_ACTOR = 'drive-sync';

const DEBOUNCE_MS = 5_000;
const MAX_DEBOUNCE_MS = 30_000;
const POLL_WITH_CHANNEL_MS = 15 * 60_000;
const POLL_WITHOUT_CHANNEL_MS = 60_000;
const CHANNEL_RENEWAL_MS = 60 * 60_000;
const MARKDOWN_TYPES = new Set(['text/markdown', 'text/x-markdown', 'text/plain']);
/** How many of the revisions an update may have overwritten are copied into the database. */
const PRESERVED_REVISIONS = 10;

export class DriveSyncError extends Error {
  constructor(
    readonly status: 404 | 409 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DriveSyncError';
  }
}

export interface DriveSyncEngineOptions {
  store: DriveSyncStore;
  persistence: Persistence;
  provider: DriveProvider;
  /**
   * True once the update protocol was accepted against real Google Drive for this release. Until then an existing
   * Drive file is never overwritten.
   */
  overwriteVerified?: boolean;
  /** HTTPS origin Google can reach; without it changes are read by polling only. */
  publicOrigin?: string;
  now?: () => number;
}

/** Errors that concern the whole account rather than one file. */
const md5Hex = (text: string) => createHash('md5').update(text, 'utf8').digest('hex');

const decodeText = (bytes: Uint8Array | undefined): string | undefined => {
  try {
    return bytes && new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

const isConnectionError = (error: unknown): boolean =>
  error instanceof DriveError && ['unauthorized', 'rate_limited', 'unavailable'].includes(error.kind);

/** For a read that may fail on its own: only a failure of the connection stops the run. */
const rethrowConnectionError = (error: unknown): undefined => {
  if (isConnectionError(error)) throw error;
  return undefined;
};

export function createDriveSyncEngine(options: DriveSyncEngineOptions) {
  const { store, persistence, provider } = options;
  const now = options.now ?? Date.now;
  let channelRetryAt = 0;
  /** The only authorization that may still grant access, and the connection it was started against. */
  let flow: { flowId: string; generation: string | undefined } | undefined;
  let flowEpoch = 0;

  // A rotated token is stored only while its connection is still the current one.
  const clientFor = (connection: ConnectionRow): DriveClient =>
    provider.client(connection.credential, next =>
      store.boundTo(connection.generation, async () => void (await store.saveCredential(next))),
    );

  async function activeConnection() {
    const connection = await store.connection();
    if (connection?.status !== 'active') throw new DriveSyncError(409, 'DRIVE_SYNC_NOT_CONNECTED', 'Google Drive is not connected');
    if ((connection.retryAt?.getTime() ?? 0) > now())
      throw new DriveSyncError(503, 'DRIVE_SYNC_BACKING_OFF', 'Google Drive asked to wait; try again later');
    return { connection, client: clientFor(connection) };
  }

  const stale = () => new DriveSyncError(409, 'DRIVE_SYNC_STALE', 'The document or the external file changed; review it again');

  const inFolder = (file: DriveFile | undefined, work: WorkRow): boolean =>
    Boolean(file && !file.trashed && file.parents.includes(work.folderId));

  /**
   * The one condition for committing text taken from Drive, checked just before the commit: the same file, still in
   * the work folder, not trashed, still Markdown, and at the version that was read.
   */
  async function unchanged(client: DriveClient, work: WorkRow, fileId: string, version: string): Promise<DriveFile | undefined> {
    const file = await client.getFile(fileId);
    return file && inFolder(file, work) && MARKDOWN_TYPES.has(file.mimeType) && file.version === version ? file : undefined;
  }

  const readRevision = (row: Pick<FileRow, 'projectId' | 'documentId'>, revisionId: string) =>
    persistence.read(reader => reader.getRevision(row.projectId as ProjectId, row.documentId as DocumentId, revisionId as RevisionId));

  async function withdrawProposal(candidate: CandidateRow, actorId: string) {
    if (!candidate.changeSetId) return;
    await persistence.transaction(async tx => {
      const proposal = await tx.getChangeSet(candidate.projectId as ProjectId, candidate.changeSetId as ChangeSetId);
      if (proposal?.status !== 'proposed') return;
      await tx.rejectChangeSet({
        projectId: proposal.projectId,
        changeSetId: proposal.id,
        expectedVersion: proposal.version,
        rejectedBy: actorId,
      });
    });
  }

  /** Keep the external content out of the manuscript without overwriting it in Drive. */
  async function reject(candidate: CandidateRow, actorId: string) {
    const row = await store.file(candidate.projectId, candidate.documentId);
    if (row?.headRevisionId) await store.holdUpload(row, row.headRevisionId);
    await store.resolveCandidate(candidate.id, 'rejected', null, actorId);
    await store.record(candidate.projectId, candidate.documentId, 'drive', 'rejected', null, actorId);
  }

  async function supersede(row: FileRow) {
    if (!row.candidateId) return;
    const previous = await store.candidate(row.projectId, row.candidateId);
    if (previous) await withdrawProposal(previous, DRIVE_SYNC_ACTOR);
    await store.supersedeCandidate(row.projectId, row.documentId);
  }

  /**
   * Commit reviewed text through the Core writer and record which side still has to follow. Returns false without
   * committing when Drive, the connection or the policy no longer match what was reviewed.
   */
  async function commitCandidate(
    client: DriveClient,
    work: WorkRow,
    row: FileRow,
    candidate: CandidateRow,
    markdown: string,
    expected: DocumentRevision,
    actorId: string,
  ): Promise<boolean> {
    if (actorId === DRIVE_SYNC_ACTOR && candidate.localRevisionId !== expected.id) return false;
    const file = await unchanged(client, work, row.fileId, candidate.remoteVersion);
    if (!file) {
      await store.recheck(row.fileId);
      await store.requestRun();
      return false;
    }
    const remote: RemoteState = { version: candidate.remoteVersion, sha256: candidate.sha256, validator: file.validator };
    const keep = markdown === expected.markdown.replace(/\r\n/gu, '\n');
    const revisionId = await store.commit(row.projectId, actorId === DRIVE_SYNC_ACTOR, async () => {
      if (keep)
        return persistence.transaction(async tx => {
          // Nothing is saved, so the reviewed head is checked here, under the project lock that every save takes.
          await tx.assertProjectVersion(row.projectId as ProjectId);
          const document = await tx.getDocument(row.projectId as ProjectId, row.documentId as DocumentId);
          return document?.headRevisionId === expected.id ? expected.id : undefined;
        });
      const saved = await persistence.transaction(tx =>
        tx.saveDocument({
          projectId: row.projectId as ProjectId,
          documentId: row.documentId as DocumentId,
          baseRevisionId: expected.id,
          changes: replacementChanges(expected.markdown, markdown),
          resultingSha256: sha256Hex(markdown),
          authorId: actorId,
          clientId: DRIVE_SYNC_ACTOR,
          idempotencyKey: `${DRIVE_SYNC_ACTOR}:${candidate.id}:${sha256Hex(markdown)}`,
        }),
      );
      return saved.revision.id;
    });
    if (!revisionId) return false;
    await store.resolveCandidate(candidate.id, 'applied', revisionId, actorId);
    // Only the external text as it is leaves both sides equal. Otherwise the common base stays where they last agreed
    // and the reviewed external version is what the next update expects to replace.
    if (!keep && markdown === candidate.markdown) await store.markSynced(row, revisionId as RevisionId, remote);
    else {
      await store.markObserved(row, remote);
      await store.holdUpload(row, null);
    }
    if (!keep) await store.record(row.projectId, row.documentId, 'drive', 'applied', revisionId, actorId);
    await withdrawProposal(candidate, actorId);
    return true;
  }

  /** Offer a non-conflicting external change to the existing ChangeSet review. */
  async function propose(row: FileRow, candidate: CandidateRow, head: DocumentRevision) {
    const proposal = await persistence.transaction(async tx => {
      const document: Document | undefined = await tx.getDocument(head.projectId, head.documentId);
      if (document?.headRevisionId !== head.id) return undefined;
      const idempotencyKey = `${DRIVE_SYNC_ACTOR}-proposal:${candidate.id}`;
      return tx.createChangeSet({
        projectId: head.projectId,
        authorId: DRIVE_SYNC_ACTOR,
        idempotencyKey,
        operations: [
          {
            type: 'document.save',
            command: {
              projectId: head.projectId,
              documentId: head.documentId,
              baseRevisionId: head.id,
              changes: replacementChanges(head.markdown, candidate.markdown),
              resultingSha256: candidate.sha256,
              authorId: DRIVE_SYNC_ACTOR,
              clientId: DRIVE_SYNC_ACTOR,
              idempotencyKey: `${DRIVE_SYNC_ACTOR}-apply:${candidate.id}`,
            },
          },
        ],
        readSet: [{ resource: 'document', id: head.documentId, expectedVersion: document.version, expectedRevisionId: head.id }],
        writeSet: [{ resource: 'document', id: head.documentId }],
        provenance: {
          source: DRIVE_SYNC_CHANGESET_SOURCE,
          actorId: DRIVE_SYNC_ACTOR,
          details: { candidateId: candidate.id, remoteVersion: candidate.remoteVersion, fileName: row.name },
        },
      });
    });
    if (proposal) await store.linkProposal(candidate.id, proposal.changeSet.id);
  }

  /** Record why a file cannot take part, if it cannot. */
  async function misplaced(work: WorkRow, row: FileRow, file: DriveFile | undefined): Promise<boolean> {
    if (inFolder(file, work)) return false;
    // A file that cannot be read may only have lost access; only the trash proves that it was deleted.
    const attention = !file ? 'permission_lost' : file.trashed ? 'remote_deleted' : 'remote_moved';
    if (row.attention !== attention) {
      await store.markAttention(row, attention, null, null);
      await store.record(row.projectId, row.documentId, 'drive', attention, null, DRIVE_SYNC_ACTOR);
    }
    return true;
  }

  /**
   * Whether the recorded upload is over. Matching text is not proof: the request itself must be seen on the file, or
   * (for a create, which cannot land twice) the file must exist.
   */
  const settled = (upload: NonNullable<FileRow['upload']>, file: DriveFile) =>
    upload.expectedVersion === undefined ||
    (upload.operationId !== undefined && file.appProperties[operationProperty] === upload.operationId);

  /**
   * An update whose result cannot be explained may have been written over revisions Drive received after the one it
   * expected. They are kept in the database; one that cannot be read as text is marked in Drive not to be discarded.
   */
  async function preserveOvertaken(client: DriveClient, row: FileRow, upload: NonNullable<FileRow['upload']>) {
    const sent = await readRevision(row, upload.revisionId);
    if (!sent || !upload.expectedHeadRevisionId) return;
    try {
      const revisions = await client.listRevisions(row.fileId);
      const after = revisions.findIndex(revision => revision.id === upload.expectedHeadRevisionId) + 1;
      const own = md5Hex(sent.markdown);
      const missed = revisions.slice(after).filter(revision => revision.md5Checksum !== own);
      for (const revision of missed.slice(-PRESERVED_REVISIONS)) {
        const raw = decodeText(await client.readRevision(row.fileId, revision.id).catch(rethrowConnectionError));
        if (raw === undefined) await client.keepRevision(row.fileId, revision.id);
        else
          await store.preserveContent(row, {
            id: randomUUID(),
            revisionId: sent.id,
            raw,
            sha256: sha256Hex(raw),
            version: revision.id,
          });
      }
      if (missed.length) await store.record(row.projectId, row.documentId, 'drive', 'revisions_preserved', sent.id, DRIVE_SYNC_ACTOR);
    } catch (error) {
      if (error instanceof DriveSyncSupersededError || isConnectionError(error)) throw error;
      // The file is already stopped, and Drive still holds its history.
      await store.record(row.projectId, row.documentId, 'drive', 'revisions_not_preserved', sent.id, DRIVE_SYNC_ACTOR);
    }
  }

  /** Follow a title changed in Codexia with the file name, unless Drive has changed the file in the meantime. */
  async function pushTitle(connection: ConnectionRow, client: DriveClient, work: WorkRow, row: FileRow): Promise<void> {
    const file = await client.getFile(row.fileId);
    if (!file || !inFolder(file, work) || file.name !== row.name || file.version !== row.remoteVersion)
      return observe(client, work, row, file);
    const name = markdownFileName(row.title, row.documentId);
    if (name !== row.name) {
      if (!(await stillAllowed(connection, work))) return;
      await client.renameFile(row.fileId, name, writeAdmission(connection, work));
      await store.record(row.projectId, row.documentId, 'codexia', 'renamed', row.headRevisionId, DRIVE_SYNC_ACTOR);
    }
    await store.saveName(row, name);
  }

  /**
   * Compare one Drive file with the last shared state. External text is stored before anything else changes. Text the
   * caller has already downloaded is passed in, so that it is kept rather than read a second time.
   */
  async function observe(
    client: DriveClient,
    work: WorkRow,
    row: FileRow,
    file: DriveFile | undefined,
    fetched?: DriveContent,
  ): Promise<void> {
    if (row.deleted || row.detached || !row.headRevisionId) return;
    // Downloaded text is kept even when the file has since left the folder.
    if (((await misplaced(work, row, file)) && !fetched) || !file) return;
    // A rename is a structural change: it is kept for confirmation while the content keeps syncing.
    let renamed = file.name === row.name ? null : file.name;
    // The name Codexia itself gave the file, when the response to that rename was lost.
    if (renamed && row.title !== row.syncedTitle && renamed === markdownFileName(row.title, row.documentId)) {
      await store.saveName(row, renamed);
      renamed = null;
    }
    if (renamed !== row.remoteName) await store.saveRemoteName(row, renamed);
    // A recorded upload without a confirmed result is reconciled by reading the file, even at an unchanged version.
    if (!fetched && file.version === row.remoteVersion && !row.attention && !row.upload) return;
    const content = fetched ?? (await client.readFile(file.id));
    // The file may have been moved or trashed while it was downloaded.
    if ((await misplaced(work, row, content.file)) && !fetched) return;
    const text = MARKDOWN_TYPES.has(content.file.mimeType) ? decodeMarkdown(content.bytes) : undefined;
    if (text === undefined) {
      await store.markAttention(row, 'unsupported', 'The file is not UTF-8 Markdown', null);
      return;
    }
    const remote: RemoteState = { version: content.file.version, sha256: sha256Hex(text), validator: content.file.validator };
    const head = await readRevision(row, row.headRevisionId);
    if (!head) return;
    let unsettled = false;
    let unexplained = row.attention === 'unexplained';
    if (row.upload) {
      if (settled(row.upload, content.file)) {
        if (row.upload.sha256 === remote.sha256) {
          await store.markSynced(row, row.upload.revisionId, remote);
          await store.saveUpload(row, null);
          await store.record(row.projectId, row.documentId, 'codexia', 'uploaded', row.upload.revisionId, DRIVE_SYNC_ACTOR);
          return;
        }
        if (row.upload.expectedVersion !== undefined) {
          // The write is over, but its result no longer matches. Persist the stop before clearing the upload.
          unexplained = true;
          await preserveOvertaken(client, row, row.upload);
          await store.markAttention(row, 'unexplained', null, null);
          await store.record(row.projectId, row.documentId, 'drive', 'unexplained', row.upload.revisionId, DRIVE_SYNC_ACTOR);
        }
        await store.saveUpload(row, null);
      } else {
        // The request may still arrive, so nothing is sent again. Other content is still kept below.
        unsettled = true;
        if (row.attention !== 'send_unknown') {
          await store.markAttention(row, 'send_unknown', null, null);
          await store.record(row.projectId, row.documentId, 'codexia', 'send_unknown', row.upload.revisionId, DRIVE_SYNC_ACTOR);
        }
        if (remote.sha256 === row.remoteSha256) return;
      }
    }
    // A version change the update did not explain stays stopped until the Owner has looked at it.
    const stopped = unsettled || unexplained;
    if (remote.sha256 === head.sha256) {
      if (stopped) return;
      await supersede(row);
      await store.markSynced(row, head.id, remote);
      return;
    }
    if (remote.sha256 === row.remoteSha256) {
      await store.markObserved(row, remote);
      return;
    }
    const base = row.baseRevisionId ? await readRevision(row, row.baseRevisionId) : undefined;
    if (base?.sha256 === remote.sha256) {
      if (stopped) return;
      await supersede(row);
      await store.markObserved(row, remote);
      return;
    }
    const candidate: CandidateRow = {
      id: randomUUID(),
      projectId: row.projectId,
      documentId: row.documentId,
      kind: head.id === row.baseRevisionId ? 'change' : 'conflict',
      status: 'pending',
      baseRevisionId: row.baseRevisionId,
      localRevisionId: head.id,
      markdown: text,
      sha256: remote.sha256,
      remoteVersion: remote.version,
      changeSetId: null,
      // Fixed when the candidate is taken in: a later settings change or restart never makes it automatic.
      approvalRequired: stopped || !(await store.work(row.projectId))?.autoApply,
      detectedAt: new Date(now()),
    };
    await supersede(row);
    await store.insertCandidate(candidate);
    await store.markObserved(row, remote);
    await store.record(row.projectId, row.documentId, 'drive', candidate.kind, null, DRIVE_SYNC_ACTOR);
    if (candidate.kind === 'change') await offer(client, work, row, candidate, head, true);
  }

  /** Apply or propose a change that does not conflict, following the policy of the work. */
  async function offer(
    client: DriveClient,
    work: WorkRow,
    row: FileRow,
    candidate: CandidateRow,
    head: DocumentRevision,
    automatic: boolean,
  ) {
    // The candidate may have been classified before a concurrent local save. Never offer against a different base.
    if (candidate.localRevisionId !== head.id) return;
    // Read the policy again: it may have been switched off while the file was downloading.
    const current = await store.work(row.projectId);
    if (automatic && !candidate.approvalRequired && current?.autoApply && !current.paused) {
      if (await commitCandidate(client, work, row, candidate, candidate.markdown, head, DRIVE_SYNC_ACTOR)) return;
      // Either Drive moved on, which the next pass takes in, or the policy changed and the change waits for review.
      if ((await store.work(row.projectId))?.autoApply) return;
    }
    await propose(row, candidate, head);
  }

  /** Record a candidate whose text is now the head; the file is compared again rather than assumed unchanged. */
  async function settleApplied(client: DriveClient, work: WorkRow, row: FileRow, candidate: CandidateRow, actorId: string) {
    const headRevisionId = row.headRevisionId as string;
    const head = await readRevision(row, headRevisionId);
    await store.resolveCandidate(candidate.id, 'applied', headRevisionId, actorId);
    await store.record(row.projectId, row.documentId, 'drive', 'applied', headRevisionId, actorId);
    const file = await unchanged(client, work, row.fileId, candidate.remoteVersion);
    if (file && head?.sha256 === candidate.sha256)
      await store.markSynced(row, head.id, { version: file.version, sha256: candidate.sha256, validator: file.validator });
    else {
      const current = await store.file(row.projectId, row.documentId);
      if (current) await observe(client, work, current, await client.getFile(row.fileId));
    }
  }

  /** Follow decisions taken on the ChangeSet review screen, and finish candidates an interrupted run left behind. */
  async function reconcileCandidates(client: DriveClient, work: WorkRow) {
    for (const candidate of await store.pendingCandidates(work.projectId)) {
      const row = await store.file(candidate.projectId, candidate.documentId);
      if (!row?.headRevisionId || row.detached) continue;
      try {
        const proposal = candidate.changeSetId
          ? await persistence.read(reader => reader.getChangeSet(candidate.projectId as ProjectId, candidate.changeSetId as ChangeSetId))
          : undefined;
        if (proposal?.status === 'rejected' && candidate.kind === 'change') {
          await reject(candidate, proposal.rejectedBy ?? DRIVE_SYNC_ACTOR);
          continue;
        }
        if (proposal?.status === 'applied') {
          await settleApplied(client, work, row, candidate, proposal.approvedBy ?? DRIVE_SYNC_ACTOR);
          continue;
        }
        const head = await readRevision(row, row.headRevisionId);
        if (!head) continue;
        // The text was committed, or saved identically, before the candidate could be recorded as applied.
        if (head.sha256 === candidate.sha256) {
          await withdrawProposal(candidate, DRIVE_SYNC_ACTOR);
          await settleApplied(client, work, row, candidate, DRIVE_SYNC_ACTOR);
          continue;
        }
        if (candidate.changeSetId) continue;
        // An interrupted candidate is judged again against both current sides.
        const file = await client.getFile(row.fileId);
        if (file?.version !== candidate.remoteVersion) await observe(client, work, row, file);
        else if (candidate.kind === 'change') await offer(client, work, row, candidate, head, !row.attention && !row.upload);
      } catch (error) {
        await fileFailed(row, error);
      }
    }
  }

  async function fileFailed(row: FileRow, error: unknown) {
    if (error instanceof DriveSyncSupersededError || isConnectionError(error)) throw error;
    const kind = error instanceof DriveError ? error.kind : undefined;
    const retryAt = new Date(now() + Math.min(30_000 * 2 ** row.attempts, 60 * 60_000));
    if (kind === 'forbidden') await store.markAttention(row, 'permission_lost', 'Drive refused access to the file', null);
    else if (kind === 'not_found') await store.markAttention(row, 'permission_lost', 'Drive no longer returns the file', null);
    else {
      console.error('Codexia Drive sync could not process a file.', error instanceof Error ? error.name : 'unknown error');
      await store.markAttention(row, 'failed', kind ?? 'internal', retryAt);
    }
  }

  /** Re-read just before a write: a disconnect, reconnect, pause or unlink made meanwhile cancels it. */
  async function stillAllowed(connection: ConnectionRow, work: WorkRow): Promise<boolean> {
    const current = await store.connection();
    if (current?.status !== 'active' || current.generation !== connection.generation) return false;
    const linked = await store.work(work.projectId);
    return Boolean(linked && !linked.paused && linked.folderId === work.folderId);
  }

  /** Admit a send while connection and work settings are locked; release before waiting for Google.
   * The promise is nested so the transaction does not wait for the external response.
   */
  function writeAdmission(connection: ConnectionRow, work: WorkRow) {
    return async (send: () => Promise<Response>): Promise<Response> => {
      const admitted = await store.commit(work.projectId, false, async () => {
        if (!(await stillAllowed(connection, work))) return undefined;
        const response = send();
        void response.catch(() => undefined);
        return { response };
      });
      if (!admitted) throw new DriveSyncSupersededError();
      return admitted.response;
    };
  }

  /**
   * Replace an existing file: keep what it holds, record the intent, write, then read it back. Drive has no verified
   * compare-and-swap, so an edit between the first read and the write can be lost on the Drive side.
   */
  async function replace(
    connection: ConnectionRow,
    client: DriveClient,
    work: WorkRow,
    row: FileRow,
    head: DocumentRevision,
  ): Promise<void> {
    const before = await client.readFile(row.fileId);
    const previous = decodeMarkdown(before.bytes);
    if (!inFolder(before.file, work) || previous === undefined || sha256Hex(previous) !== row.remoteSha256)
      return observe(client, work, row, before.file, before);
    // Comment references of native Google Docs Markdown are not proven to survive a replacement.
    if (previous.includes('gdoc_comment')) {
      await store.markAttention(row, 'unsupported', 'The file carries Google Docs comments', null);
      return;
    }
    if (!(await stillAllowed(connection, work))) return;
    // Revisions and candidates hold normalized text; bytes that differ from it are kept as they are.
    const raw = new TextDecoder('utf-8', { ignoreBOM: true }).decode(before.bytes);
    if (raw !== previous)
      await store.preserveContent(row, {
        id: randomUUID(),
        revisionId: head.id,
        raw,
        sha256: sha256Hex(raw),
        version: before.file.version,
      });
    const operationId = randomUUID();
    await store.saveUpload(row, {
      operationId,
      revisionId: head.id,
      sha256: head.sha256,
      expectedVersion: before.file.version,
      ...(before.file.headRevisionId ? { expectedHeadRevisionId: before.file.headRevisionId } : {}),
      startedAt: new Date(now()).toISOString(),
    });
    let result: Awaited<ReturnType<DriveClient['updateMarkdownFile']>>;
    try {
      result = await client.updateMarkdownFile(
        row.fileId,
        head.markdown,
        before.file.validator,
        operationId,
        writeAdmission(connection, work),
      );
    } catch (error) {
      // Only an 'ambiguous' failure can have been applied; every other kind was refused without effect.
      if (error instanceof DriveSyncSupersededError || (error instanceof DriveError && error.kind !== 'ambiguous'))
        await store.saveUpload(row, null);
      throw error;
    }
    if (!result.updated) {
      await store.saveUpload(row, null);
      await store.requestRun();
      return;
    }
    const after = await client.readFile(row.fileId);
    const written = decodeMarkdown(after.bytes);
    const remote: RemoteState = {
      version: after.file.version,
      sha256: sha256Hex(written ?? ''),
      validator: after.file.validator,
    };
    // Drive answered, so the request is over whatever the file holds now.
    if (
      !inFolder(after.file, work) ||
      written === undefined ||
      remote.sha256 !== head.sha256 ||
      after.file.version !== result.file.version
    ) {
      // Another writer or change got in: persist the stop before releasing the upload; the common base does not move.
      await preserveOvertaken(client, row, {
        revisionId: head.id,
        sha256: head.sha256,
        expectedHeadRevisionId: before.file.headRevisionId,
        startedAt: new Date(now()).toISOString(),
      });
      await store.markAttention(row, 'unexplained', null, null);
      await store.record(row.projectId, row.documentId, 'drive', 'unexplained', head.id, DRIVE_SYNC_ACTOR);
      await store.saveUpload(row, null);
      const current = await store.file(row.projectId, row.documentId);
      if (current) await observe(client, work, current, after.file, after);
      return;
    }
    await store.markSynced(row, head.id, remote);
    await store.saveUpload(row, null);
    await store.record(row.projectId, row.documentId, 'codexia', 'uploaded', head.id, DRIVE_SYNC_ACTOR);
  }

  async function upload(connection: ConnectionRow, client: DriveClient, work: WorkRow, row: FileRow) {
    // A file still waiting to be compared is not written.
    if (row.deleted || row.detached || !row.headRevisionId || row.candidateId || row.heldRevisionId || row.checkPending) return;
    if (row.attention) {
      if (row.attention !== 'failed' || !row.retryAt || row.retryAt.getTime() > now()) return;
      // A failed comparison is repeated first: the change feed does not report it again.
      if (row.baseRevisionId) return observe(client, work, row, await client.getFile(row.fileId));
    }
    // Renaming changes an existing file, so it waits for the same acceptance as replacing content.
    if (options.overwriteVerified && row.baseRevisionId && !row.upload && !row.remoteName && row.title !== row.syncedTitle)
      return pushTitle(connection, client, work, row);
    if (row.headRevisionId === row.baseRevisionId && !row.upload) return;
    // Saves arriving within the debounce are sent once; continuous writing is still sent periodically.
    const quiet = now() - (row.headCreatedAt?.getTime() ?? 0) >= DEBOUNCE_MS;
    if (!quiet && now() - (row.syncedAt?.getTime() ?? 0) < MAX_DEBOUNCE_MS) return;
    const head = await readRevision(row, row.headRevisionId);
    if (!head) return;
    if (!row.baseRevisionId) {
      const existing = await client.getFile(row.fileId);
      if (existing) return observe(client, work, row, existing);
      if (!(await stillAllowed(connection, work))) return;
      // A create carries its own file ID, so repeating it cannot make a second file.
      await store.saveUpload(row, { revisionId: head.id, sha256: head.sha256, startedAt: new Date(now()).toISOString() });
      const created = await client
        .createMarkdownFile(
          {
            id: row.fileId,
            name: row.name,
            parentId: work.folderId,
            markdown: head.markdown,
            appProperties: { codexiaProjectId: row.projectId, codexiaDocumentId: row.documentId },
          },
          writeAdmission(connection, work),
        )
        .catch(async error => {
          if (error instanceof DriveSyncSupersededError) await store.saveUpload(row, null);
          throw error;
        });
      // An existing ID answers with metadata only, so the content is read before it counts as shared.
      const content = await client.readFile(created.id);
      const text = decodeMarkdown(content.bytes);
      if (!inFolder(content.file, work) || text === undefined || sha256Hex(text) !== head.sha256) {
        const current = await store.file(row.projectId, row.documentId);
        if (current) await observe(client, work, current, content.file, content);
        return;
      }
      await store.markSynced(row, head.id, { version: content.file.version, sha256: head.sha256, validator: content.file.validator });
      await store.saveUpload(row, null);
      await store.record(row.projectId, row.documentId, 'codexia', 'uploaded', head.id, DRIVE_SYNC_ACTOR);
      return;
    }
    // Without the common base neither side can be judged, so nothing is overwritten.
    if (!(await readRevision(row, row.baseRevisionId))) {
      await store.markAttention(row, 'unexplained', 'The common base Revision is missing', null);
      return;
    }
    const file = await client.getFile(row.fileId);
    if (!file || file.trashed || !file.parents.includes(work.folderId) || file.version !== row.remoteVersion || row.upload)
      return observe(client, work, row, file);
    if (head.sha256 === row.remoteSha256) {
      await store.markSynced(row, head.id, { version: file.version, sha256: head.sha256, validator: file.validator });
      return;
    }
    if (!options.overwriteVerified) return;
    await replace(connection, client, work, row, head);
  }

  async function sendWork(connection: ConnectionRow, client: DriveClient, work: WorkRow) {
    for (const document of await store.unlinkedDocuments(work.projectId)) {
      await store.insertFile(
        work.projectId,
        document.documentId,
        await client.generateFileId(),
        markdownFileName(document.title, document.documentId),
      );
    }
    let failed = false;
    for (const row of await store.files(work.projectId)) {
      try {
        await upload(connection, client, work, row);
      } catch (error) {
        failed = true;
        // A lost response keeps the recorded upload; the next run reads the file before sending anything.
        await fileFailed(row, error);
      }
    }
    if (!failed) await store.workSucceeded(work.projectId);
  }

  async function compareWork(client: DriveClient, work: WorkRow) {
    for (const row of await store.files(work.projectId)) {
      if (!row.baseRevisionId) continue;
      try {
        await observe(client, work, row, await client.getFile(row.fileId));
      } catch (error) {
        await fileFailed(row, error);
      }
    }
  }

  /** Compare the files the feed reported. A paused work keeps its flags until it resumes. */
  async function checkReported(client: DriveClient, work: WorkRow) {
    for (const row of await store.files(work.projectId)) {
      if (!row.checkPending) continue;
      try {
        await observe(client, work, row, await client.getFile(row.fileId));
      } catch (error) {
        await fileFailed(row, error);
      }
      await store.markChecked(row);
    }
  }

  /** Replacing the credential forgets what was proven about it; linked works need the proof again to send updates. */
  async function restoreCapability(connection: ConnectionRow, client: DriveClient, works: readonly WorkRow[]) {
    const [work] = works;
    if (!work || connection.conditionalUpdate !== 'unknown') return;
    const capability = await provider.probeConditionalUpdate(client, work.folderId);
    await store.saveCapability(capability);
    connection.conditionalUpdate = capability;
  }

  /** Run an Owner decision while no sync pass is changing the same rows, for the connection it was made under. */
  async function decide<T>(decision: () => Promise<T>): Promise<T> {
    const done = await store.exclusively(async () => {
      const connection = await store.connection();
      if (!connection) return { value: await decision() };
      return store.boundTo(connection.generation, async () => {
        try {
          return { value: await decision() };
        } catch (error) {
          // Google's Retry-After counts for Owner requests as well.
          if (isConnectionError(error)) await connectionFailed(error);
          throw error;
        }
      });
    });
    if (!done) throw new DriveSyncError(409, 'DRIVE_SYNC_BUSY', 'A sync is running; try again shortly');
    await store.requestRun();
    return done.value;
  }

  /** Commit for an Owner decision; the work must still be linked. */
  async function commitDecision<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const committed = await store.commit(projectId, false, async () => ({ value: await task() }));
    if (!committed) throw stale();
    return committed.value;
  }

  /** Markdown files of the linked folders that belong to no document. */
  async function unknownFiles(client: DriveClient) {
    const incoming: { projectId: string; fileId: string; name: string }[] = [];
    for (const work of await store.works()) {
      const folder = await client.getFile(work.folderId);
      if (!folder || folder.trashed) {
        // This credential does not reach the folder the work was linked to: stop rather than sync elsewhere.
        if (!work.paused) await store.updateWork(work.projectId, work.version, undefined, true);
        await store.record(work.projectId, null, 'drive', 'folder_unavailable', null, DRIVE_SYNC_ACTOR);
        continue;
      }
      for (const file of await client.listFolder(work.folderId))
        if (MARKDOWN_TYPES.has(file.mimeType) && !(await store.fileByRemoteId(file.id)))
          incoming.push({ projectId: work.projectId, fileId: file.id, name: file.name });
    }
    return incoming;
  }

  const channelIsLive = (channel: ConnectionRow['channel']) => Boolean(channel?.resourceId) && Date.parse(channel?.expiresAt ?? '') > now();

  async function readChanges(connection: ConnectionRow, client: DriveClient) {
    const interval = channelIsLive(connection.channel) ? POLL_WITH_CHANNEL_MS : POLL_WITHOUT_CHANNEL_MS;
    const polledAt = connection.polledAt?.getTime() ?? 0;
    if ((connection.requestedAt?.getTime() ?? 0) <= polledAt && now() - polledAt < interval) return;
    const startedAt = new Date(now());
    let cursor = connection.changesCursor;
    // No cursor (a replaced credential) or an expired one loses changes: start over and compare every file.
    // The token is taken before the folders are listed, so that nothing falls between the two.
    const restart = async () => {
      const token = await client.getStartPageToken();
      await store.restartFeed(token, await unknownFiles(client));
    };
    while (cursor) {
      let page: Awaited<ReturnType<DriveClient['listChanges']>>;
      try {
        page = await client.listChanges(cursor);
      } catch (error) {
        if (!(error instanceof DriveError && error.kind === 'not_found')) throw error;
        cursor = null;
        break;
      }
      const works = await store.works();
      const fileIds: string[] = [];
      const incoming: { projectId: string; fileId: string; name: string }[] = [];
      const gone: string[] = [];
      for (const { fileId, removed, file } of page.changes) {
        if (await store.fileByRemoteId(fileId)) {
          fileIds.push(fileId);
          continue;
        }
        const work =
          !removed && file && !file.trashed && MARKDOWN_TYPES.has(file.mimeType)
            ? works.find(candidate => file.parents.includes(candidate.folderId))
            : undefined;
        if (file && work) incoming.push({ projectId: work.projectId, fileId, name: file.name });
        else gone.push(fileId);
      }
      const next = page.nextPageToken ?? page.newStartPageToken ?? cursor;
      await store.advanceFeed(next, { fileIds, incoming, gone });
      cursor = page.nextPageToken ?? null;
      if (!cursor) {
        await store.markPolled(startedAt);
        return;
      }
    }
    await restart();
    // A notification received while reading stays newer than `polledAt` and causes another read.
    await store.markPolled(startedAt);
  }

  async function maintainChannel(connection: ConnectionRow, client: DriveClient) {
    if (!options.publicOrigin?.startsWith('https://') || !connection.changesCursor || now() < channelRetryAt) return;
    const previous = connection.channel;
    if (previous?.resourceId && new Date(previous.expiresAt).getTime() - now() > CHANNEL_RENEWAL_MS) return;
    const channelId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const tokenSha256 = sha256Hex(token);
    try {
      // Stored before the watch call: Google's first notification can arrive before its response.
      await store.saveChannel({ channelId, resourceId: '', tokenSha256, expiresAt: new Date(now() + 10 * 60_000).toISOString() });
      const channel = await client.watchChanges({
        pageToken: connection.changesCursor,
        channelId,
        token,
        address: new URL('/api/drive-sync/google/notifications', options.publicOrigin).href,
      });
      await store.saveChannel({ ...channel, tokenSha256 });
      if (previous?.resourceId) await client.stopChannel(previous);
    } catch (error) {
      channelRetryAt = now() + CHANNEL_RENEWAL_MS;
      await store.saveChannel(previous);
      console.error('Codexia Drive notifications are unavailable; polling continues.', error instanceof Error ? error.name : '');
    }
  }

  async function connectionFailed(error: unknown) {
    const kind = error instanceof DriveError ? error.kind : 'internal';
    const retryAfter = error instanceof DriveError ? (error.retryAfterSeconds ?? 60) : 60;
    if (kind === 'unauthorized') await store.markFailed('reauth_required', null, kind);
    else await store.markFailed('active', new Date(now() + retryAfter * 1000), kind);
  }

  /** Run sync work for one connection, recording account-wide failures. */
  async function passFor(connection: ConnectionRow, task: (client: DriveClient) => Promise<void>) {
    await store.boundTo(connection.generation, async () => {
      try {
        await task(clientFor(connection));
      } catch (error) {
        if (error instanceof DriveSyncSupersededError) return;
        console.error('Codexia Drive sync stopped this pass.', error instanceof Error ? error.name : 'unknown error');
        await connectionFailed(error).catch(failure => {
          if (!(failure instanceof DriveSyncSupersededError)) throw failure;
        });
      }
    });
  }

  return {
    /** One pass: read external changes, then send pending Revisions. Only one process runs it at a time. */
    async run(): Promise<void> {
      await store.exclusively(async () => {
        const connection = await store.connection();
        if (connection?.status !== 'active' || (connection.retryAt?.getTime() ?? 0) > now()) return;
        const linked = async () => (await store.works()).filter(work => !work.paused);
        if ((await linked()).length === 0) return;
        await passFor(connection, async client => {
          // Drive is compared first: candidates and uploads are only judged against its current state.
          await readChanges(connection, client);
          const works = await linked();
          await maintainChannel((await store.connection()) ?? connection, client);
          await restoreCapability(connection, client, works);
          for (const work of works) await checkReported(client, work);
          for (const work of works) await reconcileCandidates(client, work);
          for (const work of works) await sendWork(connection, client, work);
        });
      });
    },

    async link(projectId: string, autoApply: boolean): Promise<void> {
      await decide(async () => {
        const { connection, client } = await activeConnection();
        if (await store.work(projectId)) throw new DriveSyncError(409, 'DRIVE_SYNC_ALREADY_LINKED', 'The work is already linked');
        const project = await persistence.read(reader => reader.getProject(projectId as ProjectId));
        if (!project) throw new DriveSyncError(404, 'WORK_NOT_FOUND', 'Work was not found');
        // The cursor is taken before any upload so that edits made during the first upload are not missed.
        if (!connection.changesCursor) await store.saveCursor(await client.getStartPageToken());
        const folder = await client.createFolder(`Codexia - ${project.title}`.slice(0, 100), { codexiaProjectId: projectId });
        if (connection.conditionalUpdate === 'unknown')
          await store.saveCapability(await provider.probeConditionalUpdate(client, folder.id));
        await store.insertWork(projectId, folder.id, folder.name, autoApply);
      });
    },

    /** Serialized with the sync, so that no external content can arrive between the check and the removal. */
    async unlink(projectId: string): Promise<void> {
      await decide(async () => {
        if ((await store.pendingCandidates(projectId)).length > 0)
          throw new DriveSyncError(409, 'DRIVE_SYNC_UNRESOLVED', 'Resolve the external changes before unlinking');
        await store.deleteWork(projectId);
      });
    },

    /** Only the authorization started last, and not overtaken by a disconnect, may store a credential. */
    async startAuthorization(start: () => Promise<DriveAuthorizationStart>): Promise<DriveAuthorizationStart> {
      const epoch = ++flowEpoch;
      flow = undefined;
      const generation = (await store.connection())?.generation;
      const started = await start();
      if (epoch === flowEpoch) flow = { flowId: started.flowId, generation };
      return started;
    },

    async completeAuthorization(flowId: string, credential: SealedDriveCredential): Promise<boolean> {
      return store.changingConnection(async () => {
        if (flow?.flowId !== flowId || (await store.connection())?.generation !== flow.generation) return false;
        flow = undefined;
        await store.putConnection(credential);
        return true;
      });
    },

    async cancelAuthorization(flowId: string, cancel: () => void): Promise<void> {
      await store.changingConnection(async () => {
        if (flow?.flowId === flowId) {
          flowEpoch += 1;
          flow = undefined;
        }
        cancel();
      });
    },

    /** Compare every file of a work with Drive, for changes that passed while it was paused. */
    async rescan(projectId: string): Promise<void> {
      await store.exclusively(async () => {
        const work = await store.work(projectId);
        if (!work || work.paused) return;
        const { connection } = await activeConnection();
        // Google's Retry-After applies to this request as well; the next pass picks the work up.
        if ((connection.retryAt?.getTime() ?? 0) > now()) return;
        await passFor(connection, client => compareWork(client, work));
      });
    },

    async applyCandidate(projectId: string, candidateId: string, expectedRevisionId: string, markdown: string, actorId: string) {
      await decide(async () => {
        const candidate = await store.candidate(projectId, candidateId);
        if (!candidate) throw new DriveSyncError(404, 'DRIVE_SYNC_CANDIDATE_NOT_FOUND', 'External change was not found');
        const row = await store.file(projectId, candidate.documentId);
        const work = await store.work(projectId);
        if (!row || !work || candidate.status !== 'pending' || row.headRevisionId !== expectedRevisionId) throw stale();
        const { client } = await activeConnection();
        const expected = await readRevision(row, expectedRevisionId);
        if (!expected) throw stale();
        if (await commitCandidate(client, work, row, candidate, markdown, expected, actorId)) return;
        // Take in what Drive holds now, so that the Owner reviews that.
        await observe(client, work, row, await client.getFile(row.fileId));
        throw stale();
      });
    },

    async rejectCandidate(projectId: string, candidateId: string, actorId: string) {
      await decide(async () => {
        const candidate = await store.candidate(projectId, candidateId);
        if (!candidate) throw new DriveSyncError(404, 'DRIVE_SYNC_CANDIDATE_NOT_FOUND', 'External change was not found');
        if (candidate.status !== 'pending') throw new DriveSyncError(409, 'DRIVE_SYNC_STALE', 'The external change is already resolved');
        await withdrawProposal(candidate, actorId);
        await reject(candidate, actorId);
      });
    },

    /**
     * Run an approval or application from the ordinary ChangeSet review. For a Drive proposal, Drive must still hold
     * the proposed text, and the connection and link stay as checked until Core has committed.
     */
    async decideProposal<T>(projectId: string, changeSetId: string, commit: () => Promise<T>): Promise<T> {
      const proposal = await persistence.read(reader => reader.getChangeSet(projectId as ProjectId, changeSetId as ChangeSetId));
      // An applied proposal only replays its receipt.
      if (proposal?.provenance.source !== DRIVE_SYNC_CHANGESET_SOURCE || proposal.status === 'applied') return commit();
      return decide(async () => {
        const candidateId = (proposal.provenance.details as { candidateId?: string } | undefined)?.candidateId;
        const candidate = candidateId ? await store.candidate(projectId, candidateId) : undefined;
        const row = candidate && (await store.file(projectId, candidate.documentId));
        const work = await store.work(projectId);
        if (candidate?.status !== 'pending' || !row || !work) throw stale();
        const { client } = await activeConnection();
        if (!(await unchanged(client, work, row.fileId, candidate.remoteVersion))) {
          await observe(client, work, row, await client.getFile(row.fileId));
          throw stale();
        }
        return commitDecision(projectId, commit);
      });
    },

    /** A decision on a file that was renamed, moved or deleted in Drive, or whose sync was stopped. */
    async resolveFile(
      projectId: string,
      documentId: string,
      action: 'recreate' | 'detach' | 'delete_document' | 'rename_document' | 'keep_title' | 'acknowledge' | 'overwrite_external',
      expectedRevisionId: string,
      actorId: string,
    ): Promise<void> {
      await decide(async () => {
        const row = await store.file(projectId, documentId);
        if (!row || row.deleted || row.headRevisionId !== expectedRevisionId || row.candidateId) throw stale();
        // Recreating moves on to a new File ID, so an update still on its way to the old one cannot reach it.
        const gone = Boolean(row.upload) || ['remote_deleted', 'remote_moved', 'permission_lost'].includes(row.attention ?? '');
        if (action === 'recreate') {
          if (!gone && !row.detached) throw stale();
          const { client } = await activeConnection();
          await store.recreateFile(row, await client.generateFileId(), markdownFileName(row.title, documentId));
        } else if (action === 'detach') await store.detachFile(row);
        else if (action === 'acknowledge') {
          // The Owner looked at the Drive file: clear the stop; the next pass compares before it sends.
          if (row.attention !== 'unexplained' || row.upload) throw stale();
          await store.retryFile(row);
        } else if (action === 'overwrite_external') {
          if (!row.heldRevisionId) throw stale();
          await store.holdUpload(row, null);
        } else if (action === 'delete_document') {
          const { client } = await activeConnection();
          // Checked again just before deleting: only a file that is still in the trash was deleted.
          if (row.attention !== 'remote_deleted' || !(await client.getFile(row.fileId))?.trashed) throw stale();
          await commitDecision(projectId, () =>
            persistence.transaction(async tx => {
              const document = await tx.getDocument(projectId as ProjectId, documentId as DocumentId);
              if (document?.headRevisionId !== expectedRevisionId) throw stale();
              await tx.deleteDocument({ projectId: document.projectId, documentId: document.id, expectedVersion: document.version });
            }),
          );
        } else {
          const work = await store.work(projectId);
          const { client } = await activeConnection();
          const file = await client.getFile(row.fileId);
          if (!row.remoteName || !work || !file || !inFolder(file, work) || file.name !== row.remoteName) throw stale();
          if (action === 'rename_document') {
            const title = titleForFileName(row.remoteName);
            await commitDecision(projectId, () =>
              persistence.transaction(async tx => {
                const document = await tx.getDocument(projectId as ProjectId, documentId as DocumentId);
                if (!document) throw stale();
                await tx.updateDocument({
                  projectId: document.projectId,
                  documentId: document.id,
                  expectedVersion: document.version,
                  title,
                });
              }),
            );
          }
          await store.acceptRemoteName(row);
        }
        await store.record(projectId, documentId, 'drive', action, expectedRevisionId, actorId);
      });
    },

    /** Turn a new file of the work folder into a scene, only on the Owner's choice of chapter. */
    async importFile(projectId: string, fileId: string, parentDocumentId: string, actorId: string): Promise<void> {
      await decide(async () => {
        const work = await store.work(projectId);
        const { client } = await activeConnection();
        const file = await client.getFile(fileId);
        const changed = () => new DriveSyncError(409, 'DRIVE_SYNC_STALE', 'The external file changed; review it again');
        if (!work || !file || !inFolder(file, work) || (await store.fileByRemoteId(fileId))) throw changed();
        const content = await client.readFile(fileId);
        const markdown = MARKDOWN_TYPES.has(content.file.mimeType) ? decodeMarkdown(content.bytes) : undefined;
        if (markdown === undefined) throw new DriveSyncError(409, 'DRIVE_SYNC_UNSUPPORTED', 'The file is not UTF-8 Markdown');
        if (!(await unchanged(client, work, fileId, content.file.version))) throw changed();
        const created = await commitDecision(projectId, () =>
          persistence.transaction(async tx => {
            const parent = await tx.getDocument(projectId as ProjectId, parentDocumentId as DocumentId);
            if (parent?.kind !== 'chapter') throw new DriveSyncError(404, 'DRIVE_SYNC_CHAPTER_NOT_FOUND', 'Chapter was not found');
            return tx.createDocument({
              projectId: parent.projectId,
              parentId: parent.id,
              kind: 'scene',
              title: titleForFileName(content.file.name),
              orderKey: '1',
              appendToEnd: true,
              markdown,
              authorId: actorId,
              idempotencyKey: `${DRIVE_SYNC_ACTOR}-import:${fileId}`,
            });
          }),
        );
        const identity = { projectId, documentId: created.document.id };
        await store.insertFile(projectId, created.document.id, fileId, content.file.name);
        await store.markSynced(identity, created.revision.id, {
          version: content.file.version,
          sha256: sha256Hex(markdown),
          validator: content.file.validator,
        });
        await store.forgetIncoming(fileId);
        await store.record(projectId, created.document.id, 'drive', 'imported', created.revision.id, actorId);
      });
    },

    async disconnect(): Promise<void> {
      flowEpoch += 1;
      flow = undefined;
      const removed = await store.changingConnection(async () => {
        const connection = await store.connection();
        if (!connection) return undefined;
        await store.pauseAllWorks();
        await store.deleteConnection();
        return connection;
      });
      // Best effort: an expired or revoked credential cannot stop the channel, which then expires by itself.
      if (removed?.channel?.resourceId)
        await provider
          .client(removed.credential, async () => {})
          .stopChannel(removed.channel)
          .catch(() => undefined);
    },

    /** A valid notification only asks for the change feed to be read. */
    async notified(channelId: string, token: string, resourceId: string): Promise<boolean> {
      const connection = await store.connection();
      const channel = connection?.status === 'active' ? connection.channel : undefined;
      if (!channel || channel.channelId !== channelId || Date.parse(channel.expiresAt) <= now()) return false;
      const actual = createHash('sha256').update(token, 'utf8').digest();
      const expected = Buffer.from(channel.tokenSha256, 'hex');
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false;
      if (channel.resourceId && channel.resourceId !== resourceId) return false;
      await store.requestRun();
      return true;
    },
  };
}

export type DriveSyncEngine = ReturnType<typeof createDriveSyncEngine>;
