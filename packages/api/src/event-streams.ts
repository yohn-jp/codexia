import type { ServerResponse } from 'node:http';
import type { CredentialRevocation, EventStreamAuthorization } from './auth-credentials.js';

export interface EventStreamClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout> | undefined): void;
  setInterval(callback: () => void, intervalMs: number): ReturnType<typeof setInterval>;
  clearInterval(timer: ReturnType<typeof setInterval> | undefined): void;
}

const systemClock: EventStreamClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: timer => clearTimeout(timer),
  setInterval: (callback, intervalMs) => setInterval(callback, intervalMs),
  clearInterval: timer => clearInterval(timer),
};

export class EventStreams {
  private readonly streams = new Map<
    ServerResponse,
    {
      readonly authorization: EventStreamAuthorization | undefined;
      cleanup: () => void;
      end: () => void;
      heartbeat: ReturnType<typeof setInterval> | undefined;
      expiry: ReturnType<typeof setTimeout> | undefined;
      revalidating?: boolean;
      accepts?: (jobId: string) => Promise<boolean>;
      delivery?: Promise<void>;
    }
  >();

  constructor(
    private readonly limit = 100,
    private readonly heartbeatMs = 30_000,
    private readonly clock: EventStreamClock = systemClock,
  ) {}

  get full(): boolean {
    return this.streams.size >= this.limit;
  }

  private disconnect(response: ServerResponse): void {
    this.streams.get(response)?.cleanup();
    response.destroy();
  }

  private write(response: ServerResponse, frame: string): void {
    const stream = this.streams.get(response);
    if (!stream) return;
    if (stream.authorization && stream.authorization.expiresAt <= this.clock.now()) {
      stream.end();
      return;
    }
    if (response.destroyed || response.writableEnded) {
      stream.cleanup();
      return;
    }
    // A disconnected consumer can reconnect; never queue additional frames on a slow socket.
    try {
      if (response.writableNeedDrain || !response.write(frame)) this.disconnect(response);
    } catch {
      this.disconnect(response);
    }
  }

  private beat(response: ServerResponse): void {
    const stream = this.streams.get(response);
    if (!stream) return;
    const heartbeat = () => this.write(response, ': heartbeat\n\n');
    const revalidate = stream.authorization?.revalidate;
    if (!revalidate) {
      heartbeat();
    } else if (stream.revalidating) {
      // An authorization that stays unresolved for a whole interval is unknown; stop delivering.
      stream.end();
    } else {
      stream.revalidating = true;
      void revalidate().then(
        () => {
          stream.revalidating = false;
          heartbeat();
        },
        () => this.streams.get(response)?.end(),
      );
    }
  }

  open(
    response: ServerResponse,
    cacheControl: string,
    initialFrame?: string,
    authorization?: EventStreamAuthorization,
    accepts?: (jobId: string) => Promise<boolean>,
  ): void {
    if (this.full) throw new Error('Event stream capacity exhausted');
    let stream: {
      readonly authorization: EventStreamAuthorization | undefined;
      cleanup: () => void;
      end: () => void;
      heartbeat: ReturnType<typeof setInterval> | undefined;
      expiry: ReturnType<typeof setTimeout> | undefined;
      revalidating?: boolean;
      accepts?: (jobId: string) => Promise<boolean>;
      delivery?: Promise<void>;
    };
    const cleanup = () => {
      this.streams.delete(response);
      this.clock.clearInterval(stream.heartbeat);
      this.clock.clearTimeout(stream.expiry);
    };
    const end = () => {
      cleanup();
      try {
        response.end();
      } catch {
        response.destroy();
      }
    };
    stream = { authorization, cleanup, end, heartbeat: undefined, expiry: undefined, ...(accepts ? { accepts } : {}) };
    this.streams.set(response, stream);
    response.once('close', cleanup);
    response.once('finish', cleanup);
    response.on('error', () => this.disconnect(response));
    try {
      if (authorization && authorization.expiresAt <= this.clock.now()) {
        end();
        return;
      }
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': cacheControl,
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders();
      if (initialFrame !== undefined) this.write(response, initialFrame);
      if (!this.streams.has(response)) return;
      stream.heartbeat = this.clock.setInterval(() => this.beat(response), this.heartbeatMs);
      stream.heartbeat.unref();
      if (authorization) {
        const expire = () => {
          if (!this.streams.has(response)) return;
          if (authorization.expiresAt <= this.clock.now()) {
            end();
            return;
          }
          // Avoid Node's timeout overflow for credentials with unusually long lifetimes.
          stream.expiry = this.clock.setTimeout(expire, Math.min(authorization.expiresAt - this.clock.now(), 2_147_483_647));
          stream.expiry.unref();
        };
        stream.expiry = this.clock.setTimeout(expire, Math.max(0, Math.min(authorization.expiresAt - this.clock.now(), 2_147_483_647)));
        stream.expiry.unref();
      }
    } catch {
      this.disconnect(response);
    }
  }

  revokeCredential(revocation: CredentialRevocation): void {
    for (const stream of this.streams.values()) {
      const authorization = stream.authorization;
      if (!authorization) continue;
      const matches =
        (revocation.kind === 'session' && authorization.sessionId === revocation.sessionId) ||
        (revocation.kind === 'oauth-token' && authorization.oauthTokenId === revocation.oauthTokenId) ||
        (revocation.kind === 'oauth-grant' && authorization.oauthGrantId === revocation.oauthGrantId) ||
        (revocation.kind === 'member' && authorization.memberUserId === revocation.memberUserId);
      if (matches) stream.end();
    }
  }

  /** `jobId` names what the frame is about, for streams that may only see some jobs. */
  publish(frame: string, jobId?: string): void {
    for (const [response, stream] of this.streams) {
      const accepts = stream.accepts;
      if (!accepts) {
        this.write(response, frame);
        continue;
      }
      // Chained so a restricted stream keeps the order of publication; an unreadable decision delivers nothing.
      stream.delivery = (stream.delivery ?? Promise.resolve()).then(async () => {
        if (jobId !== undefined && (await accepts(jobId).catch(() => false)) && this.streams.has(response))
          this.write(response, frame);
      });
    }
  }

  close(): void {
    for (const stream of this.streams.values()) stream.end();
  }
}
