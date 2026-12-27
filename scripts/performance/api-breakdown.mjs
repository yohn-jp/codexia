// Correlate one API request's total time with pool wait, SQL, lock wait, JSON generation and response bytes.
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { httpContractSchemaController } from '../../packages/api/dist/http-contract.js';
import { createServer } from '../../packages/api/dist/server.js';
import { assertDisposableAuthFixtureDatabaseUrl, startBetterAuthFixture } from '../../packages/api/test/fixtures/better-auth-server.ts';
import { buildIdentity, distribution, sourceIdentity, writeNewJsonResult } from './common.mjs';
import { postgresFixture } from './postgres-fixture.mjs';
import { breakdown, createTrace, instrumentPg, instrumentSerializer, instrumentServer, startLockWaitSampler } from './request-trace.mjs';

const traceHeader = 'x-codexia-perf-trace';
const searchTerm = 'benchmarkneedle';

export function summarizeSamples(samples) {
  const operations = Object.groupBy(samples, sample => sample.operation);
  return Object.fromEntries(
    Object.entries(operations).map(([operation, rows]) => {
      const detailed = rows.filter(row => row.detailed);
      const baseline = rows.filter(row => !row.detailed);
      const metrics = Object.fromEntries(
        Object.keys(detailed[0] ?? {})
          .filter(key => !['operation', 'detailed', 'status'].includes(key))
          .map(key => [key, distribution(detailed.map(row => row[key]))]),
      );
      const baselineTotalMs = distribution(baseline.map(row => row.totalMs));
      return [
        operation,
        {
          metrics,
          instrumentation: {
            baselineTotalMs,
            p50OverheadMs: detailed.length && baseline.length ? metrics.totalMs.p50 - baselineTotalMs.p50 : null,
          },
        },
      ];
    }),
  );
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { runs: { type: 'string', default: '20' } } });
  const runs = Number(values.runs);
  const [datasetPath, output] = positionals;
  if (!datasetPath || !output || !Number.isInteger(runs) || runs < 1) {
    throw new Error('Usage: api-breakdown.mjs <dataset-dir> <output.json> [--runs N]');
  }
  const databaseUrl = process.env.CODEXIA_TEST_DATABASE_URL;
  assertDisposableAuthFixtureDatabaseUrl(databaseUrl);
  const { Client, Pool } = createRequire(new URL('../../packages/persistence-postgres/package.json', import.meta.url))('pg');
  instrumentPg({ Client, Pool });
  instrumentSerializer(httpContractSchemaController);

  const pending = new Map();
  const samples = [];
  let fixture, author, sampler, samplerResult;
  try {
    fixture = await postgresFixture(resolve(datasetPath));
    author = await startBetterAuthFixture({
      databaseUrl,
      domain: fixture,
      createApiServer: createServer,
      observeApiServer: server =>
        instrumentServer(
          server,
          request => pending.get(request.headers[traceHeader])?.trace,
          trace => [...pending.values()].find(entry => entry.trace === trace)?.finish(),
        ),
    });
    const intervalMs = Number(process.env.CODEXIA_PERF_LOCK_POLL_MS ?? 10);
    sampler = await startLockWaitSampler(Client, databaseUrl, intervalMs);
    const headers = { cookie: author.ownerSessionCookie(), origin: author.apiOrigin };
    const call = async (operation, path, { detailed, ...options } = {}) => {
      const id = randomUUID();
      const trace = operation && createTrace(operation, detailed);
      const finished = trace && new Promise(finish => pending.set(id, { trace, finish }));
      const start = performance.now();
      const response = await fetch(new URL(path, author.apiOrigin), {
        ...options,
        headers: { ...headers, ...options.headers, ...(trace ? { [traceHeader]: id } : {}) },
        signal: AbortSignal.timeout(60_000),
      });
      const body = await response.json();
      const clientMs = performance.now() - start;
      if (!response.ok) throw new Error(`${operation ?? 'setup'} request failed: HTTP ${response.status} ${body.code ?? ''}`);
      if (trace) {
        await finished;
        pending.delete(id);
        samples.push({ operation, detailed, ...breakdown(trace), clientMs });
      }
      return body;
    };

    const projectId = fixture.project.id;
    const documentPath = `/api/v1/persistence/projects/${projectId}/documents/${fixture.historyTarget.document.id}`;
    const searchPath = `/api/projects/${projectId}/search?q=${searchTerm}`;
    // One sequence of the measured requests. Without `detailed` it only warms caches and is not recorded.
    const sequence = async (run, detailed) => {
      const measured = operation => (detailed === undefined ? undefined : operation);
      const { revision } = await call(undefined, documentPath);
      // Append at the end, so that this serial run and a concurrent load save the same kind of edit.
      const insert = `\nSynthetic breakdown save ${run}.`;
      const end = revision.markdown.length;
      await call(measured('save'), documentPath, {
        detailed,
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-client-id': 'performance-harness' },
        body: JSON.stringify({
          baseRevisionId: revision.id,
          changes: [{ fromUtf16: end, toUtf16: end, insert }],
          resultingSha256: createHash('sha256')
            .update(revision.markdown + insert)
            .digest('hex'),
        }),
      });
      await call(measured('get'), documentPath, { detailed });
      await call(measured('search.after-save'), searchPath, { detailed });
      await call(measured('search.repeat'), searchPath, { detailed });
    };
    await sequence('warm-up');
    for (let run = 0; run < runs * 2; run++) {
      // Traced and baseline requests take turns going first, so data growth and position favor neither.
      await sequence(run, run % 4 === 0 || run % 4 === 3);
    }
  } finally {
    try {
      samplerResult = await sampler?.stop();
    } finally {
      try {
        await author?.close();
      } finally {
        await fixture?.persistence.close();
      }
    }
  }

  await writeNewJsonResult(output, {
    schemaVersion: 1,
    source: sourceIdentity(),
    build: await buildIdentity(),
    node: process.version,
    dataset: fixture.inventory,
    database: { serverVersion: fixture.database.server_version, poolMax: fixture.database.poolMax },
    conditions: {
      runs,
      concurrency: 1,
      warmUp: 'one unrecorded sequence; traced and baseline sequences alternate which goes first',
      lockWait: 'sampled from pg_stat_activity on a separate connection; included in sqlMs; short waits can be missed',
      lockSamplingErrors: samplerResult.errors,
      segments: 'poolWaitMs, sqlMs, jsonMs and sendMs are wall-clock unions; overlapMs is the time counted by more than one of them',
      sendMs: 'response end until handed to the operating system; network transfer is outside this measurement',
      sql: 'every client the request used, including authentication; round trip includes driver row decoding',
    },
    operations: summarizeSamples(samples),
    samples,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
