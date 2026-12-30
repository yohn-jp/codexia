import { readFileSync } from 'node:fs';

/** Read one packaged SQL asset once during module initialization. */
export function readQueryAsset(path: string): string {
  return readFileSync(new URL(`../queries/${path}.sql`, import.meta.url), 'utf8');
}
