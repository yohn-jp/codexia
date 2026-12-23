import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const applicationSchemas = ['public', 'codexia_job_history', 'codexia_activity', 'codexia_speaker_state'] as const;
export const schemaDirectory = fileURLToPath(new URL('../schema/', import.meta.url));
export const schemaSourceNames = applicationSchemas.map(name => `${name}.sql`);

export function schemaSourceFingerprint(sources: readonly (readonly [string, string])[]): string {
  if (sources.length === 0 || new Set(sources.map(([name]) => name)).size !== sources.length) {
    throw new Error('Invalid declarative schema source set');
  }
  const identities = sources
    .map(([name, sql]) => [name, createHash('sha256').update(sql, 'utf8').digest('hex')] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `sha256:${createHash('sha256').update(JSON.stringify(identities), 'utf8').digest('hex')}`;
}

/** The ordered, append-only list of version-to-version steps; a release's position is the length of its own list. */
export const migrationListName = 'migrations/steps.json';
const stepName = /^[a-z0-9][a-z0-9-]{0,62}$/u;

export interface MigrationStep {
  readonly name: string;
  /** Application schemas; runs as the schema owner with search_path=public. */
  readonly app?: string;
  /** Better Auth schema; runs as the auth role with search_path=codexia_auth. */
  readonly auth?: string;
}

/** `read` returns the text of a file below the schema directory, or undefined when the release does not carry it. */
export async function readMigrationSteps(
  read: (name: string) => string | undefined | Promise<string | undefined>,
): Promise<readonly MigrationStep[]> {
  const list = await read(migrationListName);
  if (list === undefined) return [];
  const names: unknown = JSON.parse(list);
  if (
    !Array.isArray(names) ||
    !names.every(name => typeof name === 'string' && stepName.test(name)) ||
    new Set(names).size !== names.length
  ) {
    throw new Error('Invalid migration step list');
  }
  return Promise.all(
    (names as string[]).map(async name => {
      const [app, auth] = await Promise.all([read(`migrations/${name}.sql`), read(`migrations/${name}.auth.sql`)]);
      if (app === undefined && auth === undefined) throw new Error(`Migration step ${name} has no SQL`);
      return { name, ...(app === undefined ? {} : { app }), ...(auth === undefined ? {} : { auth }) };
    }),
  );
}

/**
 * The release identity of the database: the declared sources plus the steps that lead there. Including the steps keeps
 * two releases apart when the declarations return to an earlier form, so the receipt tells whether they ran.
 */
export async function releaseSchemaFingerprint(read: (name: string) => string | undefined | Promise<string | undefined>): Promise<string> {
  const sources = await Promise.all(
    schemaSourceNames.map(async name => {
      const sql = await read(name);
      if (sql === undefined) throw new Error(`Missing declarative schema source ${name}`);
      return [name, sql] as const;
    }),
  );
  const steps = await readMigrationSteps(read);
  return schemaSourceFingerprint([
    ...sources,
    ...steps.flatMap(step => [
      ...(step.app === undefined ? [] : [[`migrations/${step.name}.sql`, step.app] as const]),
      ...(step.auth === undefined ? [] : [[`migrations/${step.name}.auth.sql`, step.auth] as const]),
    ]),
    ...(steps.length === 0 ? [] : [[migrationListName, JSON.stringify(steps.map(step => step.name))] as const]),
  ]);
}

export function directoryReader(directory: string): (name: string) => Promise<string | undefined> {
  return async name => {
    try {
      return await readFile(path.join(directory, name), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };
}

export async function packagedSchemaFingerprint(directory = schemaDirectory): Promise<string> {
  return releaseSchemaFingerprint(directoryReader(directory));
}
