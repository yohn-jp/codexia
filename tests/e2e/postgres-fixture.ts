import { type APIRequestContext, expect, type Locator, type Page, test } from '@playwright/test';
import { persistenceLabels } from '../../app/src/persistence/labels.js';
import { workspaceLabels } from '../../app/src/workspace/labels.js';
import type { AuthorizeAuthor, AuthorSession } from './author-oauth-fixture';
import { libraryHeading } from './author-oauth-server';

export interface FixtureProject {
  id: string;
  title: string;
}
export interface FixtureDocument {
  id: string;
  title: string;
  kind: string;
  headRevisionId: string | null;
}
export interface WritingFixture {
  project: FixtureProject;
  scene: FixtureDocument;
  second: FixtureDocument;
}

/** Requests the existing command through the ordinary search UI. */
export async function requestWorkspaceCommand(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: '操作を検索', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '操作を検索' });
  await dialog.getByLabel('操作を検索').fill(name);
  await dialog.getByRole('button', { name, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

export async function openWorkspacePanelMenu(page: Page): Promise<void> {
  const menu = page.locator('.st-workspace-panel-menu');
  if (await menu.evaluate(element => (element as HTMLDetailsElement).open)) return;
  if (await menu.locator('summary').isVisible()) await menu.locator('summary').click();
  else await requestWorkspaceCommand(page, 'パネル一覧を開く');
}

export async function openLayoutEditing(page: Page): Promise<void> {
  const workspace = page.locator('.st-workspace');
  if ((await workspace.getAttribute('data-layout-editing')) === 'true') return;
  const toggle = workspace.getByRole('button', { name: workspaceLabels.layout, exact: true });
  if (await toggle.isVisible()) await toggle.click();
  else await requestWorkspaceCommand(page, '配置を編集');
  await expect(workspace).toHaveAttribute('data-layout-editing', 'true');
}

/** Use a layout-editing command without leaving a previously closed layout editor on screen. */
export async function useLayoutControl(page: Page, name: '執筆' | '調査' | 'レビュー'): Promise<void> {
  const toolbar = page.getByRole('toolbar', { name: workspaceLabels.toolbar });
  const toggle = toolbar.getByRole('button', { name: workspaceLabels.layout, exact: true });
  const open = (await page.locator('.st-workspace').getAttribute('data-layout-editing')) === 'true';
  if (!open) await openLayoutEditing(page);
  await toolbar.getByRole('button', { name, exact: true }).click();
  if (!open) await toggle.click();
}

/** The account disclosure contains the existing protected navigation and sign-out actions. */
export async function openAccountMenu(page: Page): Promise<void> {
  const summary = page.locator('summary').filter({ hasText: 'アカウント' });
  if (!(await summary.evaluate(element => (element.parentElement as HTMLDetailsElement).open))) await summary.click();
}

/** Leaves the open manuscript for the library through its own guard. */
export async function openLibrary(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'マイライブラリ', exact: true }).click();
  await expect(libraryHeading(page)).toBeVisible();
}

/** Creates a work from the library, which then opens it. */
export async function createWorkFromLibrary(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: '新しい作品', exact: true }).click();
  const creation = page.getByRole('dialog');
  await creation.getByLabel('作品名').fill(title);
  await creation.getByRole('button', { name: persistenceLabels.create, exact: true }).click();
}

export const workTransfer = (page: Page) => page.getByRole('dialog');

export async function openWorkImport(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: '取り込む', exact: true }).click();
  return workTransfer(page);
}

export async function openWorkExport(page: Page, projectId: string): Promise<Locator> {
  const card = page.locator('li').filter({ has: page.locator(`a[href="/desktop/projects/${projectId}"]`) });
  await card.locator('summary').click();
  await card.getByRole('button', { name: '持ち出し', exact: true }).click();
  return workTransfer(page);
}

/** Submits the selected file explicitly through the import dialog. */
export async function confirmWorkImport(page: Page): Promise<void> {
  await workTransfer(page).getByRole('button', { name: '取り込みを確定' }).click();
}

/** Shared manuscript operator; callers own the scenario and text assertions. */
export const manuscriptEditor = (page: Page) => page.getByRole('textbox', { name: '本文', exact: true });
export async function openProtectionDetails(page: Page): Promise<Locator> {
  const details = page.locator('.pg-save-state');
  if (!(await details.locator('.pg-save-state-detail').isVisible())) await details.locator('button[popovertarget]').click();
  return details;
}
function currentSceneDrafts(page: Page) {
  const path = new URL(page.url()).pathname;
  const scene = /\/projects\/([^/]+)\/scenes\/([^/]+)\/?$/.exec(path);
  if (!scene) throw new Error(`No scene selected: ${path}`);
  return readPersistenceDrafts(page).then(drafts => drafts.filter(draft => draft.projectId === scene[1] && draft.documentId === scene[2]));
}
export async function expectDeviceDraft(page: Page, markdown: string): Promise<void> {
  await openProtectionDetails(page);
  await expect.poll(async () => (await currentSceneDrafts(page)).some(draft => draft.markdown === markdown)).toBe(true);
}
export async function expectNoUnsavedDeviceChanges(page: Page): Promise<void> {
  await openProtectionDetails(page);
  await expect.poll(() => currentSceneDrafts(page)).toEqual([]);
  await expectServerSaved(page);
}
export async function expectServerSaved(page: Page): Promise<void> {
  await expect(page.locator('.pg-save-state')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
}
export async function expectServerSaveFailure(page: Page): Promise<void> {
  const details = await openProtectionDetails(page);
  await expect(details).toHaveAttribute('data-state', 'uncertain', { timeout: 15_000 });
  await expect.poll(async () => (await currentSceneDrafts(page)).some(draft => draft.pendingSave !== undefined)).toBe(true);
}
export async function openRevisionHistory(scope: Page | Locator): Promise<void> {
  const menu = scope.locator('.pg-editor-command-menu');
  if (!(await menu.evaluate(element => (element as HTMLDetailsElement).open))) await menu.locator('summary').click();
  await scope.getByRole('button', { name: persistenceLabels.revisionHistory, exact: true }).click();
}
export async function confirmRevisionRestore(page: Page): Promise<void> {
  await page.getByRole('dialog', { name: 'Revisionの復元' }).getByRole('button', { name: '新しいRevisionとして復元' }).click();
}
export async function readManuscriptMarkdown(page: Page): Promise<string> {
  return manuscriptEditor(page).evaluate(element =>
    Array.from(element.querySelectorAll('.cm-line'), line => line.textContent ?? '').join('\n'),
  );
}

/** Shared canonical UI operators for acceptance and performance probes. */
export async function selectManuscriptProject(page: Page, projectId: string): Promise<void> {
  // The library opens a work by its link; an open workspace switches with the work selector.
  const selector = page.getByRole('combobox', { name: '作品', exact: true });
  const card = page.locator(`a[href="/desktop/projects/${projectId}"]`);
  await expect(selector.or(card)).toBeVisible();
  if (await card.isVisible()) await card.click();
  else await selector.selectOption(projectId);
}
export async function openManuscriptScene(page: Page, scene: Pick<FixtureDocument, 'id' | 'title'>): Promise<void> {
  const button = page.locator(
    `.pg-document-list .pg-outline-item[data-document-id="${scene.id}"] > .pg-outline-row > .pg-outline-document`,
  );
  if (!(await button.isVisible())) {
    // Not a 「マイライブラリ」 entry, which leaves the manuscript.
    const library = page.getByRole('button', { name: /(?<!マイ)ライブラリ/u });
    if (await library.count()) await library.first().click();
  }
  await button.click();
  await expect(button).toHaveAttribute('aria-current', 'page');
  await expect(manuscriptEditor(page)).toBeVisible();
  await expect(page.getByRole('heading', { name: scene.title, exact: true })).toBeVisible();
}
export async function replaceManuscript(page: Page, text: string, journalDocumentId?: string): Promise<void> {
  await test.step('E2E phase: manuscript-replace', async () => {
    const editor = manuscriptEditor(page);
    const normalized = normalizeManuscriptNewlines(text);
    // Replacement selects the entire document; a pointer position is unnecessary.
    // Locator.press focuses the actual editor even when an open command menu overlaps it.
    await editor.press('ControlOrMeta+a');
    if (normalized) await page.keyboard.insertText(normalized);
    else await editor.press('Backspace');
    // Long virtualized manuscripts cannot be read back from rendered lines alone.
    // Callers opting into journal readback must keep the draft outstanding.
    await expect
      .poll(async () =>
        journalDocumentId === undefined
          ? readManuscriptMarkdown(page)
          : (await readPersistenceDrafts(page)).find(draft => draft.documentId === journalDocumentId)?.markdown,
      )
      .toBe(normalized);
  });
}

export async function appendManuscript(page: Page, text: string): Promise<void> {
  const editor = manuscriptEditor(page);
  const previous = await readManuscriptMarkdown(page);
  const normalized = normalizeManuscriptNewlines(text);
  await moveToManuscriptEnd(editor);
  if (normalized) await page.keyboard.insertText(normalized);
  await expect.poll(() => readManuscriptMarkdown(page)).toBe(previous + normalized);
}

function normalizeManuscriptNewlines(text: string): string {
  return text.replace(/\r\n?/gu, '\n');
}

// The key binding, not a measured point: the web font replaces the fallback after first paint and moves the glyphs.
async function moveToManuscriptEnd(editor: Locator): Promise<void> {
  await editor.focus();
  await editor.press('ControlOrMeta+End');
}

export async function fillDraft(page: Page, text: string): Promise<void> {
  await replaceManuscript(page, text);
  await expectDeviceDraft(page, text);
  // The protection inspection is complete; return to ordinary authoring controls.
  await page.keyboard.press('Escape');
  await expect(page.locator('.pg-save-state-detail')).toBeHidden();
  await expect(page.locator('.pg-save-state button[popovertarget]')).toBeFocused();
}

export async function seedWritingProject(
  fetch: APIRequestContext['fetch'],
  origin: string,
  title = '日本語の原稿',
  manuscript = '最初の本文。\n次の文章です。',
): Promise<WritingFixture> {
  const headers = { Origin: new URL(origin).origin };
  const createdProject = await fetch(new URL('/api/v1/persistence/projects', origin).toString(), {
    method: 'POST',
    headers,
    data: { title: `Writing ${crypto.randomUUID()}` },
  });
  expect(createdProject.status()).toBe(201);
  const { project } = (await createdProject.json()) as { project: FixtureProject };
  async function create(title: string, orderKey: string, markdown: string): Promise<FixtureDocument> {
    const response = await fetch(new URL(`/api/v1/persistence/projects/${project.id}/documents`, origin).toString(), {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
      data: { kind: 'scene', title, orderKey, markdown },
    });
    expect(response.status()).toBe(201);
    return ((await response.json()) as { document: FixtureDocument }).document;
  }
  const scene = await create(title, 'a', manuscript);
  const second = await create('次のシーン', 'b', '最初の本文。\n次の文章です。');
  return { project, scene, second };
}

export function writingFixturePath(shell: 'desktop', project: Pick<FixtureProject, 'id'>, scene: Pick<FixtureDocument, 'id'>): string {
  return `/${shell}/projects/${project.id}/scenes/${scene.id}`;
}

export async function openWritingProject(
  authorizeAuthor: AuthorizeAuthor,
  page: Page,
  shell: 'desktop',
  project: FixtureProject,
  scene: FixtureDocument,
): Promise<AuthorSession> {
  const author = await authorizeAuthor(shell, page, { path: writingFixturePath(shell, project, scene) });
  await expect(manuscriptEditor(page)).toBeVisible();
  await expect(page.getByRole('heading', { name: scene.title, exact: true })).toBeVisible();
  return author;
}

// Seed related records before the first navigation so the editor sees the complete fixture on load.
export async function seedOAuthWritingFixture(authorizeAuthor: AuthorizeAuthor, shell: 'desktop', title?: string, manuscript?: string) {
  const author = await authorizeAuthor(shell, undefined, { apiSetupOnly: true });
  const fixture = await test.step('CI phase: seed-writing-project', () =>
    seedWritingProject(author.fetch, author.origin, title, manuscript));
  return { ...fixture, author };
}

export async function createOAuthWritingFixture(
  authorizeAuthor: AuthorizeAuthor,
  page: Page,
  shell: 'desktop' = 'desktop',
  title?: string,
  manuscript?: string,
): Promise<WritingFixture & { author: AuthorSession }> {
  const fixture = await seedOAuthWritingFixture(authorizeAuthor, shell, title, manuscript);
  const author = await openWritingProject(authorizeAuthor, page, shell, fixture.project, fixture.scene);
  return { ...fixture, author };
}

export async function readPersistenceDrafts(page: Page): Promise<
  Array<{
    key: string;
    projectId: string;
    documentId: string;
    markdown: string;
    generation: number;
    pendingSave?: { idempotencyKey: string };
  }>
> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('scriptorium-recovery');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('persistenceDrafts').objectStore('persistenceDrafts').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  });
}

export async function placeEditor(page: Page, ratio: number, panel = 'outline') {
  await openLayoutEditing(page);
  const source = page.locator('[data-workspace-panel="editor"] .st-workspace-panel-heading');
  const target = page.locator(`[data-workspace-panel="${panel}"]`);
  const box = await target.boundingBox();
  if (!box) throw new Error(`${panel} is missing`);
  await source.dragTo(target, { targetPosition: { x: box.width * ratio, y: box.height / 2 } });
  await expect(page.locator('.st-workspace')).toHaveAttribute('data-preset', 'custom');
}
