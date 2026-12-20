import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);

/**
 * `pnpm ui:preview` already runs a disposable PostgreSQL container on every OS. It names that container and its engine so
 * the pinned Linux pgschema runs inside it, next to the database. Production, Bootstrap and maintenance never set this and
 * keep the native binary.
 */
export interface PgschemaContainer {
  readonly engine: string;
  /** The disposable PostgreSQL container pgschema runs in, where the database is `127.0.0.1:5432`. */
  readonly database: string;
}

export const containerDatabaseEndpoint = { host: '127.0.0.1', port: 5432 } as const;
export const containerPgschemaBinary = fileURLToPath(new URL('../bin/pgschema-linux', import.meta.url));

export function pgschemaContainer(environment: NodeJS.ProcessEnv = process.env): PgschemaContainer | undefined {
  const engine = environment.CODEXIA_PGSCHEMA_ENGINE;
  const database = environment.CODEXIA_PGSCHEMA_DATABASE_CONTAINER;
  if (engine && database) return { engine, database };
  if (engine || database) throw new Error('CODEXIA_PGSCHEMA_ENGINE and CODEXIA_PGSCHEMA_DATABASE_CONTAINER must be set together');
  return undefined;
}

interface PgschemaRun {
  readonly directory: string;
  readonly schema: string;
  readonly planFile: string;
  readonly plan: 'read' | 'write';
  /** Arguments with `--file` and the plan path given as `sqlFile` / `planPath`. */
  readonly args: (paths: { sqlFile: string; planPath: string }) => readonly string[];
}

/**
 * Files travel with `cp`, not bind mounts, because a Windows path is not necessarily shared with the container machine.
 * Only the connection variables are inherited, so no credential appears in a process argument. The helper files live in
 * one directory that is removed afterwards.
 */
export function pgschemaContainerSteps(database: string, work: string, options: PgschemaRun, binary = containerPgschemaBinary) {
  const planPath = `${work}/plan.json`;
  const sqlFile = `${work}/schema/${options.schema}.sql`;
  return {
    prepare: [
      ['exec', '--user', 'root', database, 'mkdir', work],
      ['cp', binary, `${database}:${work}/pgschema`],
      ['cp', options.directory, `${database}:${work}/schema`],
      ...(options.plan === 'read' ? [['cp', options.planFile, `${database}:${planPath}`]] : []),
    ],
    run: [
      'exec',
      '--user',
      'root',
      '-e',
      'PGPASSWORD',
      '-e',
      'PGSCHEMA_PLAN_PASSWORD',
      '-e',
      'PGOPTIONS',
      database,
      'sh',
      '-c',
      `chmod +x ${work}/pgschema && cd ${work}/schema && exec ${work}/pgschema "$@"`,
      'sh',
      ...options.args({ sqlFile, planPath }),
    ],
    collect: options.plan === 'write' ? [['cp', `${database}:${planPath}`, options.planFile]] : [],
    remove: ['exec', '--user', 'root', database, 'rm', '-rf', work],
  };
}

type Engine = (command: string, args: readonly string[], limits: object) => Promise<{ stdout: string }>;

export async function runPgschemaInContainer(
  container: PgschemaContainer,
  options: PgschemaRun,
  env: NodeJS.ProcessEnv,
  run: Engine = execute as Engine,
): Promise<void> {
  const limits = { env, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 };
  const engine = (args: readonly string[]) => run(container.engine, args, limits);
  const work = `/tmp/codexia-pgschema-${randomUUID()}`;
  const steps = pgschemaContainerSteps(container.database, work, options);
  let failure: { error: unknown } | undefined;
  try {
    for (const args of steps.prepare) await engine(args);
    await engine(steps.run);
    for (const args of steps.collect) await engine(args);
  } catch (error) {
    failure = { error };
  }
  try {
    await engine(steps.remove);
  } catch (cleanupError) {
    // Never report success after a failed cleanup; keep the original failure when both fail.
    if (failure) throw new AggregateError([failure.error, cleanupError], 'pgschema container run and cleanup both failed');
    throw new Error('Removing the pgschema work directory failed', { cause: cleanupError });
  }
  if (failure) throw failure.error;
}
