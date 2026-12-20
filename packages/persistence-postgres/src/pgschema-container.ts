import { execFile } from 'node:child_process';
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

/**
 * The container route is explicit: only a caller that names the engine, image and its disposable database container
 * (`pnpm ui:preview` on Windows) switches the connection. Without them, Windows cannot run the Linux binary at all.
 */
export function pgschemaContainer(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): PgschemaContainer | undefined {
  const engine = environment.CODEXIA_PGSCHEMA_ENGINE;
  const image = environment.CODEXIA_PGSCHEMA_IMAGE;
  const database = environment.CODEXIA_PGSCHEMA_DATABASE_CONTAINER;
  if (engine && image && database) return { engine, image, database };
  if (engine || image || database || platform === 'win32') {
    throw new Error('pgschema has no Windows build; run it through `pnpm ui:preview`, which names its disposable container engine');
  }
  return undefined;
}

interface PgschemaRun {
  readonly binary: string;
  readonly directory: string;
  readonly planFile: string;
  readonly plan: 'read' | 'write';
  readonly args: readonly string[];
}

/** Only the connection variables are inherited, so no credential appears in a process argument. */
export function pgschemaCreateArguments({ image, database }: PgschemaContainer, args: readonly string[]): string[] {
  return [
    'create',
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
    ...args,
  ];
}

/** Files travel with `cp`, not bind mounts, because a Windows path is not necessarily shared with the container machine. */
export function pgschemaContainerSteps(id: string, options: PgschemaRun) {
  const plan = [options.planFile, `${id}:${containerPlanFile}`] as const;
  return {
    copyIn: [
      ['cp', options.binary, `${id}:/pgschema`],
      ['cp', options.directory, `${id}:${containerSchemaDirectory}`],
      ...(options.plan === 'read' ? [['cp', plan[0], plan[1]]] : []),
    ],
    start: ['start', '--attach', id],
    copyOut: options.plan === 'write' ? [['cp', plan[1], plan[0]]] : [],
    // The image declares a data volume; `--volumes` removes the anonymous one this container created.
    remove: ['rm', '--force', '--volumes', id],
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
  // Only the container this call created, by the id `create` returned, is ever removed; a failed create leaves nothing behind.
  const id = (await engine(pgschemaCreateArguments(container, options.args))).stdout.trim();
  if (!/^[a-f0-9]{12,64}$/u.test(id)) throw new Error('The container engine did not return a container id');
  const steps = pgschemaContainerSteps(id, options);
  let failure: { error: unknown } | undefined;
  try {
    for (const args of steps.copyIn) await engine(args);
    await engine(steps.start);
    for (const args of steps.copyOut) await engine(args);
  } catch (error) {
    failure = { error };
  }
  try {
    await engine(steps.remove);
  } catch (cleanupError) {
    // Never report success after a failed cleanup; keep the original failure when both fail.
    if (failure) throw new AggregateError([failure.error, cleanupError], 'pgschema container run and cleanup both failed');
    throw new Error('Removing the pgschema container failed', { cause: cleanupError });
  }
  if (failure) throw failure.error;
}
