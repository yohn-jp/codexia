// Manual measurement of manuscript saves alone and beside parallel MCP search/update on one large work (#2283).
// Not run by CI. Each dataset needs its own fresh disposable database.
//
//   node scripts/performance/mcp-load.mjs <dataset> <output-dir> [--revisions N] [--concurrency 0,1,4,8,16,32]
//                                         [--trials N] [--saves N] [--cycles N] [--save-interval-ms N]
//
// Every trial starts a new API process on its own copy of the seeded database, so earlier trials leave no saves,
// revisions or proposals behind. The script drops only the copies it created; the given database keeps the seed. `first` is the first request actually sent for an operation by each client in that
// process (and its first save); `reuse` is every later request. Saves are also separated by the load beside them.
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildIdentity, distribution, save, sourceIdentity } from './common.mjs';
import { generate } from './dataset.mjs';
import { parseMcpLoadArgs, phaseRecorder, saveLoad, summarizeAttempts } from './mcp-load-args.mjs';
import { databaseTarget, postgresFixture } from './postgres-fixture.mjs';

const options = parseMcpLoadArgs(process.argv.slice(2));
const databaseUrl = process.env.CODEXIA_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('CODEXIA_TEST_DATABASE_URL must select a disposable loopback codexia_perf_* database');
databaseTarget(databaseUrl);

const requirePersistence = createRequire(new URL('../../packages/persistence-postgres/package.json', import.meta.url));
const { Client: PgClient } = requirePersistence('pg');
const requireMcp = createRequire(new URL('../../modules/mcp/package.json', import.meta.url));
const { Client, StreamableHTTPClientTransport } = await import(requireMcp.resolve('@modelcontextprotocol/client'));

const REQUEST_TIMEOUT_MS = 60_000;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Run statements on the maintenance database; CREATE/DROP DATABASE cannot run inside the database itself. */
async function maintenance(...statements) {
  const url = new URL(databaseUrl);
  url.pathname = '/postgres';
  const client = new PgClient({ connectionString: url.href });
  await client.connect();
  try {
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

async function databaseState(connectionString, projectId) {
  const client = new PgClient({ connectionString });
  await client.connect();
  try {
    const result = await client.query(
      `SELECT (SELECT count(*) FROM document_revision WHERE project_id = $1) AS revisions,
              (SELECT version FROM project WHERE id = $1) AS project_version,
              pg_database_size(current_database()) AS database_bytes`,
      [projectId],
    );
    return Object.fromEntries(Object.entries(result.rows[0]).map(([key, value]) => [key, Number(value)]));
  } finally {
    await client.end();
  }
}

/** Append non-head history rows with full bodies up to the requested total, directly in PostgreSQL. */
async function addHistory(projectId, total) {
  const client = new PgClient({ connectionString: databaseUrl });
  await client.connect();
  try {
    const count = async sql => Number((await client.query(sql, [projectId])).rows[0].count);
    const existing = await count('SELECT count(*) FROM document_revision WHERE project_id = $1');
    const scenes = await count("SELECT count(*) FROM document WHERE project_id = $1 AND kind = 'scene'");
    let remaining = Math.max(0, total - existing);
    for (let generation = 1; remaining > 0; generation++) {
      const inserted = await client.query(
        `INSERT INTO document_revision (project_id, document_id, id, markdown, sha256, author_id, created_at)
         SELECT project_id, document_id, gen_random_uuid(), body, encode(sha256(convert_to(body, 'UTF8')), 'hex'),
                'performance-history', clock_timestamp() - make_interval(secs => $3::int)
         FROM (SELECT d.project_id, d.id AS document_id, r.markdown || E'\\n履歴' || $3::int AS body
               FROM document d JOIN document_revision r
                 ON r.project_id = d.project_id AND r.document_id = d.id AND r.id = d.head_revision_id
               WHERE d.project_id = $1 AND d.kind = 'scene' ORDER BY d.id LIMIT $2) AS source`,
        [projectId, Math.min(scenes, remaining), generation],
      );
      remaining -= inserted.rowCount;
    }
    await client.query('VACUUM (ANALYZE)');
    const size = await client.query(
      `SELECT count(*) AS revisions, pg_total_relation_size('document_revision') AS revision_relation_bytes,
              pg_database_size(current_database()) AS database_bytes
       FROM document_revision WHERE project_id = $1`,
      [projectId],
    );
    return Object.fromEntries(Object.entries(size.rows[0]).map(([key, value]) => [key, Number(value)]));
  } finally {
    await client.end();
  }
}

async function startServer(projectId, connectionString) {
  const child = fork(new URL('./mcp-load-server.mjs', import.meta.url), [projectId], {
    env: { ...process.env, CODEXIA_TEST_DATABASE_URL: connectionString },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  // Module logs are not evidence; keep only the tail to explain a failed start or crash.
  let errorTail = '';
  child.stderr.on('data', chunk => {
    errorTail = (errorTail + chunk).slice(-4000);
  });
  const ready = await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('exit', code => reject(new Error(`API process exited ${code}: ${errorTail}`)));
  });
  return {
    ...ready,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return false;
      const exited = once(child, 'exit');
      child.send('stop');
      await exited;
      return true;
    },
  };
}

function errorCode(error) {
  if (error.name === 'TimeoutError' || /timed? ?out/iu.test(error.message)) return 'timeout';
  return String(error.code ?? error.cause?.code ?? error.name);
}

async function trial({ concurrency, projectId, connectionString, sceneIds, target, attempts, trialIndex }) {
  const server = await startServer(projectId, connectionString);
  let updatesNotExecuted = 0;
  const record = async (operation, load, phase, action) => {
    const at = performance.now();
    let error, value;
    try {
      value = await action();
    } catch (failure) {
      error = errorCode(failure);
    }
    attempts.push({
      concurrency,
      trial: trialIndex,
      operation,
      load,
      phase,
      ms: performance.now() - at,
      ...(error === undefined ? {} : { error }),
    });
    return value;
  };
  const clients = [];
  let stopped;
  try {
    for (let index = 0; index < concurrency; index++) {
      const client = new Client({ name: 'codexia-mcp-load', version: '1' }, { versionNegotiation: { mode: 'auto' } });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`/mcp?projectId=${projectId}`, server.origin), {
          authProvider: { token: async () => server.mcpToken },
        }),
      );
      clients.push(client);
    }
    const call = async (client, name, args) => {
      const result = await client.callTool({ name, arguments: args }, { timeout: REQUEST_TIMEOUT_MS });
      const body = JSON.parse(result.content[0].text);
      if (result.isError || body.ok === false)
        throw Object.assign(new Error(name), { code: body.error?.code ?? body.code ?? 'tool_error' });
      return body;
    };
    const api = async (path, init) => {
      const response = await fetch(`${server.origin}/api/v1/persistence/projects/${projectId}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${server.ownerToken}`, ...init?.headers },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = await response.json();
      if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { code: body.code ?? `HTTP_${response.status}` });
      return body;
    };
    let activeWorkers = concurrency;
    const worker = async (client, index) => {
      const phaseOf = phaseRecorder();
      const request = (operation, action) => record(operation, 'mixed', phaseOf(operation), action);
      try {
        for (let cycle = 0; cycle < options.cycles; cycle++) {
          const sceneId = sceneIds[(trialIndex + index * options.cycles + cycle) % sceneIds.length];
          await request('mcp.search', () => call(client, 'search_lexical', { query: 'benchmarkneedle' }));
          const entity = await request('mcp.get_entity', () => call(client, 'get_entity', { id: sceneId }));
          if (!entity) {
            updatesNotExecuted++;
            continue;
          }
          await request('mcp.update_entity', () =>
            call(client, 'update_entity', {
              id: sceneId,
              base_revision: entity.data.revision,
              operation_id: randomUUID(),
              patch: { summary: `合成更新 ${randomUUID()}` },
            }),
          );
        }
      } finally {
        activeWorkers--;
      }
    };
    const saver = async () => {
      const phaseOf = phaseRecorder();
      // Keeps saving until every MCP worker has finished, so each MCP request runs beside an active author.
      for (let index = 0; index < options.saves || activeWorkers > 0; index++) {
        const insert = '\n追記。';
        const markdown = target.markdown + insert;
        const saved = await record('save', saveLoad(concurrency, activeWorkers), phaseOf('save'), () =>
          api(`/documents/${target.documentId}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', 'x-client-id': 'mcp-load', 'idempotency-key': randomUUID() },
            body: JSON.stringify({
              baseRevisionId: target.revisionId,
              // Appends at the end, the same edit as the serial API breakdown (#2282), so the two can be compared.
              changes: [{ fromUtf16: target.markdown.length, toUtf16: target.markdown.length, insert }],
              resultingSha256: sha256(markdown),
            }),
          }),
        );
        if (saved) Object.assign(target, { revisionId: saved.revision.id, markdown });
        else {
          // A timed-out save may still commit; continue from the stored head instead of conflicting forever.
          const current = await api(`/documents/${target.documentId}`);
          Object.assign(target, { revisionId: current.revision.id, markdown: current.revision.markdown });
        }
        // A pause between saves, so the saver behaves like autosave rather than a tight loop.
        await pause(options.saveIntervalMs);
      }
    };
    await Promise.all([saver(), ...clients.map(worker)]);
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    stopped = await server.stop();
  }
  if (!stopped) throw new Error(`API process crashed at concurrency ${concurrency}, trial ${trialIndex}`);
  return { updatesNotExecuted };
}

await mkdir(options.output); // fresh output directory only
const datasetPath = join(options.output, 'dataset');
const manifest = await generate(datasetPath, options.dataset);
const report = {
  schemaVersion: 2,
  status: 'running',
  source: sourceIdentity(),
  build: await buildIdentity(),
  node: process.version,
  cpu: { models: [...new Set(os.cpus().map(cpu => cpu.model))], logical: os.cpus().length },
  totalMemoryBytes: os.totalmem(),
  options: { ...options, requestTimeoutMs: REQUEST_TIMEOUT_MS },
  dataset: {
    id: manifest.datasetId,
    fixtureSha256: manifest.fixtureSha256,
    documents: manifest.documentCount,
    characters: manifest.characters ?? null,
    bodyBytes: manifest.documentBodyBytes,
  },
  attempts: [],
};
const output = join(options.output, 'mcp-load.json');
const database = databaseTarget(databaseUrl).database;
const trialDatabase = `${database}_trial`;
const trialUrl = new URL(databaseUrl);
trialUrl.pathname = `/${trialDatabase}`;
try {
  console.log(`Seeding ${options.dataset}`);
  const fixture = await postgresFixture(datasetPath);
  await fixture.persistence.close();
  report.persisted = fixture.inventory;
  const { server_version, shared_buffers, work_mem, poolMax } = fixture.database;
  report.database = { server_version, shared_buffers, work_mem, poolMax };
  report.history = await addHistory(fixture.project.id, options.revisions);
  const sceneIds = fixture.sceneRecords.map(row => row.document.id);
  const last = fixture.sceneRecords.at(-1);
  const seeded = { documentId: last.document.id, revisionId: last.revision.id, markdown: last.revision.markdown };
  report.trials = [];
  for (const concurrency of options.concurrency) {
    for (let trialIndex = 0; trialIndex < options.trials; trialIndex++) {
      console.log(`concurrency ${concurrency}, trial ${trialIndex + 1}/${options.trials}`);
      // Fails rather than reuses a database this run did not create, so only its own copy is ever dropped.
      await maintenance(`CREATE DATABASE "${trialDatabase}" TEMPLATE "${database}"`);
      try {
        const before = await databaseState(trialUrl.href, fixture.project.id);
        const { updatesNotExecuted } = await trial({
          concurrency,
          projectId: fixture.project.id,
          connectionString: trialUrl.href,
          sceneIds,
          target: { ...seeded },
          attempts: report.attempts,
          trialIndex,
        });
        const after = await databaseState(trialUrl.href, fixture.project.id);
        report.trials.push({ concurrency, trial: trialIndex, updatesNotExecuted, before, after });
      } finally {
        await maintenance(`DROP DATABASE "${trialDatabase}" WITH (FORCE)`);
      }
      report.summary = summarizeAttempts(report.attempts, distribution);
      await save(output, report);
    }
  }
  report.status = 'complete';
} catch (error) {
  report.status = 'NOT_CHECKED';
  report.error = { message: error.message, stack: error.stack };
  process.exitCode = 1;
} finally {
  report.summary = summarizeAttempts(report.attempts, distribution);
  await save(output, report);
  console.log(`${report.status}: ${output}`);
  if (report.error) console.error(report.error.stack);
}
