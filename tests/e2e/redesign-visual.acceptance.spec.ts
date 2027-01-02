import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Page } from '@playwright/test';
import { persistenceLabels } from '../../app/src/persistence/labels.js';
import { expect, test } from './author-oauth-fixture';
import { manuscriptEditor, openAccountMenu, openRevisionHistory, useLayoutControl } from './postgres-fixture';
import { buildManuscript, type CreatedDocument, createDocument } from './visual-manuscript-fixture';

async function selectTheme(page: Page, mode: 'light' | 'dark'): Promise<void> {
  if (!(await page.getByLabel('外観').isVisible())) await openAccountMenu(page);
  await page.getByLabel('外観').selectOption(mode);
  if (await page.locator('.st-studio-topbar summary').filter({ hasText: 'アカウント' }).count())
    await page.locator('.st-studio-topbar summary').filter({ hasText: 'アカウント' }).click();
}

test('renders and exercises the atelier authoring surfaces', async ({ page, authorizeAuthor }) => {
  test.setTimeout(42_000);
  const captureDirectory = process.env.CODEXIA_UI_REVIEW_CAPTURE_DIR;
  if (captureDirectory) await mkdir(captureDirectory, { recursive: true });
  const captureScreenshot = async (fileName: string) => {
    if (captureDirectory) await page.screenshot({ path: join(captureDirectory, fileName) });
  };
  await page.addInitScript(() => {
    const windowWithMetrics = window as Window & {
      __codexiaVitals?: {
        lcpMs: number | null;
        cls: number;
        shifts: Array<{
          startTime: number;
          value: number;
          sources: Array<{ node: string; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }>;
        }>;
      };
    };
    const vitals = {
      lcpMs: null as number | null,
      cls: 0,
      shifts: [] as Array<{
        startTime: number;
        value: number;
        sources: Array<{ node: string; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }>;
      }>,
    };
    windowWithMetrics.__codexiaVitals = vitals;
    try {
      new PerformanceObserver(list => {
        const latest = list.getEntries().at(-1);
        if (latest) vitals.lcpMs = latest.startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          const shift = entry as PerformanceEntry & {
            hadRecentInput?: boolean;
            value?: number;
            sources?: Array<{ node?: Node; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }>;
          };
          if (!shift.hadRecentInput) {
            const value = shift.value ?? 0;
            vitals.cls += value;
            vitals.shifts.push({
              startTime: Math.round(shift.startTime),
              value: Number(value.toFixed(4)),
              sources: (shift.sources ?? []).map(({ node, previousRect, currentRect }) => {
                let element = node instanceof Element ? node : node?.parentElement;
                const parts: string[] = [];
                for (let depth = 0; element && depth < 4; depth += 1, element = element.parentElement) {
                  parts.push(
                    `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}${typeof element.className === 'string' && element.className.trim() ? `.${element.className.trim().split(/\\s+/u).join('.')}` : ''}`,
                  );
                }
                return { node: parts.join(' <- '), previousRect, currentRect };
              }),
            });
          }
        }
      }).observe({ type: 'layout-shift', buffered: true });
    } catch {
      // Unsupported performance entries remain null and are recorded as unavailable.
    }
  });
  const performanceRecords: Array<Record<string, unknown>> = [];
  const interactionMeasurementsMs: Record<string, number> = {};
  const measureSince = async (mark: string): Promise<number> =>
    page.evaluate(name => {
      const start = performance.getEntriesByName(`${name}:start`, 'mark').at(-1);
      return start ? Math.round(performance.now() - start.startTime) : -1;
    }, mark);
  const capturePerformance = async () => {
    const record = await page.evaluate(() => {
      const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      const origin = window.location.origin;
      const ownResources = resources.filter(entry => entry.name.startsWith(origin));
      const bundle = ownResources.filter(entry => new URL(entry.name).pathname.includes('/assets/index-'));
      const vitals = (
        window as Window & {
          __codexiaVitals?: {
            lcpMs: number | null;
            cls: number;
            shifts: Array<{
              startTime: number;
              value: number;
              sources: Array<{ node: string; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }>;
            }>;
          };
        }
      ).__codexiaVitals;
      return {
        mode: 'desktop',
        viewport: { width: window.innerWidth, height: window.innerHeight },
        domContentLoadedMs: navigation ? Math.round(navigation.domContentLoadedEventEnd) : null,
        loadEventEndMs: navigation ? Math.round(navigation.loadEventEnd) : null,
        responseStartMs: navigation ? Math.round(navigation.responseStart) : null,
        sameOriginTransferBytes: ownResources.reduce((sum, entry) => sum + entry.transferSize, 0),
        mainBundleTransferBytes: bundle.reduce((sum, entry) => sum + entry.transferSize, 0),
        mainBundleCount: bundle.length,
        lcpMs: vitals?.lcpMs === null || vitals?.lcpMs === undefined ? null : Math.round(vitals.lcpMs),
        cls: vitals ? Number(vitals.cls.toFixed(4)) : null,
        layoutShifts: vitals?.shifts ?? [],
      };
    });
    performanceRecords.push(record);
  };
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, firstScene } = await buildManuscript(page, 'desktop', authorizeAuthor);
  const network = await page.context().newCDPSession(page);
  await network.send('Network.enable');
  await network.send('Network.setCacheDisabled', { cacheDisabled: true });
  await authorizeAuthor('desktop', page, { path: `/desktop/projects/${project.id}/scenes/${firstScene.id}` });
  await expect(manuscriptEditor(page)).toBeVisible();
  await capturePerformance();

  await selectTheme(page, 'light');
  await expect(page.locator('.st-workspace')).toHaveAttribute('data-preset', 'writing');
  await expect(page.getByRole('navigation', { name: '執筆の移動' })).toBeVisible();
  await captureScreenshot('after-desktop-writing.png');
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(manuscriptEditor(page)).toBeVisible();
  await captureScreenshot('after-desktop-writing-1024.png');
  const displayMenu = page.locator('.pg-editor-display-menu');
  await displayMenu.locator('summary').click();
  await expect(displayMenu.getByLabel('原稿の文字サイズ')).toBeVisible();
  await page.locator('.pg-editor-command-menu > summary').click();
  await expect(displayMenu.getByLabel('原稿の文字サイズ')).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });
  await openRevisionHistory(page);
  await expect(page.getByRole('region', { name: persistenceLabels.revisionHistory })).toContainText('羅針盤');
  await page.getByText('最新版との違い', { exact: true }).click();
  await expect(page.locator('.pg-revision-diff-preview')).toContainText('まだ誰にも読まれていない海図');
  await page.locator('.pg-revision-diff-preview').scrollIntoViewIfNeeded();
  await captureScreenshot('after-desktop-revisions.png');
  await openRevisionHistory(page);

  await page.evaluate(() => performance.mark('desktop-research:start'));
  await useLayoutControl(page, '調査');
  await expect(page.locator('.st-workspace[data-preset="research"]')).toBeVisible();
  await expect(page.locator('[data-workspace-panel="inspector"]')).toBeVisible();
  interactionMeasurementsMs.desktopResearchPreset = await measureSince('desktop-research');
  await captureScreenshot('after-desktop-research.png');
  await selectTheme(page, 'dark');
  await captureScreenshot('after-desktop-research-dark.png');
  await selectTheme(page, 'light');

  await page.evaluate(() => performance.mark('desktop-review:start'));
  await useLayoutControl(page, 'レビュー');
  await expect(page.locator('.st-workspace[data-preset="review"]')).toBeVisible();
  await expect(page.locator('[data-workspace-panel="review"]')).toBeVisible();
  await expect(page.locator('[data-workspace-panel="review"]')).toContainText('凪');
  interactionMeasurementsMs.desktopReviewPreset = await measureSince('desktop-review');
  await captureScreenshot('after-desktop-review.png');
  await selectTheme(page, 'dark');
  await captureScreenshot('after-desktop-review-dark.png');
  await selectTheme(page, 'light');

  await useLayoutControl(page, '執筆');
  await selectTheme(page, 'dark');
  await captureScreenshot('after-desktop-dark.png');

  if (!captureDirectory) return;
  await writeFile(
    join(captureDirectory, 'performance.json'),
    `${JSON.stringify(
      {
        method: 'Local Chromium headless navigation timing; lab evidence, not field Core Web Vitals.',
        observations: performanceRecords,
        interactions: interactionMeasurementsMs,
      },
      null,
      2,
    )}\n`,
  );
});

test('outline preserves database sibling order and reveals a navigated document', async ({ page, authorizeAuthor }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, firstScene, author } = await buildManuscript(page, 'desktop', authorizeAuthor);
  const url = `/api/v1/persistence/projects/${project.id}/documents`;
  const list = async () => {
    const response = await author.fetch(url);
    expect(response.ok()).toBe(true);
    return ((await response.json()) as { documents: Array<CreatedDocument & { title: string; parentId: string | null; orderKey: string }> })
      .documents;
  };
  const parentId = (await list()).find(document => document.id === firstScene.id)?.parentId;
  assert.ok(parentId);
  const a = await createDocument(author, project.id, { kind: 'scene', parentId, title: '同順A', orderKey: '04', markdown: '同順の原稿A' });
  const b = await createDocument(author, project.id, { kind: 'scene', parentId, title: '同順B', orderKey: '04', markdown: '同順の原稿B' });
  const siblingsBefore = (await list()).filter(document => document.parentId === parentId);
  const ties = siblingsBefore.filter(document => document.id === a.id || document.id === b.id);
  expect(ties).toHaveLength(2);
  const [firstTie, secondTie] = ties;
  assert.ok(firstTie && secondTie);
  const renamed = new Map([
    [firstTie.id, 'ZZZ同順'],
    [secondTie.id, 'AAA同順'],
  ]);
  for (const document of ties) {
    const response = await author.fetch(`${url}/${document.id}/metadata`, {
      method: 'PATCH',
      headers: { Origin: author.origin },
      data: { expectedVersion: document.version, title: renamed.get(document.id) },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }
  const persisted = await list();
  expect(persisted.filter(document => document.parentId === parentId).map(document => document.id)).toEqual(
    siblingsBefore.map(document => document.id),
  );
  const expected = siblingsBefore.map(document => renamed.get(document.id) ?? document.title);
  const other = persisted.find(document => document.title === '一　青い目録');
  assert.ok(other);
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expect(manuscriptEditor(page)).toBeVisible();
  // Bind UI rows to the actual persisted IDs, not whitespace-normalized names.
  const outline = page.locator('[data-workspace-panel="outline"]');
  const rowSelector = (id: string) => `.pg-outline-item[data-document-id="${id}"]`;
  const row = (id: string) => outline.locator(rowSelector(id));
  const select = (id: string) => outline.locator(`${rowSelector(id)} > .pg-outline-row > .pg-outline-document`);
  const toggle = outline.locator(`${rowSelector(parentId)} > .pg-outline-row > .pg-outline-toggle`);
  await expect(row(parentId)).toBeVisible();
  await expect(
    outline.locator(`${rowSelector(parentId)} > .pg-document-children > li > .pg-outline-row > .pg-outline-document > span`),
  ).toHaveText(expected);
  await select(other.id).click();
  await expect(manuscriptEditor(page)).toBeVisible();
  await expect(select(other.id)).toHaveAttribute('aria-current', 'page');
  await toggle.click();
  await expect(select(firstScene.id)).toHaveCount(0);
  await page.goBack();
  await expect(select(firstScene.id)).toHaveAttribute('aria-current', 'page');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(manuscriptEditor(page)).toContainText('誰かが選ばなかった未来');
  // Explicit collapse of the current branch does not change the selected manuscript.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(manuscriptEditor(page)).toContainText('誰かが選ばなかった未来');
});

test('Core benchmark browser worker measures the redesigned manuscript and persisted receipts', async () => {
  // The benchmark builds and serves its own Core assets; the CI browser lane only lends a disposable database.
  // biome-ignore lint/suspicious/noSkippedTests: the CI browser lane owns this benchmark.
  test.skip(!process.env.CODEXIA_CI_REPORT_DIR, 'The CI browser lane owns the disposable benchmark smoke database.');
  test.setTimeout(240_000);
  await promisify(execFile)(process.execPath, ['scripts/performance/ci-browser-smoke.mjs'], {
    timeout: 220_000,
    maxBuffer: 4 * 1024 * 1024,
  });
});
