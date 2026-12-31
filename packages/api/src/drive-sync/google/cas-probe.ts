/**
 * Runtime proof that Drive rejects an update carrying a stale validator. Only `enforced` permits overwriting
 * existing files; anything that is not positively observed stays `unenforced`.
 */
import { randomUUID } from 'node:crypto';
import type { ConditionalUpdateSupport, DriveClient } from '../drive-client.js';

const content = (step: string) => `Codexia conditional update probe: ${step}\n`;

/** Runs against a disposable file that it creates inside `folderId`. Throws when Google cannot be asked. */
export async function probeConditionalUpdate(
  client: DriveClient & { trashFile(fileId: string): Promise<void> },
  folderId: string,
): Promise<ConditionalUpdateSupport> {
  const id = await client.generateFileId();
  const created = await client.createMarkdownFile({
    id,
    name: `codexia-probe-${randomUUID()}.md`,
    parentId: folderId,
    markdown: content('first'),
    appProperties: {},
  });
  try {
    const validator = created.validator ?? (await client.getFile(id))?.validator;
    // The current validator must be accepted, or every later write would be blocked.
    if (!(await client.updateMarkdownFile(id, content('second'), validator, 'probe-current')).updated) return 'unenforced';
    if ((await client.updateMarkdownFile(id, content('stale'), validator, 'probe-stale')).updated) return 'unenforced';
    const { bytes } = await client.readFile(id);
    return Buffer.from(bytes).toString('utf8') === content('second') ? 'enforced' : 'unenforced';
  } finally {
    // The probe result does not depend on removing the disposable file.
    await client.trashFile(id).catch(() => {});
  }
}
