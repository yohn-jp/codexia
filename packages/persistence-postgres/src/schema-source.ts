import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const applicationSchemas = [
  'public',
  'codexia_job_history',
  'codexia_activity',
  'codexia_speaker_state',
  'codexia_drive_sync',
] as const;
export const schemaDirectory = fileURLToPath(new URL('../schema/', import.meta.url));
export const schemaSourceNames = applicationSchemas.map(name => `${name}.sql`);
const authCatalogName = 'auth-catalog.json';

export function schemaSourceFingerprint(sources: readonly (readonly [string, string])[]): string {
  if (sources.length === 0 || new Set(sources.map(([name]) => name)).size !== sources.length) {
    throw new Error('Invalid declarative schema source set');
  }
  const identities = sources
    .map(([name, sql]) => [name, createHash('sha256').update(sql, 'utf8').digest('hex')] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `sha256:${createHash('sha256').update(JSON.stringify(identities), 'utf8').digest('hex')}`;
}

/** Named semantic transformations; ordinary structure is planned directly from the live PostgreSQL catalog. */
export const migrationListName = 'migrations/steps.json';
const stepName = /^[a-z0-9][a-z0-9-]{0,62}$/u;

export interface MigrationStep {
  readonly name: string;
  readonly destructive?: boolean;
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
  const definitions: unknown = JSON.parse(list);
  if (!Array.isArray(definitions)) throw new Error('Invalid migration step list');
  const entries = definitions.map(value => {
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).sort().join(',') !== 'destructive,id' ||
      typeof value.id !== 'string' ||
      !stepName.test(value.id) ||
      typeof value.destructive !== 'boolean'
    )
      throw new Error('Invalid semantic transformation definition');
    return { name: value.id as string, destructive: value.destructive as boolean };
  });
  if (new Set(entries.map(entry => entry.name)).size !== entries.length) throw new Error('Invalid migration step list');
  return Promise.all(
    entries.map(async entry => {
      const { name } = entry;
      const [app, auth] = await Promise.all([read(`migrations/${name}.sql`), read(`migrations/${name}.auth.sql`)]);
      if (app === undefined && auth === undefined) throw new Error(`Migration step ${name} has no SQL`);
      return { ...entry, ...(app === undefined ? {} : { app }), ...(auth === undefined ? {} : { auth }) };
    }),
  );
}

/**
 * The release identity of the database: the declared sources plus the steps that lead there. Including the steps keeps
 * two releases apart when the declarations return to an earlier form. It is a candidate artifact identity, not database state.
 */
export async function releaseSchemaIdentity(read: Parameters<typeof readMigrationSteps>[0]) {
  const sources = await Promise.all(
    schemaSourceNames.map(async name => {
      const sql = await read(name);
      if (sql === undefined) throw new Error(`Missing declarative schema source ${name}`);
      return [name, sql] as const;
    }),
  );
  const [steps, authCatalog] = await Promise.all([readMigrationSteps(read), read(authCatalogName)]);
  const fingerprint = schemaSourceFingerprint([
    ...sources,
    ...(authCatalog === undefined ? [] : [[authCatalogName, authCatalog] as const]),
    ...steps.flatMap(step => [
      ...(step.app === undefined ? [] : [[`migrations/${step.name}.sql`, step.app] as const]),
      ...(step.auth === undefined ? [] : [[`migrations/${step.name}.auth.sql`, step.auth] as const]),
    ]),
    ...(steps.length === 0
      ? []
      : [[migrationListName, JSON.stringify(steps.map(step => ({ id: step.name, destructive: step.destructive ?? false })))] as const]),
  ]);
  return { fingerprint, steps, legacy: authCatalog === undefined };
}

export async function releaseSchemaFingerprint(read: Parameters<typeof readMigrationSteps>[0]): Promise<string> {
  return (await releaseSchemaIdentity(read)).fingerprint;
}

export function directoryReader(directory: string | undefined = schemaDirectory): (name: string) => Promise<string | undefined> {
  const sourceDirectory = directory ?? schemaDirectory;
  return async name => {
    if (typeof name !== 'string' || name.length === 0) throw new Error('Invalid declarative schema source name');
    try {
      return await readFile(path.join(sourceDirectory, name), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };
}

export async function packagedSchemaFingerprint(directory = schemaDirectory): Promise<string> {
  return releaseSchemaFingerprint(directoryReader(directory));
}
