import { randomUUID } from 'node:crypto';
import { type DesktopInferenceFrame, LOCAL_INFERENCE_LIMITS, type LocalInference, type StationInferenceFrame } from '@codexia/contracts';
import { type RawData, WebSocket } from 'ws';
import type { CredentialRevocation, EventStreamAuthorization } from './auth-credentials.js';

const HEARTBEAT_INTERVAL_MS = 30_000;
const READY_TIMEOUT_MS = 10_000;
const MAX_ACTIVE_CONNECTIONS = 32;
export const MAX_LOCAL_INFERENCE_FRAME_BYTES = LOCAL_INFERENCE_LIMITS.outputBytes * 6 + 4_096;

export interface LocalInferenceSession {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly expiresAt: number;
}

interface PendingInference {
  readonly id: string;
  readonly onProgress?: (characters: number) => void;
  finish(text?: string, error?: Error, cancel?: boolean): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function frameText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function parseDesktopFrame(value: unknown): DesktopInferenceFrame | undefined {
  if (!isRecord(value)) return undefined;
  if (value.type === 'ready') return { type: 'ready' };
  if (typeof value.id !== 'string' || value.id.length < 1 || value.id.length > 128) return undefined;
  if (value.type === 'progress') {
    if (
      !Number.isSafeInteger(value.characters) ||
      (value.characters as number) < 0 ||
      (value.characters as number) > LOCAL_INFERENCE_LIMITS.outputBytes
    ) {
      return undefined;
    }
    return { type: 'progress', id: value.id, characters: value.characters as number };
  }
  if (value.type === 'result' && typeof value.text === 'string') return { type: 'result', id: value.id, text: value.text };
  if (value.type === 'error') return { type: 'error', id: value.id };
  return undefined;
}

class LocalInferenceConnection {
  private closed = false;
  private ready = false;
  private heartbeatAlive = true;
  private inferenceActive = false;
  private expiresAt: number;
  private readyTimer: NodeJS.Timeout;
  private heartbeat: NodeJS.Timeout;
  private expiryTimer: NodeJS.Timeout;
  private closeTimer: NodeJS.Timeout | undefined;
  private revalidation: Promise<boolean> | undefined;
  private pending: PendingInference | undefined;

  constructor(
    private readonly session: LocalInferenceSession,
    private readonly socket: WebSocket,
    private readonly validateSession: () => Promise<LocalInferenceSession | undefined>,
    private readonly onClosed: () => void,
  ) {
    this.expiresAt = session.expiresAt;
    this.readyTimer = setTimeout(() => this.disconnect(1008, 'desktop did not become ready'), READY_TIMEOUT_MS);
    this.readyTimer.unref();
    this.heartbeat = setInterval(() => this.heartbeatTick(), HEARTBEAT_INTERVAL_MS);
    this.heartbeat.unref();
    this.expiryTimer = setTimeout(
      () => this.disconnect(1008, 'owner session expired'),
      Math.max(0, Math.min(this.expiresAt - Date.now(), 2_147_483_647)),
    );
    this.expiryTimer.unref();
    socket.on('pong', () => {
      this.heartbeatAlive = true;
    });
    socket.on('message', (data: RawData, isBinary: boolean) => this.onMessage(data, isBinary));
    socket.once('close', () => {
      this.finish();
      clearTimeout(this.closeTimer);
    });
    socket.on('error', () => this.disconnect(1011, 'socket error'));
  }

  get isReady(): boolean {
    return this.ready && !this.closed;
  }

  get sessionId(): string {
    return this.session.sessionId;
  }

  get ownerId(): string {
    return this.session.ownerId;
  }

  infer: LocalInference = async (input, signal, onProgress) => {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) throw new Error('Desktop inference is disconnected');
    if (!this.ready) throw new Error('Desktop inference connection is not ready');
    if (signal.aborted) throw new Error('Desktop inference was cancelled');
    if (typeof input.system !== 'string' || typeof input.prompt !== 'string') throw new Error('Desktop inference input is invalid');
    if (Buffer.byteLength(input.system) + Buffer.byteLength(input.prompt) > LOCAL_INFERENCE_LIMITS.inputBytes) {
      throw new Error('Desktop inference input is too large');
    }
    if (this.inferenceActive || this.pending) throw new Error('Desktop inference is busy');
    this.inferenceActive = true;

    try {
      if (!(await this.revalidate())) throw new Error('Desktop inference authorization expired');
      if (signal.aborted) throw new Error('Desktop inference was cancelled');
      if (this.closed || this.socket.readyState !== WebSocket.OPEN) throw new Error('Desktop inference is disconnected');

      const id = randomUUID();
      return await new Promise<string>((resolve, reject) => {
        let settled = false;
        let timeout: NodeJS.Timeout;
        const abort = () => finish(undefined, new Error('Desktop inference was cancelled'), true);
        const cleanup = () => {
          clearTimeout(timeout);
          signal.removeEventListener('abort', abort);
          if (this.pending?.id === id) this.pending = undefined;
        };
        const finish = (text?: string, failure?: Error, cancel = false) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (cancel) this.send({ type: 'cancel', id });
          if (failure) reject(failure);
          else resolve(text ?? '');
        };
        this.pending = { id, onProgress, finish };
        timeout = setTimeout(() => finish(undefined, new Error('Desktop inference timed out'), true), LOCAL_INFERENCE_LIMITS.timeoutMs);
        timeout.unref();
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) {
          abort();
          return;
        }
        this.send({ type: 'infer', id, system: input.system, prompt: input.prompt }, sendError => {
          if (sendError) finish(undefined, new Error('Desktop inference could not be delivered'));
        });
      });
    } finally {
      this.inferenceActive = false;
    }
  };

  close(code = 1001, reason = 'server closed'): void {
    this.disconnect(code, reason);
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (this.closed) return;
    if (isBinary) {
      this.disconnect(1003, 'text frames are required');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(frameText(data));
    } catch {
      this.disconnect(1007, 'invalid JSON frame');
      return;
    }
    const frame = parseDesktopFrame(parsed);
    if (!frame) {
      this.disconnect(1008, 'invalid inference frame');
      return;
    }
    if (frame.type === 'ready') {
      if (!this.ready) {
        this.ready = true;
        clearTimeout(this.readyTimer);
      }
      return;
    }
    if (!this.ready) {
      this.disconnect(1008, 'desktop is not ready');
      return;
    }
    const pending = this.pending;
    if (!pending || pending.id !== frame.id) return;
    if (frame.type === 'progress') {
      try {
        pending.onProgress?.(frame.characters);
      } catch {
        pending.finish(undefined, new Error('Desktop inference progress could not be delivered'), true);
      }
      return;
    }
    if (frame.type === 'error') {
      pending.finish(undefined, new Error('Desktop inference failed'));
      return;
    }
    if (Buffer.byteLength(frame.text) > LOCAL_INFERENCE_LIMITS.outputBytes) {
      pending.finish(undefined, new Error('Desktop inference result is too large'));
      this.disconnect(1009, 'inference result is too large');
      return;
    }
    pending.finish(frame.text);
  }

  private send(frame: StationInferenceFrame, callback?: (failure?: Error) => void): void {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      callback?.(new Error('Desktop inference is disconnected'));
      return;
    }
    try {
      this.socket.send(JSON.stringify(frame), failure => callback?.(failure));
    } catch {
      callback?.(new Error('Desktop inference could not be delivered'));
      this.disconnect(1011, 'socket send failed');
    }
  }

  private revalidate(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.revalidation) return this.revalidation;
    let current: Promise<boolean>;
    current = this.validateSession()
      .then(session => {
        if (this.closed) return false;
        if (
          !session ||
          session.ownerId !== this.session.ownerId ||
          session.sessionId !== this.session.sessionId ||
          !Number.isFinite(session.expiresAt) ||
          session.expiresAt <= Date.now()
        ) {
          this.disconnect(1008, 'owner session expired');
          return false;
        }
        this.expiresAt = session.expiresAt;
        clearTimeout(this.expiryTimer);
        this.expiryTimer = setTimeout(
          () => this.disconnect(1008, 'owner session expired'),
          Math.max(0, Math.min(this.expiresAt - Date.now(), 2_147_483_647)),
        );
        this.expiryTimer.unref();
        return true;
      })
      .catch(() => {
        this.disconnect(1011, 'owner session unavailable');
        return false;
      })
      .finally(() => {
        if (this.revalidation === current) this.revalidation = undefined;
      });
    this.revalidation = current;
    return current;
  }

  private heartbeatTick(): void {
    if (this.closed) return;
    if (this.expiresAt <= Date.now()) {
      this.disconnect(1008, 'owner session expired');
      return;
    }
    if (!this.heartbeatAlive) {
      this.disconnect(1011, 'socket heartbeat timed out');
      return;
    }
    this.heartbeatAlive = false;
    try {
      this.socket.ping();
    } catch {
      this.disconnect(1011, 'socket heartbeat failed');
      return;
    }
    void this.revalidate();
  }

  private disconnect(code: number, reason: string): void {
    if (this.closed) return;
    this.finish();
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      try {
        if (this.socket.readyState === WebSocket.OPEN) this.socket.close(code, reason);
        else this.socket.terminate();
      } catch {
        this.socket.terminate();
      }
      this.closeTimer = setTimeout(() => this.socket.terminate(), 1_000);
      this.closeTimer.unref();
    }
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.readyTimer);
    clearInterval(this.heartbeat);
    clearTimeout(this.expiryTimer);
    clearTimeout(this.closeTimer);
    this.pending?.finish(undefined, new Error('Desktop inference is disconnected'));
    this.pending = undefined;
    this.onClosed();
  }
}

const bridgeKey = (projectId: string, memberUserId: string | undefined) => JSON.stringify([projectId, memberUserId ?? null]);

/**
 * Keeps one authenticated Desktop connection per user and project. A capability reaches only the connection of the
 * user it is created for, so one user's request never runs on another user's device.
 */
export class LocalInferenceBridges {
  private readonly entries = new Map<string, LocalInferenceConnection>();
  private readonly calls = new Set<{ authorization: EventStreamAuthorization; abort(): void }>();

  get full() {
    return this.entries.size >= MAX_ACTIVE_CONNECTIONS;
  }

  /** `memberUserId` is absent for the owner. */
  has(projectId: string, memberUserId?: string) {
    return this.entries.has(bridgeKey(projectId, memberUserId));
  }

  attach(
    projectId: string,
    session: LocalInferenceSession,
    socket: WebSocket,
    validateSession: () => Promise<LocalInferenceSession | undefined>,
    memberUserId?: string,
  ) {
    const key = bridgeKey(projectId, memberUserId);
    const connection = new LocalInferenceConnection(session, socket, validateSession, () => {
      if (this.entries.get(key) === connection) this.entries.delete(key);
    });
    this.entries.set(key, connection);
  }

  /** With an MCP authorization, each call ends when that token expires or its token or grant is revoked. */
  forProject(projectId: string, authorization?: EventStreamAuthorization, memberUserId?: string): LocalInference | undefined {
    const connection = this.entries.get(bridgeKey(projectId, memberUserId));
    if (!connection?.isReady) return undefined;
    if (!authorization) return connection.infer;
    return async (input, signal, onProgress) => {
      const delay = authorization.expiresAt - Date.now();
      if (delay <= 0) throw new Error('Desktop inference authorization expired');
      if (signal.aborted) throw new Error('Desktop inference was cancelled');
      const controller = new AbortController();
      const abort = () => controller.abort();
      const call = { authorization, abort };
      const timer = setTimeout(abort, Math.min(delay, 2_147_483_647));
      signal.addEventListener('abort', abort, { once: true });
      this.calls.add(call);
      try {
        return await connection.infer(input, controller.signal, onProgress);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.calls.delete(call);
      }
    };
  }

  revokeCredential(revocation: CredentialRevocation): void {
    if (revocation.kind === 'session') this.revokeSession(revocation.sessionId);
    if (revocation.kind === 'member') this.revokeMember(revocation.memberUserId);
    for (const call of this.calls) {
      const { authorization } = call;
      if (
        (revocation.kind === 'oauth-token' && authorization.oauthTokenId === revocation.oauthTokenId) ||
        (revocation.kind === 'oauth-grant' && authorization.oauthGrantId === revocation.oauthGrantId) ||
        (revocation.kind === 'member' && authorization.memberUserId === revocation.memberUserId)
      ) {
        call.abort();
      }
    }
  }

  private revokeMember(userId: string): void {
    for (const entry of this.entries.values()) {
      if (entry.ownerId === userId) entry.close(1008, 'member access changed');
    }
  }

  revokeSession(sessionId: string): void {
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId) entry.close(1008, 'owner session revoked');
    }
  }

  close(): void {
    for (const entry of this.entries.values()) {
      entry.close(1001, 'server shutting down');
    }
    this.entries.clear();
  }
}
