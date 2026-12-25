import { type IdempotencyKey, PersistenceError } from '@codexia/persistence-contracts';

export function validationError(message: string): PersistenceError {
  return new PersistenceError('validation', message);
}

export function notFound(resource: string, id: string): PersistenceError {
  return new PersistenceError('not_found', `${resource} was not found`, { resource, id });
}

export function conflict(resource: string, id: string, expected: string | number | null, actual: string | number | null): PersistenceError {
  return new PersistenceError('conflict', `${resource} changed since it was read`, { resource, id, expected, actual });
}

export function idempotencyConflict(key: IdempotencyKey): PersistenceError {
  return new PersistenceError('idempotency_conflict', 'Idempotency key was already used for a different request', {
    resource: 'idempotency_key',
    id: key,
  });
}

export function assertNonEmpty(value: string, field: string): void {
  if (value.trim().length === 0) throw validationError(`${field} must not be empty`);
}

export function assertHash(value: string, field: string): void {
  if (!/^[0-9a-f]{64}$/u.test(value)) throw validationError(`${field} must be a lowercase SHA-256 digest`);
}

export function assertConfidence(value: number | null): void {
  if (value !== null && (!Number.isFinite(value) || value < 0 || value > 1)) {
    throw validationError('confidence must be between zero and one');
  }
}

export function databaseUnavailable(): PersistenceError {
  return new PersistenceError('unavailable', 'PostgreSQL persistence is not ready');
}

export function databaseError(error: unknown): unknown {
  if (error instanceof PersistenceError) return error;
  // pg reports a socket closed by the server (idle-in-transaction termination, restart) without a SQLSTATE.
  if (error instanceof Error && /^(Connection terminated|Client has encountered a connection error)/u.test(error.message)) {
    return databaseUnavailable();
  }
  if (!error || typeof error !== 'object' || !('code' in error)) return error;
  const code = (error as { code?: unknown }).code;
  if (
    typeof code === 'string' &&
    (/^08\d{3}$/u.test(code) || ['57P01', '57P02', '57P03', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(code))
  ) {
    return databaseUnavailable();
  }
  if (code === '55P03' || code === '57014' || code === '25P03') return databaseUnavailable();
  if (code === '23505') return new PersistenceError('conflict', 'A persistence constraint rejected the write');
  // 54000 is raised for a key that exceeds the btree index row limit.
  if (code === '23503' || code === '23514' || code === '22P02' || code === '22021' || code === '22P05' || code === '54000') {
    return new PersistenceError('validation', 'A persistence constraint rejected the write');
  }
  return error;
}
