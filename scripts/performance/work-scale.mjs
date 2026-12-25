// Manual measurement of opening and exporting one work (#1728). Not run by CI.
//
//   node scripts/performance/work-scale.mjs <dataset-dir> <output.json> [--runs N]
//
// Each run signs in with a fresh browser context, then loads the work's scene URL: from that
// navigation until the editor is usable. Static assets are cached, the app state and IndexedDB
// drafts are empty, and the database buffers and API process stay warm. Both export formats are
// then downloaded.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from '@playwright/test';
import { tsImport } from 'tsx/esm/api';
import { distribution, runConditions } from './common.mjs';
import { parseRenderProfileArgs } from './render-profile-args.mjs';

// The fixture imports app sources through `.js` specifiers, which only tsx resolves.
const { manuscriptEditor } = await tsImport('../../tests/e2e/postgres-fixture.ts', import.meta.url);

const { dataset: datasetPathArg, output, runs } = parseRenderProfileArgs(process.argv.slice(2));
const datasetPath = resolve(datasetPathArg);
const dataset = JSON.parse(await readFile(join(datasetPath, 'dataset.json'), 'utf8'));
const VIEWPORT = { width: 1440, height: 1000 };
const report = {
  schemaVersion: 1,
  dataset: dataset.datasetId,
  node: process.version,
  cpu: { models: [...new Set(os.cpus().map(cpu => cpu.model))], logical: os.cpus().length },
  totalMemoryBytes: os.totalmem(),
  runs,
  opens: [],
  exports: [],
  failures: [],
  status: 'running',
};
const server = fork(new URL('./server.mjs', import.meta.url), [datasetPath], {
  execArgv: [...process.execArgv, '--import', 'tsx'],
  stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
});

async function stats() {
  const next = once(server, 'message');
  server.send('stats');
  return (await next)[0];
}
// Linux only: "5" resets the peak RSS, so VmHWM afterwards is the peak of the measured operation.
const resetServerPeak = () => writeFile(`/proc/${server.pid}/clear_refs`, '5');
async function serverMemory() {
  const status = await readFile(`/proc/${server.pid}/status`, 'utf8');
  const bytes = key => Number(status.match(new RegExp(`^${key}:\\s+(\\d+)`, 'mu'))[1]) * 1024;
  return { rssBytes: bytes('VmRSS'), peakRssBytes: bytes('VmHWM') };
}
async function measured(action) {
  await resetServerPeak();
  const memoryBefore = await serverMemory();
  const before = await stats();
  const start = performance.now();
  const value = await action();
  const ms = performance.now() - start;
  const memory = await serverMemory();
  const after = await stats();
  const delta = key => after.counts[key] - before.counts[key];
  const requests = after.requests.slice(before.requests.length);
  return {
    ...value,
    ms,
    sqlQueries: delta('pgQueries'),
    sqlRows: delta('pgRows'),
    sqlResultBytes: delta('pgResultBytes'),
    apiRequests: requests.length,
    apiResponseBytes: requests.reduce((sum, row) => sum + row.responseBytes, 0),
    serverCpuMs: (after.cpu.user + after.cpu.system - before.cpu.user - before.cpu.system) / 1000,
    serverRssBeforeBytes: memoryBefore.rssBytes,
    serverPeakRssBytes: memory.peakRssBytes,
  };
}

// The event stream never closes, so "network idle" is every other request finished and 500 ms of quiet.
function trackRequests(page) {
  const pending = new Set();
  let last = performance.now();
  const streaming = request => request.resourceType() === 'eventsource' || new URL(request.url()).pathname.endsWith('/events');
  page.on('request', request => {
    if (streaming(request)) return;
    pending.add(request);
    last = performance.now();
  });
  const done = request => {
    if (pending.delete(request)) last = performance.now();
  };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  return async () => {
    const deadline = performance.now() + 120000;
    while (pending.size || performance.now() - last < 500) {
      if (performance.now() > deadline) throw new Error(`Requests did not settle: ${[...pending].map(r => r.url()).join(', ')}`);
      await page.waitForTimeout(100);
    }
  };
}

let browser;
try {
  const ready = await new Promise((ok, fail) => {
    server.once('message', m => (m.ready ? ok(m) : fail(new Error(m.error ?? 'server failed'))));
    server.once('error', fail);
    server.once('exit', code => fail(new Error(`server exited ${code}`)));
  });
  report.conditions = await runConditions({ dataset, browserAssets: ready.browserAssets, viewport: VIEWPORT });
  report.fixture = { persisted: ready.fixture.persisted, database: ready.fixture.database };
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CODEXIA_E2E_CHROMIUM ? { executablePath: process.env.CODEXIA_E2E_CHROMIUM } : {}),
  });
  report.browser = browser.version();
  const { signInAuthorBrowser, ownerSessionFixture } = await tsImport('../../tests/e2e/author-oauth-server.ts', import.meta.url);
  const { project, scenes } = ready.fixture;

  for (let run = 0; run < runs; run++) {
    const context = await browser.newContext({ viewport: VIEWPORT });
    const page = await context.newPage();
    page.setDefaultTimeout(120000);
    const settle = trackRequests(page);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await page.goto(`${ready.origin}/desktop/`);
    await page.getByRole('heading', { name: 'Codexiaへサインイン' }).waitFor();
    await signInAuthorBrowser(page, ownerSessionFixture(ready.origin, ready.ownerSessionCookie), 'desktop', { continueCurrentPage: true });
    await settle();
    await page.goto('about:blank');
    const requestsBefore = (await stats()).requests.length;
    const open = await measured(async () => {
      await page.goto(`${ready.origin}/desktop/projects/${project.id}/scenes/${scenes[0].id}`);
      await manuscriptEditor(page).waitFor();
      await page.getByRole('heading', { name: scenes[0].title, exact: true }).waitFor();
      return {};
    });
    // Deferred reads (evidence, projections) finish after the editor is usable; they are reported separately.
    const settleStart = performance.now();
    await settle();
    const settledMs = open.ms + performance.now() - settleStart - 500;
    // Everything the open requested, including the deferred reads.
    const opened = (await stats()).requests.slice(requestsBefore).map(row => ({
      path: `${row.method} ${row.path.replace(/[0-9a-f-]{36}/gu, ':id')}`,
      ms: row.ms,
      responseBytes: row.responseBytes,
      status: row.status,
    }));
    await cdp.send('HeapProfiler.collectGarbage');
    const metrics = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
    const rejected = opened.filter(row => row.status >= 400);
    if (rejected.length)
      report.failures.push({
        name: 'open',
        run,
        status: 'failed',
        message: rejected.map(row => `${row.path} ${row.status}`).join(', '),
      });
    report.opens.push({
      run,
      status: rejected.length ? 'failed' : 'complete',
      ...open,
      settledMs,
      settledRequests: opened,
      browserHeapBytes: metrics.JSHeapUsedSize,
      domNodes: metrics.Nodes,
    });
    await context.close();
  }

  const base = `${ready.origin}/api/v1/persistence/projects/${project.id}`;
  for (const [format, path] of [
    ['json', 'archive'],
    ['zip', 'open-export'],
  ]) {
    for (let run = 0; run < runs; run++) {
      const sample = await measured(async () => {
        const response = await fetch(`${base}/${path}`, { headers: { cookie: ready.ownerSessionCookie, origin: ready.origin } });
        const body = await response.arrayBuffer();
        return response.ok
          ? { httpStatus: response.status, bytes: body.byteLength }
          : { httpStatus: response.status, error: Buffer.from(body).toString('utf8') };
      });
      const status = sample.error === undefined ? 'complete' : 'failed';
      if (status === 'failed') report.failures.push({ name: format, run, status, message: `HTTP ${sample.httpStatus}: ${sample.error}` });
      report.exports.push({ format, run, status, ...sample });
    }
  }
  // Only successful samples are summarized; with none there is no value to report.
  const summarize = (samples, extra) => {
    const rows = samples.filter(row => row.status === 'complete');
    const counts = { ms: distribution(rows.map(row => row.ms)), failed: samples.length - rows.length };
    if (!rows.length) return counts;
    const max = value => Math.max(...rows.map(value));
    return {
      ...counts,
      sqlQueries: max(row => row.sqlQueries),
      apiResponseBytes: max(row => row.apiResponseBytes),
      sqlResultBytes: max(row => row.sqlResultBytes),
      serverPeakRssBytes: max(row => row.serverPeakRssBytes),
      serverPeakRssGrowthBytes: max(row => row.serverPeakRssBytes - row.serverRssBeforeBytes),
      ...extra(rows, max),
    };
  };
  report.summaries = {
    open: summarize(report.opens, (rows, max) => ({
      settledMs: distribution(rows.map(row => row.settledMs)),
      settledResponseBytes: max(row => row.settledRequests.reduce((sum, item) => sum + item.responseBytes, 0)),
      browserHeapBytes: max(row => row.browserHeapBytes),
    })),
    ...Object.fromEntries(
      ['json', 'zip'].map(format => [
        format,
        summarize(
          report.exports.filter(row => row.format === format),
          (_, max) => ({ bytes: max(row => row.bytes) }),
        ),
      ]),
    ),
  };
  report.status = report.failures.length ? 'failed' : 'complete';
  if (report.failures.length) process.exitCode = 1;
} catch (error) {
  report.status = 'failed';
  report.error = { message: error.message, stack: error.stack };
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (server.connected) {
    const exited = once(server, 'exit');
    server.send('stop');
    await exited;
  }
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
}
