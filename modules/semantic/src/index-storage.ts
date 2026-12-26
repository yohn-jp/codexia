import { constants } from 'node:fs';
import { lstat, open, rm } from 'node:fs/promises';
import path from 'node:path';

/** The Semantic module owns this disposable directory, separate from model artifacts. */
export function semanticIndexDirectory(cacheDirectory: string): string {
  return path.join(path.resolve(cacheDirectory), 'semantic', 'indexes');
}

/** Called only for protected restore publication, while all product writers are fenced. */
export async function invalidateSemanticIndexes(cacheDirectory: string): Promise<void> {
  const directory = semanticIndexDirectory(cacheDirectory);
  // A missing ancestor proves that there is no index. Never follow a symlink or treat an unknown error as absence.
  const root = path.parse(directory).root;
  let current = root;
  for (const part of path.relative(root, directory).split(path.sep)) {
    current = path.join(current, part);
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unverified semantic index directory');
  }
  const parent = await open(path.dirname(directory), constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
  try {
    await rm(directory, { recursive: true });
    await parent.sync();
  } finally {
    await parent.close();
  }
}
