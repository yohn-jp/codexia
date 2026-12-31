/** The subset of Drive v3 used by drive sync: files, changes and push channels. */
import { randomBytes } from 'node:crypto';
import { GoogleDriveError } from './errors.js';
import type { GoogleHttp, GoogleRequest } from './http.js';

const apiBase = 'https://www.googleapis.com/drive/v3';
const uploadBase = 'https://www.googleapis.com/upload/drive/v3';
const fileFields = 'id,name,mimeType,parents,trashed,version,headRevisionId,md5Checksum,size,modifiedTime,appProperties';
export const markdownMimeType = 'text/markdown';
export const folderMimeType = 'application/vnd.google-apps.folder';
const defaultMaxContentBytes = 8 * 1024 * 1024;

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  trashed?: boolean;
  version?: string;
  headRevisionId?: string;
  md5Checksum?: string;
  size?: string;
  modifiedTime?: string;
  appProperties?: Record<string, string>;
}

/** A file together with the HTTP validator of the response, when Google sent one. */
export interface DriveFileState {
  file: DriveFile;
  etag?: string;
}

export interface DriveChange {
  fileId: string;
  removed: boolean;
  file?: DriveFile;
}

export interface DriveChangePage {
  changes: DriveChange[];
  nextPageToken?: string;
  newStartPageToken?: string;
}

export interface DriveChannel {
  channelId: string;
  resourceId: string;
  /** Milliseconds since the epoch. */
  expiration: number;
}

export interface NewDriveFile {
  /** From `generateIds`, so that a lost response can be reconciled instead of creating a duplicate. */
  id: string;
  name: string;
  parentId?: string;
  appProperties?: Record<string, string>;
}

function fileUrl(base: string, fileId: string, query: Record<string, string>) {
  if (!/^[A-Za-z0-9_-]{1,256}$/u.test(fileId)) throw new GoogleDriveError('invalid', 'Google Drive file ID is invalid');
  return `${base}/files/${fileId}?${new URLSearchParams(query)}`;
}

async function fileState(response: Response): Promise<DriveFileState> {
  const file = (await response.json().catch(() => undefined)) as DriveFile | undefined;
  // A successful write with an unreadable response has still been applied.
  if (typeof file?.id !== 'string') throw new GoogleDriveError('ambiguous', 'Google Drive file response is invalid');
  const etag = response.headers.get('etag');
  return etag ? { file, etag } : { file };
}

export class GoogleDriveApi {
  constructor(
    private readonly http: GoogleHttp,
    private readonly accessToken: GoogleRequest['accessToken'],
    private readonly maxContentBytes = defaultMaxContentBytes,
  ) {}

  private read(url: string, init: RequestInit = {}) {
    return this.http.send({ url, init, accessToken: this.accessToken, effect: 'read' });
  }

  private write(url: string, init: RequestInit) {
    return this.http.send({ url, init, accessToken: this.accessToken, effect: 'write' });
  }

  private writeJson(url: string, body: unknown, method = 'POST') {
    return this.write(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  async generateFileId(): Promise<string> {
    const body = (await (await this.read(`${apiBase}/files/generateIds?count=1&space=drive`)).json()) as { ids?: string[] };
    const id = body.ids?.[0];
    if (!id) throw new GoogleDriveError('invalid', 'Google Drive did not generate a file ID');
    return id;
  }

  async getFile(fileId: string): Promise<DriveFileState> {
    return fileState(await this.read(fileUrl(apiBase, fileId, { fields: fileFields })));
  }

  async downloadContent(fileId: string): Promise<Uint8Array> {
    const response = await this.read(fileUrl(apiBase, fileId, { alt: 'media' }));
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for await (const chunk of response.body ?? []) {
        length += chunk.byteLength;
        if (length > this.maxContentBytes) throw new GoogleDriveError('invalid', 'Google Drive file is too large');
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof GoogleDriveError) throw error;
      throw new GoogleDriveError('transient', 'Google Drive download was interrupted');
    }
    return Buffer.concat(chunks);
  }

  async createFolder(folder: NewDriveFile): Promise<DriveFileState> {
    return fileState(await this.writeJson(`${apiBase}/files?fields=${fileFields}`, metadata(folder, folderMimeType)));
  }

  async createMarkdownFile(file: NewDriveFile, content: Uint8Array): Promise<DriveFileState> {
    const boundary = `codexia-${randomBytes(18).toString('hex')}`;
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata(file, markdownMimeType))}\r\n` +
          `--${boundary}\r\ncontent-type: ${markdownMimeType}; charset=UTF-8\r\n\r\n`,
      ),
      content,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return fileState(
      await this.write(`${uploadBase}/files?uploadType=multipart&fields=${fileFields}`, {
        method: 'POST',
        headers: { 'content-type': `multipart/related; boundary=${boundary}` },
        body,
      }),
    );
  }

  /**
   * Replaces the content only while the file still matches `etag`. Drive does not document this condition, so
   * call it for existing files only after `probeConditionalUpdate` has proven that it is enforced.
   */
  async updateContent(fileId: string, content: Uint8Array, etag: string): Promise<DriveFileState> {
    if (!etag || etag === '*') throw new GoogleDriveError('invalid', 'Google Drive update requires a file validator');
    return fileState(
      await this.write(fileUrl(uploadBase, fileId, { uploadType: 'media', fields: fileFields }), {
        method: 'PATCH',
        headers: { 'content-type': `${markdownMimeType}; charset=UTF-8`, 'if-match': etag },
        body: Buffer.from(content),
      }),
    );
  }

  async trashFile(fileId: string): Promise<void> {
    await this.writeJson(fileUrl(apiBase, fileId, { fields: 'id' }), { trashed: true }, 'PATCH');
  }

  async getStartPageToken(): Promise<string> {
    const body = (await (await this.read(`${apiBase}/changes/startPageToken`)).json()) as { startPageToken?: string };
    if (!body.startPageToken) throw new GoogleDriveError('invalid', 'Google Drive change token is missing');
    return body.startPageToken;
  }

  async listChanges(pageToken: string): Promise<DriveChangePage> {
    const query = new URLSearchParams({
      pageToken,
      pageSize: '100',
      includeRemoved: 'true',
      restrictToMyDrive: 'false',
      fields: `nextPageToken,newStartPageToken,changes(changeType,fileId,removed,file(${fileFields}))`,
    });
    const body = (await (await this.read(`${apiBase}/changes?${query}`)).json()) as {
      changes?: (Partial<DriveChange> & { changeType?: string })[];
      nextPageToken?: string;
      newStartPageToken?: string;
    };
    if (!body.nextPageToken && !body.newStartPageToken) {
      throw new GoogleDriveError('invalid', 'Google Drive change page has no continuation token');
    }
    const changes = (body.changes ?? []).flatMap(change =>
      change.changeType === 'drive' || typeof change.fileId !== 'string'
        ? []
        : [{ fileId: change.fileId, removed: change.removed === true, ...(change.file ? { file: change.file } : {}) }],
    );
    return {
      changes,
      ...(body.nextPageToken ? { nextPageToken: body.nextPageToken } : {}),
      ...(body.newStartPageToken ? { newStartPageToken: body.newStartPageToken } : {}),
    };
  }

  /** `channelToken` is the secret that the webhook compares with `X-Goog-Channel-Token`. */
  async watchChanges(input: {
    pageToken: string;
    channelId: string;
    channelToken: string;
    address: string;
    expiration?: number;
  }): Promise<DriveChannel> {
    const response = await this.writeJson(`${apiBase}/changes/watch?${new URLSearchParams({ pageToken: input.pageToken })}`, {
      id: input.channelId,
      type: 'web_hook',
      address: input.address,
      token: input.channelToken,
      ...(input.expiration === undefined ? {} : { expiration: String(input.expiration) }),
    });
    const body = (await response.json()) as { id?: string; resourceId?: string; expiration?: string };
    const expiration = Number(body.expiration);
    if (body.id !== input.channelId || !body.resourceId || !Number.isFinite(expiration)) {
      throw new GoogleDriveError('invalid', 'Google Drive channel response is invalid');
    }
    return { channelId: body.id, resourceId: body.resourceId, expiration };
  }

  async stopChannel(channel: Pick<DriveChannel, 'channelId' | 'resourceId'>): Promise<void> {
    await this.writeJson(`${apiBase}/channels/stop`, { id: channel.channelId, resourceId: channel.resourceId });
  }
}

function metadata(file: NewDriveFile, mimeType: string) {
  return {
    id: file.id,
    name: file.name,
    mimeType,
    ...(file.parentId ? { parents: [file.parentId] } : {}),
    ...(file.appProperties ? { appProperties: file.appProperties } : {}),
  };
}
