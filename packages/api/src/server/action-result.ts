import type { ActionResult, SnapshotId } from '@codexia/contracts';

export function actionFailure(snapshot: SnapshotId, error: unknown, fallbackCode: string): ActionResult {
  const candidate = error as { code?: unknown; message?: unknown; retryable?: unknown };
  const code = typeof candidate?.code === 'string' && /^[A-Za-z0-9_.-]{1,128}$/u.test(candidate.code) ? candidate.code : fallbackCode;
  const message = typeof candidate?.message === 'string' ? candidate.message.slice(0, 512) : 'The domain job could not be completed';
  return { ok: false, snapshot, error: { code, message, retryable: candidate?.retryable === true } };
}
