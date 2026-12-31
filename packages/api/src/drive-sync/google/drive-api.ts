/** Drive v3 implementation of the sync engine's DriveClient: files, changes and push channels. */
import { createHash, randomBytes } from 'node:crypto';
import {
  type DriveChangePage,
  type DriveChannel,
  type DriveClient,
  type DriveContent,
  type DriveFile,
  type DriveRevision,
  type DriveUpdateResult,
  type DriveWriteAdmission,
  operationProperty,
} from '../drive-client.js';
import { GoogleDriveError } from './errors.js';
import type { GoogleHttp, GoogleRequest } from './http.js';

const apiBase = 'https://www.googleapis.com/drive/v3';
const uploadBase = 'https://www.googleapis.com/upload/drive/v3';
const fileFields = 'id,name,mimeType,parents,trashed,version,md5Checksum,headRevisionId,appProperties';
const markdownMimeType = 'text/markdown';
const folderMimeType = 'application/vnd.google-apps.folder';
const defaultMaxContentBytes = 8 * 1024 * 1024;
const readAttempts = 3;

interface GoogleFile {
  id?: string;
  name?: string;
  mimeType?: string;
  parents?: string[];
  trashed?: boolean;
  version?: string;
  md5Checksum?: string;
  headRevisionId?: string;
  appProperties?: Record<string, string>;
}

function toDriveFile(file: GoogleFile & { id: string }, validator?: string | null): DriveFile {
  return {
    id: file.id,
    name: file.name ?? '',
    mimeType: file.mimeType ?? '',
    version: file.version ?? '0',
    ...(validator ? { validator } : {}),
    trashed: file.trashed === true,
    parents: file.parents ?? [],
    ...(file.headRevisionId ? { headRevisionId: file.headRevisionId } : {}),
    appProperties: file.appProperties ?? {},
  };
}

function fileUrl(base: string, fileId: string, query: Record<string, string>) {
  if (!/^[A-Za-z0-9_-]{1,256}$/u.test(fileId)) throw new GoogleDriveError('not_found', 'Google Drive file ID is invalid');
  return `${base}/files/${fileId}?${new URLSearchParams(query)}`;
}

async function readFileResponse(response: Response) {
  const file = (await response.json().catch(() => undefined)) as GoogleFile | undefined;
  // A successful write with an unreadable response has still been applied.
  if (typeof file?.id !== 'string') throw new GoogleDriveError('ambiguous', 'Google Drive file response is invalid');
  return { md5Checksum: file.md5Checksum, file: toDriveFile({ ...file, id: file.id }, response.headers.get('etag')) };
}

/** Metadata and content in one request. */
function multipart(metadata: object, markdown: string) {
  const boundary = `codexia-${randomBytes(18).toString('hex')}`;
  return {
    headers: { 'content-type': `multipart/related; boundary=${boundary}` },
    body: [
      `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}`,
      `--${boundary}\r\ncontent-type: ${markdownMimeType}; charset=UTF-8\r\n\r\n${markdown}`,
      `--${boundary}--`,
    ].join('\r\n'),
  };
}

export class GoogleDriveClient implements DriveClient {
  constructor(
    private readonly http: GoogleHttp,
    private readonly accessToken: GoogleRequest['accessToken'],
    private readonly maxContentBytes = defaultMaxContentBytes,
  ) {}

  private read(url: string) {
    return this.http.send({ url, init: {}, accessToken: this.accessToken, effect: 'read' });
  }

  private write(url: string, init: RequestInit, admitWrite?: DriveWriteAdmission) {
    return this.http.send({ url, init, accessToken: this.accessToken, effect: 'write', ...(admitWrite ? { admitWrite } : {}) });
  }

  private writeJson(url: string, body: unknown, method = 'POST') {
    return this.write(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  private async readJson<T>(url: string): Promise<T> {
    const body = (await (await this.read(url)).json().catch(() => undefined)) as T | undefined;
    if (!body) throw new GoogleDriveError('unavailable', 'Google Drive response is invalid');
    return body;
  }

  async generateFileId(): Promise<string> {
    const { ids } = await this.readJson<{ ids?: string[] }>(`${apiBase}/files/generateIds?count=1&space=drive`);
    if (!ids?.[0]) throw new GoogleDriveError('unavailable', 'Google Drive did not generate a file ID');
    return ids[0];
  }

  private async fetchFile(fileId: string) {
    return readFileResponse(await this.read(fileUrl(apiBase, fileId, { fields: fileFields })));
  }

  async getFile(fileId: string): Promise<DriveFile | undefined> {
    try {
      return (await this.fetchFile(fileId)).file;
    } catch (error) {
      if (error instanceof GoogleDriveError && error.kind === 'not_found') return undefined;
      throw error;
    }
  }

  async listFolder(folderId: string): Promise<DriveFile[]> {
    const files: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({
        q: `'${folderId.replace(/['\\]/gu, '\\$&')}' in parents and trashed = false`,
        pageSize: '100',
        fields: `nextPageToken,files(${fileFields})`,
        ...(pageToken ? { pageToken } : {}),
      });
      const body = await this.readJson<{ files?: (GoogleFile & { id: string })[]; nextPageToken?: string }>(`${apiBase}/files?${query}`);
      files.push(...(body.files ?? []).map(file => toDriveFile(file)));
      pageToken = body.nextPageToken;
    } while (pageToken);
    return files;
  }

  private async download(url: string): Promise<Uint8Array> {
    const response = await this.read(url);
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for await (const chunk of response.body ?? []) {
        length += chunk.byteLength;
        if (length > this.maxContentBytes) throw new GoogleDriveError('unavailable', 'Google Drive file is too large');
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof GoogleDriveError) throw error;
      throw new GoogleDriveError('unavailable', 'Google Drive download was interrupted');
    }
    return Buffer.concat(chunks);
  }

  /** The returned metadata, including the validator, describes exactly the returned bytes. */
  async readFile(fileId: string): Promise<DriveContent> {
    for (let attempt = 0; attempt < readAttempts; attempt += 1) {
      const bytes = await this.download(fileUrl(apiBase, fileId, { alt: 'media' }));
      const { file, md5Checksum } = await this.fetchFile(fileId);
      if (md5Checksum === createHash('md5').update(bytes).digest('hex')) return { file, bytes };
    }
    throw new GoogleDriveError('unavailable', 'Google Drive file kept changing while it was read');
  }

  async createFolder(name: string, appProperties: Record<string, string>): Promise<DriveFile> {
    const id = await this.generateFileId();
    const response = await this.writeJson(`${apiBase}/files?fields=${fileFields}`, {
      id,
      name,
      mimeType: folderMimeType,
      appProperties,
    });
    return (await readFileResponse(response)).file;
  }

  async createMarkdownFile(
    input: {
      id: string;
      name: string;
      parentId: string;
      markdown: string;
      appProperties: Record<string, string>;
    },
    admitWrite?: DriveWriteAdmission,
  ): Promise<DriveFile> {
    const { headers, body } = multipart(
      {
        id: input.id,
        name: input.name,
        mimeType: markdownMimeType,
        parents: [input.parentId],
        appProperties: input.appProperties,
      },
      input.markdown,
    );
    try {
      const response = await this.write(
        `${uploadBase}/files?uploadType=multipart&fields=${fileFields}`,
        { method: 'POST', headers, body },
        admitWrite,
      );
      return (await readFileResponse(response)).file;
    } catch (error) {
      // The ID already exists: an earlier attempt with this generated ID was applied.
      if (error instanceof GoogleDriveError && error.status === 409) return (await this.fetchFile(input.id)).file;
      throw error;
    }
  }

  /**
   * Drive does not document `If-Match`: it is sent when a validator exists but is not relied on. The engine reads
   * the file before and after, and overwrites only once that protocol is accepted.
   */
  async updateMarkdownFile(
    fileId: string,
    markdown: string,
    validator: string | undefined,
    operationId: string,
    admitWrite?: DriveWriteAdmission,
  ): Promise<DriveUpdateResult> {
    const refused = { updated: false, reason: 'precondition_failed' } as const;
    const { headers, body } = multipart({ appProperties: { [operationProperty]: operationId } }, markdown);
    try {
      const response = await this.write(
        fileUrl(uploadBase, fileId, { uploadType: 'multipart', fields: fileFields }),
        { method: 'PATCH', headers: { ...headers, ...(validator && validator !== '*' ? { 'if-match': validator } : {}) }, body },
        admitWrite,
      );
      return { updated: true, file: (await readFileResponse(response)).file };
    } catch (error) {
      if (error instanceof GoogleDriveError && error.status === 412) return refused;
      throw error;
    }
  }

  async renameFile(fileId: string, name: string, admitWrite?: DriveWriteAdmission): Promise<DriveFile> {
    const response = await this.write(
      fileUrl(apiBase, fileId, { fields: fileFields }),
      { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) },
      admitWrite,
    );
    return (await readFileResponse(response)).file;
  }

  private revisionUrl(fileId: string, revisionId: string, query: Record<string, string>) {
    if (!/^[A-Za-z0-9_-]{1,256}$/u.test(revisionId)) throw new GoogleDriveError('not_found', 'Google Drive revision ID is invalid');
    return fileUrl(apiBase, fileId, query).replace('?', `/revisions/${revisionId}?`);
  }

  async listRevisions(fileId: string): Promise<DriveRevision[]> {
    const revisions: DriveRevision[] = [];
    let pageToken: string | undefined;
    do {
      const url = fileUrl(apiBase, fileId, {
        pageSize: '200',
        fields: 'nextPageToken,revisions(id,md5Checksum)',
        ...(pageToken ? { pageToken } : {}),
      }).replace('?', '/revisions?');
      const body = await this.readJson<{ revisions?: DriveRevision[]; nextPageToken?: string }>(url);
      revisions.push(...(body.revisions ?? []));
      pageToken = body.nextPageToken;
    } while (pageToken);
    return revisions;
  }

  async readRevision(fileId: string, revisionId: string): Promise<Uint8Array> {
    return this.download(this.revisionUrl(fileId, revisionId, { alt: 'media' }));
  }

  async keepRevision(fileId: string, revisionId: string): Promise<void> {
    await this.writeJson(this.revisionUrl(fileId, revisionId, { fields: 'id' }), { keepForever: true }, 'PATCH');
  }

  async trashFile(fileId: string): Promise<void> {
    await this.writeJson(fileUrl(apiBase, fileId, { fields: 'id' }), { trashed: true }, 'PATCH');
  }

  async getStartPageToken(): Promise<string> {
    const { startPageToken } = await this.readJson<{ startPageToken?: string }>(`${apiBase}/changes/startPageToken`);
    if (!startPageToken) throw new GoogleDriveError('unavailable', 'Google Drive change token is missing');
    return startPageToken;
  }

  async listChanges(pageToken: string): Promise<DriveChangePage> {
    const query = new URLSearchParams({
      pageToken,
      pageSize: '100',
      includeRemoved: 'true',
      restrictToMyDrive: 'false',
      fields: `nextPageToken,newStartPageToken,changes(changeType,fileId,removed,file(${fileFields}))`,
    });
    const body = await this.readJson<{
      changes?: { changeType?: string; fileId?: string; removed?: boolean; file?: GoogleFile }[];
      nextPageToken?: string;
      newStartPageToken?: string;
    }>(`${apiBase}/changes?${query}`);
    if (!body.nextPageToken && !body.newStartPageToken) {
      throw new GoogleDriveError('unavailable', 'Google Drive change page has no continuation token');
    }
    const changes = (body.changes ?? []).flatMap(({ changeType, fileId, removed, file }) =>
      changeType === 'drive' || !fileId
        ? []
        : [{ fileId, removed: removed === true, ...(file ? { file: toDriveFile({ ...file, id: fileId }) } : {}) }],
    );
    return {
      changes,
      ...(body.nextPageToken ? { nextPageToken: body.nextPageToken } : {}),
      ...(body.newStartPageToken ? { newStartPageToken: body.newStartPageToken } : {}),
    };
  }

  /** `token` is the secret that the webhook compares with `X-Goog-Channel-Token`. */
  async watchChanges(input: { pageToken: string; channelId: string; token: string; address: string }): Promise<DriveChannel> {
    const response = await this.writeJson(`${apiBase}/changes/watch?${new URLSearchParams({ pageToken: input.pageToken })}`, {
      id: input.channelId,
      type: 'web_hook',
      address: input.address,
      token: input.token,
    });
    const body = (await response.json().catch(() => undefined)) as { id?: string; resourceId?: string; expiration?: string } | undefined;
    const expiration = Number(body?.expiration);
    if (body?.id !== input.channelId || !body.resourceId || !Number.isFinite(expiration)) {
      throw new GoogleDriveError('ambiguous', 'Google Drive channel response is invalid');
    }
    return { channelId: body.id, resourceId: body.resourceId, expiresAt: new Date(expiration).toISOString() };
  }

  async stopChannel(channel: Pick<DriveChannel, 'channelId' | 'resourceId'>): Promise<void> {
    await this.writeJson(`${apiBase}/channels/stop`, { id: channel.channelId, resourceId: channel.resourceId });
  }
}
