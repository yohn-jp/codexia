import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPostgresPersistence } from '@codexia/persistence-postgres';
import type { Locator, Page } from '@playwright/test';
import { persistenceLabels } from '../../app/src/persistence/labels.js';
import { workspaceLabels } from '../../app/src/workspace/labels.js';
import { seedProjectFiles } from '../helpers/seed-project-files.mjs';
import { type AuthorizeAuthor, type AuthorSession, test as base, expect } from './author-oauth-fixture';
import { workspaceHeading } from './author-oauth-server';
import {
  expectNoUnsavedDeviceChanges,
  expectServerSaved,
  expectServerSaveFailure,
  manuscriptEditor,
  openAccountMenu,
  openLayoutEditing,
  openProtectionDetails,
  openWorkspacePanelMenu,
  placeEditor,
  readManuscriptMarkdown,
  replaceManuscript,
  requestWorkspaceCommand,
  useLayoutControl,
} from './postgres-fixture';

const profile = process.env.CODEXIA_PROFILE ?? 'core';
const INITIAL_SCENE_ONE = '# Scene One\n\nThe first line of the story.\nBeacon Quay appears in this scene.\n';
const INITIAL_SCENE_TWO = '# Scene Two\n\nThe second line of the story.\nA submerged brass archive waits below Lantern Harbor.\n';

// Only the Vite server is shared. Each test still gets its own browser context and journal.
const test = base.extend<Record<never, never>, { transitionURL: string }>({
  transitionURL: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright worker fixtures require object destructuring when no test fixtures are needed.
    async ({}, use) => {
      const configuredPort = process.env.CODEXIA_WORKSPACE_FIXTURE_PORT;
      const port = configuredPort ? Number(configuredPort) : 0;
      if (configuredPort && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
        throw new Error('Desktop workspace fixture port must be valid');
      }
      const requireFromApp = createRequire(resolve('app/package.json'));
      const { createServer } = await import(pathToFileURL(requireFromApp.resolve('vite')).href);
      const server = await createServer({
        configFile: resolve('tests/e2e/desktop-workspace-fixture/vite.config.mjs'),
        server: { host: '127.0.0.1', port, strictPort: true, hmr: false },
      });
      try {
        await server.listen();
        const address = server.httpServer?.address();
        if (!address || typeof address === 'string') throw new Error('Vite did not expose a TCP listener');
        await use(`http://127.0.0.1:${address.port}`);
      } finally {
        await server.close();
      }
    },
    { scope: 'worker' },
  ],
});

async function openDesktopTabsFixture(
  page: Page,
  url: string,
): Promise<{
  tabs: ReturnType<Page['getByRole']>;
}> {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${url}/desktop-tabs`);
  const tabs = page.getByRole('tablist', { name: workspaceLabels.panelTabs });
  await expect(tabs).toBeVisible();
  await expect(tabs.getByRole('tab')).toHaveCount(2);
  return { tabs };
}

type DesktopTabsFixtureWindow = Window & {
  __desktopTabsFixture?: {
    guardCalls: number;
    arm(outcomes: Array<boolean | 'delayed'>): void;
    releaseGuard(): void;
    changeScope(scope: string): void;
  };
};

async function armDesktopTabsGuard(page: Page, outcomes: Array<boolean | 'delayed'>): Promise<void> {
  await page.evaluate(next => {
    const fixture = (window as DesktopTabsFixtureWindow).__desktopTabsFixture;
    if (!fixture) throw new Error('Desktop tabs fixture was not initialized.');
    fixture.arm(next);
  }, outcomes);
}

async function desktopTabsGuardCalls(page: Page): Promise<number> {
  return page.evaluate(() => (window as DesktopTabsFixtureWindow).__desktopTabsFixture?.guardCalls ?? -1);
}

test('[TEST-UI-005-001] desktop stack tabs use roving focus and keep the rendered panel association valid', async ({
  page,
  transitionURL,
}) => {
  const { tabs } = await openDesktopTabsFixture(page, transitionURL);
  const inspector = tabs.getByRole('tab', { name: 'Inspector', exact: true });
  const outline = tabs.getByRole('tab', { name: 'Outline', exact: true });
  const panel = page.getByRole('tabpanel');

  await expect(inspector).toHaveAttribute('aria-selected', 'true');
  await expect(inspector).toHaveJSProperty('tabIndex', 0);
  await expect(outline).toHaveJSProperty('tabIndex', -1);
  await expect(tabs.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
  await expect(tabs.locator('[aria-controls]')).toHaveCount(0);
  await expect(panel).toHaveAttribute('aria-labelledby', (await inspector.getAttribute('id')) ?? '');
  await expect
    .poll(() =>
      panel.evaluate(element => {
        const tab = element.ownerDocument.getElementById(element.getAttribute('aria-labelledby') ?? '');
        return tab?.getAttribute('role') === 'tab' && tab.getAttribute('aria-selected') === 'true';
      }),
    )
    .toBe(true);

  await inspector.focus();
  await page.keyboard.press('Tab');
  await expect(panel).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(inspector).toBeFocused();

  await page.keyboard.press('ArrowRight');
  await expect(outline).toHaveAttribute('aria-selected', 'true');
  await expect(outline).toHaveJSProperty('tabIndex', 0);
  await expect(outline).toBeFocused();
  await expect(page.getByTestId('fixture-outline')).toBeVisible();
  await expect(page.getByTestId('fixture-inspector')).toHaveCount(0);

  await page.keyboard.press('End');
  await expect(inspector).toHaveAttribute('aria-selected', 'true');
  await expect(inspector).toBeFocused();
  await page.keyboard.press('Home');
  await expect(outline).toHaveAttribute('aria-selected', 'true');
  await expect(outline).toBeFocused();
});

test('[TEST-UI-003-001] desktop tab guard denial retains selection and a delayed transition cannot focus an obsolete tab', async ({
  page,
  transitionURL,
}) => {
  const { tabs } = await openDesktopTabsFixture(page, transitionURL);
  const inspector = tabs.getByRole('tab', { name: 'Inspector', exact: true });
  const outline = tabs.getByRole('tab', { name: 'Outline', exact: true });

  await armDesktopTabsGuard(page, [false]);
  await inspector.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(inspector).toHaveAttribute('aria-selected', 'true');
  await expect(inspector).toBeFocused();
  await expect(outline).toHaveJSProperty('tabIndex', -1);
  await expect.poll(() => desktopTabsGuardCalls(page)).toBe(1);

  await armDesktopTabsGuard(page, ['delayed']);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => desktopTabsGuardCalls(page)).toBe(1);
  const obsoleteTabId = await outline.getAttribute('id');
  await page.evaluate(() => (window as DesktopTabsFixtureWindow).__desktopTabsFixture?.changeScope('new-scope'));
  await expect(page.getByTestId('desktop-tabs-scope')).toHaveText('new-scope');
  await expect(tabs).toHaveCount(0);
  await page.evaluate(() => (window as DesktopTabsFixtureWindow).__desktopTabsFixture?.releaseGuard());
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByRole('tablist', { name: workspaceLabels.panelTabs })).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.id ?? '')).not.toBe(obsoleteTabId);
});

test('command search and panel controls obey the same guarded placement', async ({ page, transitionURL }) => {
  await openDesktopTabsFixture(page, transitionURL);
  await armDesktopTabsGuard(page, [false, true]);
  await page.keyboard.press('Control+Shift+P');
  const dialog = page.getByRole('dialog');
  const search = dialog.getByRole('textbox');
  await expect(search).toBeFocused();
  await search.fill('Outline');
  const command = dialog.locator('[data-command-id="DISPLAY-01.A"]');
  await command.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => desktopTabsGuardCalls(page)).toBe(1);
  await expect(page.getByTestId('fixture-inspector')).toBeVisible();
  await openPanelMenu(page);
  await workspaceToolbar(page).getByRole('button', { name: 'Outlineを開く' }).click();
  await expect.poll(() => desktopTabsGuardCalls(page)).toBe(2);
  await expect(page.getByTestId('fixture-outline')).toBeVisible();
  await openPanelMenu(page);
  await workspaceToolbar(page).getByRole('button', { name: 'Outlineを浮かせる' }).click();
  await expect(page.locator('[data-floating-panel="outline"]')).toBeVisible();
  await page.keyboard.press('Control+Shift+P');
  await dialog.getByRole('textbox').fill('Outline');
  await command.press('Enter');
  await expect(page.locator('[data-floating-panel="outline"]')).toHaveCount(0);
  await expect(page.getByTestId('fixture-outline')).toBeVisible();
});

test('placement mode uses the keyboard to detach a tab and persists only a committed move', async ({ page, transitionURL }) => {
  const { tabs } = await openDesktopTabsFixture(page, transitionURL);
  await page.addStyleTag({ content: '.st-workspace {height:650px}' });
  const tab = tabs.getByRole('tab', { name: 'Inspector' });
  await page.getByRole('button', { name: workspaceLabels.layout, exact: true }).click();
  await armDesktopTabsGuard(page, [true]);
  await tab.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(tab).toBeFocused();
  expect(await desktopTabsGuardCalls(page)).toBe(0);
  await tab.press('Space');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.st-workspace-message')).toContainText('移動中');
  await page.keyboard.press('Enter');
  await expect(tabs).toHaveCount(0);
  await expect(page.locator('[data-workspace-panel=inspector] header')).toBeFocused();
  expect(await desktopTabsGuardCalls(page)).toBe(1);
  await page.reload();
  await expect(page.locator('[data-workspace-panel=outline]')).toBeVisible();
  await expect(page.locator('[data-workspace-panel=inspector]')).toBeVisible();
});

test('placement mode docks a floating tab beside a different panel', async ({ page, transitionURL }) => {
  const { tabs } = await openDesktopTabsFixture(page, transitionURL);
  await page.addStyleTag({ content: '.st-workspace { height:650px }' });
  const inspector = tabs.getByRole('tab', { name: 'Inspector' });
  await inspector.click({ button: 'right' });
  await page.locator('[popover]:popover-open').getByRole('button', { name: '浮かせる' }).click();
  const handle = page.locator('[data-floating-panel="inspector"] .st-workspace-float-handle');
  await expect(handle).toBeVisible();
  await page.getByRole('button', { name: workspaceLabels.layout, exact: true }).click();
  const editor = page.locator('[data-workspace-panel="editor"]');
  const box = await editor.boundingBox();
  assert.ok(box);
  const start = await handle.boundingBox();
  assert.ok(start);
  await page.mouse.move(start.x + 12, start.y + 12);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(handle).toHaveCount(0);
  await expect(tabs.getByRole('tab')).toHaveText(['Editor', 'Inspector']);

  // The existing menu must select the same tab slot as a drag, without the click starting a new drag.
  const chooseDestination = async () => {
    await page.getByRole('button', { name: 'Inspectorの操作' }).click();
    await page.locator('[popover]:popover-open').getByRole('button', { name: '移動先を選ぶ' }).click();
  };
  const editorTab = await tabs.getByRole('tab', { name: 'Editor', exact: true }).boundingBox();
  assert.ok(editorTab);
  const x = editorTab.x + editorTab.width / 4;
  const y = editorTab.y + editorTab.height / 2;
  await chooseDestination();
  await page.mouse.move(x, y);
  await expect(page.locator('.st-workspace-message')).toContainText('Editorの前に挿入');
  await page.keyboard.press('Escape');
  await expect(tabs.getByRole('tab')).toHaveText(['Editor', 'Inspector']);
  await expect(inspector).toBeFocused();

  await chooseDestination();
  await page.mouse.click(x, y);
  await expect(tabs.getByRole('tab')).toHaveText(['Inspector', 'Editor']);
  await page.reload();
  await expect(tabs.getByRole('tab')).toHaveText(['Inspector', 'Editor']);
});

// Purpose: a desktop drag commits once on release, through the draft guard, and returns to the actual source tab.
test('drag detaches and returns to the original dock without committing a cancelled gesture', async ({ page, transitionURL }) => {
  const { tabs } = await openDesktopTabsFixture(page, transitionURL);
  await page.addStyleTag({ content: '.st-workspace { height: 650px; } [data-testid="fixture-inspector"] { min-height: 1200px; }' });
  const source = tabs.getByRole('tab', { name: 'Inspector' });
  const docked = page.locator('[data-workspace-panel="inspector"]');
  const floating = page.locator('[data-floating-panel="inspector"]');
  const note = page.getByRole('textbox', { name: 'Inspector note' });
  await note.focus();
  await source.click();
  await expect(source).toBeFocused();
  await note.fill('移動中の下書き');
  const box = async (locator: typeof source) => {
    const rect = await locator.boundingBox();
    if (!rect) throw new Error('Expected a visible drag surface');
    return rect;
  };
  const start = async (locator: typeof source) => {
    const rect = await box(locator);
    await page.mouse.move(rect.x + 12, rect.y + rect.height / 2);
    await page.mouse.down();
  };
  const away = async () => {
    const editor = await box(page.getByTestId('fixture-editor'));
    await page.mouse.move(editor.x + 80, editor.y + 45, { steps: 8 });
  };
  const saved = () => page.evaluate(() => localStorage.getItem('scriptorium:workspace:v2:desktop-tabs-fixture:desktop'));
  const before = await saved();
  await armDesktopTabsGuard(page, [false, true]);
  const inactive = tabs.getByRole('tab', { name: 'Outline', exact: true });
  const inactiveBox = await box(inactive);
  await start(inactive);
  await page.mouse.move(inactiveBox.x + 24, inactiveBox.y + inactiveBox.height / 2);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(source).toHaveAttribute('aria-selected', 'true');
  expect(await desktopTabsGuardCalls(page)).toBe(0);
  expect(await saved()).toBe(before);
  await note.focus();
  await docked.locator('.st-workspace-panel-body').evaluate(el => {
    el.scrollTop = 96;
  });

  const sourceBox = await box(source);
  await start(source);
  await page.mouse.move(sourceBox.x + 24, sourceBox.y + sourceBox.height / 2);
  await page.mouse.up();
  expect(await desktopTabsGuardCalls(page)).toBe(0);
  expect(await saved()).toBe(before);

  await start(source);
  await away();
  await expect(docked).toBeVisible();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  expect(await desktopTabsGuardCalls(page)).toBe(0);
  for (const expected of [1, 2]) {
    await start(source);
    await away();
    await expect(docked).toBeVisible();
    await page.mouse.up();
    await expect.poll(() => desktopTabsGuardCalls(page)).toBe(expected);
  }
  await expect(floating).toBeVisible();
  await expect(note).toHaveValue('移動中の下書き');
  expect(await saved()).not.toBe(before);
  await expect(note).toBeFocused();
  await expect.poll(() => floating.locator('.st-workspace-float-content').evaluate(el => el.scrollTop)).toBe(96);
  const home = await box(page.locator('[data-workspace-panel="outline"]'));
  await start(floating.locator('.st-workspace-float-mark'));
  await page.mouse.move(home.x + home.width / 2, home.y + home.height / 2, { steps: 8 });
  await expect(page.getByText('ここに戻す', { exact: true })).toBeVisible();
  await expect(floating).toBeVisible();
  await page.mouse.up();
  await expect(floating).toHaveCount(0);
  await expect(source).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.getByRole('tab')).toHaveText(['Outline', 'Inspector']);
  await expect(note).toHaveValue('移動中の下書き');
  expect(await saved()).toBe(before);
  await expect(note).toBeFocused();
  // A newer focus destination takes priority while the original manuscript guard is pending.
  await armDesktopTabsGuard(page, ['delayed']);
  await start(source);
  await away();
  await page.mouse.up();
  await expect.poll(() => desktopTabsGuardCalls(page)).toBe(1);
  const newDestination = page.getByRole('button', { name: workspaceLabels.layout, exact: true });
  await newDestination.focus();
  await page.evaluate(() => (window as DesktopTabsFixtureWindow).__desktopTabsFixture?.releaseGuard());
  await expect(floating).toBeVisible();
  await expect(newDestination).toBeFocused();
  // Saving an undocked tab persists its actual home. Reload must not reattach to the first unrelated panel.

  const committed = await saved();
  expect(committed).not.toBe(before);
  await page.reload();
  await expect(floating).toBeVisible();
  await floating.getByRole('button', { name: /ドック[にへ]戻す$/u }).click();
  await expect(source).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.getByRole('tab')).toHaveText(['Outline', 'Inspector']);
  expect(await saved()).not.toBe(committed);
  // Dragging an inactive tab must not give it the offset of the tab that was on screen.
  await page.addStyleTag({
    content: '.st-workspace { height: 650px; } [data-testid="fixture-outline"], [data-testid="fixture-inspector"] { min-height: 1200px; }',
  });
  await docked.locator('.st-workspace-panel-body').evaluate(el => {
    el.scrollTop = 96;
  });
  await start(inactive);
  await away();
  await page.mouse.up();
  const floatingOutline = page.locator('[data-floating-panel="outline"] .st-workspace-float-content');
  await expect(floatingOutline).toBeVisible();
  // The former restore ran a frame after the placement committed.
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  expect(await floatingOutline.evaluate(el => el.scrollTop)).toBe(0);
});

// Purpose: an unfinished split resize is not saved, while releasing it persists even before another timer fires.
test('a split resize saves only on release and is durable on immediate reload', async ({ page, transitionURL }) => {
  await openDesktopTabsFixture(page, transitionURL);
  await page.addStyleTag({ content: '.st-workspace { height:650px }' });
  await page.clock.install();
  const saved = () => page.evaluate(() => localStorage.getItem('scriptorium:workspace:v2:desktop-tabs-fixture:desktop'));
  const before = await saved();
  const separator = await page.getByRole('separator', { name: '左右のパネル幅を変更' }).boundingBox();
  assert.ok(separator);
  const x = separator.x + separator.width / 2;
  const y = separator.y + separator.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 80, y, { steps: 4 });
  await page.clock.runFor(250);
  expect(await saved()).toBe(before);
  await page.mouse.up();
  const committed = await saved();
  expect(committed).not.toBe(before);
  await page.reload();
  expect(await saved()).toBe(committed);
});

test('a newer browser history selection supersedes a pending guarded popstate', async ({ page, authorizeAuthor }) => {
  type JournalGateWindow = Window & {
    __holdNextPersistenceJournalCompletion?: () => void;
    __hasHeldPersistenceJournalCompletion?: () => boolean;
    __releasePersistenceJournalCompletion?: () => void;
  };
  await page.addInitScript(() => {
    const descriptor = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
    if (!descriptor?.get || !descriptor.set) throw new Error('IndexedDB transaction completion hooks are unavailable.');
    const { get, set } = descriptor;
    let holdNext = false;
    let releaseRequested = false;
    let release: (() => void) | undefined;
    const hooks = window as JournalGateWindow;
    hooks.__holdNextPersistenceJournalCompletion = () => {
      holdNext = true;
      releaseRequested = false;
    };
    hooks.__hasHeldPersistenceJournalCompletion = () => release !== undefined;
    hooks.__releasePersistenceJournalCompletion = () => {
      holdNext = false;
      releaseRequested = true;
      const resume = release;
      release = undefined;
      resume?.();
    };
    Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        return get.call(this);
      },
      set(handler: ((this: IDBTransaction, event: Event) => unknown) | null) {
        if (holdNext && this.mode === 'readwrite' && Array.from(this.objectStoreNames).includes('persistenceDrafts')) {
          holdNext = false;
          set.call(this, function (this: IDBTransaction, event: Event) {
            if (releaseRequested) handler?.call(this, event);
            else release = () => handler?.call(this, event);
          });
        } else set.call(this, handler);
      },
    });
  });
  const fixture = await openFixtureScene(page, authorizeAuthor);
  const second = fixture.scenes[1];
  const secondRoute = new RegExp(`/desktop/projects/${fixture.project.id}/scenes/${second.document.id}$`);
  const secondSceneButton = page.locator(
    `.pg-document-list .pg-outline-item[data-document-id="${second.document.id}"] > .pg-outline-row > .pg-outline-document`,
  );
  await secondSceneButton.click();
  await expect(secondSceneButton).toHaveAttribute('aria-current', 'page');
  const secondDraft = 'The forward history entry must remain the active manuscript.';
  const documentRoute = `**/api/v1/persistence/projects/${fixture.project.id}/documents/${second.document.id}`;
  let releasePendingRequest!: () => void;
  const pendingRequest = new Promise<void>(resolve => {
    releasePendingRequest = resolve;
  });
  await page.route(documentRoute, async route => {
    await pendingRequest;
    // An abandoned browser request may already have been canceled.
    await route.abort().catch(() => undefined);
  });
  const releaseJournal = () => page.evaluate(() => (window as JournalGateWindow).__releasePersistenceJournalCompletion?.());
  try {
    await replaceManuscript(page, secondDraft);
    await expectDraft(page, second.document.id, secondDraft);
    await page.evaluate(() => (window as JournalGateWindow).__holdNextPersistenceJournalCompletion?.());

    await page.evaluate(() => history.back());
    await expect(page).toHaveURL(new RegExp(`/desktop/projects/${fixture.project.id}/scenes/${fixture.scene.document.id}$`));
    await expect.poll(() => page.evaluate(() => (window as JournalGateWindow).__hasHeldPersistenceJournalCompletion?.())).toBe(true);
    await page.evaluate(() => history.forward());
    await expect(page).toHaveURL(secondRoute);
    await releaseJournal();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

    await expect(page).toHaveURL(secondRoute);
    await expect(secondSceneButton).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { name: second.document.title, exact: true })).toBeVisible();
  } finally {
    releasePendingRequest();
    try {
      if (!page.isClosed()) await releaseJournal();
    } finally {
      await page.unroute(documentRoute);
    }
  }
});

test('a denied browser Back preserves the original history entry for retry', async ({ page, authorizeAuthor }) => {
  const fixture = await openFixtureScene(page, authorizeAuthor);
  const first = fixture.scene.document;
  const second = fixture.scenes[1].document;
  const firstRoute = new RegExp(`/desktop/projects/${fixture.project.id}/scenes/${first.id}$`);
  const secondRoute = new RegExp(`/desktop/projects/${fixture.project.id}/scenes/${second.id}$`);
  await page.locator(`.pg-outline-item[data-document-id="${second.id}"] > .pg-outline-row > .pg-outline-document`).click();
  await expect(page).toHaveURL(secondRoute);

  const firstDocument = `**/api/v1/persistence/projects/${fixture.project.id}/documents/${first.id}`;
  await page.route(firstDocument, route => route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } }));
  const failedRead = page.waitForResponse(response => response.url().endsWith(`/documents/${first.id}`) && response.status() === 503);
  await page.evaluate(() => history.back());
  await failedRead;
  await expect(page).toHaveURL(secondRoute);
  await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();

  await page.unroute(firstDocument);
  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(firstRoute);
  await expect(page.getByRole('heading', { name: first.title, exact: true })).toBeVisible();
});

interface DraftRecord {
  key: string;
  projectId: string;
  documentId: string;
  authorScope: string;
  baseRevisionId: string;
  baseMarkdown: string;
  markdown: string;
  generation: number;
  updatedAt: number;
}

interface WorkspaceDocument {
  id: string;
  title: string;
  kind: string;
  headRevisionId: string | null;
}

interface WorkspaceFixture {
  project: { id: string; title: string };
  scenes: [WorkspaceFixture['scene'], WorkspaceFixture['scene']];
  scene: { document: WorkspaceDocument; revision: { id: string; markdown: string } };
}

interface WorkspaceState {
  version: number;
  preset: string;
  root: unknown;
  hiddenPanelIds: string[];
}

interface WorkspaceSnapshotRecord {
  version: 2;
  layout: WorkspaceState;
  floating: Array<{ panelId: string; left: number; top: number; width: number; height: number }>;
}

async function createWorkspaceFixture(author: AuthorSession): Promise<WorkspaceFixture> {
  const { origin } = author;
  const projectResponse = await author.fetch('/api/v1/persistence/projects', {
    method: 'POST',
    headers: { Origin: origin },
    data: { title: `Modular workspace ${randomUUID()}` },
  });
  expect(projectResponse.status()).toBe(201);
  const { project } = (await projectResponse.json()) as { project: { id: string; title: string } };
  const createDocument = async (input: { parentId?: string; kind: string; title: string; orderKey: string; markdown: string }) => {
    const response = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents`, {
      method: 'POST',
      headers: { Origin: origin, 'Idempotency-Key': randomUUID() },
      data: input,
    });
    expect(response.status(), `create ${input.title}`).toBe(201);
    return response.json() as Promise<{ document: WorkspaceDocument; revision: { id: string; markdown: string } }>;
  };
  const volume = await createDocument({ kind: 'volume', title: 'Volume One', orderKey: 'a', markdown: '' });
  const chapter = await createDocument({
    parentId: volume.document.id,
    kind: 'chapter',
    title: 'Chapter One',
    orderKey: 'a',
    markdown: '',
  });
  const one = await createDocument({
    parentId: chapter.document.id,
    kind: 'scene',
    title: 'Scene One',
    orderKey: 'a',
    markdown: INITIAL_SCENE_ONE,
  });
  const two = await createDocument({
    parentId: chapter.document.id,
    kind: 'scene',
    title: 'Scene Two',
    orderKey: 'b',
    markdown: INITIAL_SCENE_TWO,
  });
  return { project, scenes: [one, two], scene: one };
}

async function seedTermRegistry(fixture: WorkspaceFixture): Promise<void> {
  const documentId = fixture.scenes[1].document.id;
  const targetPath = `documents/${documentId}.md`;
  const terms = {
    schemaVersion: 1,
    terms: [
      { id: `beacon-${randomUUID()}`, canonical: 'Beacon Quay', aliases: ['The Quay'], targetPath },
      { id: `lantern-${randomUUID()}`, canonical: 'Lantern Harbor', aliases: ['Lantern Bay'], targetPath },
    ],
  };
  const databaseUrl = process.env.CODEXIA_E2E_DATABASE_URL;
  assert.ok(databaseUrl, 'Browser acceptance requires its disposable PostgreSQL database');
  const persistence = createPostgresPersistence(databaseUrl);
  try {
    await seedProjectFiles(persistence, fixture.project.id, { 'meta/scriptorium/modules/search/terms.json': JSON.stringify(terms) });
  } finally {
    await persistence.close();
  }
}

async function openFixtureScene(
  page: Page,
  authorizeAuthor: AuthorizeAuthor,
  sceneIndex = 0,
  seedTerms = false,
): Promise<WorkspaceFixture & { author: AuthorSession }> {
  const initialAuthor = await authorizeAuthor('desktop', undefined, { apiSetupOnly: true });
  const fixture = await createWorkspaceFixture(initialAuthor);
  if (seedTerms) await seedTermRegistry(fixture);
  const scene = fixture.scenes[sceneIndex];
  assert.ok(scene);
  // Select by canonical project/document IDs. Several fixtures use the same
  // visible "Scene One" title; a stale prior project can otherwise satisfy
  // the heading check before asynchronous guarded navigation commits.
  const route = `/desktop/projects/${fixture.project.id}/scenes/${scene.document.id}`;
  const author = await authorizeAuthor('desktop', page, { path: route });
  await expect(page).toHaveURL(new RegExp(`/desktop/projects/${fixture.project.id}/scenes/${scene.document.id}`));
  await expect(workspaceHeading(page)).toBeVisible();
  fixture.scene = scene;
  await expect(page.getByRole('heading', { name: scene.document.title, exact: true })).toBeVisible();
  await expect(manuscriptEditor(page)).toBeVisible();
  await expect(page.getByLabel('作品', { exact: true })).toHaveValue(fixture.project.id);
  await expect(page.getByRole('navigation', { name: '現在の原稿' })).toContainText(fixture.project.title);
  await expect
    .poll(async () =>
      manuscriptEditor(page)
        .locator('.cm-line')
        .evaluateAll(lines =>
          lines
            .map(line => line.textContent ?? '')
            .join('\n')
            .replace(/\n+$/u, ''),
        ),
    )
    .toBe(scene.revision.markdown.replace(/\n+$/u, ''));
  await expectNoUnsavedDeviceChanges(page);
  return { ...fixture, author };
}

async function readJournal(page: Page): Promise<DraftRecord[]> {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('scriptorium-recovery');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    });
    try {
      const transaction = database.transaction('persistenceDrafts', 'readonly');
      const records = await new Promise<DraftRecord[]>((resolve, reject) => {
        const request = transaction.objectStore('persistenceDrafts').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB journal read failed'));
      });
      return records;
    } finally {
      database.close();
    }
  });
}

async function expectDraft(page: Page, documentId: string, text: string): Promise<void> {
  await expect
    .poll(async () => (await readJournal(page)).some(entry => entry.documentId === documentId && entry.markdown === text))
    .toBe(true);
}

async function readPersistedDocument(
  author: AuthorSession,
  projectId: string,
  documentId: string,
): Promise<{ id: string; markdown: string }> {
  const response = await author.fetch(`/api/v1/persistence/projects/${projectId}/documents/${documentId}`);
  expect(response.ok()).toBe(true);
  const value = (await response.json()) as { revision?: { id: string; markdown: string } };
  assert.ok(value.revision && typeof value.revision.markdown === 'string');
  return value.revision;
}

function workspaceToolbar(page: Page) {
  return page.getByRole('toolbar', { name: workspaceLabels.toolbar });
}

async function openPanelMenu(page: Page): Promise<void> {
  await openWorkspacePanelMenu(page);
}

async function closePanelMenu(page: Page): Promise<void> {
  const details = workspaceToolbar(page).locator('details');
  if (await details.evaluate(element => (element as HTMLDetailsElement).open)) {
    await details.locator('summary').click();
  }
  await expect.poll(() => details.evaluate(element => (element as HTMLDetailsElement).open)).toBe(false);
}

async function workspaceStorage(page: Page): Promise<{ key: string; raw: string | null }> {
  return page.evaluate(() => {
    const prefix = 'scriptorium:workspace:v2:';
    const key = Object.keys(localStorage).find(candidate => candidate.startsWith(prefix) && candidate.endsWith(':desktop'));
    return { key: key ?? '', raw: key ? localStorage.getItem(key) : null };
  });
}

function containsLayoutNode(root: unknown, type: string, panelIds: string[]): boolean {
  if (!root || typeof root !== 'object') return false;
  const node = root as { type?: unknown; panelId?: unknown; activePanelId?: unknown; children?: unknown };
  if (node.type === type) {
    const contained = new Set<string>();
    const collect = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      const current = value as { panelId?: unknown; children?: unknown };
      if (typeof current.panelId === 'string') contained.add(current.panelId);
      if (Array.isArray(current.children)) for (const child of current.children) collect(child);
    };
    collect(root);
    if (panelIds.every(panelId => contained.has(panelId))) return true;
  }
  return Array.isArray(node.children) && node.children.some(child => containsLayoutNode(child, type, panelIds));
}

function firstSplitSizes(root: unknown): number[] | null {
  if (!root || typeof root !== 'object') return null;
  const node = root as { type?: unknown; sizes?: unknown; children?: unknown };
  if (node.type === 'split' && Array.isArray(node.sizes) && node.sizes.every(size => typeof size === 'number')) {
    return node.sizes as number[];
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const sizes = firstSplitSizes(child);
      if (sizes) return sizes;
    }
  }
  return null;
}

function parseStoredWorkspace(raw: string | null): WorkspaceSnapshotRecord {
  assert.ok(raw, '保存済みのワークスペースがありません');
  return JSON.parse(raw) as WorkspaceSnapshotRecord;
}

async function readWorkspace(page: Page): Promise<WorkspaceState> {
  const storage = await workspaceStorage(page);
  expect(storage.key).not.toBe('');
  return parseStoredWorkspace(storage.raw).layout;
}

/** Connection settings are folded away from the everyday request surface. */
async function openConnectionSettings(panel: Locator) {
  await panel.getByText('接続設定（外部AI・このPCのモデル）', { exact: true }).click();
}

async function panelAction(page: Page, name: string) {
  await openPanelMenu(page);
  await workspaceToolbar(page).getByRole('button', { name, exact: true }).click();
  await closePanelMenu(page);
}

async function floatOutlineFromList(page: Page) {
  await expect(page.locator('[data-workspace-panel="outline"]')).toBeVisible();
  await openPanelMenu(page);
  const action = workspaceToolbar(page).getByRole('button', { name: '作品と構成を浮かせる', exact: true });
  await expect(action).toHaveText('浮かせる');
  await action.press('Enter');
  await expect(page.locator('[data-floating-panel="outline"]').getByRole('button', { name: '作品と構成をドックに戻す' })).toBeFocused();
}

test('command search opens the exact scene and retains the manuscript on return', async ({ page, authorizeAuthor }) => {
  const fixture = await openFixtureScene(page, authorizeAuthor);
  const next = fixture.scenes[1];
  await page.keyboard.press('Control+Shift+P');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').fill(next.document.title);
  // Enter in the search box runs the narrowed result without leaving the keyboard.
  await dialog.getByRole('textbox').press('Enter');
  await expect(page).toHaveURL(new RegExp(`/scenes/${next.document.id}$`));
  await expect.poll(() => readManuscriptMarkdown(page)).toContain('Lantern Harbor');
  await page.locator(`.pg-outline-item[data-document-id="${fixture.scene.document.id}"] .pg-outline-document`).click();
  await expect(page).toHaveURL(new RegExp(`/scenes/${fixture.scene.document.id}$`));
  await expect.poll(() => readManuscriptMarkdown(page)).toContain('Beacon Quay');
});

test('writing keeps the outline and editor visible while tools share the right tab group', async ({ page, authorizeAuthor }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openFixtureScene(page, authorizeAuthor);
  const toolbar = workspaceToolbar(page);
  const editor = page.locator('[data-workspace-panel="editor"]');
  const outline = page.locator('[data-workspace-panel="outline"]');
  const inspector = page.locator('[data-workspace-panel="inspector"]');
  const trigger = toolbar.locator('summary');
  const list = toolbar.locator('.st-workspace-panel-menu-list');
  // Opening is explicit, and the search stays next to its trigger in the tab order and on screen.
  await expect(list).toBeHidden();
  await openPanelMenu(page);
  await expect(trigger).toBeFocused();
  await expect(list).toBeInViewport({ ratio: 1 });
  const origin = await trigger.boundingBox();
  const popup = await list.boundingBox();
  assert.ok(origin && popup);
  expect(popup.x).toBeLessThan(origin.x + origin.width);
  expect(popup.x + popup.width).toBeGreaterThan(origin.x);
  expect(popup.y - origin.y - origin.height).toBeGreaterThanOrEqual(0);
  expect(popup.y - origin.y - origin.height).toBeLessThan(12);
  await page.mouse.move(0, 0);
  await expect(list).toBeVisible();
  await page.keyboard.press('Tab');
  const panelSearch = list.getByRole('searchbox', { name: 'パネルを検索' });
  await expect(panelSearch).toBeFocused();
  await panelSearch.fill('作品と構成');
  await panelSearch.press('Escape');
  await expect(list).toBeHidden();
  await expect(page.getByRole('button', { name: '道具', exact: true })).toBeFocused();

  await page.setViewportSize({ width: 768, height: 960 });
  for (const mode of ['light', 'dark']) {
    await openAccountMenu(page);
    await page.getByLabel('外観', { exact: true }).selectOption(mode);
    await page.locator('summary').filter({ hasText: 'アカウント' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-zp-theme', mode);
    await useLayoutControl(page, '執筆');
    await openPanelMenu(page);
    await expect(panelSearch).toHaveValue('');
    const action = list.getByRole('button', { name: '作品と構成を浮かせる', exact: true });
    await expect(action).toHaveText('浮かせる');
    await expect(action).toBeInViewport({ ratio: 1 });
    for (const surface of [page.locator('html'), page.locator('.st-studio-topbar'), list, action]) {
      expect(await surface.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    await closePanelMenu(page);
    const manuscript = manuscriptEditor(page);
    await manuscript.press('Control+End');
    const draft = mode === 'light' ? '春の参照' : '冬の参照';
    await page.keyboard.insertText(`${draft}前後`);
    await manuscript.press('ArrowLeft');
    const beforeReference = (await workspaceStorage(page)).raw;
    await requestWorkspaceCommand(page, '知識を参照');
    const reference = page.locator('[data-reference-panel="inspector"]');
    const search = reference.getByRole('searchbox');
    await expect(search).toBeFocused();
    await search.fill('Beacon');
    await page.keyboard.press('Shift+Tab');
    await expect(reference.getByRole('button', { name: '本文へ戻る', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(reference).toHaveCount(0);
    await expect(manuscript).toBeFocused();
    expect((await workspaceStorage(page)).raw).toBe(beforeReference);
    await page.keyboard.insertText('と');
    await expect(manuscript).toContainText(`${draft}前と後`);
    await requestWorkspaceCommand(page, '知識を参照');
    await reference.getByRole('button', { name: '配置に固定', exact: true }).click();
    await expect(reference).toHaveCount(0);
    await expect(inspector).toBeVisible();
    await expect(outline).toBeVisible();
    await expect(editor).toBeVisible();
    const left = await outline.boundingBox();
    const middle = await editor.boundingBox();
    const right = await inspector.boundingBox();
    if (!left || !middle || !right) throw new Error('Writing panels must have visible bounds');
    expect(left.x + left.width).toBeLessThanOrEqual(middle.x + 1);
    expect(middle.x + middle.width).toBeLessThanOrEqual(right.x + 1);
    await panelAction(page, '提案レビューを表示');
    const tabs = page.getByRole('tablist', { name: workspaceLabels.panelTabs });
    const review = tabs.getByRole('tab', { name: persistenceLabels.proposalReview, exact: true });
    const knowledge = tabs.getByRole('tab', { name: '知識と根拠', exact: true });
    await expect(review).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.getByRole('tab')).toHaveCount(2);
    await review.press('ArrowLeft');
    await expect(knowledge).toBeFocused();
    await expect(knowledge).toHaveAttribute('aria-selected', 'true');
    await expect(inspector).toBeVisible();
    await expect(inspector.getByRole('heading', { name: '知識と根拠', exact: true })).toHaveCount(0);
    await knowledge.press('ArrowRight');
    await expect(review).toBeFocused();
    await expect(review).toBeInViewport({ ratio: 1 });
    await expect(outline).toBeVisible();
    await expect(editor).toBeVisible();
    expect(await tabs.evaluate(el => el.getBoundingClientRect().left)).toBeGreaterThanOrEqual(middle.x + middle.width - 1);
  }

  const workspace = page.getByRole('region', { name: '可変ワークスペース' });
  await openLayoutEditing(page);
  await editor.getByRole('button', { name: '原稿を最大化' }).click();
  await expect(workspace).toHaveAttribute('data-maximized-panel', 'editor');
  await openPanelMenu(page);
  const openOutline = list.getByRole('button', { name: '作品と構成を開く', exact: true });
  await openOutline.click({ trial: true });
  await openOutline.press('Enter');
  await expect(outline).toBeFocused();
  await outline.getByRole('treeitem', { name: 'Scene One シーン', exact: true }).click({ trial: true });
});

test('editor-only writing splits on first tool but legacy custom layouts retain their original target', async ({
  page,
  authorizeAuthor,
}) => {
  await openFixtureScene(page, authorizeAuthor);
  await useLayoutControl(page, '執筆');
  const { key, raw } = await workspaceStorage(page);
  if (!raw) throw new Error('Expected a saved writing preset');
  const snapshot = JSON.parse(raw) as WorkspaceSnapshotRecord;
  const editor = { type: 'leaf', panelId: 'editor' };
  const inspector = { type: 'leaf', panelId: 'inspector' };
  const restore = async () => {
    const bytes = JSON.stringify(snapshot);
    await page.evaluate(({ key, bytes }) => localStorage.setItem(key, bytes), { key, bytes });
    await page.reload();
    await expect(manuscriptEditor(page)).toBeVisible();
    return bytes;
  };
  snapshot.layout.root = editor;
  snapshot.layout.hiddenPanelIds.push('outline');
  await restore();
  await panelAction(page, '知識と根拠を表示');
  const first = await readWorkspace(page);
  expect(first.root).toMatchObject({ type: 'split', direction: 'horizontal', children: [editor, inspector] });
  await panelAction(page, '提案レビューを表示');
  expect((await readWorkspace(page)).root).toMatchObject({
    children: [editor, { type: 'stack', activePanelId: 'review', children: [inspector, { panelId: 'review' }] }],
  });

  snapshot.layout = {
    ...first,
    preset: 'custom',
    root: { type: 'split', direction: 'horizontal', id: 'split-legacy', sizes: [72, 28], children: [editor, inspector] },
  };
  const original = await restore();
  await panelAction(page, '提案レビューを表示');
  await expect(page.getByRole('tab', { name: '原稿', exact: true })).toBeVisible();
  await expect(page.locator('[data-workspace-panel="inspector"]')).toBeVisible();
  expect((await workspaceStorage(page)).raw).not.toBe(original);

  await page.reload();
  // The auto-saved review tab is active in the editor's group, so only the manuscript tab is visible.
  await expect(page.getByRole('tab', { name: '原稿', exact: true })).toBeVisible();
  await expect(page.locator('[data-workspace-panel="inspector"]')).toBeVisible();
  await expect(page.getByRole('tab', { name: persistenceLabels.proposalReview })).toHaveCount(1);
});

test('AI panel restores focus from maximization and releases only explicitly authorized inference', async ({ page, authorizeAuthor }) => {
  // biome-ignore lint/suspicious/noSkippedTests: only Full installs the Assistant contribution.
  test.skip(profile !== 'full', 'Requires the Assistant contribution.');
  const sockets: string[] = [];
  const frames: string[] = [];
  const closed: string[] = [];
  // Observe the browser's real connection to the disposable API; do not intercept Upgrade.
  page.on('websocket', socket => {
    if (!new URL(socket.url()).pathname.endsWith('/local-inference')) return;
    sockets.push(socket.url());
    socket.on('framesent', ({ payload }) => frames.push(payload.toString()));
    socket.on('close', () => closed.push(socket.url()));
  });
  const { project } = await openFixtureScene(page, authorizeAuthor);
  const origin = new URL(page.url()).origin;
  const requests: string[] = [];
  await using modelApi = createHttpServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/v1/models' || request.headers.origin !== origin) {
      response.writeHead(404).end();
      return;
    }
    requests.push(request.url);
    response
      .writeHead(200, { 'access-control-allow-origin': origin, 'content-type': 'application/json' })
      .end(JSON.stringify({ data: [{ id: 'fixture-model' }] }));
  });
  modelApi.listen(0, '127.0.0.1');
  await once(modelApi, 'listening');
  const modelAddress = modelApi.address();
  assert.ok(modelAddress && typeof modelAddress !== 'string');
  const panel = page.locator('[data-reference-panel="module:assistant.context"]');
  await panelAction(page, '知識と根拠を表示');
  await openLayoutEditing(page);
  await page.getByRole('button', { name: '原稿を最大化', exact: true }).click();
  await expect(page.locator('[data-workspace-panel="editor"].is-maximized')).toBeVisible();
  const beforeReference = (await workspaceStorage(page)).raw;
  await requestWorkspaceCommand(page, 'AIに依頼');
  await expect(panel).toBeFocused();
  await expect(page.locator('[data-workspace-panel="editor"].is-maximized')).toBeVisible();
  expect((await workspaceStorage(page)).raw).toBe(beforeReference);
  await expect(page.getByRole('tab', { name: 'AIに依頼', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('heading', { name: 'このPCのモデルを使う', exact: true })).toBeHidden();
  await openConnectionSettings(panel);
  await expect(panel.getByRole('heading', { name: 'このPCのモデルを使う', exact: true })).toBeVisible();
  await expect(panel.getByRole('heading', { name: '外部AIをこの作品につなぐ', exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'URLをコピー' })).toBeHidden();
  await panel.getByRole('button', { name: 'MCPの接続先を確認' }).click();
  await expect(panel.getByText('この画面では公開MCPの接続先を確認できません。', { exact: false })).toBeVisible();
  const allow = panel.getByRole('checkbox', { name: '接続中だけ推論を許可する' });
  await expect(allow).toBeDisabled();
  expect(requests).toEqual([]);
  expect(sockets).toEqual([]);
  await panel.getByLabel('ポート番号（127.0.0.1に固定）').fill(String(modelAddress.port));
  await panel.getByRole('button', { name: '接続を診断してモデルを取得' }).click();
  await expect(panel.getByRole('combobox', { name: 'モデル', exact: true })).toHaveValue('fixture-model');
  await expect(allow).not.toBeChecked();
  expect(requests).toEqual(['/v1/models']);
  expect(sockets).toEqual([]);
  await allow.check();
  await expect(panel.getByText('Station に接続しました。', { exact: false })).toBeVisible();
  await expect.poll(() => frames).toEqual([JSON.stringify({ type: 'ready' })]);
  expect(sockets.map(url => new URL(url).pathname)).toEqual([`/api/projects/${project.id}/local-inference`]);
  expect(closed).toEqual([]);
  await panel.getByRole('button', { name: '閉じる', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(manuscriptEditor(page)).toBeFocused();
  await expect(page.locator('[data-workspace-panel="editor"].is-maximized')).toBeVisible();
  expect((await workspaceStorage(page)).raw).toBe(beforeReference);
  await expect.poll(() => closed).toEqual(sockets);
  await requestWorkspaceCommand(page, 'AIに依頼');
  await expect(panel).toBeFocused();
  await openConnectionSettings(panel);
  await expect(allow).toBeDisabled();
  await expect(allow).not.toBeChecked();
  expect(sockets).toHaveLength(1);
  expect(requests).toEqual(['/v1/models']);
  await panel.getByRole('button', { name: '配置に固定', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.locator('[data-workspace-panel="module:assistant.context"]')).toBeVisible();
  expect((await workspaceStorage(page)).raw).not.toBe(beforeReference);
});

test('AI request previews saved context and hands off without sending or applying anything', async ({ page, authorizeAuthor }) => {
  // biome-ignore lint/suspicious/noSkippedTests: only Full installs the Assistant contribution.
  test.skip(profile !== 'full', 'Requires the Assistant contribution.');
  const { project, scene, scenes, author } = await openFixtureScene(page, authorizeAuthor);
  const saved = await readPersistedDocument(author, project.id, scene.document.id);
  const origin = new URL(page.url()).origin;
  const prompts: string[] = [];
  let hold = false;
  let fail = false;
  await using modelApi = createHttpServer(async (request, response) => {
    const cors = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'content-type' };
    if (request.method === 'OPTIONS') response.writeHead(204, cors).end();
    else if (request.url === '/v1/models')
      response.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'request-model' }] }));
    else {
      let body = '';
      for await (const chunk of request) body += chunk;
      prompts.push(body);
      response.writeHead(200, { ...cors, 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '生成した続き' } }] })}\n\n`);
      // Ending without the terminator is a stream that failed after some text arrived.
      if (fail) response.end();
      else if (!hold) response.end('data: [DONE]\n\n');
    }
  });
  modelApi.listen(0, '127.0.0.1');
  await once(modelApi, 'listening');
  const address = modelApi.address();
  assert.ok(address && typeof address !== 'string');

  await requestWorkspaceCommand(page, 'AIに依頼');
  const panel = page.locator('[data-reference-panel="module:assistant.context"]');
  const instruction = panel.getByLabel('依頼内容', { exact: true });
  for (const name of ['続きを書く', '文章を推敲', '設定を確認', '展開を相談', '読者の反応', '自由に依頼'])
    await expect(panel.getByRole('button', { name, exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '続きを書く', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await instruction.fill('雨の描写を足してください。');
  await panel.getByRole('button', { name: '文章を推敲', exact: true }).click();
  await expect(instruction).toHaveValue('雨の描写を足してください。');
  await panel.getByRole('button', { name: '目的の初期文に戻す' }).click();
  await panel.getByRole('button', { name: '続きを書く', exact: true }).click();
  await expect(instruction).toHaveValue(/続き/u);

  await panel.getByRole('button', { name: '文脈を確認' }).click();
  await expect(panel.getByText('対象の原稿（1件）', { exact: true })).toBeVisible();
  await expect(
    panel
      .getByText('次の場面がありません', { exact: true })
      .or(panel.getByText('前の場面がありません', { exact: true }))
      .first(),
  ).toBeVisible();

  await panel.getByRole('button', { name: '依頼文を作成' }).click();
  const request = panel.locator('pre').filter({ hasText: 'get_writing_context' });
  await expect(request).toContainText(`"scene_id": "${scene.document.id}"`);
  await expect(request).toContainText('"purpose": "continuation"');
  await expect(request).not.toContainText(saved.markdown.trim());

  const hiddenPassages = ['The first line of the story.', 'A submerged brass archive waits below Lantern Harbor.'] as const;
  expect(saved.markdown).toContain(hiddenPassages[0]);
  const nextScene = scenes[1];
  assert.ok(nextScene);
  const future = await readPersistedDocument(author, project.id, nextScene.document.id);
  expect(future.markdown).toContain(hiddenPassages[1]);
  await panel.getByRole('button', { name: '読者の反応', exact: true }).click();
  const readerPreview = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/actions/assistant.context.preview'));
  await panel.getByRole('button', { name: '文脈を確認' }).click();
  const readerResult = (await (await readerPreview).json()) as { ok: boolean; data: { scope: string; parts: Array<{ kind: string }> } };
  expect(readerResult.ok).toBe(true);
  expect(readerResult.data.scope).toBe('reader');
  expect(readerResult.data.parts.map(part => part.kind)).not.toContain('manuscript');
  for (const passage of hiddenPassages) expect(JSON.stringify(readerResult.data.parts)).not.toContain(passage);
  await expect(panel.getByText(/読者の視点・/u)).toBeVisible();
  await expect(panel.getByText('この視点では、作者だけの本文・メモ・未確定の知識を含めません', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: '依頼文を作成' }).click();
  const readerRequest = panel.locator('pre').filter({ hasText: 'get_context_package' });
  await expect(readerRequest).toContainText('"scope": "reader"');
  await expect(readerRequest).not.toContainText(saved.markdown.trim());
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await panel.getByRole('button', { name: '依頼文をコピー' }).click();
  await expect(panel.getByText('コピーしました。', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(await readerRequest.textContent());

  await panel.getByRole('button', { name: 'プロンプトをコピー', exact: true }).click();
  const promptResponse = page.waitForResponse(response =>
    new URL(response.url()).pathname.endsWith('/actions/assistant.context.prompt.preview'),
  );
  await panel.getByRole('button', { name: 'プロンプトを作成' }).click();
  const promptResult = (await (await promptResponse).json()) as { ok: boolean; data: { system: string; prompt: string } };
  expect(promptResult.ok).toBe(true);
  const expectedPrompt = `${promptResult.data.system}\n\n${promptResult.data.prompt}`;
  const promptBody = JSON.parse(promptResult.data.prompt) as { context: Array<{ kind: string }> };
  expect(promptBody.context.map(part => part.kind)).not.toContain('manuscript');
  for (const passage of hiddenPassages) expect(expectedPrompt).not.toContain(passage);
  await panel.getByRole('button', { name: 'プロンプトをコピー', exact: true }).and(panel.locator('button:not([aria-pressed])')).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expectedPrompt);
  await panel.getByRole('button', { name: '続きを書く', exact: true }).click();
  await panel.getByRole('button', { name: 'ローカルAI', exact: true }).click();
  const generate = panel.getByRole('button', { name: 'ローカル生成' });
  await expect(generate).toBeDisabled();
  await openConnectionSettings(panel);
  await panel.getByLabel('ポート番号（127.0.0.1に固定）').fill(String(address.port));
  await panel.getByRole('button', { name: '接続を診断してモデルを取得' }).click();
  await expect(panel.getByRole('combobox', { name: 'モデル', exact: true })).toHaveValue('request-model');
  await generate.click();
  await expect(panel.getByText('生成が完了しました。', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '結果をコピー' })).toBeVisible();
  hold = true;
  await generate.click();
  await expect.poll(() => prompts.length).toBe(2);
  await panel.getByRole('button', { name: '生成をキャンセル' }).click();
  await expect(panel.getByText('生成をキャンセルしました。', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '結果をコピー' })).toBeHidden();
  hold = false;
  fail = true;
  await generate.click();
  await expect(panel.getByText('生成が完了する前に接続が切れました。', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '結果をコピー' })).toBeHidden();
  assert.match(prompts[0] ?? '', /continuation/u);
  expect((await readPersistedDocument(author, project.id, scene.document.id)).markdown).toBe(saved.markdown);

  // Withdrawing consent while the request is being written leaves no passage behind.
  const actionRoute = '**/actions/assistant.context.preview';
  let release = () => {};
  const released = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route(actionRoute, async route => {
    await released;
    await route.continue();
  });
  await manuscriptEditor(page).press('ControlOrMeta+a');
  const sentBeforeSelection = prompts.length;
  const selectionMenu = page.locator('.pg-editor-selection-menu');
  await selectionMenu.locator('summary').press('Enter');
  await selectionMenu.getByRole('button', { name: 'AI推敲', exact: true }).press('Enter');
  await expect(panel.getByRole('button', { name: '文章を推敲', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.getByRole('button', { name: '選択範囲', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(prompts).toHaveLength(sentBeforeSelection);
  await panel.getByRole('button', { name: '外部AI（MCP）', exact: true }).click();
  const include = panel.getByLabel('依頼文に選択範囲の本文を含める');
  await expect(include).not.toBeChecked();
  await include.check();
  const held = page.waitForRequest(actionRoute);
  await panel.getByRole('button', { name: '依頼文を作成' }).click();
  await held;
  await include.uncheck();
  const answered = page.waitForResponse(actionRoute);
  release();
  await answered;
  await expect(panel.getByRole('button', { name: '依頼文を作成' })).toBeEnabled();
  await expect(panel.locator('pre').filter({ hasText: '選択範囲' })).toHaveCount(0);
  await page.unroute(actionRoute);
  await include.check();
  await panel.getByRole('button', { name: '依頼文を作成' }).click();
  await expect(panel.locator('pre').filter({ hasText: '対象は場面全体ではなく' })).toBeVisible();

  // A passage that exists only in the unsaved draft never reaches an external request.
  await page.route('**/api/v1/persistence/projects/*/documents/*', route =>
    route.request().method() === 'PATCH' ? route.abort('failed') : route.continue(),
  );
  await replaceManuscript(page, 'まだ保存していない一文。');
  await manuscriptEditor(page).press('ControlOrMeta+a');
  await panel.getByRole('button', { name: '外部AI（MCP）', exact: true }).click();
  await panel.getByRole('button', { name: '文章を推敲', exact: true }).click();
  await panel.getByRole('button', { name: '選択範囲', exact: true }).click();
  await panel.getByLabel('保存済みの版で依頼する').check();
  await include.check();
  await panel.getByRole('button', { name: '依頼文を作成' }).click();
  await expect(panel.getByText('選択範囲が保存済みの本文にありません。', { exact: false })).toBeVisible();
  await expect(panel.locator('pre').filter({ hasText: 'まだ保存していない一文' })).toHaveCount(0);
});

test('AI selection rewrite keeps generation available without propose and sends only an explicit ChangeSet', async ({
  page,
  authorizeAuthor,
}) => {
  // biome-ignore lint/suspicious/noSkippedTests: the selected profile owns the Assistant contribution.
  test.skip(profile !== 'full', 'Requires the Assistant contribution.');
  const { project, scene, author } = await openFixtureScene(page, authorizeAuthor, 0, true);
  const sentence = '夜の駅で彼をゆっくりと見つけた。';
  const replacement = '夜の駅で彼を見つけた。';
  await replaceManuscript(page, sentence);
  await expectServerSaved(page);
  const before = await readPersistedDocument(author, project.id, scene.document.id);
  const origin = new URL(page.url()).origin;
  await using modelApi = createHttpServer((request, response) => {
    const cors = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'content-type' };
    if (request.method === 'OPTIONS') response.writeHead(204, cors).end();
    else if (request.url === '/v1/models')
      response.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'request-model' }] }));
    else {
      request.resume();
      response.writeHead(200, { ...cors, 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: replacement } }] })}\n\ndata: [DONE]\n\n`);
    }
  });
  modelApi.listen(0, '127.0.0.1');
  await once(modelApi, 'listening');
  const address = modelApi.address();
  assert.ok(address && typeof address !== 'string');
  const sessionPath = '**/api/session';
  const actionsPath = `**/api/projects/${project.id}/actions`;
  const member = (permissions: string[]) => ({ role: 'member', createProjects: false, projects: [{ projectId: project.id, permissions }] });
  // Project the actual author API responses through the existing UI permission boundary.
  await page.route(sessionPath, async route => {
    const response = await route.fetch();
    const session = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...session, principal: member(['read', 'write']) } });
  });
  await page.route(actionsPath, async route => {
    const response = await route.fetch();
    const result = (await response.json()) as { actions: Array<{ effect: string }> };
    await route.fulfill({ response, json: { ...result, actions: result.actions.filter(action => action.effect !== 'propose') } });
  });
  const reloadSession = async () => {
    const response = page.waitForResponse(item => new URL(item.url()).pathname === '/api/session');
    await page.reload();
    return (await (await response).json()) as { principal: { role: string } };
  };
  const openAndGenerate = async () => {
    await expect(manuscriptEditor(page)).toBeVisible();
    await manuscriptEditor(page).press('ControlOrMeta+a');
    const selectionMenu = page.locator('.pg-editor-selection-menu');
    await selectionMenu.locator('summary').press('Enter');
    await selectionMenu.getByRole('button', { name: 'AI推敲', exact: true }).press('Enter');
    const panel = page.locator('[data-reference-panel="module:assistant.context"]');
    await expect(panel.getByRole('button', { name: '選択範囲', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await panel.getByRole('button', { name: 'ローカルAI', exact: true }).click();
    await openConnectionSettings(panel);
    await panel.getByLabel('ポート番号（127.0.0.1に固定）').fill(String(address.port));
    await panel.getByRole('button', { name: '接続を診断してモデルを取得' }).click();
    await expect(panel.getByRole('combobox', { name: 'モデル', exact: true })).toHaveValue('request-model');
    await panel.getByRole('button', { name: 'ローカル生成' }).click();
    await expect(panel.getByText('生成が完了しました。', { exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: '結果をコピー' })).toBeVisible();
    return panel;
  };
  expect((await reloadSession()).principal.role).toBe('member');
  await openPanelMenu(page);
  const toolbar = workspaceToolbar(page);
  await toolbar.getByRole('searchbox', { name: 'パネルを検索' }).fill('用語辞典');
  await toolbar.getByRole('button', { name: '用語辞典を表示', exact: true }).click();
  await closePanelMenu(page);
  const terms = page.locator('[data-workspace-panel="module:search.terms"]');
  await expect(terms).toContainText('Beacon Quay');
  await expect(terms.getByRole('button', { name: '用語「Beacon Quay」の参照先を開く', exact: true })).toBeVisible();
  await expect(terms.getByRole('button', { name: '用語「Beacon Quay」の削除案を作成', exact: true, includeHidden: true })).toBeHidden();
  await expect(terms.getByLabel('用語', { exact: true })).toBeHidden();
  await expect(terms.getByLabel('表記', { exact: true })).toBeHidden();

  await openPanelMenu(page);
  await toolbar.getByRole('searchbox', { name: 'パネルを検索' }).fill('意味インデックスとプライバシー');
  const settingsRead = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/actions/semantic.settings.read'));
  await toolbar.getByRole('button', { name: '意味インデックスとプライバシーを表示', exact: true }).click();
  await closePanelMenu(page);
  const settingsResult = (await (await settingsRead).json()) as { ok: boolean; data: { settings: { rerankerEnabled: boolean } } };
  expect(settingsResult.ok).toBe(true);
  const semantic = page.locator('[data-workspace-panel="module:semantic.index"]');
  const currentSetting = `並べ替えの現在設定: ${settingsResult.data.settings.rerankerEnabled ? '有効' : '無効'}`;
  await expect(semantic.getByText(currentSetting, { exact: true })).toBeVisible();
  await expect(semantic.getByRole('button', { name: '設定案を作成', exact: true })).toBeHidden();
  const restricted = await openAndGenerate();
  await expect(restricted.locator('button').filter({ hasText: '置換案をレビューへ送る' })).toBeHidden();
  await expect(restricted.getByLabel('提案する文章（必要な部分だけに直してください）')).toBeHidden();
  expect(await readPersistedDocument(author, project.id, scene.document.id)).toEqual(before);

  await page.unroute(sessionPath);
  await page.unroute(actionsPath);
  expect((await reloadSession()).principal.role).toBe('owner');
  const permitted = await openAndGenerate();
  await expect(permitted.getByLabel('提案する文章（必要な部分だけに直してください）')).toHaveValue(replacement);
  const result = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/actions/assistant.rewrite.propose'));
  await permitted.getByRole('button', { name: '置換案をレビューへ送る', exact: true }).click();
  const response = await result;
  expect(response.request().postDataJSON()).toMatchObject({
    input: { sceneId: scene.document.id, selectedText: sentence, replacementText: replacement },
  });
  const proposed = (await response.json()) as { ok: boolean; data: { changeSet: { id: string } } };
  expect(proposed.ok).toBe(true);
  const path = `/api/v1/persistence/projects/${project.id}/changesets/${proposed.data.changeSet.id}`;
  const fetched = await author.fetch(path);
  expect(fetched.ok()).toBe(true);
  const { changeSet } = (await fetched.json()) as { changeSet: { id: string; status: string } };
  expect(changeSet).toMatchObject({ id: proposed.data.changeSet.id, status: 'proposed' });
  expect(await readPersistedDocument(author, project.id, scene.document.id)).toEqual(before);
});

test('desktop workspace presets, arbitrary docking, panel visibility and layout persistence preserve drafts', async ({
  page,
  authorizeAuthor,
}) => {
  const fixture = await openFixtureScene(page, authorizeAuthor);

  const workspace = page.locator('.st-workspace');
  const toolbar = workspaceToolbar(page);
  await expect(workspace).toBeVisible();
  await expect(workspace.locator('[data-workspace-panel="editor"]')).toBeVisible();

  for (const { label, preset } of [
    { label: '執筆', preset: 'writing' },
    { label: '調査', preset: 'research' },
    { label: 'レビュー', preset: 'review' },
  ] as const) {
    await useLayoutControl(page, label);
    const saved = await readWorkspace(page);
    expect(saved.version).toBe(1);
    expect(saved.preset).toBe(preset);
    await expect(workspace.locator('[data-workspace-panel="editor"]')).toBeVisible();
  }

  await useLayoutControl(page, '執筆');
  await readWorkspace(page);

  await openLayoutEditing(page);
  await placeEditor(page, 0.88);
  const splitLayout = await readWorkspace(page);
  expect(containsLayoutNode(splitLayout.root, 'split', ['editor', 'outline'])).toBe(true);
  const beforeResize = firstSplitSizes(splitLayout.root);
  expect(beforeResize).not.toBeNull();
  const resizeHandle = page.getByRole('separator', { name: '左右のパネル幅を変更' });
  await expect(resizeHandle).toBeVisible();
  await resizeHandle.focus();
  const priorResize = (await workspaceStorage(page)).raw;
  await resizeHandle.press('ArrowRight');
  await expect.poll(async () => (await workspaceStorage(page)).raw).not.toBe(priorResize);
  const resizedLayout = await readWorkspace(page);
  expect(firstSplitSizes(resizedLayout.root)).not.toEqual(beforeResize);

  await placeEditor(page, 0.5);
  await expect(page.locator('[data-panel-tab=editor]')).toBeVisible();
  const tabLayout = await readWorkspace(page);
  expect(containsLayoutNode(tabLayout.root, 'stack', ['editor', 'outline'])).toBe(true);

  const draftPrefix = 'Workspace changes preserve ';
  const draftSuffix = 'the caret across panel state updates.';
  const editor = page.locator('.cm-content');
  await replaceManuscript(page, draftPrefix);
  await expect(editor).toHaveText(draftPrefix);
  await editor.pressSequentially(draftSuffix);
  const draft = draftPrefix + draftSuffix;
  await expect(editor).toHaveText(draft);
  await expectDraft(page, fixture.scene.document.id, draft);

  // The frame that scrolls the manuscript is recreated when the panel returns; the offset must follow it.
  const body = workspace.locator('[data-workspace-panel="editor"] .st-workspace-panel-body');
  const scrollTop = () => body.evaluate(element => element.scrollTop);
  await replaceManuscript(page, `${'行\n'.repeat(40)}${draft}`);
  await body.evaluate(element => element.scrollTo(0, 200));
  await openPanelMenu(page);
  await toolbar.getByRole('button', { name: '原稿を隠す', exact: true }).click();
  await expect(workspace.locator('[data-workspace-panel="editor"]')).toHaveCount(0);
  await toolbar.getByRole('button', { name: '原稿を表示', exact: true }).click();
  await expect.poll(scrollTop).toBe(200);
  await replaceManuscript(page, draft);
  const savedCustomLayout = await readWorkspace(page);
  expect(savedCustomLayout.preset).toBe('custom');
  expect(savedCustomLayout.hiddenPanelIds).not.toContain('editor');

  const persisted = await workspaceStorage(page);
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expect(page.locator('.st-workspace')).toBeVisible();
  await expect(page.locator('[data-workspace-panel="editor"] .cm-content')).toHaveText(draft);
  await expect.poll(async () => (await workspaceStorage(page)).raw).toBe(persisted.raw);
});

test('desktop preset sizing updates the live split and autosaves without replacing the editor', async ({ page, authorizeAuthor }) => {
  await openFixtureScene(page, authorizeAuthor);

  const workspace = page.locator('.st-workspace');
  const toolbar = workspaceToolbar(page);
  const editorPanel = workspace.locator('[data-workspace-panel="editor"]');
  const editorShare = async (): Promise<number> =>
    editorPanel.evaluate(element => {
      const group = element.closest<HTMLElement>('[data-group]');
      if (!group) throw new Error('Editor panel is missing its resizable group');
      return element.getBoundingClientRect().width / group.getBoundingClientRect().width;
    });
  await expect(editorPanel).toBeVisible();
  await page.evaluate(() => {
    (window as Window & { __presetEditorNode?: Element }).__presetEditorNode = document.querySelector('.cm-editor') ?? undefined;
  });

  const resizeHandle = page.getByRole('separator', { name: '左右のパネル幅を変更' });
  await expect(resizeHandle).toBeVisible();
  await resizeHandle.focus();
  const priorResize = (await workspaceStorage(page)).raw;
  await resizeHandle.press('ArrowRight');
  await expect.poll(async () => (await workspaceStorage(page)).raw).not.toBe(priorResize);
  const savedLayout = await readWorkspace(page);
  expect(savedLayout.preset).toBe('custom');
  const persistedBeforePreset = await workspaceStorage(page);
  expect(persistedBeforePreset.raw).not.toBeNull();

  const layoutToggle = toolbar.getByRole('button', { name: workspaceLabels.layout, exact: true });
  const closedEditorPanelTop = await editorPanel.evaluate(element => element.getBoundingClientRect().top);
  await openLayoutEditing(page);
  await expect(layoutToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(workspace.getByRole('group', { name: 'パネルの配置' })).toHaveCount(0);
  const heading = editorPanel.locator('.st-workspace-panel-heading');
  await heading.press('Space');
  await heading.press('ArrowLeft');
  await expect(page.getByRole('status').filter({ hasText: '移動中' })).toBeVisible();
  await heading.press('Escape');
  await expect(heading).toBeFocused();
  const outlineTitle = workspace.locator('[data-workspace-panel="outline"]').getByRole('heading', { name: '作品と構成', exact: true });
  await expect(outlineTitle).toBeVisible();
  expect(await outlineTitle.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(toolbar.getByRole('button', { name: '配置を保存' })).toHaveCount(0);
  expect(await editorPanel.evaluate(el => el.getBoundingClientRect().top)).toBe(closedEditorPanelTop);

  const saveStatus = await openProtectionDetails(page);
  const saveDetail = saveStatus.locator('.pg-save-state-detail');
  const saveTrigger = saveStatus.locator('button[popovertarget]');
  await expect(saveDetail).toBeVisible();
  await saveTrigger.click();
  await expect(saveDetail).not.toBeVisible();
  await saveTrigger.click();
  await expect(saveDetail).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(saveDetail).not.toBeVisible();
  await expect(saveTrigger).toBeFocused();
  await layoutToggle.click();
  await expect(workspace).toHaveAttribute('data-layout-editing', 'false');
  await expect(workspace.getByRole('group', { name: 'パネルの配置' })).toHaveCount(0);
  await expect.poll(() => editorPanel.evaluate(element => element.getBoundingClientRect().top)).toBe(closedEditorPanelTop);

  await openLayoutEditing(page);
  const writingPreset = toolbar.getByRole('button', { name: '執筆', exact: true });
  const researchPreset = toolbar.getByRole('button', { name: '調査', exact: true });
  await writingPreset.focus();
  await page.keyboard.press('Tab');
  await expect(researchPreset).toBeFocused();
  const focusGeometry = await researchPreset.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const workspaceBounds = element.closest<HTMLElement>('.st-workspace')?.getBoundingClientRect();
    if (!workspaceBounds) throw new Error('Workspace clipping bounds are missing');
    const style = getComputedStyle(element);
    const outlineWidth = Number.parseFloat(style.outlineWidth);
    const outlineOffset = Number.parseFloat(style.outlineOffset);
    return {
      visible: element.matches(':focus-visible'),
      outlineStyle: style.outlineStyle,
      outlineWidth,
      outlineOffset,
      outlineTop: bounds.top - outlineWidth - outlineOffset,
      workspaceTop: workspaceBounds.top,
    };
  });
  expect(focusGeometry.visible).toBe(true);
  expect(focusGeometry.outlineStyle).toBe('solid');
  expect(focusGeometry.outlineWidth).toBe(3);
  expect(focusGeometry.outlineOffset).toBe(2);
  expect(focusGeometry.outlineTop).toBeGreaterThanOrEqual(focusGeometry.workspaceTop);

  await researchPreset.click();
  await expect(workspace).toHaveAttribute('data-preset', 'research');
  await expect(workspace.locator('[data-workspace-panel="inspector"]')).toBeVisible();
  await expect.poll(editorShare).toBeGreaterThan(0.6);
  await expect.poll(editorShare).toBeLessThan(0.74);
  expect(
    await page.evaluate(
      () => (window as Window & { __presetEditorNode?: Element }).__presetEditorNode === document.querySelector('.cm-editor'),
    ),
  ).toBe(true);
  const researchBytes = (await workspaceStorage(page)).raw;
  expect(researchBytes).not.toBe(persistedBeforePreset.raw);

  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expect(workspace).toHaveAttribute('data-preset', 'research');
  expect((await workspaceStorage(page)).raw).toBe(researchBytes);
});

test('narrow Desktop keeps the manuscript internally scrollable while shell and workspace controls stay reachable', async ({
  page,
  authorizeAuthor,
}) => {
  await page.setViewportSize({ width: 320, height: 760 });
  const fixture = await openFixtureScene(page, authorizeAuthor);
  // The fixture inspects the save-state popover; dismiss it before the next command.
  await page.keyboard.press('Escape');
  await expect(page.locator('.pg-save-state-detail')).toBeHidden();
  await expect(page.locator('.pg-save-state button[popovertarget]')).toBeFocused();

  const toolbar = workspaceToolbar(page);
  const editor = manuscriptEditor(page);
  const manuscript = Array.from(
    { length: 48 },
    (_, index) => `第${index + 1}段落。　灯台の下に古い書庫があり、海図の端にはまだ知られていない港の名前が小さく記されていた。`,
  ).join('\n\n');
  // Verify the whole virtualized document through its exact protected draft;
  // the rendered viewport alone is not a complete text readback.
  await page.route('**/api/v1/persistence/projects/*/documents/*', route =>
    route.request().method() === 'PATCH' ? route.abort('failed') : route.continue(),
  );
  await replaceManuscript(page, manuscript, fixture.scene.document.id);
  await expect(editor).toContainText('第48段落');

  const scrollState = await editor.evaluate(content => {
    let ancestor = content.parentElement;
    let scrollArea: HTMLElement | null = null;
    while (ancestor && ancestor !== document.body) {
      const overflowY = getComputedStyle(ancestor).overflowY;
      if (ancestor.scrollHeight > ancestor.clientHeight + 1 && (overflowY === 'auto' || overflowY === 'scroll')) {
        scrollArea = ancestor;
        break;
      }
      ancestor = ancestor.parentElement;
    }
    if (!scrollArea) throw new Error('The manuscript has no internal vertical scroll area');
    scrollArea.scrollTop = 0;
    const before = scrollArea.scrollTop;
    const documentScrollBefore = window.scrollY;
    scrollArea.scrollTop = scrollArea.scrollHeight;
    const line = content.querySelectorAll<HTMLElement>('.cm-line').item(content.querySelectorAll('.cm-line').length - 1);
    if (!line) throw new Error('The final manuscript line is missing');
    const areaBounds = scrollArea.getBoundingClientRect();
    const lineBounds = line.getBoundingClientRect();
    return {
      before,
      after: scrollArea.scrollTop,
      documentScrollBefore,
      documentScrollAfter: window.scrollY,
      lastLineVisible: lineBounds.top >= areaBounds.top && lineBounds.bottom <= areaBounds.bottom,
    };
  });
  expect(scrollState.after).toBeGreaterThan(scrollState.before);
  expect(scrollState.documentScrollAfter).toBe(scrollState.documentScrollBefore);
  expect(scrollState.lastLineVisible).toBe(true);

  await expect(toolbar.getByRole('button', { name: '本文へ', exact: true })).toBeInViewport();
  await editor.press('Control+Home');
  const beforeReference = (await workspaceStorage(page)).raw;
  await requestWorkspaceCommand(page, '知識を参照');
  const reference = page.locator('[data-reference-panel="inspector"]');
  await expect(reference.getByRole('searchbox')).toBeFocused();
  await expect(reference).toBeInViewport();
  await reference.getByRole('button', { name: '本文へ戻る', exact: true }).press('Enter');
  await expect(reference).toHaveCount(0);
  await expect(editor).toBeFocused();
  expect((await workspaceStorage(page)).raw).toBe(beforeReference);
  await expect
    .poll(() =>
      editor.evaluate(content => {
        const selection = content.ownerDocument.getSelection();
        if (!selection?.rangeCount || !content.contains(selection.focusNode)) return false;
        const caret = selection.getRangeAt(0).getBoundingClientRect();
        return caret.height > 0 && caret.left >= 0 && caret.right <= window.innerWidth;
      }),
    )
    .toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await expect(page).toHaveURL(/\/desktop\//u);
});

test('malformed workspace settings are retained until the owner explicitly saves a replacement', async ({ page, authorizeAuthor }) => {
  await openFixtureScene(page, authorizeAuthor);
  await useLayoutControl(page, '執筆');

  const storage = await workspaceStorage(page);
  expect(storage.key).not.toBe('');
  const malformed = '{"version":99,"preset":"custom","root":{"type":"leaf","panelId":"untrusted"},"hiddenPanelIds":[]}';
  await page.evaluate(({ key, raw }) => localStorage.setItem(key, raw), { key: storage.key, raw: malformed });
  await page.addInitScript(key => {
    const originalGetItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (name: string): string | null {
      if (name === key) throw new DOMException('layout read unavailable', 'SecurityError');
      return originalGetItem.call(this, name);
    };
    window.addEventListener(
      'fixture-restore-workspace-read',
      () => {
        Storage.prototype.getItem = originalGetItem;
      },
      { once: true },
    );
  }, storage.key);
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });

  const workspace = page.locator('.st-workspace');
  await expect(workspace.locator('[data-workspace-panel="editor"] .cm-content')).toBeVisible();
  const recheck = page.getByRole('button', { name: '保存状態を再確認' });
  await expect(recheck).toBeVisible();
  await useLayoutControl(page, '調査');
  await expect(workspace).toHaveAttribute('data-preset', 'research');
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-restore-workspace-read')));
  expect(await page.evaluate(key => localStorage.getItem(key), storage.key)).toBe(malformed);

  await recheck.click();
  await expect(workspace).toHaveAttribute('data-preset', 'research');
  expect((await workspaceStorage(page)).raw).toBe(malformed);
  await page.getByRole('button', { name: '初期配置で上書きして保存' }).click();
  await expect(page.locator('.st-workspace-warning')).toHaveCount(0);
  const replacement = await readWorkspace(page);
  expect(replacement.version).toBe(1);
  expect(parseStoredWorkspace((await workspaceStorage(page)).raw).layout).toMatchObject({
    version: 1,
    preset: 'writing',
  });
});

test('editor remains unavailable until delayed browser recovery completes, then reapplies the exact draft', async ({
  page,
  authorizeAuthor,
}) => {
  const fixture = await openFixtureScene(page, authorizeAuthor);
  const documentUrl = `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.document.id}`;
  await page.route(`**${documentUrl}`, async route => {
    if (route.request().method() === 'PATCH') {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic save interruption' }) });
    } else {
      await route.continue();
    }
  });

  const draft = 'Recovered after delayed IndexedDB readiness.';
  await replaceManuscript(page, draft);
  await expectDraft(page, fixture.scene.document.id, draft);
  await expectServerSaveFailure(page);

  await page.addInitScript(() => {
    type RecoveryGate = { opened: boolean; release?: () => void };
    type GatedWindow = Window & { __workspaceRecoveryGate?: RecoveryGate };
    const gate: RecoveryGate = { opened: false };
    (window as GatedWindow).__workspaceRecoveryGate = gate;

    const descriptor = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'onsuccess');
    if (!descriptor?.get || !descriptor.set) throw new Error('IndexedDB success hooks are unavailable in this browser.');
    const { get, set } = descriptor;
    Object.defineProperty(IDBRequest.prototype, 'onsuccess', {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        return get.call(this);
      },
      set(handler: ((this: IDBRequest, event: Event) => unknown) | null) {
        if (!handler) {
          set.call(this, handler);
          return;
        }
        const request = this;
        set.call(this, function (this: IDBRequest, event: Event) {
          const currentGate = (window as GatedWindow).__workspaceRecoveryGate;
          const database = request.result as IDBDatabase | undefined;
          if (database?.name === 'scriptorium-recovery' && currentGate && !currentGate.opened) {
            currentGate.opened = true;
            currentGate.release = () => handler.call(request, event);
            return;
          }
          return handler.call(this, event);
        });
      },
    });
  });
  await page.reload();
  const recoveredAuthor = await authorizeAuthor('desktop', page, { continueCurrentPage: true });

  await expect(page.locator('.st-workspace')).toBeVisible();
  await expect(page.locator('.pg-editor')).toHaveCount(0);
  expect((await readPersistedDocument(recoveredAuthor, fixture.project.id, fixture.scene.document.id)).markdown).toBe(INITIAL_SCENE_ONE);
  await expect
    .poll(() =>
      page.evaluate(() => Boolean((window as Window & { __workspaceRecoveryGate?: { opened: boolean } }).__workspaceRecoveryGate?.opened)),
    )
    .toBe(true);

  await page.evaluate(() => {
    const gate = (window as Window & { __workspaceRecoveryGate?: { release?: () => void } }).__workspaceRecoveryGate;
    if (!gate?.release) throw new Error('IndexedDB readiness was not held.');
    gate.release();
  });
  await expect(page.locator('.cm-content')).toHaveText(draft);
  await expectDraft(page, fixture.scene.document.id, draft);
  await page.unroute(`**${documentUrl}`);
  await page.getByRole('button', { name: /今すぐ保存|保存結果を確認して再試行|作品への保存を再試行/u }).click();
  await expectServerSaved(page);
  expect((await readPersistedDocument(recoveredAuthor, fixture.project.id, fixture.scene.document.id)).markdown).toBe(draft);
});

test('failed IndexedDB open blocks editing and preserves the PostgreSQL manuscript and recovery record', async ({
  page,
  authorizeAuthor,
  authorServer,
}) => {
  const fixture = await openFixtureScene(page, authorizeAuthor);

  const documentUrl = `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.document.id}`;
  await page.route(`**${documentUrl}`, route =>
    route.request().method() === 'PATCH'
      ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic save interruption' }) })
      : route.continue(),
  );

  const draft = 'Existing recovery record survives an unavailable browser journal.';
  const editor = manuscriptEditor(page);
  await replaceManuscript(page, draft);
  await expect(editor).toHaveText(draft);
  await expectDraft(page, fixture.scene.document.id, draft);
  await expectServerSaveFailure(page);
  const beforeFailure = await readJournal(page);
  expect(beforeFailure.some(entry => entry.documentId === fixture.scene.document.id && entry.markdown === draft)).toBe(true);

  await openAccountMenu(page);

  await page.getByRole('button', { name: 'ログアウト' }).click();
  await expect(page.getByRole('heading', { name: 'Codexiaへサインイン' })).toBeVisible();
  await page.addInitScript(() => {
    const nativeOpen = IDBFactory.prototype.open;
    type RecoveryWindow = Window & { __readNativeRecoveryJournal?: () => Promise<DraftRecord[]> };
    (window as RecoveryWindow).__readNativeRecoveryJournal = async () => {
      const request = Reflect.apply(nativeOpen, indexedDB, ['scriptorium-recovery']) as IDBOpenDBRequest;
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('Native IndexedDB journal open failed'));
      });
      try {
        const records = await new Promise<DraftRecord[]>((resolve, reject) => {
          const read = database.transaction('persistenceDrafts', 'readonly').objectStore('persistenceDrafts').getAll();
          read.onsuccess = () => resolve(read.result);
          read.onerror = () => reject(read.error ?? new Error('Native IndexedDB journal read failed'));
        });
        return records;
      } finally {
        database.close();
      }
    };
    Object.defineProperty(IDBFactory.prototype, 'open', {
      configurable: true,
      writable: true,
      value: function (this: IDBFactory, name: string, version?: number) {
        if (name === 'scriptorium-recovery') throw new DOMException('Synthetic IndexedDB open denial', 'SecurityError');
        return version === undefined ? nativeOpen.call(this, name) : nativeOpen.call(this, name, version);
      },
    });
  });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Codexiaへサインイン' })).toBeVisible();
  // Logout ended the server-side session, so the owner signs in again with a new one.
  await authorServer.createFreshOwnerSession();
  const recoveredAuthor = await authorizeAuthor('desktop', page, { continueCurrentPage: true });

  await expect(workspaceHeading(page)).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('ブラウザーの保存領域を利用できません');
  await expect(page.locator('.pg-document-list')).toContainText('Scene One');
  await expect(page.locator('.pg-editor')).toHaveCount(0);
  const search = page.getByRole('searchbox', { name: '構成を検索', exact: true });
  await search.fill('該当する文書がない検索');
  await expect(page.getByRole('treeitem', { selected: true })).toHaveCount(0);
  await page.getByRole('button', { name: '構成へ', exact: true }).click();
  await expect(search).toBeFocused();
  expect((await readPersistedDocument(recoveredAuthor, fixture.project.id, fixture.scene.document.id)).markdown).toBe(INITIAL_SCENE_ONE);
  const retained = await page.evaluate(() =>
    (
      window as Window & {
        __readNativeRecoveryJournal?: () => Promise<DraftRecord[]>;
      }
    ).__readNativeRecoveryJournal?.(),
  );
  expect(retained).toEqual(beforeFailure);
});

test('PostgreSQL API restart preserves canonical content and replays the exact browser draft', async ({
  page,
  authorizeAuthor,
  authorServer,
}) => {
  test.setTimeout(30_000);
  const fixture = await openFixtureScene(page, authorizeAuthor);
  const authorText = 'Exact browser recovery draft survives an API restart.';
  const documentUrl = `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.document.id}`;
  let releaseSave!: () => void;
  const saveGate = new Promise<void>(resolve => {
    releaseSave = resolve;
  });
  await page.route(`**${documentUrl}`, async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    await saveGate;
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic interrupted save' }) });
  });

  try {
    await Promise.all([
      page.waitForRequest(request => request.method() === 'PATCH' && new URL(request.url()).pathname === documentUrl),
      replaceManuscript(page, authorText),
    ]);
    await expectDraft(page, fixture.scene.document.id, authorText);
    await authorServer.restartApi();
    expect((await fetch(`${fixture.author.origin}/api/health`)).ok).toBe(true);
  } finally {
    releaseSave();
  }
  await expectServerSaveFailure(page);
  expect((await readPersistedDocument(fixture.author, fixture.project.id, fixture.scene.document.id)).markdown).toBe(INITIAL_SCENE_ONE);

  await page.reload();
  const recoveredAuthor = await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expect(workspaceHeading(page)).toBeVisible();
  await expect(page.locator('.cm-content')).toHaveText(authorText);
  await expectDraft(page, fixture.scene.document.id, authorText);
  await page.unroute(`**${documentUrl}`);
  await page.getByRole('button', { name: /今すぐ保存|保存結果を確認して再試行|作品への保存を再試行/u }).click();
  await expectServerSaved(page);
  expect((await readPersistedDocument(recoveredAuthor, fixture.project.id, fixture.scene.document.id)).markdown).toBe(authorText);
  expect((await readJournal(page)).some(entry => entry.documentId === fixture.scene.document.id)).toBe(false);
});

const coreOnlyTest = test.extend({ optionalModules: false });

coreOnlyTest(
  '[TEST-CORE-001-001] Core-only workspace keeps authoring available without search or terminology panels',
  async ({ page, authorizeAuthor }) => {
    const fixture = await openFixtureScene(page, authorizeAuthor);

    const contributions = await fixture.author.fetch(`/api/projects/${encodeURIComponent(fixture.project.id)}/contributions`);
    expect(contributions.ok()).toBe(true);
    const contributionIds = ((await contributions.json()) as Array<{ id: string }>).map(item => item.id);
    expect(contributionIds.some(id => id.startsWith('search.'))).toBe(false);
    expect(contributionIds).not.toContain('assistant.context');
    await expect(page.getByRole('button', { name: 'AIに依頼', exact: true })).toHaveCount(0);
    await openPanelMenu(page);
    await expect(workspaceToolbar(page).getByRole('button', { name: '全文検索を表示', exact: true })).toHaveCount(0);
    await expect(workspaceToolbar(page).getByRole('button', { name: '用語辞典を表示', exact: true })).toHaveCount(0);

    await closePanelMenu(page);
    const draft = 'Core authoring works with optional search disabled.';
    // Hold remote acknowledgement so this specifically checks IndexedDB recovery,
    // not a draft already removed after a successful PostgreSQL save.
    await page.route('**/api/v1/persistence/projects/*/documents/*', route =>
      route.request().method() === 'PATCH' ? route.abort('failed') : route.continue(),
    );
    await replaceManuscript(page, draft);
    await expectDraft(page, fixture.scene.document.id, draft);
  },
);

test('full profile exposes optional lexical search and terminology without changing manuscript source', async ({
  page,
  authorizeAuthor,
}) => {
  // biome-ignore lint/suspicious/noSkippedTests: the selected profile owns this acceptance case.
  test.skip(profile !== 'full', 'Run this acceptance with CODEXIA_PROFILE=full.');
  const fixture = await openFixtureScene(page, authorizeAuthor, 0, true);
  const projectId = fixture.project.id;

  const contributionsResponse = await fixture.author.fetch(`/api/projects/${encodeURIComponent(projectId)}/contributions`);
  expect(contributionsResponse.ok()).toBe(true);
  const contributions = (await contributionsResponse.json()) as Array<{ id: string; module: string }>;
  expect(contributions.some(item => item.id === 'search.panel' && item.module === 'search')).toBe(true);
  expect(contributions.some(item => item.id === 'search.terms' && item.module === 'search')).toBe(true);

  const modulesResponse = await fixture.author.fetch(`/api/projects/${encodeURIComponent(projectId)}/modules`);
  expect(modulesResponse.ok()).toBe(true);
  const modules = (await modulesResponse.json()) as Array<{ id: string; availability: string }>;
  expect(modules.find(module => module.id === 'search')?.availability).toMatch(/^(enabled-idle|active)$/u);

  // Exercise the real Search action -> Runtime -> Core -> PostgreSQL ChangeSet boundary.
  const projectPath = `/api/projects/${encodeURIComponent(projectId)}`;
  const changeSetsPath = `/api/v1/persistence/projects/${encodeURIComponent(projectId)}/changesets`;
  const origin = new URL(page.url()).origin;
  const registry = await fixture.author.fetch(`${projectPath}/actions/search.terms.list`, {
    method: 'POST',
    headers: { Origin: origin },
    data: { input: {} },
  });
  expect(registry.status()).toBe(200);
  const listed = (await registry.json()) as {
    ok: boolean;
    data: { terms: Array<{ id: string; canonical: string; targetPath: string }> };
  };
  expect(listed.ok).toBe(true);
  const existing = listed.data.terms.find(term => term.canonical === 'Beacon Quay');
  if (!existing) throw new Error('The seeded Beacon Quay term was not listed');
  const proposedInputs = [
    {
      action: 'search.terms.propose',
      input: { canonical: 'New Harbor', aliases: [], targetPath: existing.targetPath },
      kind: 'term_registry_update',
    },
    { action: 'search.terms.propose', input: { ...existing, aliases: ['Updated alias'] }, kind: 'term_registry_update' },
    { action: 'search.terms.remove', input: { id: existing.id }, kind: 'term_registry_remove' },
  ];
  for (const { action, input, kind } of proposedInputs) {
    const response = await fixture.author.fetch(`${projectPath}/actions/${action}`, {
      method: 'POST',
      headers: { Origin: origin },
      data: { input },
    });
    expect(response.status()).toBe(200);
    const result = (await response.json()) as { ok: boolean; data?: { changeSet: { id: string } } };
    expect(result.ok, JSON.stringify(result)).toBe(true);
    assert.ok(result.data);
    const persisted = await fixture.author.fetch(`${changeSetsPath}/${result.data.changeSet.id}`);
    expect(persisted.status()).toBe(200);
    const { changeSet } = (await persisted.json()) as { changeSet: { status: string; provenance: unknown } };
    expect(changeSet.status).toBe('proposed');
    expect(JSON.stringify(changeSet.provenance)).toContain(kind);
  }

  // Registered readings: approve, apply and read back, then a change made from an older revision, then removal.
  const act = async (action: string, input: unknown) => {
    const response = await fixture.author.fetch(`${projectPath}/actions/${action}`, {
      method: 'POST',
      headers: { Origin: origin },
      data: { input },
    });
    expect(response.status()).toBe(200);
    return (await response.json()) as {
      ok: boolean;
      data: { changeSet: { id: string }; entries: Array<{ id: string; surface: string }> };
    };
  };
  const applyChangeSet = async ({ id }: { id: string }) => {
    let response = await fixture.author.fetch(`${changeSetsPath}/${id}`);
    expect(response.status()).toBe(200);
    for (const step of ['approve', 'apply']) {
      const { changeSet } = (await response.json()) as { changeSet: { version: number } };
      response = await fixture.author.fetch(`${changeSetsPath}/${id}/${step}`, {
        method: 'POST',
        headers: { Origin: origin },
        data: { expectedVersion: changeSet.version },
      });
      if (response.status() !== 200) break;
    }
    return response.status();
  };
  const first = await act('search.readings.propose', { surface: '佳苗', readings: ['かなえ'] });
  const concurrent = await act('search.readings.propose', { surface: '銀河', readings: ['ぎんが'] });
  expect(await applyChangeSet(first.data.changeSet)).toBe(200);
  expect(await applyChangeSet(concurrent.data.changeSet)).toBe(409);
  const { entries } = (await act('search.readings.list', {})).data;
  expect(entries.map(entry => entry.surface)).toEqual(['佳苗']);
  const removal = await act('search.readings.remove', { id: entries[0]?.id });
  expect(await applyChangeSet(removal.data.changeSet)).toBe(200);
  expect((await act('search.readings.list', {})).data.entries).toEqual([]);

  const sourceBefore = (await readPersistedDocument(fixture.author, projectId, fixture.scene.document.id)).markdown;
  expect(sourceBefore).toContain('Beacon Quay appears in this scene.');
  expect(sourceBefore).not.toMatch(/\[Beacon Quay\]\(/u);

  const toolbar = workspaceToolbar(page);
  const manuscript = manuscriptEditor(page);
  await manuscript.press('Control+End');
  await manuscript.press('Control+Home');
  const caret = () =>
    page.evaluate(() => {
      const selection = window.getSelection();
      return {
        line: selection?.anchorNode?.parentElement?.closest('.cm-line')?.textContent,
        offset: selection?.anchorOffset,
        collapsed: selection?.isCollapsed,
      };
    });
  const beforeSameDocument = await caret();
  await requestWorkspaceCommand(page, '原稿検索');
  const searchPanel = page.locator('[data-reference-panel="module:search.panel"]');
  await expect(searchPanel).toBeVisible();
  const query = searchPanel.getByLabel('検索語');
  await query.fill('Beacon Quay');
  await query.press('Enter');
  const sameDocument = searchPanel.getByRole('listitem').filter({ has: page.locator('strong').filter({ hasText: 'Scene One' }) });
  await sameDocument.getByTestId('search-result-open').click();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('Beacon Quay');
  await page.getByRole('button', { name: '参照前の原稿へ戻る', exact: true }).click();
  await expect.poll(caret).toEqual(beforeSameDocument);
  await toolbar.getByRole('button', { name: '参照へ戻る', exact: true }).click();
  await query.fill('submerged brass archive');
  await query.press('Enter');
  const hit = searchPanel.getByRole('listitem').filter({ hasText: 'submerged brass archive' });
  await expect(hit.locator('strong')).toHaveText('Scene Two');
  await expect(hit).not.toContainText(fixture.scenes[1].document.id);
  await hit.getByTestId('search-result-open').click();
  await expect(page.getByRole('heading', { name: 'Scene Two' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('submerged brass archive');
  // The one temporary reference is suspended while editing; reopening restores its real form and results.
  await expect(searchPanel).toBeHidden();
  await toolbar.getByRole('button', { name: '参照へ戻る', exact: true }).click();
  await expect(searchPanel).toBeVisible();
  await expect(query).toHaveValue('submerged brass archive');
  await expect(hit.locator('strong')).toHaveText('Scene Two');
  await hit.getByTestId('search-result-open').click();
  await expect(searchPanel).toBeHidden();
  await page.getByRole('button', { name: '参照前の原稿へ戻る', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Scene One' })).toBeVisible();

  const savedLayout = (await workspaceStorage(page)).raw;
  await openPanelMenu(page);
  const menuSearch = toolbar.getByRole('searchbox', { name: 'パネルを検索' });
  await menuSearch.fill('用語辞典');
  await menuSearch.press('Tab');
  await page.keyboard.press('Enter');
  const termsPanel = page.locator('[data-reference-panel="module:search.terms"]');
  await expect(termsPanel).toBeVisible();
  await expect(termsPanel).toBeInViewport({ ratio: 1 });
  await expect(termsPanel).toBeFocused();
  expect((await workspaceStorage(page)).raw).toBe(savedLayout);
  await closePanelMenu(page);
  await expect(termsPanel).toContainText('Lantern Harbor');
  await expect(termsPanel).toContainText('Beacon Quay');
  await termsPanel.getByRole('button', { name: '用語「Beacon Quay」の参照先を開く', exact: true }).click();
  await expect(termsPanel).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Scene Two' })).toBeVisible();
  expect((await workspaceStorage(page)).raw).toBe(savedLayout);

  const outline = page.locator('[data-workspace-panel="outline"]');
  await expect(outline).toBeVisible();
  await outline.getByRole('treeitem', { name: 'Scene One シーン', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Scene One' })).toBeVisible();
  await page.getByRole('button', { name: persistenceLabels.read, exact: true }).click();
  const termLink = page.getByRole('button', { name: 'Beacon Quay、用語を開く', exact: true });
  await expect(termLink).toBeVisible();
  await termLink.click();
  await expect(page.getByRole('heading', { name: 'Scene Two' })).toBeVisible();
  const sourceAfter = (await readPersistedDocument(fixture.author, projectId, fixture.scene.document.id)).markdown;
  expect(sourceAfter).toBe(sourceBefore);
});

/** The author approves the requested ChangeSet and applies it as a separate step. */
async function approveAndApplyInReview(page: Page) {
  await page.getByRole('button', { name: persistenceLabels.approve, exact: true }).click();
  await page.getByRole('button', { name: persistenceLabels.applyApproved, exact: true }).click();
  await expect(page.getByRole('region', { name: persistenceLabels.applyReceipt })).toBeVisible();
}

test('an approved module proposal reaches the open manuscript', async ({ page, authorizeAuthor }) => {
  // biome-ignore lint/suspicious/noSkippedTests: the Assistant browser panel is available only in Full.
  test.skip(profile !== 'full', 'Run this acceptance with CODEXIA_PROFILE=full.');
  await page.setViewportSize({ width: 1440, height: 900 });
  await openFixtureScene(page, authorizeAuthor);
  const sentence = '夜の駅で彼をゆっくりと見つけた。';
  await replaceManuscript(page, sentence);
  await expectServerSaved(page);
  await useLayoutControl(page, '調査');
  const show = async (title: string) => {
    await openPanelMenu(page);
    const toolbar = workspaceToolbar(page);
    await toolbar.getByRole('searchbox', { name: 'パネルを検索' }).fill(title);
    await toolbar.getByRole('button', { name: `${title}を表示`, exact: true }).click();
    await closePanelMenu(page);
  };
  await show('ローカル言い換え');
  const rewrite = page.locator('[data-workspace-panel="module:assistant.rewrite"]');
  await rewrite.getByRole('textbox').first().fill(sentence);
  await rewrite.getByRole('button', { name: 'ローカル候補を表示' }).click();
  await rewrite.getByRole('button', { name: 'この候補をレビューへ送る' }).nth(1).click();
  await show(persistenceLabels.proposalReview);
  await approveAndApplyInReview(page);
  await expect.poll(() => readManuscriptMarkdown(page)).not.toContain(sentence);
});

test('a registered reading becomes a work completion candidate after the author approves it', async ({ page, authorizeAuthor }) => {
  // biome-ignore lint/suspicious/noSkippedTests: the reading dictionary belongs to Search, which only Full ships.
  test.skip(profile !== 'full', 'Run this acceptance with CODEXIA_PROFILE=full.');
  await page.setViewportSize({ width: 1440, height: 900 });
  await openFixtureScene(page, authorizeAuthor);
  await replaceManuscript(page, '彼はえるで');
  await expectServerSaved(page);
  await useLayoutControl(page, '調査');
  const show = async (title: string) => {
    await openPanelMenu(page);
    const toolbar = workspaceToolbar(page);
    await toolbar.getByRole('searchbox', { name: 'パネルを検索' }).fill(title);
    await toolbar.getByRole('button', { name: `${title}を表示`, exact: true }).click();
    await closePanelMenu(page);
  };
  await show('用語辞典');
  const terms = page.locator('[data-workspace-panel="module:search.terms"]');
  await terms.getByLabel('表記').fill('エルディア王国');
  await terms.getByLabel('読み（読点またはカンマ区切り）').fill('エルディアおうこく');
  await terms.getByLabel('種別（任意）').fill('国家');
  await terms.getByRole('button', { name: '読みの提案を作成' }).click();
  await expect(terms.getByText('提案を作成しました。承認後に作品補完へ反映されます。')).toBeVisible();
  await show(persistenceLabels.proposalReview);
  await approveAndApplyInReview(page);

  const manuscript = page.getByRole('textbox', { name: '本文' });
  await manuscript.click();
  await page.keyboard.press('Control+End');
  const actions = page.getByRole('group', { name: '原稿の操作' });
  const candidate = page.getByRole('toolbar', { name: '作品補完の候補' }).getByRole('button', { name: /エルディア王国/u });
  await expect(async () => {
    await actions.getByRole('button', { name: '作品補完' }).click();
    await expect(candidate).toBeVisible({ timeout: 1000 });
  }).toPass();
  await expect(candidate).toContainText('えるでぃあおうこく・国家');
  await page.keyboard.press('Escape');

  // A new version of the work drops the list at once: while the next read is unanswered the old entry is not offered.
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route('**/actions/search.readings.list', async route => {
    await held;
    await route.continue();
  });
  await replaceManuscript(page, '朝、彼はえるで');
  await expectServerSaved(page);
  await manuscript.click();
  await page.keyboard.press('Control+End');
  await actions.getByRole('button', { name: '作品補完' }).click();
  await expect(page.getByRole('status').filter({ hasText: '登録した読みを取得中です。' })).toBeVisible();
  await expect(candidate).toHaveCount(0);
  release();
  await expect(async () => {
    await actions.getByRole('button', { name: '作品補完' }).click({ timeout: 1000 });
    await expect(candidate).toBeVisible({ timeout: 1000 });
  }).toPass();
  await candidate.click();
  await expect.poll(() => readManuscriptMarkdown(page)).toContain('朝、彼はエルディア王国');
});

test('the placed local inference panel survives tab and saved revision changes, and closes on removal', async ({
  page,
  authorizeAuthor,
}) => {
  // biome-ignore lint/suspicious/noSkippedTests: the Assistant browser panel is available only in Full.
  test.skip(profile !== 'full', 'Run this acceptance with CODEXIA_PROFILE=full.');
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await openFixtureScene(page, authorizeAuthor);
  let connections = 0;
  let closes = 0;
  await page.routeWebSocket(`**/api/projects/${fixture.project.id}/local-inference`, socket => {
    connections++;
    socket.onClose(() => {
      closes++;
    });
  });
  await page.route('http://127.0.0.1:1234/v1/models', route =>
    route.fulfill({
      headers: {
        'access-control-allow-origin': new URL(page.url()).origin,
        'access-control-allow-headers': 'authorization',
        'access-control-allow-methods': 'GET',
      },
      json: { data: [{ id: 'workspace-model' }] },
    }),
  );
  await useLayoutControl(page, '調査');
  await expect(page.locator('.st-workspace')).toHaveAttribute('data-preset', 'research');
  const catalog = await fixture.author.fetch(`/api/projects/${fixture.project.id}/contributions`);
  expect(catalog.ok()).toBe(true);
  const { title } = ((await catalog.json()) as Array<{ id: string; title: string }>).find(item => item.id === 'assistant.context') ?? {};
  if (!title) throw new Error('The Assistant panel is missing from the Full contribution catalog');
  const panel = page.locator('[data-workspace-panel="module:assistant.context"]');
  const permission = panel.getByLabel('接続中だけ推論を許可する');
  const show = async () => {
    await openPanelMenu(page);
    await workspaceToolbar(page)
      .getByRole('button', { name: `${title}を表示`, exact: true })
      .click();
    await closePanelMenu(page);
  };
  await show();
  await openConnectionSettings(panel);
  await panel.getByLabel('任意のAPIキー（この画面を閉じると破棄）').fill('browser-test-key');
  await panel.getByRole('button', { name: /接続を診断/ }).click();
  await expect(panel.getByRole('combobox', { name: 'モデル', exact: true })).toHaveValue('workspace-model');
  expect(connections).toBe(0);
  await permission.check();
  await expect.poll(() => connections).toBe(1);

  const assistantTab = page.getByRole('tab', { name: title, exact: true });
  const sameStack = assistantTab.locator('..');
  const otherTab = sameStack.getByRole('tab').filter({ hasNotText: title }).first();
  await otherTab.click();
  await expect(panel).toHaveCount(0);
  const updated = '# Scene One\n\nThe saved revision changes while the Assistant tab is parked.';
  await replaceManuscript(page, updated);
  await expectServerSaved(page);
  await expect
    .poll(async () => (await readPersistedDocument(fixture.author, fixture.project.id, fixture.scene.document.id)).markdown.trim())
    .toBe(updated);
  await assistantTab.click();
  await expect(permission).toBeChecked();
  expect(connections).toBe(1);
  expect(closes).toBe(0);

  await openPanelMenu(page);
  await workspaceToolbar(page)
    .getByRole('button', { name: `${title}を隠す`, exact: true })
    .click();
  await expect.poll(() => closes).toBe(1);
  await show();
  await expect(permission).not.toBeChecked();
  await expect(panel.getByLabel('任意のAPIキー（この画面を閉じると破棄）')).toHaveValue('');
  expect(connections).toBe(1);
});

test('desktop floating panels preserve drafts and saved layout geometry', async ({ page, authorizeAuthor }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await openFixtureScene(page, authorizeAuthor);

  const workspace = page.locator('.st-workspace');
  await openPanelMenu(page);
  await workspaceToolbar(page).getByRole('button', { name: '知識と根拠を表示', exact: true }).click();
  await closePanelMenu(page);
  const manuscript = workspace.locator('[data-workspace-panel="editor"] .cm-content');
  const draft = 'Floating workspace retains the PostgreSQL manuscript.';
  // Force the layout test to preserve an outstanding browser draft across reload
  // instead of racing the normal 900ms PostgreSQL acknowledgement and cleanup.
  await page.route('**/api/v1/persistence/projects/*/documents/*', route =>
    route.request().method() === 'PATCH' ? route.abort('failed') : route.continue(),
  );
  await replaceManuscript(page, draft);
  await expect(manuscript).toHaveText(draft);
  await expectDraft(page, fixture.scene.document.id, draft);

  // 通常見出しはホバーだけでは動かず、TabとEnterで下書きを保ったまま分離できる。
  const outline = workspace.locator('[data-workspace-panel="outline"]');
  const heading = outline.locator('header');
  const detach = heading.getByRole('button', { name: '作品と構成を浮かせる', exact: true });
  await heading.hover();
  await expect(detach).toBeInViewport({ ratio: 1 });
  await expect(workspace.locator('[data-floating-panel]')).toHaveCount(0);
  await outline.focus();
  await page.mouse.move(0, 0);
  await page.keyboard.press('Tab');
  await expect(heading.getByRole('button', { name: '作品と構成を最大化' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(detach).toBeFocused();
  await page.keyboard.press('Enter');
  const floating = workspace.locator('[data-floating-panel="outline"]');
  await expect(floating).toBeVisible();
  await expect(floating.getByRole('button', { name: '作品と構成をドックに戻す' })).toBeFocused();
  await workspace.getByRole('button', { name: '構成へ', exact: true }).click();
  await expect(floating.getByRole('treeitem', { selected: true })).toBeFocused();
  await expect(workspace.locator('[data-workspace-panel="outline"]')).toHaveCount(0);
  await expect(manuscript).toHaveText(draft);

  // Focused writing uses the same mounted editor and never changes the saved pane configuration.
  const beforeFocus = (await workspaceStorage(page)).raw;
  const focusWriting = workspace.getByRole('button', { name: workspaceLabels.focusWriting, exact: true });
  await manuscript.press('Control+End');
  await page.keyboard.press('Shift+ArrowLeft');
  const selection = await manuscript.evaluate(() => window.getSelection()?.toString());
  expect(selection).toBe('.');
  await requestWorkspaceCommand(page, workspaceLabels.focusWriting);
  await expect(focusWriting).toHaveAttribute('aria-pressed', 'true');
  await expect(workspace).toHaveAttribute('data-maximized-panel', 'editor');
  await expect(floating).toBeHidden();
  await expect(workspace.locator('[data-workspace-panel="inspector"]')).toBeHidden();
  await expect(manuscript).toBeFocused();
  expect(await manuscript.evaluate(() => window.getSelection()?.toString())).toBe(selection);
  expect((await workspaceStorage(page)).raw).toBe(beforeFocus);
  await expectDraft(page, fixture.scene.document.id, draft);
  // Keyboard activation restores the same placement and editor selection.
  await focusWriting.press('Enter');
  await expect(workspace).not.toHaveAttribute('data-maximized-panel', 'editor');
  await expect(floating).toBeVisible();
  await expect(workspace.locator('[data-workspace-panel="inspector"]')).toBeVisible();
  expect((await workspaceStorage(page)).raw).toBe(beforeFocus);
  await expect(manuscript).toBeFocused();
  expect(await manuscript.evaluate(() => window.getSelection()?.toString())).toBe(selection);
  await page.keyboard.insertText('！');
  await expect(manuscript).toHaveText(`${draft.slice(0, -1)}！`);
  await manuscript.press('Control+z');
  await expect(manuscript).toHaveText(draft);
  await expectDraft(page, fixture.scene.document.id, draft);

  const layoutToggle = workspace.getByRole('button', { name: workspaceLabels.layout, exact: true });
  await expect(workspace).toHaveAttribute('data-layout-editing', 'false');
  await openLayoutEditing(page);
  await expect(workspace).toHaveAttribute('data-layout-editing', 'true');
  const editorPanel = workspace.locator('[data-workspace-panel="editor"]');
  const maximize = editorPanel.getByRole('button', { name: '原稿を最大化' });
  await maximize.hover();
  const docked = await editorPanel.boundingBox();
  if (!docked) throw new Error('The docked manuscript panel is not visible');
  await maximize.click();
  await expect(workspace).toHaveAttribute('data-maximized-panel', 'editor');
  await expect
    .poll(async () => {
      const bounds = await editorPanel.boundingBox();
      return bounds ? bounds.width * bounds.height : 0;
    })
    .toBeGreaterThan(docked.width * docked.height);
  await expect(manuscript).toHaveText(draft);
  await editorPanel.getByRole('button', { name: '原稿を元のサイズに戻す' }).click();
  await expect(workspace).not.toHaveAttribute('data-maximized-panel', 'editor');
  await expect
    .poll(async () => {
      const restored = await editorPanel.boundingBox();
      return restored
        ? Math.max(
            Math.abs(restored.x - docked.x),
            Math.abs(restored.y - docked.y),
            Math.abs(restored.width - docked.width),
            Math.abs(restored.height - docked.height),
          )
        : Infinity;
    })
    .toBeLessThan(8);

  // Floating panels move freely outside layout editing; inside it a drop on a panel is a dock target.
  await layoutToggle.click();
  await expect(workspace).toHaveAttribute('data-layout-editing', 'false');
  const floatingPlacement = () =>
    floating.evaluate(element => {
      const style = getComputedStyle(element);
      return {
        left: Number.parseFloat(style.left),
        top: Number.parseFloat(style.top),
        width: Number.parseFloat(style.width),
        height: Number.parseFloat(style.height),
      };
    });
  const grip = await floating.locator('.st-workspace-float-mark').boundingBox();
  if (!grip) throw new Error('The floating panel grip is not visible');
  const gripX = grip.x + grip.width / 2;
  const gripY = grip.y + grip.height / 2;
  await page.mouse.move(gripX, gripY);
  await page.mouse.down();
  await page.mouse.move(gripX + 740, gripY + 220, { steps: 10 });
  await page.mouse.up();
  const beforeReload = await floatingPlacement();
  expect(beforeReload.left).toBeGreaterThan(768);
  expect(beforeReload.width).toBeGreaterThan(0);
  expect(beforeReload.height).toBeGreaterThan(0);

  const stored = await workspaceStorage(page);
  const savedRecord = parseStoredWorkspace(stored.raw);
  expect(savedRecord.floating).toMatchObject([{ panelId: 'outline', ...beforeReload }]);
  await page.setViewportSize({ width: 768, height: 590 });
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expect(floating).toBeVisible();
  const dockButton = floating.getByRole('button', { name: '作品と構成をドックに戻す' });
  await dockButton.click({ trial: true });
  await floating.getByRole('button', { name: '作品と構成を最大化' }).click({ trial: true });
  expect((await workspaceStorage(page)).raw).toBe(stored.raw);

  expect(parseStoredWorkspace((await workspaceStorage(page)).raw).floating).toEqual(savedRecord.floating);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(floatingPlacement).toEqual(beforeReload);
  await expect(page.locator('[data-workspace-panel="editor"] .cm-content')).toHaveText(draft);

  await dockButton.press('Space');
  await expect(outline).toBeVisible();
  await expect.poll(() => outline.evaluate(frame => frame.contains(document.activeElement))).toBe(true);
  await expect(workspace.locator('[data-workspace-panel="editor"] .cm-content')).toHaveText(draft);
});

test('a failed workspace record write keeps the last saved layout and reload restores the retried layout', async ({
  page,
  authorizeAuthor,
}) => {
  await openFixtureScene(page, authorizeAuthor);

  const workspace = page.locator('.st-workspace');
  await openPanelMenu(page);
  await workspaceToolbar(page).getByRole('button', { name: '知識と根拠を表示', exact: true }).click();
  await closePanelMenu(page);
  await floatOutlineFromList(page);
  const floating = workspace.locator('[data-floating-panel="outline"]');
  await expect(floating).toBeVisible();
  await readWorkspace(page);
  const oldSnapshot = await workspaceStorage(page);
  expect(oldSnapshot.key).not.toBe('');
  const previousSnapshotBytes = oldSnapshot.raw;
  const previousSnapshot = parseStoredWorkspace(previousSnapshotBytes);
  expect(previousSnapshot.floating).toHaveLength(1);

  await page.evaluate(workspaceKey => {
    const prototype = Storage.prototype as Storage & { __workspaceOriginalSetItem?: typeof Storage.prototype.setItem };
    const setItem = prototype.setItem;
    prototype.__workspaceOriginalSetItem = setItem;
    Storage.prototype.setItem = function (key: string, value: string): void {
      if (key === workspaceKey) throw new DOMException('quota exceeded', 'QuotaExceededError');
      setItem.call(this, key, value);
    };
  }, oldSnapshot.key);
  const resizeHandle = page.getByRole('separator', { name: '左右のパネル幅を変更' });
  await expect(resizeHandle).toBeVisible();
  await resizeHandle.focus();
  await resizeHandle.press('ArrowRight');
  await floating.locator('.st-workspace-float-handle').press('ArrowRight');
  const notice = page.locator('.st-workspace-message');
  await expect(notice).toContainText('保存できませんでした');
  // The failure remains readable below both a bottom-clamped and a maximized float.
  await page.setViewportSize({ width: 640, height: 290 });
  for (const maximized of [false, true]) {
    if (maximized) await floating.getByRole('button', { name: '作品と構成を最大化' }).press('Space');
    const [frameBox, noticeBox] = await Promise.all([floating.boundingBox(), notice.boundingBox()]);
    assert.ok(frameBox && noticeBox);
    expect(frameBox.y + frameBox.height).toBeLessThanOrEqual(noticeBox.y);
  }
  await floating.getByRole('button', { name: '作品と構成を元のサイズに戻す' }).press('Space');
  await page.setViewportSize({ width: 1440, height: 900 });
  const liveFloatingLeft = await floating.evaluate(element => Number.parseFloat(getComputedStyle(element).left));

  // A newer guard denial must not hide the recovery action for the earlier write error.
  const editor = manuscriptEditor(page);
  await openLayoutEditing(page);
  await editor.evaluate(element => element.dispatchEvent(new CompositionEvent('compositionstart', { data: 'にほんご', bubbles: true })));
  // Reaching a command palette while composing is intentionally blocked; an already open layout mode
  // still has to reject changing the actual saved layout while the draft is unprotected.
  await workspaceToolbar(page).getByRole('button', { name: 'レビュー', exact: true }).click();
  await expect(notice).toContainText('パネル配置は変更していません');
  await expect(notice).toContainText('保存できませんでした');
  const retry = notice.getByRole('button', { name: '現在の配置を再試行' });
  await expect(retry).toBeVisible();
  await editor.evaluate(element => element.dispatchEvent(new CompositionEvent('compositionend', { data: '日本語', bubbles: true })));
  await workspaceToolbar(page).getByRole('button', { name: workspaceLabels.layout, exact: true }).click();
  await page.evaluate(() => {
    const prototype = Storage.prototype as Storage & { __workspaceOriginalSetItem?: typeof Storage.prototype.setItem };
    if (prototype.__workspaceOriginalSetItem) prototype.setItem = prototype.__workspaceOriginalSetItem;
    delete prototype.__workspaceOriginalSetItem;
  });
  expect(await page.evaluate(key => localStorage.getItem(key), oldSnapshot.key)).toBe(previousSnapshotBytes);

  await retry.click();
  await expect(retry).toHaveCount(0);
  const retriedBytes = await page.evaluate(key => localStorage.getItem(key), oldSnapshot.key);
  const retried = parseStoredWorkspace(retriedBytes);
  expect(retried.layout).not.toEqual(previousSnapshot.layout);
  expect(retried.floating).toMatchObject([{ panelId: 'outline', left: liveFloatingLeft }]);
  expect(retried.floating).not.toEqual(previousSnapshot.floating);

  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expect(page.locator('[data-floating-panel="outline"]')).toBeVisible();
  expect(await page.evaluate(key => localStorage.getItem(key), oldSnapshot.key)).toBe(retriedBytes);
});

test('desktop activity stays selected on denied navigation and narrow appearance remains operable', async ({ page, authorizeAuthor }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openFixtureScene(page, authorizeAuthor);
  const editor = manuscriptEditor(page);
  await editor.click();
  const navigation = page.getByRole('toolbar', { name: workspaceLabels.toolbar });
  await openLayoutEditing(page);
  const writing = navigation.getByRole('button', { name: '執筆', exact: true });
  const review = navigation.getByRole('button', { name: 'レビュー', exact: true });
  await expect(writing).toHaveAttribute('aria-pressed', 'true');
  await editor.evaluate(element => element.dispatchEvent(new CompositionEvent('compositionstart', { data: 'にほんご', bubbles: true })));
  await review.click();
  await expect(page.locator('.st-workspace-message')).toContainText('パネル配置は変更していません');
  await expect(writing).toHaveAttribute('aria-pressed', 'true');
  await expect(review).toHaveAttribute('aria-pressed', 'false');
  await editor.evaluate(element => element.dispatchEvent(new CompositionEvent('compositionend', { data: '日本語', bubbles: true })));
  await page.setViewportSize({ width: 650, height: 900 });
  await review.press('Tab');
  const panelList = navigation.getByRole('button', { name: '道具', exact: true });
  await expect(panelList).toBeFocused();
  // A click-through notice can still hide the keyboard focus outline at this width.
  expect(
    await panelList.evaluate(trigger => {
      const notice = document.querySelector('.st-workspace-message')?.getBoundingClientRect();
      if (!notice) return false;
      const box = trigger.getBoundingClientRect();
      const style = getComputedStyle(trigger);
      const ring = Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
      return (
        notice.bottom <= box.top - ring ||
        notice.top >= box.bottom + ring ||
        notice.right <= box.left - ring ||
        notice.left >= box.right + ring
      );
    }),
  ).toBe(true);
  await openAccountMenu(page);
  const theme = page.getByLabel('外観');
  await expect(theme).toBeVisible();
  await theme.selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-zp-theme', 'dark');
});
