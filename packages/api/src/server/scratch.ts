import { randomBytes } from 'node:crypto';
import { codePointLength } from '@codexia/contracts';
import type { CoreStore } from '@codexia/core';
import { httpFailure, isRecord } from './http-support.js';

const MAX_SCRATCH_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_SCRATCH_CHANGE_BYTES = 8 * 1024 * 1024;

function hasBase64AlphabetAndPadding(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  const firstPadding = value.indexOf('=');
  const dataLength = firstPadding < 0 ? value.length : firstPadding;
  const paddingLength = value.length - dataLength;
  if (paddingLength > 2 || (paddingLength === 1 && dataLength % 4 !== 3) || (paddingLength === 2 && dataLength % 4 !== 2)) return false;
  for (let index = 0; index < dataLength; index++) {
    const code = value.charCodeAt(index);
    if (
      !(
        (code >= 0x41 && code <= 0x5a) ||
        (code >= 0x61 && code <= 0x7a) ||
        (code >= 0x30 && code <= 0x39) ||
        code === 0x2b ||
        code === 0x2f
      )
    )
      return false;
  }
  for (let index = dataLength; index < value.length; index++) {
    if (value.charCodeAt(index) !== 0x3d) return false;
  }
  return true;
}

// Scratch capture: validates the author's input, then saves the note and attachments as one approved and applied ChangeSet.
export async function createScratch(
  store: CoreStore,
  projectId: string,
  value: unknown,
  authorScope: string,
): Promise<unknown> {
  if (
    !isRecord(value) ||
    typeof value.text !== 'string' ||
    codePointLength(value.text) > 100_000 ||
    (value.source !== undefined && !['voice', 'camera', 'text'].includes(String(value.source))) ||
    (value.sceneId !== undefined && (typeof value.sceneId !== 'string' || !value.sceneId || value.sceneId.length > 256)) ||
    (value.attachments !== undefined && (!Array.isArray(value.attachments) || value.attachments.length > 8))
  ) {
    throw httpFailure(400, 'INVALID_SCRATCH', 'Scratch text, source, scene, or attachment fields are invalid');
  }
  const text = value.text;
  const source = typeof value.source === 'string' ? value.source : undefined;
  const sceneId = typeof value.sceneId === 'string' ? value.sceneId : undefined;
  const inputs = (value.attachments ?? []) as unknown[];
  const createdAt = new Date().toISOString();
  const id = `scratch-${createdAt.slice(0, 10).replaceAll('-', '')}-${randomBytes(6).toString('hex')}`;
  const attachments: Array<{ filename: string; path: string; mimeType: string; content: Buffer }> = [];
  let totalBytes = 0;
  for (const item of inputs) {
    if (
      !isRecord(item) ||
      typeof item.filename !== 'string' ||
      !item.filename.trim() ||
      codePointLength(item.filename) > 256 ||
      typeof item.mimeType !== 'string' ||
      !/^[A-Za-z0-9!#$&^_.+-]{1,128}\/[A-Za-z0-9!#$&^_.+-]{1,128}$/u.test(item.mimeType) ||
      typeof item.dataBase64 !== 'string' ||
      !item.dataBase64 ||
      !hasBase64AlphabetAndPadding(item.dataBase64)
    ) {
      throw httpFailure(400, 'INVALID_SCRATCH_ATTACHMENT', 'Scratch attachment fields are invalid');
    }
    const content = Buffer.from(item.dataBase64, 'base64');
    if (content.length === 0) throw httpFailure(400, 'EMPTY_SCRATCH_ATTACHMENT', 'Scratch attachments cannot be empty');
    if (content.toString('base64') !== item.dataBase64)
      throw httpFailure(400, 'INVALID_SCRATCH_ATTACHMENT', 'Scratch attachment base64 is not canonical');
    totalBytes += content.length;
    if (content.length > MAX_SCRATCH_ATTACHMENT_BYTES || totalBytes > MAX_SCRATCH_ATTACHMENT_BYTES) {
      throw httpFailure(413, 'SCRATCH_ATTACHMENT_TOO_LARGE', 'Scratch attachments exceed the 8 MiB total limit');
    }
    const baseName = item.filename.split(/[\\/]/u).at(-1) ?? '';
    const storageName = baseName.replace(/[^\w.\-()\u3040-\u30ff\u4e00-\u9fff]+/gu, '_').slice(0, 120) || 'attachment.bin';
    const filename = baseName.trim() ? baseName : storageName;
    const ordinal = String(attachments.length + 1).padStart(2, '0');
    attachments.push({ filename, path: `meta/scratch/files/${id}-${ordinal}-${storageName}`, mimeType: item.mimeType, content });
  }
  if (!text.trim() && attachments.length === 0)
    throw httpFailure(400, 'INVALID_SCRATCH', 'Scratch text or at least one attachment is required');
  const filePath = `meta/scratch/${id}.md`;
  const markdownLines = [
    '---',
    `id: ${JSON.stringify(id)}`,
    `createdAt: ${JSON.stringify(createdAt)}`,
    ...(source ? [`source: ${JSON.stringify(source)}`] : []),
    ...(sceneId ? [`sceneId: ${JSON.stringify(sceneId)}`] : []),
  ];
  if (attachments.length) {
    markdownLines.push('attachments:');
    for (const attachment of attachments)
      markdownLines.push(
        `  - filename: ${JSON.stringify(attachment.filename)}`,
        `    path: ${JSON.stringify(attachment.path)}`,
        `    mimeType: ${JSON.stringify(attachment.mimeType)}`,
      );
  }
  markdownLines.push('---', '', ...(text.trimEnd() ? [text.trimEnd(), ''] : []));
  for (const attachment of attachments) {
    const label = attachment.filename.replace(/\p{Cc}/gu, ' ').replace(/[\\[\]*_`~<>|&]/gu, '\\$&');
    const destination = attachment.path.replaceAll('(', '%28').replaceAll(')', '%29');
    markdownLines.push(`${attachment.mimeType.startsWith('image/') ? '!' : ''}[${label}](${destination})`, '');
  }
  const markdown = markdownLines.join('\n');
  const files: Array<{ path: string; content: string; encoding: 'utf8' | 'base64' }> = [
    { path: filePath, content: markdown, encoding: 'utf8' },
    ...attachments.map(({ path, content }) => ({ path, content: content.toString('base64'), encoding: 'base64' as const })),
  ];
  if (Buffer.byteLength(JSON.stringify(files), 'utf8') > MAX_SCRATCH_CHANGE_BYTES)
    throw httpFailure(413, 'SCRATCH_ATTACHMENT_TOO_LARGE', 'Scratch submission exceeds the 8 MiB stored change limit');
  const { changeSet } = await store.saveScratch(projectId, files, authorScope, `scratch:${id}`);
  return {
    id,
    path: filePath,
    createdAt,
    ...(source ? { source } : {}),
    sceneId: sceneId ?? null,
    attachments: attachments.map(({ filename, path, mimeType }) => ({ filename, path, mimeType })),
    changeSet: { id: changeSet.id, projectId: changeSet.projectId },
  };
}
