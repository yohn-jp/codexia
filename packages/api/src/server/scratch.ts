import { randomBytes } from 'node:crypto';
import type { ChangeOperation, ChangeProposal } from '@codexia/contracts';
import type { CoreStore } from '@codexia/core';
import { isPersistedProposalWithinSizeLimit } from '@codexia/core/proposal-size';
import { httpFailure, isRecord } from './http-support.js';
import type { ProjectAccess } from './project-access.js';

const MAX_SCRATCH_ATTACHMENT_BYTES = 8 * 1024 * 1024;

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

// Scratch capture: validates the author's input, then proposes, approves and applies one metadata operation through Core.
export async function createScratch(
  deps: { store: CoreStore; freshReader: ProjectAccess['freshReader'] },
  projectId: string,
  value: unknown,
  authorScope: string,
): Promise<unknown> {
  const { store, freshReader } = deps;
  if (
    !isRecord(value) ||
    typeof value.text !== 'string' ||
    value.text.length > 100_000 ||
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
      item.filename.length > 256 ||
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
  const reader = await freshReader(projectId);
  const old = await reader.read(filePath);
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
  const writes: ChangeOperation['writes'] = [{ path: filePath, revision: old?.revision ?? null, content: markdown }];
  for (const attachment of attachments) {
    const previous = await reader.read(attachment.path, 'base64');
    writes.push({
      path: attachment.path,
      revision: previous?.revision ?? null,
      content: attachment.content.toString('base64'),
      encoding: 'base64',
    });
  }
  const operation: ChangeOperation = {
    id: randomBytes(16).toString('hex'),
    generation: 0,
    projectId,
    baseProjectVersion: reader.snapshot.projectVersion,
    effect: 'metadata',
    reads: writes.map(({ path, revision }) => ({ path, revision })),
    writes,
    message: `scratch: ${id}`,
  };
  const proposalInput: ChangeProposal = {
    id: randomBytes(16).toString('hex'),
    snapshot: reader.snapshot,
    operations: [operation],
    source: 'author',
  };
  // With one operation, no deltas, and only string write contents, this exact normalized proposal cap
  // also bounds the operation's UTF-16 content accounting (base64 writes expand raw bytes by 4/3).
  if (!isPersistedProposalWithinSizeLimit(proposalInput))
    throw httpFailure(413, 'SCRATCH_ATTACHMENT_TOO_LARGE', 'Scratch submission exceeds the 8 MiB persisted proposal limit');
  const proposal = await store.propose(projectId, proposalInput);
  await store.approve(projectId, { proposalId: proposal.id, operationIds: [operation.id], authorScope });
  const receipt = await store.apply(projectId, operation);
  return {
    id,
    path: filePath,
    createdAt,
    ...(source ? { source } : {}),
    sceneId: sceneId ?? null,
    attachments: attachments.map(({ filename, path, mimeType }) => ({ filename, path, mimeType })),
    proposal,
    receipt,
  };
}
