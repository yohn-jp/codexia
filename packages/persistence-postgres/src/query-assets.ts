import { readFileSync } from 'node:fs';

export const readQuery = (path: string) => readFileSync(new URL(`../queries/${path}.sql`, import.meta.url), 'utf8');
