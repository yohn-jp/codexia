import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const applicationSchemas = ['public', 'codexia_job_history', 'codexia_activity', 'codexia_speaker_state'] as const;
export const schemaDirectory = fileURLToPath(new URL('../schema/', import.meta.url));
export const schemaSourceNames = applicationSchemas.map(name => name + '.sql');

export function schemaSourceFingerprint(sources: readonly (readonly [string, string])[]): string {
  if (sources.length === 0 || new Set(sources.map(([name]) => name)).size !== sources.length) {
    throw new Error('Invalid declarative schema source set');
  }
  const identities = sources
    .map(([name, sql]) => [name, createHash('sha256').update(sql, 'utf8').digest('hex')] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return 'sha256:' + createHash('sha256').update(JSON.stringify(identities), 'utf8').digest('hex');
}

export async function packagedSchemaFingerprint(directory = schemaDirectory): Promise<string> {
  const sources = await Promise.all(
    schemaSourceNames.map(async name => [name, await readFile(path.join(directory, name), 'utf8')] as const),
  );
  return schemaSourceFingerprint(sources);
}
