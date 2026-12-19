import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import type { EventStreams } from '../event-streams.js';
import type { JobHistoryStore } from '../job-history-store.js';

const API_DRAIN_TIMEOUT_MS = 5_000;

// Fixed phase names and process-monotonic uptime only; no settings or request data.
export function startupMark(phase: string): void {
  console.info(`CODEXIA_API_STARTUP_V1 phase=${phase} uptime_ms=${Math.round(process.uptime() * 1000)}`);
}

/** Mutable server state shared by admission (draining), readiness handlers and the drain sequence. */
export interface ServerLifecycle {
  shuttingDown: boolean;
  activeRequests: number;
  started: boolean;
  closed: boolean;
  startupReadyObserved: boolean;
  startupRequestObserved: boolean;
  startupReadinessEntered: boolean;
}

export function createServerLifecycle(): ServerLifecycle {
  return {
    shuttingDown: false,
    activeRequests: 0,
    started: false,
    closed: false,
    startupReadyObserved: false,
    startupRequestObserved: false,
    startupReadinessEntered: false,
  };
}

/** Tracks the abort controllers of in-flight requests so the drain can cancel them. */
export interface RequestScopes {
  controllers: Set<AbortController>;
  signalFor: (request: IncomingMessage, response: ServerResponse) => AbortSignal;
}

export function createRequestScopes(): RequestScopes {
  const controllers = new Set<AbortController>();
  function signalFor(request: IncomingMessage, response: ServerResponse): AbortSignal {
    const controller = new AbortController();
    const abort = () => controller.abort(new Error('HTTP request was cancelled'));
    if (request.aborted || response.destroyed) {
      abort();
      return controller.signal;
    }
    controllers.add(controller);
    const cleanup = () => controllers.delete(controller);
    request.once('aborted', () => {
      abort();
      cleanup();
    });
    response.once('close', () => {
      if (!response.writableEnded) abort();
      cleanup();
    });
    response.once('finish', cleanup);
    return controller.signal;
  }
  return { controllers, signalFor };
}

/** Aborts host-owned asynchronous domain jobs, shuts the module runtime down once, then flushes job history. */
export function createRuntimeShutdown(deps: {
  runtime: { shutdown(): Promise<void> };
  asyncDomainJobControllers: ReadonlySet<AbortController>;
  unsubscribeJobLifecycle: () => void;
  unsubscribeCredentialRevocations?: () => void;
  jobHistory: Pick<JobHistoryStore, 'flush'>;
}): () => Promise<void> {
  let runtimeShutdownPromise: Promise<void> | undefined;
  return () => {
    runtimeShutdownPromise ??= Promise.resolve()
      .then(() => {
        for (const controller of deps.asyncDomainJobControllers) controller.abort(new Error('The API server is shutting down'));
        return deps.runtime.shutdown();
      })
      .finally(async () => {
        deps.unsubscribeJobLifecycle();
        deps.unsubscribeCredentialRevocations?.();
        await deps.jobHistory.flush();
      });
    return runtimeShutdownPromise;
  };
}

/** Replaces `server.close` with the drain sequence: stop admitting, cancel requests, close streams, runtime, then Fastify, within the deadline. */
export function installDrainingClose(
  server: Server,
  deps: {
    app: FastifyInstance;
    lifecycle: ServerLifecycle;
    requestScopes: RequestScopes;
    streams: { project: EventStreams; job: EventStreams };
    localInference: { close(): void };
    shutdownRuntime: () => Promise<void>;
  },
): void {
  const { app, lifecycle, requestScopes, streams, localInference, shutdownRuntime } = deps;
  server.once('listening', () => {
    lifecycle.started = true;
  });
  const nodeClose = server.close.bind(server);
  let closePromise: Promise<Error | undefined> | undefined;
  server.close = ((callback?: (error?: Error) => void): Server => {
    if (!closePromise) {
      lifecycle.closed = true;
      lifecycle.shuttingDown = true;
      localInference.close();
      let deadlineExpired = false;
      let drainTimer: NodeJS.Timeout | undefined;
      let resolveDeadline!: () => void;
      const deadline = new Promise<void>(resolveDeadlinePromise => {
        resolveDeadline = resolveDeadlinePromise;
      });
      const forceClose = () => {
        if (deadlineExpired) return;
        deadlineExpired = true;
        for (const controller of requestScopes.controllers) controller.abort(new Error('The API drain deadline expired'));
        server.closeAllConnections();
        resolveDeadline();
      };
      for (const controller of requestScopes.controllers) controller.abort(new Error('The API server is shutting down'));
      streams.project.close();
      streams.job.close();
      const nodeDrain = new Promise<Error | undefined>(resolveNode => nodeClose((error?: Error) => resolveNode(error)));
      const runtimeDrain = shutdownRuntime().then(
        () => undefined,
        (error: unknown) => {
          const failure = error instanceof Error ? error : new Error('Module runtime shutdown failed');
          console.error('Codexia module runtime shutdown failed', error);
          return failure;
        },
      );
      drainTimer = setTimeout(forceClose, API_DRAIN_TIMEOUT_MS);
      drainTimer.unref();
      closePromise = (async () => {
        let closeError: Error | undefined;
        const nodeOutcome = await Promise.race([nodeDrain.then(error => ({ error })), deadline.then(() => ({ timedOut: true as const }))]);
        if ('error' in nodeOutcome) closeError ??= nodeOutcome.error;
        const runtimeOutcome = await Promise.race([
          runtimeDrain.then(error => ({ error })),
          deadline.then(() => ({ timedOut: true as const })),
        ]);
        if ('error' in runtimeOutcome) closeError ??= runtimeOutcome.error;
        if (deadlineExpired || 'timedOut' in nodeOutcome || 'timedOut' in runtimeOutcome) {
          forceClose();
          console.warn(`Codexia API shutdown exceeded ${API_DRAIN_TIMEOUT_MS} ms; remaining HTTP connections were closed.`);
        }

        const appClose = app.close().then(
          () => undefined,
          (error: unknown) => {
            closeError ??= error instanceof Error ? error : new Error('Fastify shutdown failed');
          },
        );
        if (!deadlineExpired) {
          const appClosed = await Promise.race([appClose.then(() => true), deadline.then(() => false)]);
          if (!appClosed) {
            forceClose();
            closeError ??= new Error('API shutdown deadline expired');
          }
        }
        if (drainTimer) clearTimeout(drainTimer);
        return closeError;
      })().catch((error: unknown) => (error instanceof Error ? error : new Error('API shutdown failed')));
    }
    if (callback) void closePromise.then(error => callback(error));
    return server;
  }) as Server['close'];
}
