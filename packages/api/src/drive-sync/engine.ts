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
import { type DriveClient, DriveError, type DriveFile, type DriveProvider } from './drive-client.js';
import type { CandidateRow, ConnectionRow, DriveSyncStore, FileRow, RemoteState, WorkRow } from './store.js';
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
  /** HTTPS origin Google can reach; without it changes are read by polling only. */
  publicOrigin?: string;
  now?: () => number;
}

/** Errors that concern the whole account rather than one file. */
const isConnectionError = (error: unknown): boolean =>
  error instanceof DriveError && ['unauthorized', 'rate_limited', 'unavailable'].includes(error.kind);

export function createDriveSyncEngine(options: DriveSyncEngineOptions) {
  const { store, persistence, provider } = options;
  const now = options.now ?? Date.now;
  let channelRetryAt = 0;

  const clientFor = (connection: ConnectionRow): DriveClient =>
    provider.client(connection.credential, async next => void (await store.saveCredential(next)));

  async function activeConnection() {
    const connection = await store.connection();
    if (connection?.status !== 'active') throw new DriveSyncError(409, 'DRIVE_SYNC_NOT_CONNECTED', 'Google Drive is not connected');
    return { connection, client: clientFor(connection) };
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

  /** Commit reviewed text through the Core writer and record which side still has to follow. */
  async function commitCandidate(row: FileRow, candidate: CandidateRow, markdown: string, expected: DocumentRevision, actorId: string) {
    const remote: RemoteState = {
      version: candidate.remoteVersion,
      sha256: candidate.sha256,
      validator: row.remoteValidator ?? undefined,
    };
    if (markdown === expected.markdown.replace(/\r\n/gu, '\n')) {
      // The Owner kept the Codexia text: the head still differs from the base, so it is uploaded next.
      await store.resolveCandidate(candidate.id, 'applied', expected.id, actorId);
      await store.markObserved(row, remote);
    } else {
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
      await store.resolveCandidate(candidate.id, 'applied', saved.revision.id, actorId);
      // A merged result differs from the Drive file, so the previous head stays as base and the merge is uploaded.
      await store.markSynced(row, markdown === candidate.markdown ? saved.revision.id : expected.id, remote);
      await store.record(row.projectId, row.documentId, 'drive', 'applied', saved.revision.id, actorId);
    }
    await withdrawProposal(candidate, actorId);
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

  /** Compare one Drive file with the last shared state. External text is stored before anything else changes. */
  async function observe(client: DriveClient, work: WorkRow, row: FileRow, file: DriveFile | undefined) {
    if (row.deleted || row.detached || !row.headRevisionId) return;
    if (!file || file.trashed) {
      if (row.attention !== 'remote_deleted') {
        await store.markAttention(row, 'remote_deleted', null, null);
        await store.record(row.projectId, row.documentId, 'drive', 'remote_deleted', null, DRIVE_SYNC_ACTOR);
      }
      return;
    }
    if (!file.parents.includes(work.folderId)) {
      if (row.attention !== 'remote_moved') await store.markAttention(row, 'remote_moved', null, null);
      return;
    }
    // A rename is a structural change: it is kept for confirmation while the content keeps syncing.
    const renamed = file.name === row.name ? null : file.name;
    if (renamed !== row.remoteName) await store.saveRemoteName(row, renamed);
    // A recorded upload without a confirmed result is reconciled by reading the file, even at an unchanged version.
    if (file.version === row.remoteVersion && !row.attention && !row.upload) return;
    const content = await client.readFile(file.id);
    const text = MARKDOWN_TYPES.has(content.file.mimeType) ? decodeMarkdown(content.bytes) : undefined;
    if (text === undefined) {
      await store.markAttention(row, 'unsupported', 'The file is not UTF-8 Markdown', null);
      return;
    }
    const remote: RemoteState = { version: content.file.version, sha256: sha256Hex(text), validator: content.file.validator };
    const head = await readRevision(row, row.headRevisionId);
    if (!head) return;
    if (row.upload && row.upload.sha256 === remote.sha256) {
      await store.markSynced(row, row.upload.revisionId, remote);
      await store.record(row.projectId, row.documentId, 'codexia', 'uploaded', row.upload.revisionId, DRIVE_SYNC_ACTOR);
      return;
    }
    // The file does not hold the recorded upload, so it was not applied; it is planned again from the current head.
    if (row.upload) await store.saveUpload(row, null);
    if (remote.sha256 === head.sha256) {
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
      detectedAt: new Date(now()),
    };
    await supersede(row);
    await store.insertCandidate(candidate);
    await store.markObserved(row, remote);
    await store.record(row.projectId, row.documentId, 'drive', candidate.kind, null, DRIVE_SYNC_ACTOR);
    if (candidate.kind !== 'change') return;
    // Read the policy again: it may have been switched off while the file was downloading.
    const current = await store.work(row.projectId);
    if (current?.autoApply && !current.paused)
      await commitCandidate({ ...row, remoteValidator: remote.validator ?? null }, candidate, text, head, DRIVE_SYNC_ACTOR);
    else await propose(row, candidate, head);
  }

  /** Follow decisions taken on the ChangeSet review screen. */
  async function reconcileProposals(work: WorkRow) {
    for (const candidate of await store.pendingCandidates(work.projectId)) {
      if (!candidate.changeSetId) continue;
      const proposal = await persistence.read(reader =>
        reader.getChangeSet(candidate.projectId as ProjectId, candidate.changeSetId as ChangeSetId),
      );
      if (proposal?.status === 'rejected' && candidate.kind === 'change') await reject(candidate, proposal.rejectedBy ?? DRIVE_SYNC_ACTOR);
      if (proposal?.status !== 'applied') continue;
      const row = await store.file(candidate.projectId, candidate.documentId);
      if (!row?.headRevisionId) continue;
      const head = await readRevision(row, row.headRevisionId);
      const actorId = proposal.approvedBy ?? DRIVE_SYNC_ACTOR;
      await store.resolveCandidate(candidate.id, 'applied', row.headRevisionId, actorId);
      if (head?.sha256 === candidate.sha256)
        await store.markSynced(row, head.id, {
          version: candidate.remoteVersion,
          sha256: candidate.sha256,
          validator: row.remoteValidator ?? undefined,
        });
      await store.record(row.projectId, row.documentId, 'drive', 'applied', row.headRevisionId, actorId);
    }
  }

  async function fileFailed(row: FileRow, error: unknown) {
    if (isConnectionError(error)) throw error;
    const kind = error instanceof DriveError ? error.kind : undefined;
    const retryAt = new Date(now() + Math.min(30_000 * 2 ** row.attempts, 60 * 60_000));
    if (kind === 'forbidden') await store.markAttention(row, 'permission_lost', 'Drive refused access to the file', null);
    else if (kind === 'not_found') await store.markAttention(row, 'remote_deleted', null, null);
    else {
      console.error('Codexia Drive sync could not process a file.', error instanceof Error ? error.name : 'unknown error');
      await store.markAttention(row, 'failed', kind ?? 'internal', retryAt);
    }
  }

  async function upload(connection: ConnectionRow, client: DriveClient, work: WorkRow, row: FileRow) {
    if (row.deleted || row.detached || !row.headRevisionId || row.candidateId || row.headRevisionId === row.heldRevisionId) return;
    if (row.attention) {
      if (row.attention !== 'failed' || !row.retryAt || row.retryAt.getTime() > now()) return;
      // A failed comparison is repeated first: the change feed does not report it again.
      if (row.baseRevisionId) return observe(client, work, row, await client.getFile(row.fileId));
    }
    if (row.headRevisionId === row.baseRevisionId) return;
    // Saves arriving within the debounce are sent once; continuous writing is still sent periodically.
    const settled = now() - (row.headCreatedAt?.getTime() ?? 0) >= DEBOUNCE_MS;
    if (!settled && now() - (row.syncedAt?.getTime() ?? 0) < MAX_DEBOUNCE_MS) return;
    const head = await readRevision(row, row.headRevisionId);
    if (!head) return;
    const pending = { revisionId: head.id, sha256: head.sha256, startedAt: new Date(now()).toISOString() };
    if (!row.baseRevisionId) {
      const existing = await client.getFile(row.fileId);
      if (existing) return observe(client, work, row, existing);
      await store.saveUpload(row, pending);
      const created = await client.createMarkdownFile({
        id: row.fileId,
        name: row.name,
        parentId: work.folderId,
        markdown: head.markdown,
        appProperties: { codexiaProjectId: row.projectId, codexiaDocumentId: row.documentId },
      });
      await store.markSynced(row, head.id, { version: created.version, sha256: head.sha256, validator: created.validator });
      await store.record(row.projectId, row.documentId, 'codexia', 'uploaded', head.id, DRIVE_SYNC_ACTOR);
      return;
    }
    const file = await client.getFile(row.fileId);
    if (!file || file.trashed || !file.parents.includes(work.folderId) || file.version !== row.remoteVersion || row.upload)
      return observe(client, work, row, file);
    if (head.sha256 === row.remoteSha256) {
      await store.markSynced(row, head.id, { version: file.version, sha256: head.sha256, validator: file.validator });
      return;
    }
    // Without an observed server-side rejection of stale writes, an existing file is never overwritten (§2.2).
    if (connection.conditionalUpdate !== 'enforced') return;
    await store.saveUpload(row, pending);
    const result = await client.updateMarkdownFile(row.fileId, head.markdown, file.validator);
    if (!result.updated) {
      await store.saveUpload(row, null);
      await store.requestRun();
      return;
    }
    await store.markSynced(row, head.id, { version: result.file.version, sha256: head.sha256, validator: result.file.validator });
    await store.record(row.projectId, row.documentId, 'codexia', 'uploaded', head.id, DRIVE_SYNC_ACTOR);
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

  async function compareAll(client: DriveClient) {
    for (const work of await store.works()) if (!work.paused) await compareWork(client, work);
  }

  /** Replacing the credential forgets what was proven about it; linked works need the proof again to send updates. */
  async function restoreCapability(connection: ConnectionRow, client: DriveClient, works: readonly WorkRow[]) {
    const [work] = works;
    if (!work || connection.conditionalUpdate !== 'unknown') return;
    const capability = await provider.probeConditionalUpdate(client, work.folderId);
    await store.saveCapability(capability);
    connection.conditionalUpdate = capability;
  }

  async function noticeUnknownFile(fileId: string, file: DriveFile | undefined) {
    const work =
      file && !file.trashed && MARKDOWN_TYPES.has(file.mimeType)
        ? (await store.works()).find(candidate => file.parents.includes(candidate.folderId))
        : undefined;
    if (file && work) await store.saveIncoming(work.projectId, fileId, file.name);
    else await store.forgetIncoming(fileId);
  }

  /** Run an Owner decision while no sync pass is changing the same rows. */
  async function decide<T>(decision: () => Promise<T>): Promise<void> {
    const done = await store.exclusively(async () => {
      await decision();
      return true;
    });
    if (!done) throw new DriveSyncError(409, 'DRIVE_SYNC_BUSY', 'A sync is running; try again shortly');
    await store.requestRun();
  }

  async function readChanges(connection: ConnectionRow, client: DriveClient) {
    const interval = connection.channel?.resourceId ? POLL_WITH_CHANNEL_MS : POLL_WITHOUT_CHANNEL_MS;
    const polledAt = connection.polledAt?.getTime() ?? 0;
    if ((connection.requestedAt?.getTime() ?? 0) <= polledAt && now() - polledAt < interval) return;
    const startedAt = new Date(now());
    let cursor = connection.changesCursor;
    if (!cursor) {
      // A replaced credential drops the cursor: changes made meanwhile are found by comparing every file.
      await store.saveCursor(await client.getStartPageToken());
      await compareAll(client);
      return;
    }
    for (;;) {
      let page: Awaited<ReturnType<DriveClient['listChanges']>>;
      try {
        page = await client.listChanges(cursor);
      } catch (error) {
        if (!(error instanceof DriveError && error.kind === 'not_found')) throw error;
        // An expired cursor loses changes: start over and compare every file instead.
        await store.saveCursor(await client.getStartPageToken());
        await compareAll(client);
        break;
      }
      for (const change of page.changes) {
        const row = await store.fileByRemoteId(change.fileId);
        if (!row) {
          await noticeUnknownFile(change.fileId, change.removed ? undefined : change.file);
          continue;
        }
        const work = await store.work(row.projectId);
        // A paused work is compared file by file when it resumes, so its changes may pass the cursor.
        if (!work || work.paused) continue;
        try {
          await observe(client, work, row, change.removed ? undefined : change.file);
        } catch (error) {
          await fileFailed(row, error);
        }
      }
      const next = page.nextPageToken ?? page.newStartPageToken;
      if (next) await store.saveCursor(next);
      if (!page.nextPageToken) break;
      cursor = page.nextPageToken;
    }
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

  return {
    /** One pass: read external changes, then send pending Revisions. Only one process runs it at a time. */
    async run(): Promise<void> {
      await store.exclusively(async () => {
        const connection = await store.connection();
        if (connection?.status !== 'active' || (connection.retryAt?.getTime() ?? 0) > now()) return;
        const works = (await store.works()).filter(work => !work.paused);
        if (works.length === 0) return;
        try {
          const client = clientFor(connection);
          await restoreCapability(connection, client, works);
          for (const work of works) await reconcileProposals(work);
          await readChanges(connection, client);
          await maintainChannel((await store.connection()) ?? connection, client);
          for (const work of works) await sendWork(connection, client, work);
        } catch (error) {
          console.error('Codexia Drive sync stopped this pass.', error instanceof Error ? error.name : 'unknown error');
          await connectionFailed(error);
        }
      });
    },

    async link(projectId: string, autoApply: boolean): Promise<void> {
      const { connection, client } = await activeConnection();
      if (await store.work(projectId)) throw new DriveSyncError(409, 'DRIVE_SYNC_ALREADY_LINKED', 'The work is already linked');
      const project = await persistence.read(reader => reader.getProject(projectId as ProjectId));
      if (!project) throw new DriveSyncError(404, 'WORK_NOT_FOUND', 'Work was not found');
      // The cursor is taken before any upload so that edits made during the first upload are not missed.
      if (!connection.changesCursor) await store.saveCursor(await client.getStartPageToken());
      const folder = await client.createFolder(`Codexia - ${project.title}`.slice(0, 100), { codexiaProjectId: projectId });
      if (connection.conditionalUpdate === 'unknown') await store.saveCapability(await provider.probeConditionalUpdate(client, folder.id));
      await store.insertWork(projectId, folder.id, folder.name, autoApply);
      await store.requestRun();
    },

    /** Compare every file of a work with Drive, for changes that passed while it was paused. */
    async rescan(projectId: string): Promise<void> {
      await store.exclusively(async () => {
        const work = await store.work(projectId);
        if (!work || work.paused) return;
        const { client } = await activeConnection();
        await compareWork(client, work);
      });
    },

    async applyCandidate(projectId: string, candidateId: string, expectedRevisionId: string, markdown: string, actorId: string) {
      const candidate = await store.candidate(projectId, candidateId);
      if (!candidate) throw new DriveSyncError(404, 'DRIVE_SYNC_CANDIDATE_NOT_FOUND', 'External change was not found');
      const row = await store.file(projectId, candidate.documentId);
      const work = await store.work(projectId);
      const stale = () => new DriveSyncError(409, 'DRIVE_SYNC_STALE', 'The document or the external file changed; review it again');
      if (!row || !work || candidate.status !== 'pending' || row.headRevisionId !== expectedRevisionId) throw stale();
      const { client } = await activeConnection();
      const file = await client.getFile(row.fileId);
      if (file && !file.trashed && file.version !== candidate.remoteVersion) {
        await observe(client, work, row, file);
        const latest = await store.file(projectId, candidate.documentId);
        if (latest?.candidateId !== candidateId) throw stale();
      }
      const expected = await readRevision(row, expectedRevisionId);
      if (!expected) throw stale();
      await commitCandidate(row, candidate, markdown, expected, actorId);
      await store.requestRun();
    },

    async rejectCandidate(projectId: string, candidateId: string, actorId: string) {
      const candidate = await store.candidate(projectId, candidateId);
      if (!candidate) throw new DriveSyncError(404, 'DRIVE_SYNC_CANDIDATE_NOT_FOUND', 'External change was not found');
      if (candidate.status !== 'pending') throw new DriveSyncError(409, 'DRIVE_SYNC_STALE', 'The external change is already resolved');
      await withdrawProposal(candidate, actorId);
      await reject(candidate, actorId);
    },

    /** A decision on a file that was renamed, moved or deleted in Drive, or whose sync was stopped. */
    async resolveFile(
      projectId: string,
      documentId: string,
      action: 'recreate' | 'detach' | 'delete_document' | 'rename_document' | 'keep_title',
      expectedRevisionId: string,
      actorId: string,
    ): Promise<void> {
      await decide(async () => {
        const row = await store.file(projectId, documentId);
        const stale = () => new DriveSyncError(409, 'DRIVE_SYNC_STALE', 'The document or the external file changed; review it again');
        if (!row || row.deleted || row.headRevisionId !== expectedRevisionId || row.candidateId) throw stale();
        const gone = row.attention === 'remote_deleted' || row.attention === 'remote_moved';
        if (action === 'recreate') {
          if (!gone && !row.detached) throw stale();
          const { client } = await activeConnection();
          await store.recreateFile(row, await client.generateFileId(), markdownFileName(row.title, documentId));
        } else if (action === 'detach') await store.detachFile(row);
        else if (action === 'delete_document') {
          if (row.attention !== 'remote_deleted') throw stale();
          await persistence.transaction(async tx => {
            const document = await tx.getDocument(projectId as ProjectId, documentId as DocumentId);
            if (document?.headRevisionId !== expectedRevisionId) throw stale();
            await tx.deleteDocument({ projectId: document.projectId, documentId: document.id, expectedVersion: document.version });
          });
        } else {
          if (!row.remoteName) throw stale();
          if (action === 'rename_document') {
            const title = titleForFileName(row.remoteName);
            await persistence.transaction(async tx => {
              const document = await tx.getDocument(projectId as ProjectId, documentId as DocumentId);
              if (!document) throw stale();
              await tx.updateDocument({
                projectId: document.projectId,
                documentId: document.id,
                expectedVersion: document.version,
                title,
              });
            });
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
        if (!work || !file || file.trashed || !file.parents.includes(work.folderId) || (await store.fileByRemoteId(fileId)))
          throw new DriveSyncError(409, 'DRIVE_SYNC_STALE', 'The external file changed; review it again');
        const content = await client.readFile(fileId);
        const markdown = MARKDOWN_TYPES.has(content.file.mimeType) ? decodeMarkdown(content.bytes) : undefined;
        if (markdown === undefined) throw new DriveSyncError(409, 'DRIVE_SYNC_UNSUPPORTED', 'The file is not UTF-8 Markdown');
        const created = await persistence.transaction(async tx => {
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
        });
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
      const connection = await store.connection();
      if (!connection) return;
      if (connection.channel?.resourceId) {
        // Best effort: an expired or revoked credential cannot stop the channel, which then expires by itself.
        await clientFor(connection)
          .stopChannel(connection.channel)
          .catch(() => undefined);
      }
      await store.pauseAllWorks();
      await store.deleteConnection();
    },

    /** A valid notification only asks for the change feed to be read. */
    async notified(channelId: string, token: string, resourceId: string): Promise<boolean> {
      const channel = (await store.connection())?.channel;
      if (!channel || channel.channelId !== channelId) return false;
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
