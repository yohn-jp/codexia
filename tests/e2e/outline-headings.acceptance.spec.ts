import type { Page } from '@playwright/test';
import { type AuthorizeAuthor, expect, test } from './author-oauth-fixture';
import {
  expectDeviceDraft,
  manuscriptEditor,
  openWritingProject,
  readManuscriptMarkdown,
  readPersistenceDrafts,
  replaceManuscript,
  seedWritingProject,
  type WritingFixture,
} from './postgres-fixture';

async function openFixtureScene(authorizeAuthor: AuthorizeAuthor, page: Page, fixture: WritingFixture) {
  const author = await openWritingProject(authorizeAuthor, page, 'desktop', fixture.project, fixture.scene);
  const pathname = `/desktop/projects/${fixture.project.id}/scenes/${fixture.scene.id}`;
  await expect(page).toHaveURL(url => url.pathname === pathname);
  return author;
}

function duplicateHeadingManuscript(): string {
  return [
    '# Shared',
    'First occurrence.',
    '',
    ...Array.from({ length: 18 }, (_, index) => `Middle paragraph ${index + 1}.`),
    '',
    '# Shared',
    'Second occurrence.',
  ].join('\n');
}

async function expectSelectedDuplicatePosition(page: Page, text: string): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const lines = Array.from(document.querySelectorAll('.manuscript-input .cm-line'));
        const selected = lines.findIndex(line => line.classList.contains('cm-activeLine'));
        return [lines[selected]?.textContent ?? null, lines[selected + 1]?.textContent ?? null];
      }),
    )
    .toEqual(['# Shared', 'Second occurrence.']);
  expect(await readManuscriptMarkdown(page)).toBe(text);
}

async function fillExactDraft(page: Page, text: string): Promise<void> {
  await replaceManuscript(page, text);
  await expectDeviceDraft(page);
}

function observeWrites(page: Page, projectId: string): string[] {
  const writes: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    const method = request.method();
    if (
      url.pathname.startsWith(`/api/v1/persistence/projects/${projectId}/documents`) &&
      ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)
    )
      writes.push(`${method} ${url.pathname}`);
    if (url.pathname.endsWith('/recent-activity') && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      writes.push(`${method} ${url.pathname}`);
    }
  });
  return writes;
}

async function flushDeferredHeadingEffects(page: Page): Promise<void> {
  // Advance the browser clock so a deferred position report or autosave would be observable.
  await page.clock.runFor(5_000);
}

test('desktop outline keyboard navigation reaches the second duplicate heading without writes', async ({ page, authorizeAuthor }) => {
  const author = await authorizeAuthor('desktop');
  const markdown = duplicateHeadingManuscript();
  const storedMarkdown = markdown.replaceAll('\n', '\r\n');
  const fixture = await seedWritingProject(author.fetch, author.origin, 'Outline headings', storedMarkdown);
  await page.clock.install();
  const currentAuthor = await openFixtureScene(authorizeAuthor, page, fixture);
  const path = `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.id}`;
  const before = await currentAuthor.fetch(path);
  expect(before.ok()).toBe(true);
  const revisionId = (await before.json()).revision.id;
  const writes = observeWrites(page, fixture.project.id);
  const headings = page.locator('.pg-outline-heading');
  await headings.nth(0).focus();
  await page.keyboard.press('ArrowDown');
  await expect(headings.nth(1)).toBeFocused();
  await page.keyboard.press('Enter');

  await expectSelectedDuplicatePosition(page, markdown);
  await flushDeferredHeadingEffects(page);
  expect(writes).toEqual([]);
  await page.getByRole('button', { name: '読む', exact: true }).click();
  await expect(page.getByRole('button', { name: '編集へ戻る', exact: true })).toBeVisible();
  await flushDeferredHeadingEffects(page);
  const after = await currentAuthor.fetch(path);
  expect(after.ok()).toBe(true);
  expect((await after.json()).revision).toMatchObject({ id: revisionId, markdown: storedMarkdown });
});

test('switching documents protects the draft and derives headings from the newly active document', async ({ page, authorizeAuthor }) => {
  const author = await authorizeAuthor('desktop');
  const fixture = await seedWritingProject(author.fetch, author.origin, 'Outline draft protection', 'Original first document.');
  const markdown = duplicateHeadingManuscript();
  const created = await author.fetch(`/api/v1/persistence/projects/${fixture.project.id}/documents`, {
    method: 'POST',
    headers: { Origin: author.origin, 'Idempotency-Key': crypto.randomUUID() },
    data: { kind: 'scene', title: 'Another document with headings', orderKey: 'c', markdown },
  });
  expect(created.status()).toBe(201);
  const other = ((await created.json()) as { document: { id: string } }).document;
  // Keep the drafts local while exercising document switching and undo.
  // A successful autosave would correctly clear the IndexedDB draft.
  const documentsPath = `/api/v1/persistence/projects/${fixture.project.id}/documents/`;
  await page.route(
    url => url.pathname.startsWith(documentsPath),
    route => {
      if (route.request().method() === 'PATCH') {
        return route.fulfill({ status: 503, json: { error: 'Manuscript saving temporarily unavailable' } });
      }
      return route.continue();
    },
  );
  await openFixtureScene(authorizeAuthor, page, fixture);
  const firstDraft = 'Unsaved first document draft.';
  await fillExactDraft(page, firstDraft);
  const otherDocumentButton = page.locator(`.pg-outline-item[data-document-id="${other.id}"] > .pg-outline-row > .pg-outline-document`);
  await otherDocumentButton.click();
  await expect(manuscriptEditor(page)).toContainText('# Shared');
  expect((await readPersistenceDrafts(page)).find(draft => draft.documentId === fixture.scene.id)?.markdown).toBe(firstDraft);

  await fillExactDraft(page, `${markdown}\nA temporary edit.`);
  const activeHeadings = page.locator('.pg-outline-heading');
  await activeHeadings.nth(0).focus();
  await page.keyboard.press('ArrowDown');
  await expect(activeHeadings.nth(1)).toBeFocused();
  await page.keyboard.press('Enter');
  await expectSelectedDuplicatePosition(page, `${markdown}\nA temporary edit.`);
  await manuscriptEditor(page).press('Control+z');
  await expect.poll(() => readManuscriptMarkdown(page)).toBe(markdown);
  expect((await readPersistenceDrafts(page)).find(draft => draft.documentId === fixture.scene.id)?.markdown).toBe(firstDraft);
});

test('typing in the manuscript changes no other panel and reads nothing from the API', async ({ page, authorizeAuthor }) => {
  const author = await authorizeAuthor('desktop');
  const fixture = await seedWritingProject(
    author.fetch,
    author.origin,
    'Render isolation',
    duplicateHeadingManuscript().replaceAll('\n', '\r\n'),
  );
  // The clock is installed here and paused once the first edit has settled (below), so no timer runs while the keys are typed.
  await page.clock.install();
  await openFixtureScene(authorizeAuthor, page, fixture);
  await expect(page.locator('.pg-outline-heading').first()).toBeVisible();
  // The first edit legitimately changes the protection state (the text becomes dirty and is journaled), which the
  // workspace shows. Observation starts after that transition has settled, so what follows is the input path itself.
  await manuscriptEditor(page).press('ControlOrMeta+End');
  await page.keyboard.type('A');
  await expectDeviceDraft(page);
  await manuscriptEditor(page).press('ControlOrMeta+End');
  // `clock.install()` alone leaves time flowing, so the editor's 80 ms idle term resolution would fire in any pause between
  // two keys on a loaded runner. Pausing the clock holds every timer, so what is observed is the key path itself.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  // Register both observers only after the first edit's deferred state has settled.
  // Clearing an already-active MutationObserver's Set does not discard pending observer callbacks.
  const requests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  await page.evaluate(() => {
    const touched = new Set<string>();
    const outlineMutations: string[] = [];
    (window as unknown as { __touchedPanels: Set<string> }).__touchedPanels = touched;
    (window as unknown as { __outlineMutations: string[] }).__outlineMutations = outlineMutations;
    new MutationObserver(records => {
      for (const record of records) {
        const node = record.target instanceof Element ? record.target : record.target.parentElement;
        const panel = node?.closest<HTMLElement>('[data-workspace-panel]')?.dataset.workspacePanel;
        if (panel) touched.add(panel);
        if (panel === 'outline' && outlineMutations.length < 20) {
          const target = record.target instanceof Element ? record.target : record.target.parentElement;
          outlineMutations.push(
            `${record.type}:${record.attributeName ?? '-'}:${target?.tagName ?? '#text'}:${record.oldValue ?? '<null>'}->${record.attributeName && target ? (target.getAttribute(record.attributeName) ?? '<null>') : '<n/a>'}`,
          );
        }
      }
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true });
  });
  await page.keyboard.type(' plain sentence typed one key at a time.', { delay: 5 });
  await expect.poll(() => readManuscriptMarkdown(page)).toContain('A plain sentence typed one key at a time.');
  // The editor panel changes, and no other panel (the outline, the library, Knowledge, the modules) is touched by the keys.
  const touched = await page.evaluate(() => [...(window as unknown as { __touchedPanels: Set<string> }).__touchedPanels]);
  const outlineMutations = await page.evaluate(() => (window as unknown as { __outlineMutations: string[] }).__outlineMutations);
  expect(
    touched.filter(panel => panel !== 'editor'),
    outlineMutations.join('\n'),
  ).toEqual([]);
  expect(requests).toEqual([]);
});
