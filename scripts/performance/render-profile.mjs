// React render/commit and input-latency profile for the production Desktop build.
// Reuses the PostgreSQL API fixture server of the browser harness. Probes are injected into
// a disposable page only and never bundled into Core.
//
//   node scripts/performance/render-profile.mjs <dataset> <output.json> [--runs N]
//
// Component-level attribution needs component names; build with CODEXIA_PERF_UNMINIFIED=1
// (identical bundle graph, only `minify` off) to obtain them. Timing runs use the normal build.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { tsImport } from 'tsx/esm/api';
import { distribution, runConditions } from './common.mjs';
import { assertCompleteProfile, parseRenderProfileArgs } from './render-profile-args.mjs';

// The fixture imports app sources through `.js` specifiers, which only tsx resolves.
const { expectServerSaved, expectServerSaveFailure, manuscriptEditor, openManuscriptScene, selectManuscriptProject } = await tsImport(
  '../../tests/e2e/postgres-fixture.ts',
  import.meta.url,
);

const { dataset: datasetPathArg, output, runs } = parseRenderProfileArgs(process.argv.slice(2));
const datasetPath = resolve(datasetPathArg);
const dataset = JSON.parse(await readFile(join(datasetPath, 'dataset.json'), 'utf8'));
const scenarioScene = ['long-form', 'large-work'].includes(dataset.datasetId) ? 2 : 0; // 1 MiB scene, else 1 KiB
// Longest debounce of the deferred work (resume position: 400 ms local, 2 s server) plus margin.
const DEFERRED_SETTLE_MS = 2600;
const TYPED = 40,
  MOVES = 40,
  SELECTS = 40,
  COMPOSITIONS = 20,
  PROTECTED_INPUTS = 10;

const VIEWPORT = { width: 1440, height: 1000 };

function installRenderProbe() {
  const probe = { commits: [], renders: {}, active: false, longTasks: [], inputs: [], requests: [], draftWrites: [] };
  window.__render = probe;
  // Completion times of the device draft writes; only the clock is recorded, never the manuscript.
  const transaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args) {
    const tx = Reflect.apply(transaction, this, args);
    if (tx.mode === 'readwrite' && Array.from(tx.objectStoreNames).includes('persistenceDrafts'))
      tx.addEventListener('complete', () => probe.draftWrites.push(performance.now()));
    return tx;
  };
  const PERFORMED_WORK = 1;
  const nameOf = type =>
    !type
      ? '#host'
      : typeof type === 'string'
        ? type
        : type.displayName ||
          type.name ||
          (type.render && (type.render.displayName || type.render.name)) ||
          (type.type && (type.type.displayName || type.type.name)) ||
          '#anon';
  let id = 0;
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    checkDCE() {},
    inject() {
      return ++id;
    },
    onCommitFiberUnmount() {},
    onCommitFiberRoot(_id, root) {
      if (!probe.active) return;
      const names = {};
      const visit = fiber => {
        for (let f = fiber; f; f = f.sibling) {
          if (f.flags & PERFORMED_WORK && (f.tag === 0 || f.tag === 1 || f.tag === 11 || f.tag === 15 || f.tag === 14)) {
            const n = nameOf(f.type);
            names[n] = (names[n] ?? 0) + 1;
          }
          if (f.child && (f.subtreeFlags & PERFORMED_WORK || f.flags & PERFORMED_WORK || f.tag === 3)) visit(f.child);
        }
      };
      visit(root.current);
      probe.commits.push({ at: performance.now(), names });
      for (const [n, c] of Object.entries(names)) probe.renders[n] = (probe.renders[n] ?? 0) + c;
    },
  };
  try {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) if (probe.active) probe.longTasks.push(e.duration);
    }).observe({ type: 'longtask', buffered: false });
  } catch {
    /* reported absent */
  }
  for (const type of ['keydown', 'beforeinput']) {
    document.addEventListener(
      type,
      event => {
        // Keys, plus composition updates: CDP composition input raises no keydown.
        if (!probe.active || (type !== 'keydown' && event.inputType !== 'insertCompositionText')) return;
        if (!event.target.closest?.('.cm-content')) return;
        const start = performance.now(),
          row = { start };
        probe.inputs.push(row);
        // input -> next frame opportunity after the handlers settled
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            row.frameMs = performance.now() - start;
          }),
        );
      },
      true,
    );
  }
}

const server = fork(new URL('./server.mjs', import.meta.url), [datasetPath], {
  execArgv: [...process.execArgv, '--import', 'tsx'],
  stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
});
const report = {
  schemaVersion: 1,
  dataset: dataset.datasetId,
  node: process.version,
  runs,
  scene: scenarioScene,
  results: [],
  status: 'running',
};
let browser;
try {
  const ready = await new Promise((ok, fail) => {
    server.once('message', m => (m.ready ? ok(m) : fail(new Error(m.error ?? 'server failed'))));
    server.once('error', fail);
    server.once('exit', code => fail(new Error(`server exited ${code}`)));
  });
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CODEXIA_E2E_CHROMIUM ? { executablePath: process.env.CODEXIA_E2E_CHROMIUM } : {}),
  });
  report.browser = browser.version();
  report.conditions = await runConditions({ dataset, browserAssets: ready.browserAssets, viewport: VIEWPORT });
  const { signInAuthorBrowser, ownerSessionFixture } = await tsImport('../../tests/e2e/author-oauth-server.ts', import.meta.url);
  const scenes = ready.fixture.scenes,
    project = ready.fixture.project;
  const scene = scenes[scenarioScene],
    other = scenes[(scenarioScene + 1) % 3];

  for (let run = 0; run < runs; run++) {
    const context = await browser.newContext({ viewport: VIEWPORT });
    await context.addInitScript(installRenderProbe);
    const page = await context.newPage();
    page.setDefaultTimeout(60000);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    const cpuProfileOps = new Set((process.env.PERF_CPU_PROFILE_OPS ?? '').split(',').filter(Boolean));
    if (cpuProfileOps.size) await cdp.send('Profiler.enable');
    const requests = [];
    page.on('request', r => {
      const u = new URL(r.url());
      if (u.pathname.startsWith('/api/') && !r.url().endsWith('/events'))
        requests.push(`${r.method()} ${u.pathname.replace(/[0-9a-f-]{36}/gu, ':id')}`);
    });
    await page.goto(`${ready.origin}/desktop/`);
    await page.getByRole('heading', { name: 'Codexiaへサインイン' }).waitFor();
    await signInAuthorBrowser(page, ownerSessionFixture(ready.origin, ready.ownerSessionCookie), 'desktop', { continueCurrentPage: true });
    await selectManuscriptProject(page, project.id);
    await openManuscriptScene(page, scene);
    const editor = manuscriptEditor(page);
    await editor.focus();
    await page.waitForTimeout(1500);

    const metric = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
    const result = { run, ops: {} };
    async function op(name, action, { perEvent = 0 } = {}) {
      await page.waitForTimeout(600);
      await page.evaluate(() => {
        const p = window.__render;
        p.commits = [];
        p.renders = {};
        p.longTasks = [];
        p.inputs = [];
        p.active = true;
      });
      const requestStart = requests.length,
        before = await metric(),
        t0 = Date.now();
      const profiled = cpuProfileOps.has(name);
      if (profiled) await cdp.send('Profiler.start');
      await action();
      if (profiled) {
        const { profile } = await cdp.send('Profiler.stop');
        const byId = new Map(profile.nodes.map(n => [n.id, n]));
        const self = new Map();
        profile.samples.forEach((id, i) => {
          const dt = profile.timeDeltas[i] / 1000;
          self.set(id, (self.get(id) ?? 0) + dt);
        });
        const rows = new Map();
        for (const [id, ms] of self) {
          const f = byId.get(id).callFrame;
          const key = `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`;
          rows.set(key, (rows.get(key) ?? 0) + ms);
        }
        result.cpuProfiles ??= {};
        result.cpuProfiles[name] = [...rows]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 30)
          .map(([k, ms]) => [k, Math.round(ms)]);
      }
      const elapsed = Date.now() - t0;
      // Critical path: the operation interval. Deferred work (debounced resume position 400 ms / 2 s, projections) runs
      // afterwards; wait past the longest debounce so its total cost is inside the measurement, and report both.
      const critical = await metric();
      const criticalProbe = await page.evaluate(() => {
        const p = window.__render;
        return { commits: p.commits.length, renders: Object.values(p.renders).reduce((a, b) => a + b, 0) };
      });
      await page.waitForTimeout(DEFERRED_SETTLE_MS);
      const after = await metric();
      const data = await page.evaluate(() => {
        const p = window.__render;
        p.active = false;
        return structuredClone({ commits: p.commits, renders: p.renders, longTasks: p.longTasks, inputs: p.inputs });
      });
      const frames = data.inputs.map(i => i.frameMs).filter(Number.isFinite);
      result.ops[name] = {
        commits: data.commits.length,
        perEvent,
        commitsPerEvent: perEvent ? data.commits.length / perEvent : null,
        renders: data.renders,
        rendersTotal: Object.values(data.renders).reduce((a, b) => a + b, 0),
        // scriptDurationMs and commits/renders are totals including deferred work; critical* end with the operation.
        scriptDurationMs: (after.ScriptDuration - before.ScriptDuration) * 1000,
        criticalScriptDurationMs: (critical.ScriptDuration - before.ScriptDuration) * 1000,
        deferredScriptDurationMs: (after.ScriptDuration - critical.ScriptDuration) * 1000,
        criticalCommits: criticalProbe.commits,
        criticalRenders: criticalProbe.renders,
        taskDurationMs: (after.TaskDuration - before.TaskDuration) * 1000,
        layoutDurationMs: (after.LayoutDuration - before.LayoutDuration) * 1000,
        recalcStyleMs: (after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000,
        longTasks: data.longTasks.length,
        longTaskMaxMs: Math.max(0, ...data.longTasks),
        frameMs: frames.length ? distribution(frames) : null,
        wallMs: elapsed,
        requestSequence: requests.slice(requestStart),
        requests: requests.slice(requestStart).reduce((acc, r) => {
          acc[r] = (acc[r] ?? 0) + 1;
          return acc;
        }, {}),
      };
    }

    await op('idle', () => page.waitForTimeout(3000));
    await op(
      'typing',
      async () => {
        await editor.press('Control+End');
        for (let i = 0; i < TYPED; i++) {
          await page.keyboard.type(String.fromCharCode(97 + (i % 26)));
          await page.waitForTimeout(15);
        }
      },
      { perEvent: TYPED },
    );
    await op(
      'cursor-move',
      async () => {
        await editor.press('Control+Home');
        for (let i = 0; i < MOVES; i++) {
          await page.keyboard.press('ArrowRight');
          await page.waitForTimeout(15);
        }
      },
      { perEvent: MOVES },
    );
    await op(
      'selection-change',
      async () => {
        for (let i = 0; i < SELECTS; i++) {
          await page.keyboard.press('Shift+ArrowRight');
          await page.waitForTimeout(15);
        }
        await page.keyboard.press('ArrowRight');
      },
      { perEvent: SELECTS },
    );
    // Synthetic composition through CDP. A native IME on the supported Windows host is not exercised.
    await op(
      'ime-composition',
      async () => {
        await editor.press('Control+End');
        for (let i = 0; i < COMPOSITIONS; i++) {
          for (const text of ['に', 'にほ', 'にほん', '日本']) {
            await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
            await page.waitForTimeout(15);
          }
          await cdp.send('Input.insertText', { text: '日本' });
        }
      },
      { perEvent: COMPOSITIONS * 4 },
    );
    await expectServerSaved(page);

    // Show a hidden panel and hide it again, leaving the layout as it was.
    const menu = page.getByText('パネル一覧', { exact: true });
    await menu.click();
    const show = page.getByRole('button', { name: /を表示$/u }).first();
    const title = (await show.getAttribute('aria-label')).replace(/を表示$/u, '');
    await menu.click();
    const panelToggles = [];
    await op(
      'panel-toggle',
      async () => {
        for (const name of [`${title}を表示`, `${title}を隠す`, `${title}を表示`, `${title}を隠す`]) {
          const button = page.getByRole('button', { name, exact: true });
          if (!(await button.isVisible())) await menu.click();
          // Click to the second animation frame after it, matching the keyboard input probe.
          await page.evaluate(() => {
            window.__render.clickMs = undefined;
            document.addEventListener(
              'click',
              () => {
                const start = performance.now();
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => {
                    window.__render.clickMs = performance.now() - start;
                  }),
                );
              },
              { capture: true, once: true },
            );
          });
          await button.click();
          panelToggles.push(await (await page.waitForFunction(() => window.__render.clickMs)).jsonValue());
          await page.waitForTimeout(300);
        }
      },
      { perEvent: 4 },
    );
    result.panelToggleMs = panelToggles;
    if (await page.getByRole('button', { name: `${title}を表示`, exact: true }).isVisible()) await menu.click();

    // Input to device protection, apart from the server save: keydown until the next draft write completes.
    await editor.press('Control+End');
    const protection = [];
    for (let i = 0; i < PROTECTED_INPUTS; i++) {
      await expectServerSaved(page);
      await page.evaluate(() => {
        const p = window.__render;
        p.draftWrites = [];
        p.protectionStart = undefined;
        document.addEventListener(
          'keydown',
          () => {
            p.protectionStart = performance.now();
          },
          { capture: true, once: true },
        );
      });
      await page.keyboard.type('a');
      const written = await page.waitForFunction(() => {
        const p = window.__render;
        const done = p.draftWrites.find(at => at >= p.protectionStart);
        return done === undefined ? null : done - p.protectionStart;
      });
      protection.push(await written.jsonValue());
    }
    result.deviceProtectionMs = protection;

    await op('save-receipt', async () => {
      const response = page.waitForResponse(r => r.request().method() === 'PATCH' && /\/documents\//u.test(new URL(r.url()).pathname));
      const started = performance.now();
      await editor.press('Control+End');
      await page.keyboard.type(' 保存。');
      const r = await response;
      if (!r.ok()) throw new Error(`save failed ${r.status()}`);
      await expectServerSaved(page);
      result.saveReceiptMs = performance.now() - started;
    });
    // Save failure, then recovery, apart from the input path: the request never reaches the server.
    const saves = url => /\/documents\/[^/]+$/u.test(url.pathname);
    const abortSave = route => (route.request().method() === 'PATCH' ? route.abort('failed') : route.fallback());
    await page.route(saves, abortSave);
    const failureStart = performance.now();
    await editor.press('Control+End');
    await page.keyboard.type(' 失敗。');
    await expectServerSaveFailure(page);
    result.saveFailureVisibleMs = performance.now() - failureStart;
    await page.unroute(saves, abortSave);
    const recoveryStart = performance.now();
    await page.getByRole('button', { name: '保存結果を確認して再試行', exact: true }).click();
    await expectServerSaved(page);
    result.saveRecoveryMs = performance.now() - recoveryStart;
    await page.locator('.pg-save-state').evaluate(element => {
      element.open = false;
    });

    const switches = [];
    await op(
      'document-switch',
      async () => {
        for (let i = 0; i < 6; i++) {
          const target = i % 2 === 0 ? other : scene,
            t = performance.now();
          await openManuscriptScene(page, target);
          switches.push(performance.now() - t);
        }
      },
      { perEvent: 6 },
    );
    result.documentSwitchMs = switches;
    report.results.push(result);
    await context.close();
  }
  assertCompleteProfile(report);
  report.status = 'complete';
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
