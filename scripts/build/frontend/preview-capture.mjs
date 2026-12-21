import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const desktop = { width: 1440, height: 900 };
const narrow = { width: 1024, height: 768 };
const sameOriginOnly = (context, origin) =>
  context.route('**/*', route => (new URL(route.request().url()).origin === origin ? route.continue() : route.abort()));

export async function createCaptureDirectory(artifactDir, profile) {
  let directory = await realpath(join(artifactDir, '..', '..'));
  for (const segment of ['artifacts', 'ui-preview', 'captures']) {
    directory = join(directory, segment);
    // Walk trusted names one at a time; never create descendants through a link or Windows junction.
    const entry = await lstat(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!entry) await mkdir(directory);
    else if (!entry.isDirectory() || entry.isSymbolicLink())
      throw new Error('Capture output requires real directories inside the checkout');
  }
  return mkdtemp(join(directory, `${profile}-`));
}

async function renderSheets(browser, directory, screens, shouldStop) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    for (const group of new Set(screens.map(screen => screen.group))) {
      const items = screens.filter(screen => screen.group === group);
      for (let start = 0; start < items.length; start += 6) {
        if (shouldStop()) return;
        const batch = await Promise.all(
          items.slice(start, start + 6).map(async screen => ({
            title: screen.title,
            status: screen.status,
            image: screen.file ? (await readFile(join(directory, screen.file))).toString('base64') : null,
          })),
        );
        await page.setContent(`<!doctype html><html lang="ja"><meta charset="utf-8"><style>
          body{background:#e9edf3;color:#152334;margin:24px;font:16px system-ui,sans-serif}
          main{display:grid;grid-template-columns:repeat(2,1fr);gap:16px}
          figure{background:white;margin:0;padding:12px;border-radius:6px}
          figcaption{font-weight:650;margin-bottom:8px}
          img{width:100%;display:block}
        </style><main></main></html>`);
        await page.evaluate(async tiles => {
          const main = document.querySelector('main');
          for (const tile of tiles) {
            const figure = document.createElement('figure');
            const label = document.createElement('figcaption');
            label.textContent = `${tile.title} / ${tile.status}`;
            figure.append(label);
            if (tile.image) {
              const img = document.createElement('img');
              img.src = `data:image/png;base64,${tile.image}`;
              figure.append(img);
            }
            main.append(figure);
          }
          await Promise.all([...document.images].map(img => img.decode()));
        }, batch);
        const sheet = `sheets/${group}-${1 + start / 6}.png`;
        await page.screenshot({ path: join(directory, sheet), fullPage: true });
        for (const screen of items.slice(start, start + 6)) screen.sheet = sheet;
      }
    }
  } finally {
    await page.close();
  }
}

// Runs inside the existing preview's disposable fixture; there is no external target or browser profile input.
export async function captureAll({ browser, fixture, signInAuthorBrowser, artifactDir, profile, shouldStop }) {
  const { expect, request } = await import('@playwright/test');
  const { tsImport } = await import('tsx/esm/api');
  const { createAuthorSession } = await tsImport('../../../tests/e2e/author-oauth-fixture.ts', import.meta.url);
  const { seedVisualManuscript } = await tsImport('../../../tests/e2e/visual-manuscript-fixture.ts', import.meta.url);
  const { manuscriptEditor, openRevisionHistory, useLayoutControl } = await tsImport(
    '../../../tests/e2e/postgres-fixture.ts',
    import.meta.url,
  );
  const directory = await createCaptureDirectory(artifactDir, profile);
  await mkdir(join(directory, 'screens'));
  await mkdir(join(directory, 'sheets'));

  const origin = fixture.apiOrigin;
  const manifest = { profile, generatedAt: new Date().toISOString(), screens: [] };
  const { screens } = manifest;
  // Reserve routes before navigation so even an interrupted browser leaves an honest inventory.
  const consoleScreens = [...new Set([...fixture.consoleEntryPaths].map(id => id.replace(/\/$/u, '')))].map(id =>
    id === '/console/setup'
      ? { group: 'console', id, title: '初回所有者登録', status: 'out-of-scope', reason: 'fixture-owner-already-enrolled' }
      : { group: 'console', id, title: id, status: 'not-captured' },
  );
  let context;
  let ownerReady = false;
  let imageNumber = 0;
  try {
    context = await browser.newContext({ viewport: desktop, serviceWorkers: 'block' });
    await sameOriginOnly(context, origin);
    const page = await context.newPage();
    page.setDefaultTimeout(7_000);
    const visit = async pathname => {
      const result = await page.goto(new URL(pathname, origin).href, { waitUntil: 'domcontentloaded' });
      if (!result?.ok() || new URL(page.url()).pathname.replace(/\/$/u, '') !== pathname.replace(/\/$/u, '')) {
        throw new Error('Expected preview route did not open');
      }
    };
    const capture = async (group, id, title, prepare, unavailability) => {
      const reserved = group === 'console' ? consoleScreens.find(screen => screen.id === id) : undefined;
      const row = reserved ?? { group, id, title, status: 'not-captured' };
      if (!reserved) screens.push(row);
      if (shouldStop()) {
        row.status = 'interrupted';
        return;
      }
      try {
        const panel = await prepare();
        if (shouldStop()) {
          row.status = 'interrupted';
          return;
        }
        row.viewport = page.viewportSize();
        row.horizontalOverflow = await page.locator('html').evaluate(el => el.scrollWidth > el.clientWidth + 1);
        if (panel) {
          row.panel = await panel.evaluate(el => ({
            width: Math.round(el.getBoundingClientRect().width),
            horizontalOverflow: el.scrollWidth > el.clientWidth + 1,
          }));
        }
        const file = `screens/${String(++imageNumber).padStart(3, '0')}.png`;
        await page.screenshot({ path: join(directory, file), animations: 'disabled', caret: 'hide' });
        row.file = file;
        row.status = unavailability ? 'unavailable' : 'captured';
        if (unavailability) row.reason = unavailability;
      } catch {
        // Browser errors may contain a query string, disclosure code, or auth header. Keep only the target identity.
        row.status = shouldStop() ? 'interrupted' : 'failed';
        if (row.status === 'failed') row.reason = 'screen-not-ready-or-capture-failed';
      }
    };
    await capture('desktop', 'launcher', '未認証入口', async () => {
      await visit('/');
      await page.getByRole('button', { name: '執筆を始める' }).waitFor();
    });
    for (const [id, title] of [
      ['oauth-login', 'OAuthサインイン'],
      ['oauth-consent', 'OAuth同意'],
    ]) {
      screens.push({ group: 'desktop', id, title, status: 'out-of-scope', reason: 'requires-interactive-oauth-flow' });
    }

    let writing;
    if (!shouldStop()) {
      const api = await request.newContext({ timeout: 7_000 });
      try {
        writing = await seedVisualManuscript(createAuthorSession(api, origin, await fixture.issueOwnerAccessToken()));
        const path = `/desktop/projects/${writing.project.id}/scenes/${writing.firstScene.id}`;
        await signInAuthorBrowser(page, fixture, 'desktop', { path });
        ownerReady = true;
      } catch {
        // The fixture may fail before the panel catalog is populated; absence is not a successful empty capture.
        screens.push({
          group: 'desktop',
          id: 'owner-workspace',
          title: '認証済み作品',
          status: shouldStop() ? 'interrupted' : 'failed',
          reason: shouldStop() ? 'interrupted' : 'fixture-not-ready',
        });
      } finally {
        await api.dispose();
      }
    }

    if (ownerReady && !shouldStop()) {
      const path = `/desktop/projects/${writing.project.id}/scenes/${writing.firstScene.id}`;
      const editor = manuscriptEditor(page);
      const theme = async mode => {
        await page.getByLabel('外観', { exact: true }).selectOption(mode);
        await expect(page.locator('html')).toHaveAttribute('data-zp-theme', mode);
      };
      await capture('desktop', 'library', '作品ライブラリ', async () => {
        await visit('/desktop/library');
        await page.getByText(writing.project.title, { exact: true }).first().waitFor();
      });
      await capture('desktop', 'writing', '執筆', async () => {
        await visit(path);
        await editor.waitFor();
      });
      for (const mode of ['dark', 'paper']) {
        await capture('desktop', `writing-${mode}`, `執筆（${mode}）`, async () => theme(mode));
      }
      await capture('desktop', 'writing-narrow', '執筆（狭幅）', async () => {
        await theme('light');
        await page.setViewportSize(narrow);
        await editor.waitFor();
      });
      if (!shouldStop()) await page.setViewportSize(desktop);
      for (const [id, name] of [
        ['research', '調査'],
        ['review', 'レビュー'],
      ]) {
        await capture('desktop', id, name, async () => {
          await useLayoutControl(page, name);
          await page.locator(`.st-workspace[data-preset="${id}"]`).waitFor();
        });
      }
      await capture('desktop', 'editor-display', '原稿の表示設定', async () => {
        await useLayoutControl(page, '執筆');
        await page.locator('.pg-editor-display-menu > summary').click();
        await page.getByLabel('原稿の文字サイズ').waitFor();
      });
      await capture('desktop', 'revision-diff', 'Revision履歴と最新版との差分', async () => {
        await openRevisionHistory(page);
        await page.getByText('最新版との違い', { exact: true }).click();
        await page.locator('.pg-revision-diff-preview').scrollIntoViewIfNeeded();
      });

      await capture('desktop', 'security-dialog', '認証とセキュリティ', async () => {
        await page.getByRole('button', { name: '認証・セキュリティ', exact: true }).click();
        await page.getByRole('dialog', { name: '認証とセキュリティ', exact: true }).waitFor();
      });

      const toolbar = page.getByRole('toolbar', { name: 'ワークスペース配置' });
      const menu = toolbar.locator('details');
      const openMenu = async () => {
        if (!(await menu.evaluate(details => details.open))) await menu.locator('summary').click();
      };
      let panels = [];
      await capture('desktop', 'panel-list', 'パネル一覧', async () => {
        await visit(path);
        await editor.waitFor();
        // The profile badge appears only after the workspace has read its real status and contribution inventory.
        await page.getByText(profile === 'full' ? 'Full' : 'Core', { exact: true }).waitFor();
        await openMenu();
        panels = await menu
          .locator('[data-panel-menu-id]')
          .evaluateAll(entries =>
            entries.map(entry => ({ id: entry.dataset.panelMenuId, title: entry.querySelector('span').textContent })),
          );
        if (panels.length === 0 || (profile === 'full' && !panels.some(panel => panel.id.startsWith('module:')))) {
          throw new Error('Workspace panel catalog is incomplete');
        }
      });
      for (const { id, title } of panels) {
        const isModule = id.startsWith('module:');
        await capture(isModule ? 'modules' : 'panels', id, title, async () => {
          await openMenu();
          const row = menu.locator(`[data-panel-menu-id=${JSON.stringify(id)}]`);
          await row.getByRole('button', { name: /を(?:開く|表示)$/u }).click();
          await expect(menu).not.toHaveAttribute('open', '');
          const panel = page.locator(`[data-workspace-panel=${JSON.stringify(id)}]`);
          await panel.waitFor();
          if (isModule) await panel.locator('[data-contribution] > *').first().waitFor();
          return panel.locator('.st-workspace-panel-body');
        });
      }
      await capture('desktop', 'floating-outline', '浮動パネル', async () => {
        await openMenu();
        await menu.getByRole('button', { name: '作品と構成を浮かせる' }).click();
        await page.locator('[data-floating-panel="outline"]').waitFor();
      });
    } else {
      screens.push({
        group: 'panels',
        id: 'panel-inventory',
        title: '登録パネル',
        status: shouldStop() ? 'interrupted' : 'not-captured',
        reason: shouldStop() ? 'interrupted' : 'fixture-not-ready',
      });
    }
    for (const row of consoleScreens) {
      if (row.status === 'out-of-scope' || !ownerReady || shouldStop()) continue;
      const path = row.id;
      const backup = path === '/console/backups' || path.startsWith('/console/backups/');
      await capture(
        'console',
        path,
        path,
        async () => {
          await visit(path);
          await page.getByRole('button', { name: 'セッションを再確認', exact: true }).waitFor();
          if (backup) {
            const selected = page.getByRole('navigation', { name: 'バックアップ管理' }).locator('[aria-current="page"]');
            await expect(selected).toHaveAttribute('href', path);
            // The preview has no Backup control plane. Wait for the actual settled unavailable screen, not its loading frame.
            await page.getByRole('alert').filter({ hasText: 'バックアップサービスまたは確認結果が利用できません。' }).waitFor();
          }
        },
        backup ? 'preview-backup-control-plane-unavailable' : undefined,
      );
    }
  } finally {
    for (const row of consoleScreens) {
      if (row.status !== 'not-captured') continue;
      if (shouldStop()) row.status = 'interrupted';
      else row.reason = ownerReady ? 'capture-ended-before-screen' : 'fixture-not-ready';
    }
    screens.push(...consoleScreens);
    try {
      await context?.close();
      if (!shouldStop() && browser.isConnected()) await renderSheets(browser, directory, screens, shouldStop);
    } finally {
      await writeFile(join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    }
  }
  return { directory, failed: screens.filter(screen => screen.status === 'failed').length };
}
