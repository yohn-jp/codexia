/** Drive v3 and Docs v1 implementation of the publication engine's DriveClient. */
import { type DriveClient, type DriveDocument, type DriveFile, type DriveWriteAdmission, documentMimeType } from '../drive-client.js';
import { GoogleDriveError } from './errors.js';
import type { GoogleHttp, GoogleRequest } from './http.js';

const apiBase = 'https://www.googleapis.com/drive/v3';
const documentsBase = 'https://docs.googleapis.com/v1/documents';
const fileFields = 'id,name,mimeType,parents,trashed,version,appProperties';
const folderMimeType = 'application/vnd.google-apps.folder';

interface GoogleFile {
  id?: string;
  name?: string;
  mimeType?: string;
  parents?: string[];
  trashed?: boolean;
  version?: string;
  appProperties?: Record<string, string>;
}

interface GoogleTextRun {
  content?: string;
  suggestedInsertionIds?: string[];
  suggestedDeletionIds?: string[];
  suggestedTextStyleChanges?: object;
}

interface GoogleStructuralElement {
  endIndex?: number;
  sectionBreak?: object;
  paragraph?: {
    elements?: { textRun?: GoogleTextRun }[];
    bullet?: object;
    positionedObjectIds?: string[];
    suggestedPositionedObjectIds?: object;
    suggestedParagraphStyleChanges?: object;
    suggestedBulletChanges?: object;
  };
}

interface GoogleTab {
  childTabs?: object[];
  documentTab?: {
    body?: { content?: GoogleStructuralElement[] };
    headers?: object;
    footers?: object;
    footnotes?: object;
  };
}

const isEmpty = (value: object | undefined) => !value || Object.keys(value).length === 0;

/** The text of a paragraph, or undefined when it holds anything but unsuggested text runs. */
function paragraphText({ paragraph }: GoogleStructuralElement): string | undefined {
  if (!paragraph || paragraph.bullet || !isEmpty(paragraph.positionedObjectIds)) return undefined;
  const { suggestedPositionedObjectIds, suggestedParagraphStyleChanges, suggestedBulletChanges } = paragraph;
  if (![suggestedPositionedObjectIds, suggestedParagraphStyleChanges, suggestedBulletChanges].every(isEmpty)) return undefined;
  let text = '';
  for (const { textRun } of paragraph.elements ?? []) {
    if (!textRun) return undefined;
    const { suggestedInsertionIds, suggestedDeletionIds, suggestedTextStyleChanges } = textRun;
    if (![suggestedInsertionIds, suggestedDeletionIds, suggestedTextStyleChanges].every(isEmpty)) return undefined;
    text += textRun.content ?? '';
  }
  return text;
}

function documentText(tabs: readonly GoogleTab[]): string | undefined {
  const [tab, ...others] = tabs;
  const content = tab?.documentTab;
  if (!content || others.length > 0 || !isEmpty(tab.childTabs)) return undefined;
  if (![content.headers, content.footers, content.footnotes].every(isEmpty)) return undefined;
  const elements = content.body?.content ?? [];
  // Every body starts with a section break, which holds no text.
  const paragraphs = (elements[0]?.sectionBreak ? elements.slice(1) : elements).map(paragraphText);
  return paragraphs.includes(undefined) ? undefined : paragraphs.join('');
}

function toDriveFile(file: GoogleFile & { id: string }): DriveFile {
  return {
    id: file.id,
    name: file.name ?? '',
    mimeType: file.mimeType ?? '',
    version: file.version ?? '0',
    trashed: file.trashed === true,
    parents: file.parents ?? [],
    appProperties: file.appProperties ?? {},
  };
}

function checkedId(id: string) {
  if (!/^[A-Za-z0-9_-]{1,256}$/u.test(id)) throw new GoogleDriveError('not_found', 'Google Drive file ID is invalid');
  return id;
}

const fileUrl = (fileId: string, query: Record<string, string>) => `${apiBase}/files/${checkedId(fileId)}?${new URLSearchParams(query)}`;

const quoted = (value: string) => `'${value.replace(/['\\]/gu, '\\$&')}'`;

async function readFileResponse(response: Response): Promise<DriveFile> {
  const file = (await response.json().catch(() => undefined)) as GoogleFile | undefined;
  // A successful write with an unreadable response has still been applied.
  if (typeof file?.id !== 'string') throw new GoogleDriveError('ambiguous', 'Google Drive file response is invalid');
  return toDriveFile({ ...file, id: file.id });
}

export class GoogleDriveClient implements DriveClient {
  constructor(
    private readonly http: GoogleHttp,
    private readonly accessToken: GoogleRequest['accessToken'],
  ) {}

  private read(url: string) {
    return this.http.send({ url, init: {}, accessToken: this.accessToken, effect: 'read' });
  }

  private writeJson(url: string, body: unknown, admitWrite: DriveWriteAdmission, method = 'POST') {
    const init = { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
    return this.http.send({ url, init, accessToken: this.accessToken, effect: 'write', admitWrite });
  }

  private async readJson<T>(url: string): Promise<T> {
    const body = (await (await this.read(url)).json().catch(() => undefined)) as T | undefined;
    if (!body) throw new GoogleDriveError('unavailable', 'Google response is invalid');
    return body;
  }

  private async create(metadata: object, admitWrite: DriveWriteAdmission): Promise<DriveFile> {
    return readFileResponse(await this.writeJson(`${apiBase}/files?fields=${fileFields}`, metadata, admitWrite));
  }

  createFolder(name: string, appProperties: Record<string, string>, admitWrite: DriveWriteAdmission): Promise<DriveFile> {
    return this.create({ name, mimeType: folderMimeType, appProperties }, admitWrite);
  }

  createDocument(
    input: { name: string; parentId: string; appProperties: Record<string, string> },
    admitWrite: DriveWriteAdmission,
  ): Promise<DriveFile> {
    const { name, parentId, appProperties } = input;
    return this.create({ name, mimeType: documentMimeType, parents: [parentId], appProperties }, admitWrite);
  }

  listFolder(folderId: string): Promise<DriveFile[]> {
    return this.list(`${quoted(folderId)} in parents`);
  }

  findFiles(appProperties: Readonly<Record<string, string>>): Promise<DriveFile[]> {
    return this.list(
      Object.entries(appProperties)
        .map(([key, value]) => `appProperties has { key=${quoted(key)} and value=${quoted(value)} }`)
        .join(' and '),
    );
  }

  private async list(filter: string): Promise<DriveFile[]> {
    const files: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({
        q: `${filter} and trashed = false`,
        pageSize: '100',
        fields: `nextPageToken,files(${fileFields})`,
        ...(pageToken ? { pageToken } : {}),
      });
      const body = await this.readJson<{ files?: (GoogleFile & { id: string })[]; nextPageToken?: string }>(`${apiBase}/files?${query}`);
      files.push(...(body.files ?? []).map(toDriveFile));
      pageToken = body.nextPageToken;
    } while (pageToken);
    return files;
  }

  async getFile(fileId: string): Promise<DriveFile | undefined> {
    try {
      return await readFileResponse(await this.read(fileUrl(fileId, { fields: fileFields })));
    } catch (error) {
      if (error instanceof GoogleDriveError && error.kind === 'not_found') return undefined;
      throw error;
    }
  }

  async renameFile(fileId: string, name: string, admitWrite: DriveWriteAdmission): Promise<void> {
    await this.writeJson(fileUrl(fileId, { fields: 'id' }), { name }, admitWrite, 'PATCH');
  }

  async getDocument(documentId: string): Promise<DriveDocument> {
    const { revisionId, tabs = [] } = await this.readJson<{ revisionId?: string; tabs?: GoogleTab[] }>(
      `${documentsBase}/${checkedId(documentId)}?includeTabsContent=true`,
    );
    // Docs returns a revision ID only to those who may edit the document.
    if (!revisionId) throw new GoogleDriveError('forbidden', 'Google Docs document cannot be edited');
    const endIndex = tabs[0]?.documentTab?.body?.content?.at(-1)?.endIndex ?? 1;
    return { revisionId, text: documentText(tabs), endIndex };
  }

  async replaceDocumentText(
    documentId: string,
    input: { text: string; endIndex: number; requiredRevisionId: string },
    admitWrite: DriveWriteAdmission,
  ): Promise<void> {
    const { text, endIndex, requiredRevisionId } = input;
    // Index 1 is the start of the body. Its final paragraph break, at endIndex - 1, cannot be deleted.
    const requests = [
      ...(endIndex > 2 ? [{ deleteContentRange: { range: { startIndex: 1, endIndex: endIndex - 1 } } }] : []),
      ...(text ? [{ insertText: { location: { index: 1 }, text } }] : []),
    ];
    if (requests.length === 0) return;
    const url = `${documentsBase}/${checkedId(documentId)}:batchUpdate`;
    await this.writeJson(url, { requests, writeControl: { requiredRevisionId } }, admitWrite);
  }
}
