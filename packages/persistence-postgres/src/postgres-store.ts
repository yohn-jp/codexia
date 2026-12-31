import type { Persistence, PersistenceReader, PersistenceTransaction, ProjectId } from '@codexia/persistence-contracts';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { databaseError, databaseUnavailable, validationError } from './persistence-errors.js';
import { PostgresTransaction } from './postgres-transaction.js';
import { readQuery } from './query-assets.js';

const HEALTH_CHECK_SQL = readQuery('store/health-check');
const FIND_UNPROVEN_SNAPSHOT_PROJECTS_SQL = readQuery('store/find-unproven-snapshot-projects');
const STARTUP_MODE_SQL = readQuery('store/startup-mode');
const SET_STATEMENT_TIMEOUT_SQL = readQuery('store/set-statement-timeout');

function mapDatabaseError(error: unknown): never {
  throw databaseError(error);
}

/**
 * Finite-wait budgets of the runtime pool (DATABASE-DETAIL-CONTRACT bounded-write-transactions).
 * Values are derived from the PostgreSQL 17 measurement recorded in that contract; callers may only override them explicitly.
 */
export const POSTGRES_WAIT_BUDGET = {
  connectionTimeoutMillis: 5_000,
  lock_timeout: 5_000,
  statement_timeout: 8_000,
  idle_in_transaction_session_timeout: 10_000,
} as const;

/** Shared finite-wait runtime pool policy. Schema migrations and backups retain their separate budgets. */
export function createRuntimePostgresPool(config: PoolConfig | string): Pool {
  const pool = new Pool({ ...POSTGRES_WAIT_BUDGET, ...(typeof config === 'string' ? { connectionString: config } : config) });
  // An idle client error is emitted by the pool after pg discards the dead connection.
  // Do not expose the connection string, SQL or error message in operational logs.
  pool.on('error', (error: Error & { code?: string }) => {
    const code = typeof error.code === 'string' && /^[A-Z0-9]{2,8}$/u.test(error.code) ? error.code : 'unknown';
    console.error(`Idle PostgreSQL connection failed (${code})`);
  });
  return pool;
}

export class PostgresPersistence implements Persistence {
  private readonly pool: Pool;

  constructor(config: PoolConfig | string) {
    this.pool = createRuntimePostgresPool(config);
  }

  async checkHealth(): Promise<void> {
    await this.pool.query(HEALTH_CHECK_SQL);
  }

  async findUnprovenCurrentSnapshotProjectIds(
    projectionEpoch: number,
    options: { projectId?: ProjectId; after?: ProjectId; limit?: number } = {},
  ): Promise<readonly ProjectId[]> {
    const { projectId = null, after = null, limit = 100 } = options;
    if (!Number.isSafeInteger(projectionEpoch) || projectionEpoch < 1 || !Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw validationError('Invalid snapshot projection epoch or project page size');
    }
    const result = await this.pool.query<{ id: ProjectId }>(FIND_UNPROVEN_SNAPSHOT_PROJECTS_SQL, [
      projectionEpoch,
      projectId,
      after,
      limit,
    ]);
    return result.rows.map(row => row.id);
  }

  /** Recognize the existing dedicated updater reader from the actual DB session, not a client flag. */
  async snapshotStartupMode(): Promise<'transition' | 'validate'> {
    const result = await this.pool.query(STARTUP_MODE_SQL);
    const row = result.rows[0];
    if (!row) throw new Error('PostgreSQL startup identity is unavailable');
    if (row.role_name === 'codexia_preflight') {
      if (row.read_only !== 'on') throw new Error('Updater preflight must use read-only PostgreSQL transactions');
      return 'validate';
    }
    if (row.read_only !== 'off') throw new Error('Writer startup requires writable PostgreSQL transactions');
    return 'transition';
  }

  private async acquireClient(): Promise<PoolClient> {
    try {
      return await this.pool.connect();
    } catch {
      throw databaseUnavailable();
    }
  }

  private async acquireReadClient(signal: AbortSignal): Promise<PoolClient> {
    let onAbort: (() => void) | undefined;
    const stop = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const acquire = this.acquireClient().then(client => {
      if (signal.aborted) {
        client.release();
        signal.throwIfAborted();
      }
      return client;
    });
    try {
      return await Promise.race([acquire, stop]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async read<T>(
    work: (reader: PersistenceReader) => Promise<T>,
    options?: { signal: AbortSignal; statementTimeoutMs: number },
  ): Promise<T> {
    options?.signal.throwIfAborted();
    const client = options ? await this.acquireReadClient(options.signal) : await this.acquireClient();
    let released = false;
    let connectionError: Error | undefined;
    const onClientError = (error: Error) => {
      connectionError = error;
    };
    client.on('error', onClientError);
    let discard = false;
    const onAbort = () => {
      released = true;
      client.release(true);
    };
    options?.signal.addEventListener('abort', onAbort, { once: true });
    try {
      options?.signal.throwIfAborted();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if (options) await client.query(SET_STATEMENT_TIMEOUT_SQL, [String(options.statementTimeoutMs)]);
      const reader = new PostgresTransaction(client, true);
      const result = await work(reader);
      options?.signal.throwIfAborted();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (!released)
        await client.query('ROLLBACK').catch(() => {
          discard = true;
        });
      options?.signal.throwIfAborted();
      return mapDatabaseError(connectionError ?? error);
    } finally {
      options?.signal.removeEventListener('abort', onAbort);
      client.removeListener('error', onClientError);
      if (!released) client.release(discard || connectionError ? true : undefined);
    }
  }

  async transaction<T>(work: (transaction: PersistenceTransaction) => Promise<T>, options?: { ownerActorId: string }): Promise<T> {
    const client = await this.acquireClient();
    try {
      return await runClientTransaction(client, async () => {
        const transaction = new PostgresTransaction(client, false, options?.ownerActorId);
        const result = await work(transaction);
        await transaction.finalizeProjectVersions();
        return result;
      });
    } catch (error) {
      return mapDatabaseError(error);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * Runs `work` inside BEGIN/COMMIT on a connected client. Releases it unless its caller retains ownership.
 * A server-side termination (idle-in-transaction timeout, admin kill) arrives as a client 'error'
 * event while no query is active; without a listener it would crash the process, so it is captured
 * and thrown instead of the follow-on error. A failed ROLLBACK or connection error destroys the
 * connection instead of returning it to the pool. When the caller retains ownership, `onDiscard`
 * lets it release the failed connection with the destroy flag.
 */
export async function runClientTransaction<T>(
  client: PoolClient,
  work: () => Promise<T>,
  options: { releaseClient?: boolean; onDiscard?: () => void } = {},
): Promise<T> {
  let connectionError: Error | undefined;
  const onClientError = (error: Error) => {
    connectionError = error;
  };
  client.on('error', onClientError);
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      discard = true;
    });
    throw connectionError ?? error;
  } finally {
    client.removeListener('error', onClientError);
    if (discard || connectionError) {
      if (options.releaseClient !== false) client.release(true);
      else if (options.onDiscard) options.onDiscard();
      else client.release(true);
    } else if (options.releaseClient !== false) {
      client.release();
    }
  }
}

export function createPostgresPersistence(config: PoolConfig | string): PostgresPersistence {
  return new PostgresPersistence(config);
}
