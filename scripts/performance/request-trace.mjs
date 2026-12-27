// Benchmark-process-only request correlation. A trace holds times, counts and sizes; never SQL, URLs or bodies.
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

const traces = new AsyncLocalStorage();
// pg runs one query at a time per backend: each queue holds the issued queries, the running one first.
const backendQueries = new Map();
const segments = ['pool', 'sql', 'json', 'send'];

/** `detailed: false` records only the total, as the baseline for the instrumentation's own cost. */
export function createTrace(operation, detailed = true) {
  return {
    operation,
    detailed,
    startMs: 0,
    endMs: 0,
    status: 0,
    responseBytes: 0,
    sqlCount: 0,
    sqlErrors: 0,
    lockWaits: [],
    jsonCount: 0,
    intervals: Object.fromEntries(segments.map(name => [name, []])),
  };
}

export const runTraced = (trace, work) => traces.run(trace, work);

const current = () => {
  const trace = traces.getStore();
  return trace?.detailed ? trace : undefined;
};

// pg settles queued work from another request's stack; every callback, traced or not, keeps its caller's context.
function keepContext(args) {
  const index = args.findLastIndex(value => typeof value === 'function');
  if (index >= 0) args[index] = AsyncResource.bind(args[index]);
}

/** Run `call` and pass the settlement to `done`, for both the callback and the promise form of a pg method. */
function observe(target, method, args, done) {
  const index = args.findLastIndex(value => typeof value === 'function');
  if (index >= 0) {
    const callback = args[index];
    args[index] = function (error, ...values) {
      done(error);
      return Reflect.apply(callback, this, [error, ...values]);
    };
    return Reflect.apply(method, target, args);
  }
  let result;
  try {
    result = Reflect.apply(method, target, args);
  } catch (error) {
    done(error);
    throw error;
  }
  if (typeof result?.then !== 'function') {
    done();
    return result;
  }
  return result.then(
    value => {
      done();
      return value;
    },
    error => {
      done(error);
      throw error;
    },
  );
}

export function instrumentPg({ Client, Pool }) {
  const { connect } = Pool.prototype;
  Pool.prototype.connect = function (...args) {
    keepContext(args);
    const trace = current();
    if (!trace) return Reflect.apply(connect, this, args);
    const start = performance.now();
    return observe(this, connect, args, () => trace.intervals.pool.push([start, performance.now()]));
  };
  const { query } = Client.prototype;
  Client.prototype.query = function (...args) {
    keepContext(args);
    const trace = current();
    const start = performance.now();
    // Untraced queries are queued too: a wait observed while one runs must not be charged to the query behind it.
    const queued = { runningSince: start, waits: [] };
    const queue = backendQueries.get(this.processID) ?? [];
    backendQueries.set(this.processID, queue);
    queue.push(queued);
    return observe(this, query, args, error => {
      const end = performance.now();
      const running = queue[0] === queued;
      queue.splice(queue.indexOf(queued), 1);
      if (running && queue.length) queue[0].runningSince = end;
      if (!queue.length) backendQueries.delete(this.processID);
      if (!trace) return;
      trace.sqlCount++;
      if (error) trace.sqlErrors++;
      trace.intervals.sql.push([start, end]);
      for (const [from, to] of queued.waits) {
        const since = Math.max(from, queued.runningSince);
        const until = Math.min(to, end);
        if (until > since) trace.lockWaits.push([since, until]);
      }
    });
  };
}

/** Time the compiled response serializers; routes without a response schema fall back to the reply serializer. */
export function instrumentSerializer(schemaController) {
  const factory = schemaController.compilersFactory;
  const { buildSerializer } = factory;
  factory.buildSerializer = (...options) => {
    const build = buildSerializer(...options);
    return route => {
      const serialize = build(route);
      return data => timeJson(() => serialize(data));
    };
  };
}

function timeJson(serialize) {
  const trace = current();
  if (!trace) return serialize();
  const start = performance.now();
  try {
    return serialize();
  } finally {
    trace.jsonCount++;
    trace.intervals.json.push([start, performance.now()]);
  }
}

/** `begin` selects the trace of a request, or undefined to leave the request unobserved. */
export function instrumentServer(server, begin, finished) {
  const { emit } = server;
  server.emit = function (event, ...args) {
    const [request, response] = args;
    const trace = event === 'request' ? begin(request) : undefined;
    if (!trace) return Reflect.apply(emit, this, [event, ...args]);
    return runTraced(trace, () => {
      // Body chunks arrive on the socket's context; keep the handler that follows them in the request's.
      request.emit = AsyncResource.bind(request.emit, 'PerfRequest', request);
      const { write, end } = response;
      const count = chunk => {
        if (typeof chunk === 'string' || ArrayBuffer.isView(chunk)) trace.responseBytes += Buffer.byteLength(chunk);
      };
      let endStart;
      response.write = function (chunk, ...rest) {
        count(chunk);
        return Reflect.apply(write, this, [chunk, ...rest]);
      };
      response.end = function (chunk, ...rest) {
        count(chunk);
        endStart ??= performance.now();
        return Reflect.apply(end, this, [chunk, ...rest]);
      };
      response.once('finish', () => {
        trace.endMs = performance.now();
        trace.status = response.statusCode;
        if (trace.detailed && endStart !== undefined) trace.intervals.send.push([endStart, trace.endMs]);
        finished(trace);
      });
      trace.startMs = performance.now();
      return Reflect.apply(emit, this, [event, ...args]);
    });
  };
  return server;
}

/** Wall-clock time covered by at least one interval. */
export function unionMs(intervals) {
  let total = 0;
  let covered = -Infinity;
  for (const [start, end] of [...intervals].sort((left, right) => left[0] - right[0])) {
    if (end <= covered) continue;
    total += end - Math.max(start, covered);
    covered = end;
  }
  return total;
}

export function breakdown(trace) {
  const total = { totalMs: trace.endMs - trace.startMs, status: trace.status, responseBytes: trace.responseBytes };
  if (!trace.detailed) return total;
  // Only the part inside the request counts, so that the segments and the remainder add up to the total.
  const within = intervals =>
    intervals.flatMap(([start, end]) => {
      const from = Math.max(start, trace.startMs);
      const to = Math.min(end, trace.endMs);
      return to > from ? [[from, to]] : [];
    });
  const [poolWaitMs, sqlMs, jsonMs, sendMs] = segments.map(name => unionMs(within(trace.intervals[name])));
  const covered = unionMs(within(segments.flatMap(name => trace.intervals[name])));
  return {
    ...total,
    poolWaitMs,
    sqlCount: trace.sqlCount,
    sqlErrors: trace.sqlErrors,
    sqlMs,
    lockWaitMs: unionMs(within(trace.lockWaits)),
    jsonCount: trace.jsonCount,
    jsonMs,
    sendMs,
    otherMs: total.totalMs - covered,
    // Time shared between different segments; parallel intervals of one segment are already counted once.
    overlapMs: poolWaitMs + sqlMs + jsonMs + sendMs - covered,
  };
}

/** Attribute observed PostgreSQL lock waits to the query running on that backend. Short waits can be missed. */
export async function startLockWaitSampler(Client, connectionString, intervalMs) {
  if (!Number.isInteger(intervalMs) || intervalMs < 5 || intervalMs > 1000) {
    throw new Error('CODEXIA_PERF_LOCK_POLL_MS must be an integer from 5 to 1000');
  }
  const monitor = new Client({ connectionString });
  await monitor.connect();
  let pending;
  let previous = performance.now();
  let errors = 0;
  const sample = async () => {
    const since = previous;
    const now = performance.now();
    previous = now;
    const observed = new Map([...backendQueries].map(([pid, queue]) => [pid, queue[0]]));
    if (!observed.size) return;
    const result = await monitor.query(
      `SELECT pid FROM pg_stat_activity
       WHERE datname = current_database() AND pid = ANY($1::int[]) AND wait_event_type = 'Lock'`,
      [[...observed.keys()]],
    );
    for (const { pid } of result.rows) observed.get(pid).waits.push([since, now]);
  };
  const timer = setInterval(() => {
    pending ??= sample()
      .catch(() => {
        errors++;
      })
      .finally(() => {
        pending = undefined;
      });
  }, intervalMs);
  return {
    async stop() {
      clearInterval(timer);
      await pending;
      await monitor.end();
      return { errors };
    },
  };
}
