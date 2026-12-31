import { GoogleDriveError } from './errors.js';

export interface GoogleRetryPolicy {
  attempts: number;
  baseDelayMs: number;
  /** A longer wait is returned to the caller so that its durable queue schedules it. */
  maxDelayMs: number;
  timeoutMs: number;
}

export interface GoogleHttpOptions {
  fetchImpl?: typeof fetch;
  retry?: Partial<GoogleRetryPolicy>;
  now?: () => number;
  random?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

const defaultRetry: GoogleRetryPolicy = { attempts: 4, baseDelayMs: 1_000, maxDelayMs: 30_000, timeoutMs: 60_000 };
const rateLimitReasons = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'sharingRateLimitExceeded', 'dailyLimitExceeded']);

export interface GoogleRequest {
  url: string;
  init: RequestInit;
  accessToken: (forceRefresh: boolean) => Promise<string>;
  /** `read` is safe to repeat. `write` is repeated only after Google has definitely rejected it. */
  effect: 'read' | 'write';
}

function retryAfterMs(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  if (/^\d{1,9}$/u.test(value)) return Number(value) * 1_000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

async function errorReason(response: Response): Promise<string | undefined> {
  const body = (await response.json().catch(() => undefined)) as { error?: { errors?: { reason?: unknown }[] } } | undefined;
  const reason = body?.error?.errors?.[0]?.reason;
  return typeof reason === 'string' ? reason : undefined;
}

async function classify(response: Response, effect: GoogleRequest['effect'], now: number): Promise<GoogleDriveError> {
  const { status } = response;
  const after = retryAfterMs(response.headers.get('retry-after'), now);
  const fail = (kind: GoogleDriveError['kind']) => new GoogleDriveError(kind, `Google Drive request failed: ${kind}`, status, after);
  if (status === 429) return fail('rate_limited');
  if (status === 403) {
    const reason = await errorReason(response);
    return fail(reason && rateLimitReasons.has(reason) ? 'rate_limited' : 'permission');
  }
  if (status === 401) return fail('authorization');
  if (status === 404) return fail('not_found');
  if (status === 409) return fail('conflict');
  if (status === 412) return fail('precondition');
  if (status === 408 || status >= 500) return fail(effect === 'read' ? 'transient' : 'ambiguous');
  return fail('invalid');
}

export class GoogleHttp {
  private readonly fetchImpl: typeof fetch;
  private readonly retry: GoogleRetryPolicy;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  constructor(options: GoogleHttpOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.retry = { ...defaultRetry, ...options.retry };
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  }

  /** Returns a successful response. Every failure is a classified GoogleDriveError. */
  async send(request: GoogleRequest): Promise<Response> {
    let refreshed = false;
    let forceRefresh = false;
    for (let attempt = 1; ; ) {
      const token = await request.accessToken(forceRefresh);
      forceRefresh = false;
      let failure: GoogleDriveError;
      try {
        const headers = new Headers(request.init.headers);
        headers.set('authorization', `Bearer ${token}`);
        const response = await this.fetchImpl(request.url, {
          ...request.init,
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(this.retry.timeoutMs),
        });
        if (response.ok) return response;
        failure = await classify(response, request.effect, this.now());
      } catch {
        failure = new GoogleDriveError(request.effect === 'read' ? 'transient' : 'ambiguous', 'Google Drive did not respond');
      }
      if (failure.status === 401 && !refreshed) {
        refreshed = true;
        forceRefresh = true;
        continue;
      }
      if ((failure.kind !== 'rate_limited' && failure.kind !== 'transient') || attempt >= this.retry.attempts) throw failure;
      const backoff = this.retry.baseDelayMs * 2 ** (attempt - 1) * (0.5 + this.random() / 2);
      const delay = Math.max(failure.retryAfterMs ?? 0, Math.min(backoff, this.retry.maxDelayMs));
      if (delay > this.retry.maxDelayMs) throw failure;
      await this.sleep(delay);
      attempt += 1;
    }
  }
}
