import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/**
 * Wake the host's fixed backup dispatch after a request has committed. The empty file carries no identity or command:
 * the database stays the only record of what was accepted, and the periodic dispatch covers a hint that was not written.
 */
export function backupWakeHint(file: string) {
  return async () => {
    try {
      await (await open(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)).close();
    } catch (error) {
      // An existing hint is still unconsumed and wakes the same dispatch.
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
      process.stderr.write('Backup wake hint could not be written; the periodic dispatch will pick up the request.\n');
    }
  };
}
