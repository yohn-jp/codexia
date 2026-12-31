/**
 * Runtime proof that Drive rejects an update carrying a stale validator. Only `enforced` permits overwriting
 * existing files; anything that is not positively proven stays unsupported.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { GoogleDriveApi } from './drive-api.js';
import { GoogleDriveError } from './errors.js';

export type ConditionalUpdateProbe =
  | { state: 'enforced' }
  | { state: 'unsupported'; reason: 'no_validator' | 'stale_update_accepted' | 'condition_rejected' };

const md5 = (value: Uint8Array) => createHash('md5').update(value).digest('hex');

/** Runs against a disposable file that it creates and trashes. Throws when Google cannot be asked. */
export async function probeConditionalUpdate(api: GoogleDriveApi, parentId?: string): Promise<ConditionalUpdateProbe> {
  const [first, second, stale] = ['first', 'second', 'stale'].map(step => Buffer.from(`Codexia conditional update probe: ${step}\n`));
  const id = await api.generateFileId();
  const created = await api.createMarkdownFile(
    { id, name: `codexia-probe-${randomUUID()}.md`, ...(parentId ? { parentId } : {}) },
    first as Buffer,
  );
  try {
    const staleEtag = created.etag ?? (await api.getFile(id)).etag;
    if (!staleEtag) return { state: 'unsupported', reason: 'no_validator' };
    try {
      await api.updateContent(id, second as Buffer, staleEtag);
    } catch (error) {
      // A current validator that is refused would block every later write.
      if (error instanceof GoogleDriveError && (error.kind === 'precondition' || error.kind === 'invalid')) {
        return { state: 'unsupported', reason: 'condition_rejected' };
      }
      throw error;
    }
    try {
      await api.updateContent(id, stale as Buffer, staleEtag);
      return { state: 'unsupported', reason: 'stale_update_accepted' };
    } catch (error) {
      if (!(error instanceof GoogleDriveError) || error.kind !== 'precondition') throw error;
    }
    const { file } = await api.getFile(id);
    return file.md5Checksum === md5(second as Buffer) ? { state: 'enforced' } : { state: 'unsupported', reason: 'stale_update_accepted' };
  } finally {
    // The probe result does not depend on removing the disposable file.
    await api.trashFile(id).catch(() => {});
  }
}
