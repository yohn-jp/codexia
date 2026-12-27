import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  breakdown,
  createTrace,
  instrumentPg,
  instrumentSerializer,
  instrumentServer,
  runTraced,
  startLockWaitSampler,
  unionMs,
} from './request-trace.mjs';

// One connection shared by all requests, released from whichever request holds it, as a saturated pg pool does.
class Pool {
  waiting = [];
  busy = false;
  connect(callback) {
    const lease = () =>
      callback(null, new Client(), () => {
        this.busy = false;
        this.waiting.shift()?.();
      });
    const start = () => {
      this.busy = true;
      queueMicrotask(lease);
    };
    if (this.busy) this.waiting.push(start);
    else start();
  }
}
class Client {
  processID = 1;
  async query() {
    await delay(20);
  }
}
instrumentPg({ Client, Pool });
const schemaController = { compilersFactory: { buildSerializer: () => () => data => JSON.stringify(data) } };
instrumentSerializer(schemaController);
const serialize = schemaController.compilersFactory.buildSerializer()({});

test('union counts overlapping and nested intervals once', () => {
  assert.equal(
    unionMs([
      [5, 8],
      [0, 4],
      [2, 6],
      [3, 4],
      [10, 11],
    ]),
    9,
  );
});

test('concurrent requests keep their own pool wait, SQL, JSON and bytes, also across a late request body', async () => {
  const pool = new Pool();
  const traces = new Map();
  let completed = 0;
  const { promise: allFinished, resolve } = Promise.withResolvers();
  const server = instrumentServer(
    createServer((request, response) => {
      request.resume();
      request.once('end', () =>
        pool.connect(async (_, client, release) => {
          await client.query('SELECT secret');
          release();
          response.end(serialize({ body: '原稿' }));
        }),
      );
    }),
    request => {
      const trace = createTrace(request.url.slice(1), request.url !== '/baseline');
      traces.set(trace.operation, trace);
      return trace;
    },
    () => ++completed === 3 && resolve(),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = path => {
    const body = new ReadableStream({
      async start(controller) {
        await delay(5);
        controller.enqueue(new TextEncoder().encode('{}'));
        controller.close();
      },
    });
    return fetch(`${origin}/${path}`, { method: 'POST', body, duplex: 'half' }).then(response => response.text());
  };
  try {
    await Promise.all([post('first'), post('second'), post('baseline')]);
    await allFinished;
  } finally {
    server.close();
  }
  const results = ['first', 'second'].map(name => breakdown(traces.get(name)));
  for (const result of results) {
    assert.equal(result.sqlCount, 1);
    assert.equal(result.jsonCount, 1);
    assert.equal(result.responseBytes, Buffer.byteLength(JSON.stringify({ body: '原稿' })));
    assert.ok(result.sqlMs >= 15 && result.totalMs >= result.sqlMs);
    assert.doesNotMatch(JSON.stringify(result), /原稿|secret/u);
  }
  assert.ok(Math.max(...results.map(result => result.poolWaitMs)) >= 15, 'the queued request waited for the connection');
  assert.deepEqual(Object.keys(breakdown(traces.get('baseline'))), ['totalMs', 'status', 'responseBytes']);
});

test('lock waits of parallel connections are counted once and stay within the SQL time', async () => {
  let waiting = true;
  class Monitor {
    async connect() {}
    async end() {}
    async query(_, [pids]) {
      return { rows: waiting ? pids.map(pid => ({ pid })) : [] };
    }
  }
  const sampler = await startLockWaitSampler(Monitor, '', 5);
  const measure = async () => {
    const trace = createTrace('parallel');
    trace.startMs = performance.now();
    await runTraced(trace, () => Promise.all([11, 12].map(pid => Object.assign(new Client(), { processID: pid }).query())));
    trace.endMs = performance.now();
    return breakdown(trace);
  };
  try {
    const blocked = await measure();
    assert.ok(blocked.lockWaitMs > 0);
    assert.ok(blocked.lockWaitMs <= blocked.sqlMs, `${blocked.lockWaitMs} > ${blocked.sqlMs}`);
    waiting = false;
    assert.equal((await measure()).lockWaitMs, 0);
  } finally {
    await sampler.stop();
  }
});

test('a lock wait is charged to the query running on the backend, not to the one queued behind it', async () => {
  let running;
  class SharedClient {
    processID = 21;
    query(name) {
      this.tail = Promise.resolve(this.tail).then(async () => {
        running = name;
        await delay(30);
        running = undefined;
      });
      return this.tail;
    }
  }
  class Monitor {
    async connect() {}
    async end() {}
    async query(_, [pids]) {
      return { rows: running === 'blocked' ? pids.map(pid => ({ pid })) : [] };
    }
  }
  instrumentPg({ Client: SharedClient, Pool: class {} });
  const sampler = await startLockWaitSampler(Monitor, '', 5);
  const client = new SharedClient();
  const traced = name => {
    const trace = createTrace(name);
    trace.startMs = performance.now();
    const done = runTraced(trace, () => client.query(name)).then(() => {
      trace.endMs = performance.now();
      return breakdown(trace);
    });
    return done;
  };
  try {
    const [blocked, behind] = await Promise.all([traced('blocked'), traced('behind')]);
    assert.ok(blocked.lockWaitMs > 0);
    assert.equal(behind.lockWaitMs, 0);
  } finally {
    await sampler.stop();
  }
});

test('the segments, their overlap and the remainder add up to the request time', () => {
  const trace = createTrace('sum');
  Object.assign(trace, { startMs: 100, endMs: 200 });
  trace.intervals.pool.push([90, 110]);
  trace.intervals.sql.push([105, 150], [120, 160]);
  trace.intervals.json.push([155, 170]);
  trace.intervals.send.push([190, 200]);
  const { poolWaitMs, sqlMs, jsonMs, sendMs, overlapMs, otherMs } = breakdown(trace);
  assert.deepEqual(
    { poolWaitMs, sqlMs, jsonMs, sendMs, overlapMs, otherMs },
    { poolWaitMs: 10, sqlMs: 55, jsonMs: 15, sendMs: 10, overlapMs: 10, otherMs: 20 },
  );
});
