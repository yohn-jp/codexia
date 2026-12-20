import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const execute = promisify(execFile);

/** pgschema has no Windows build, so Windows runs the pinned Linux binary in a disposable container. */
export interface PgschemaContainer {
  readonly engine: string;
  readonly image: string;
  /** The disposable PostgreSQL container whose network namespace pgschema joins, so the database is `127.0.0.1:5432`. */
  readonly database: string;
}
export const containerDatabaseEndpoint = { host: '127.0.0.1', port: 5432 } as const;

export const containerSchemaDirectory = '/work';
export const containerPlanFile = '/plan.json';

export function pgschemaContainer(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): PgschemaContainer | undefined {
  if (platform !== 'win32') return undefined;
  const engine = environment.CODEXIA_PGSCHEMA_ENGINE;
  const image = environment.CODEXIA_PGSCHEMA_IMAGE;
  const database = environment.CODEXIA_PGSCHEMA_DATABASE_CONTAINER;
  if (!engine || !image || !database) throw new Error('pgschema on Windows runs in a container; start it through `pnpm ui:preview`');
  return { engine, image, database };
}

/**
 * Files travel with `cp`, not bind mounts, because a Windows path is not necessarily shared with the container machine.
 * Only the connection variables are inherited, so no credential appears in a process argument.
 */
export function pgschemaContainerSteps(
  { engine, image, database }: PgschemaContainer,
  name: string,
  options: { binary: string; directory: string; planFile: string; plan: 'read' | 'write'; args: readonly string[] },
): { create: string[]; copyIn: string[][]; start: string[]; copyOut: string[][]; remove: string[]; engine: string } {
  const copyIn = [
    [engine, 'cp', options.binary, `${name}:/pgschema`],
    [engine, 'cp', options.directory, `${name}:${containerSchemaDirectory}`],
  ];
  const planPath = [options.planFile, `${name}:${containerPlanFile}`];
  return {
    engine,
    create: [
      'create',
      '--name',
      name,
      '--network',
      `container:${database}`,
      '-e',
      'PGPASSWORD',
      '-e',
      'PGSCHEMA_PLAN_PASSWORD',
      '-e',
      'PGOPTIONS',
      '--entrypoint',
      'sh',
      image,
      '-c',
      `chmod +x /pgschema && cd ${containerSchemaDirectory} && exec /pgschema "$@"`,
      'sh',
      ...options.args,
    ],
    copyIn: options.plan === 'read' ? [...copyIn, [engine, 'cp', planPath[0], planPath[1]]] : copyIn,
    start: ['start', '--attach', name],
    copyOut: options.plan === 'write' ? [[engine, 'cp', planPath[1], planPath[0]]] : [],
    // The image declares a data volume; `--volumes` removes the anonymous one this helper created.
    remove: ['rm', '--force', '--volumes', name],
  };
}

export async function runPgschemaInContainer(
  container: PgschemaContainer,
  options: Parameters<typeof pgschemaContainerSteps>[2],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const name = `codexia-pgschema-${randomUUID().slice(0, 12)}`;
  const steps = pgschemaContainerSteps(container, name, options);
  const limits = { env, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 };
  let failure: { error: unknown } | undefined;
  try {
    await execute(steps.engine, steps.create, limits);
    for (const [command, ...args] of steps.copyIn) await execute(command as string, args, limits);
    await execute(steps.engine, steps.start, limits);
    for (const [command, ...args] of steps.copyOut) await execute(command as string, args, limits);
  } catch (error) {
    failure = { error };
  }
  try {
    await execute(steps.engine, steps.remove, limits);
  } catch (cleanupError) {
    // Never report success after a failed cleanup; keep the original failure when both fail.
    if (failure) throw new AggregateError([failure.error, cleanupError], 'pgschema container run and cleanup both failed');
    throw new Error('Removing the pgschema container failed', { cause: cleanupError });
  }
  if (failure) throw failure.error;
}
