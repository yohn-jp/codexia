import { createHash } from 'node:crypto';
import type { KnowledgeAliasId, KnowledgeNodeId, KnowledgeRelationId, ProjectId } from '@codexia/persistence-contracts';
import { createPostgresPersistence } from '@codexia/persistence-postgres';
import type { Locator, Page, Request, Response, Route } from '@playwright/test';
import { persistenceLabels } from '../../app/src/persistence/labels.js';
import { workspaceLabels } from '../../app/src/workspace/labels.js';
import { type AuthorApiFetch, type AuthorizeAuthor, expect, test } from './author-oauth-fixture';
import { workspaceHeading } from './author-oauth-server';
import {
  appendManuscript,
  confirmRevisionRestore,
  confirmWorkImport,
  createOAuthWritingFixture,
  createWorkFromLibrary,
  expectDeviceDraft,
  expectNoUnsavedDeviceChanges,
  expectServerSaved,
  expectServerSaveFailure,
  manuscriptEditor,
  openLayoutEditing,
  openLibrary,
  openManuscriptScene,
  openProtectionDetails,
  openRevisionHistory,
  openWorkImport,
  openWorkspacePanelMenu,
  openWritingProject,
  placeEditor,
  readManuscriptMarkdown,
  readPersistenceDrafts,
  replaceManuscript,
  requestWorkspaceCommand,
  seedOAuthWritingFixture,
  seedWritingProject,
  useLayoutControl,
  workTransfer,
} from './postgres-fixture';
import { preparedAuthorTest } from './prepared-author-session';

/** A value the scenario has already established; an absent one fails the test at the use site. */
function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('The scenario expected a value that is absent.');
  return value;
}

test.describe.configure({ timeout: 26_000 });

// Build the extra entry once for this spec, not once per test or worker transition.
test.use({ preparedAuthorEntries: true });
preparedAuthorTest.use({ preparedAuthorEntries: true });

preparedAuthorTest('a delayed work creation keeps the project the author selected meanwhile', async ({ page, authorizeAuthor }) => {
  const setup = await authorizeAuthor('desktop', page, { apiSetupOnly: true });
  const next = await seedWritingProject(setup.fetch, setup.origin, '選び直した原稿', '選択先の本文。');
  await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', '作成を要求した作品の原稿');

  const title = `遅延作成 ${crypto.randomUUID()}`;
  let commit!: (projectId: string) => void;
  const committed = new Promise<string>(resolve => {
    commit = resolve;
  });
  let release!: () => void;
  const delivery = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route('**/api/v1/persistence/projects', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    const { project } = (await response.json()) as { project: { id: string } };
    commit(project.id);
    await delivery;
    await route.fulfill({ response });
  });

  const outline = page.locator('[data-workspace-panel="outline"]');
  const projects = outline.getByLabel('作品', { exact: true });
  await openLibrary(page);
  await createWorkFromLibrary(page, title);
  const createdId = await committed;
  await page.getByRole('dialog').getByRole('button', { name: '閉じる（処理は継続）' }).click();
  const draft = '別の作品で編集中の原稿。';
  try {
    await page.getByRole('link', { name: new RegExp(next.project.title, 'u') }).click();
    await expect(page.getByRole('heading', { name: next.scene.title, exact: true })).toBeVisible();
    await outline.getByRole('button', { name: persistenceLabels.loadProjects, exact: true }).click();
    await expect(projects).toHaveValue(next.project.id);
    await replaceManuscript(page, draft);
  } finally {
    release();
  }

  await outline.getByRole('button', { name: '作品一覧を最新にする', exact: true }).click();
  await expect(projects.locator(`option[value="${createdId}"]`)).toHaveText(title);
  await expect(page.getByText('作品の状態を読み込んでいます。', { exact: true })).toHaveCount(0);
  await expect(projects).toHaveValue(next.project.id);
  await expect.poll(() => readManuscriptMarkdown(page)).toBe(draft);
});

preparedAuthorTest('a delayed document creation keeps the manuscript the author selected meanwhile', async ({ page, authorizeAuthor }) => {
  const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', '作成前から開いている原稿');
  const outline = page.locator('[data-workspace-panel="outline"]');
  const title = `遅延作成 ${crypto.randomUUID()}`;
  let commit!: () => void;
  const committed = new Promise<void>(resolve => {
    commit = resolve;
  });
  let release!: () => void;
  const delivery = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route('**/api/v1/persistence/projects/*/documents', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    commit();
    await delivery;
    await route.fulfill({ response });
  });

  const form = page.getByRole('dialog', { name: '文書を追加' });
  await openRootDocumentCreation(page);
  await form.getByLabel('文書名').fill(title);
  await form.getByRole('button', { name: persistenceLabels.create, exact: true }).click();
  await committed;
  const draft = '応答を待つ間に書き足した本文。';
  try {
    // Selecting the open document again is a newer decision than the pending creation.
    await outline.getByRole('treeitem', { name: new RegExp(fixture.scene.title, 'u') }).click();
    await replaceManuscript(page, draft);
    await openRootDocumentCreation(page);
    await form.getByLabel('文書名').fill('');
    await form.getByLabel('文書名').fill(title);
  } finally {
    release();
  }

  await expect(outline.getByRole('treeitem', { name: new RegExp(title, 'u') })).toBeVisible();
  await expect(page.getByRole('heading', { name: fixture.scene.title, exact: true })).toBeVisible();
  await expect.poll(() => readManuscriptMarkdown(page)).toBe(draft);
  // A name entered again while the request was in flight survives the response, even when it is the one that was sent.
  await expect(form.getByLabel('文書名')).toHaveValue(title);
});

preparedAuthorTest('preserves unsent Knowledge forms per node while switching A to B and back', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
  const fixture = await seedOAuthWritingFixture(authorizeAuthor, 'desktop', `Knowledge draft isolation ${crypto.randomUUID()}`);
  const nodeA = crypto.randomUUID() as KnowledgeNodeId;
  const nodeB = crypto.randomUUID() as KnowledgeNodeId;
  const persistence = createPostgresPersistence(present(databaseUrl));
  try {
    await persistence.transaction(async transaction => {
      await transaction.saveKnowledgeNode({
        projectId: fixture.project.id as ProjectId,
        id: nodeA,
        type: 'person',
        name: 'Draft A',
        attributes: {},
        status: 'confirmed',
        expectedVersion: null,
      });
      await transaction.saveKnowledgeNode({
        projectId: fixture.project.id as ProjectId,
        id: nodeB,
        type: 'person',
        name: 'Draft B',
        attributes: {},
        status: 'confirmed',
        expectedVersion: null,
      });
    });
  } finally {
    await persistence.close();
  }
  await openWritingProject(authorizeAuthor, page, 'desktop', fixture.project, fixture.scene);
  await openResearchInspector(page);
  const browse = page.locator('.pg-knowledge-list');
  const detail = page.getByRole('region', { name: persistenceLabels.nodeDetail });
  const relationTarget = detail.locator('form.kci__form--relation select');
  const assertionStatement = detail.getByRole('textbox', { name: '命題', exact: true });
  const assertionModality = detail
    .getByRole('region', { name: '保存済み命題', exact: true })
    .getByRole('combobox', { name: '種別', exact: true });
  // Each form sits on its own face of the subject; a newly opened node starts at the overview.
  const openForm = async (tab: '概要' | '関係' | '作中事実', label: string) => {
    await showSubjectTab(page, tab);
    const disclosure = detail.locator('details').filter({ has: page.locator('summary', { hasText: label }) });
    if ((await disclosure.first().getAttribute('open')) === null) await disclosure.first().locator('summary').first().click();
  };
  const selectNode = async (name: string) => {
    const row = browse.locator('li').filter({ hasText: name });
    await expect(row).toHaveCount(1);
    await row.getByRole('button').first().click();
    await expect(detail.getByRole('heading', { name, exact: true })).toBeVisible();
  };
  const expectForms = async (values: {
    alias: string;
    relation: string;
    target: string;
    statement: string;
    view: string;
    modality: string;
  }) => {
    await openForm('概要', '別名を追加');
    await expect(detail.getByLabel('別名候補', { exact: true })).toHaveValue(values.alias);
    await openForm('関係', '関係を追加');
    await expect(detail.getByLabel('関係の種類', { exact: true })).toHaveValue(values.relation);
    await expect(relationTarget).toHaveValue(values.target);
    await openForm('作中事実', '命題候補を作成');
    await expect(assertionStatement).toHaveValue(values.statement);
    await expect(detail.getByLabel('視点', { exact: true })).toHaveValue(values.view);
    await expect(assertionModality).toHaveValue(values.modality);
  };
  const unsent = {
    alias: 'A alias unsent',
    relation: 'knows unsent',
    target: nodeB,
    statement: 'A statement unsent',
    view: 'A perspective unsent',
    modality: 'hypothesis',
  };
  await selectNode('Draft A');
  await openForm('概要', '別名を追加');
  await detail.getByLabel('別名候補').fill(unsent.alias);
  await openForm('関係', '関係を追加');
  await detail.getByLabel('関係の種類', { exact: true }).fill(unsent.relation);
  await relationTarget.selectOption(nodeB);
  await openForm('作中事実', '命題候補を作成');
  await assertionStatement.fill(unsent.statement);
  await detail.getByLabel('視点', { exact: true }).fill(unsent.view);
  await assertionModality.selectOption(unsent.modality);

  await selectNode('Draft B');
  await expectForms({ alias: '', relation: '', target: '', statement: '', view: 'author', modality: 'fact' });
  await selectNode('Draft A');
  await expectForms(unsent);
});

preparedAuthorTest(
  '[TEST-UI-002-005] browser quota failure blocks remote writes until explicit draft re-protection succeeds',
  async ({ page, authorizeAuthor }) => {
    const original = 'Before.';
    const appendedText = ' After local quota failure.';
    const draft = original + appendedText;
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Draft re-protection ${crypto.randomUUID()}`,
      original,
    );
    const editor = manuscriptEditor(page);
    await expect(editor).toHaveText(original);
    await expect(page.getByRole('status').filter({ hasText: '根拠を確認中' })).toHaveCount(0);
    await page.clock.install();
    let remoteWrites = 0;
    const documentPath = `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.id}`;
    async function readSavedManuscript() {
      const response = await fixture.author.fetch(documentPath);
      expect(response.ok()).toBe(true);
      return (await response.json()).revision.markdown;
    }
    page.on('request', request => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === documentPath) remoteWrites += 1;
    });
    await setPersistenceDraftWritesFailing(page, true);
    await editor.press('Control+End');
    await page.keyboard.insertText(appendedText);
    await expect(editor).toHaveText(draft);
    await expect(page.locator('.pg-save-state')).toHaveAttribute('data-state', 'uncertain');
    await expect(page.locator('.pg-editor').getByRole('alert')).toBeVisible();
    await expect(page.getByRole('button', { name: '下書きを再保護' })).toBeEnabled();
    await page.clock.runFor(1_500);
    expect(await readSavedManuscript()).toBe(original);
    expect(remoteWrites).toBe(0);
    expect((await readPersistenceDrafts(page)).find(item => item.documentId === fixture.scene.id)).toBeUndefined();

    await setPersistenceDraftWritesFailing(page, false);
    await page.getByRole('button', { name: '下書きを再保護' }).click();
    await expectServerSaved(page);
    // The first journal write requested persistent storage; whichever way the browser answered, the limit of device protection is disclosed apart from the server save.
    await expect(await openProtectionDetails(page)).toContainText('永続保存');
    expect(remoteWrites).toBeGreaterThan(0);
    expect(await readSavedManuscript()).toBe(draft);
    expect(await readManuscriptMarkdown(page)).toBe(draft);
  },
);

preparedAuthorTest('scene activation protects input added while the next manuscript loads', async ({ page, authorizeAuthor }) => {
  const { project, scene, second } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, 'Before.');
  const originalUrl = page.url();
  const nextPath = `/api/v1/persistence/projects/${project.id}/documents/${second.id}`;
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const seen = new Promise<void>(resolve => {
    started = resolve;
  });
  await page.route(
    url => url.pathname === nextPath,
    async route => {
      started();
      await gate;
      await route.continue();
    },
  );
  const destination = page.locator(`.pg-outline-item[data-document-id="${second.id}"] .pg-outline-document`);
  const draft = 'Before. Input during the pending scene read.';
  try {
    await destination.click();
    await seen;
    await setPersistenceDraftWritesFailing(page, true);
    await manuscriptEditor(page).press('Control+End');
    await page.keyboard.insertText(' Input during the pending scene read.');
    await expect(manuscriptEditor(page)).toHaveText(draft);
    const loaded = page.waitForResponse(response => new URL(response.url()).pathname === nextPath);
    release();
    expect((await loaded).ok()).toBe(true);
    await expect(page.locator('.pg-editor-column > p[role="alert"]')).toBeVisible();
    await expect(page).toHaveURL(originalUrl);
    await expect(manuscriptEditor(page)).toHaveText(draft);
    await expect(page.locator(`.pg-outline-item[data-document-id="${scene.id}"] .pg-outline-document`)).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect((await readPersistenceDrafts(page)).some(item => item.documentId === scene.id)).toBe(false);
  } finally {
    release();
    await setPersistenceDraftWritesFailing(page, false);
  }
  await destination.click();
  await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
  expect((await readPersistenceDrafts(page)).find(item => item.documentId === scene.id)?.markdown).toBe(draft);
});

const databaseUrl = process.env.CODEXIA_E2E_DATABASE_URL;

preparedAuthorTest('mixed line endings preserve source offsets for edits and selected evidence', async ({ page, authorizeAuthor }) => {
  const original = 'First.\r\nSecond.\nThird.\rLast.';
  const initialAnchors = page.waitForResponse(
    response => response.ok() && response.request().method() === 'GET' && new URL(response.url()).pathname.endsWith('/anchors'),
  );
  const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', `Source offsets ${crypto.randomUUID()}`, original);
  const path = `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.id}`;
  await (await initialAnchors).finished();
  const revisionsRead: Array<string | null> = [];
  const readsOpenAnchors = (request: Request) => request.method() === 'GET' && new URL(request.url()).pathname === `${path}/anchors`;
  page.on('request', request => {
    if (readsOpenAnchors(request)) revisionsRead.push(new URL(request.url()).searchParams.get('revision'));
  });
  const editor = manuscriptEditor(page);
  await editor.press('Control+End');
  await editor.press('A');
  const saved = `${original}A`;
  await expect.poll(async () => (await (await fixture.author.fetch(path)).json()).revision.markdown).toBe(saved);
  const { revision } = (await (await fixture.author.fetch(path)).json()) as { revision: { id: string } };
  const focusWriting = page.getByRole('button', { name: workspaceLabels.focusWriting, exact: true });
  await requestWorkspaceCommand(page, workspaceLabels.focusWriting);
  await expect(focusWriting).toHaveAttribute('aria-pressed', 'true');
  await editor.press('Shift+Home');
  await page.keyboard.press('Control+Shift+P');
  await page.getByRole('dialog').locator('[data-command-id="WRT-01.C"]').press('Enter');
  // Creating an anchor is a host request to the Inspector without a destination focus callback.
  await expect(focusWriting).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-reference-panel="inspector"]')).toBeFocused();
  await expect(editor.locator('.cm-text-anchor-current')).toHaveText('Last.A');
  const anchorReads = () => revisionsRead.filter(id => id === revision.id).length;
  expect(anchorReads()).toBe(1); // Editor-only save adds no read; creating the 本文の根拠 does.
  await openResearchInspector(page);
  await page.getByLabel('知識候補を追加').fill('Last');
  await page.getByRole('button', { name: persistenceLabels.saveCandidate }).click();
  const knowledge = page.locator('.pg-knowledge-list').getByRole('listitem').filter({ hasText: 'Last' });
  const inspector = page.getByRole('region', { name: persistenceLabels.nodeDetail });
  await expect(inspector.getByRole('heading', { name: '別名' })).toBeVisible();
  expect(anchorReads()).toBe(1);
  await knowledge.getByRole('button', { name: '内容を確認して確定' }).click();
  const evidence = page.locator('.pg-evidence-list');
  await evidence.getByRole('button', { name: /Last\.A/u }).click();
  const refreshed = page.waitForResponse(response => response.ok() && readsOpenAnchors(response.request()));
  await evidence.getByRole('button', { name: '知識リンクを確定' }).click();
  await refreshed;
  await expect(evidence).toContainText('確定先: Last');
  expect(anchorReads()).toBe(2);
  await showSubjectTab(page, '登場・参照');
  const backlinks = page.getByRole('region', { name: persistenceLabels.nodeEvidence });
  await backlinks.getByRole('button', { name: /Last\.A/u }).click();
  await expect(page.locator('.pg-notice')).toContainText('現在のRevisionの根拠箇所を選択しました');
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('Last.A');
});

/**
 * Opens a deep link to a work whose own read and whose list read the scenario controls. The work read is failed or held;
 * the list read is answered with a page that lacks the work, or failed. Both are met only when the list is requested.
 */
async function openWorkWithControlledReads(
  page: Page,
  authorizeAuthor: AuthorizeAuthor,
  reads: { work: 'fail' | 'hold' | 'pass'; list: 'lacks-work' | 'fail'; listed?: readonly unknown[] },
): Promise<{ release: () => void; workSelect: Locator; title: string }> {
  const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', `Work read ${crypto.randomUUID()}`);
  let release!: () => void;
  const released = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route(
    url => url.pathname === `/api/v1/persistence/projects/${fixture.project.id}`,
    async route => {
      if (reads.work === 'pass') return route.continue();
      if (reads.work === 'hold') {
        await released;
        // A replaced read was already aborted by the page.
        return route.continue().catch(() => undefined);
      }
      return route.fulfill({ status: 500, contentType: 'application/json', body: '{}' });
    },
  );
  await page.route(
    url => url.pathname === '/api/v1/persistence/projects',
    route => {
      if (route.request().method() !== 'GET') return route.continue();
      return reads.list === 'fail'
        ? route.fulfill({ status: 500, contentType: 'application/json', body: '{}' })
        : route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ projects: reads.listed ?? [], nextCursor: null }),
          });
    },
  );
  await authorizeAuthor('desktop', page, {
    path: new URL(`/desktop/projects/${fixture.project.id}/scenes/${fixture.scene.id}`, page.url()).toString(),
  });
  return { release, workSelect: page.locator('[data-ux-control="LIB-01.A"]'), title: fixture.project.title };
}

const workReadFailure = (page: Page) => page.getByRole('alert').filter({ hasText: '指定された作品' });

preparedAuthorTest('a failed read of the selected work stays reported after the work list loads', async ({ page, authorizeAuthor }) => {
  const { workSelect } = await openWorkWithControlledReads(page, authorizeAuthor, { work: 'fail', list: 'lacks-work' });
  await expect(workReadFailure(page)).toBeVisible();
  await expect(workSelect.locator('option[disabled]')).toContainText('指定した作品を取得できません');

  await page.getByRole('button', { name: persistenceLabels.loadProjects }).click();
  await expect(page.getByText('読み込み済みの作品:')).toBeVisible();
  await expect(workReadFailure(page)).toBeVisible();
  await expect(workSelect.locator('option[disabled]')).toContainText('指定した作品を取得できません');
});

preparedAuthorTest('a failed work list does not report a work whose own read is still pending', async ({ page, authorizeAuthor }) => {
  const { release, workSelect, title } = await openWorkWithControlledReads(page, authorizeAuthor, { work: 'hold', list: 'fail' });
  try {
    await expect(workSelect.locator('option[disabled]')).toContainText('作品を読み込み中');
    await page.getByRole('button', { name: persistenceLabels.loadProjects }).click();
    await expect(page.getByRole('alert')).not.toHaveCount(0);
    await expect(workReadFailure(page)).toHaveCount(0);
    await expect(workSelect.locator('option[disabled]')).toContainText('作品を読み込み中');
    await expect(workSelect.locator('option[disabled]')).not.toContainText('取得できません');
  } finally {
    release();
  }
  await expect(workSelect.locator('option[disabled]')).toHaveCount(0);
  await expect(workSelect.locator('option:checked')).toHaveText(title);
});

preparedAuthorTest('a failed work list and a failed read of the selected work are both reported', async ({ page, authorizeAuthor }) => {
  const { workSelect } = await openWorkWithControlledReads(page, authorizeAuthor, { work: 'fail', list: 'fail' });
  await expect(workReadFailure(page)).toBeVisible();
  await page.getByRole('button', { name: persistenceLabels.loadProjects }).click();
  await expect(page.getByRole('button', { name: persistenceLabels.loadProjects })).toBeEnabled();
  await expect(workReadFailure(page)).toBeVisible();
  await expect(workSelect.locator('option[disabled]')).toContainText('指定した作品を取得できません');
});

preparedAuthorTest(
  'a failed read of the selected work is retried for the same work before and after the work list loads',
  async ({ page, authorizeAuthor }) => {
    const setup = await authorizeAuthor('desktop', undefined, { apiSetupOnly: true });
    const other = await seedWritingProject(setup.fetch, setup.origin, 'Work retry B', 'B manuscript.');
    const reads: Parameters<typeof openWorkWithControlledReads>[2] = { work: 'fail', list: 'lacks-work', listed: [other.project] };
    const { release, workSelect, title } = await openWorkWithControlledReads(page, authorizeAuthor, reads);
    const retry = page.getByRole('button', { name: '指定した作品を再取得', exact: true });
    const selected = await workSelect.inputValue();

    // Before the list was read, a retry that fails again keeps the selection and offers the retry again.
    await expect(retry).toBeVisible();
    const failedAgain = page.waitForResponse(response => response.url().endsWith(`/persistence/projects/${selected}`));
    await retry.press('Enter');
    await failedAgain;
    await expect(workSelect).toBeFocused();
    await expect(retry).toBeVisible();
    await expect(workSelect).toHaveValue(selected);

    // The list lacks the selected work: the retry still reads it, and a later failure can be retried again.
    await page.getByRole('button', { name: persistenceLabels.loadProjects, exact: true }).click();
    await expect(workSelect.locator(`option[value="${other.project.id}"]`)).toHaveCount(1);
    await expect(retry).toBeVisible();
    reads.work = 'pass';
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(workSelect).toHaveValue(selected);
    await expect(workSelect.locator('option:checked')).toHaveText(title);
    await expect(workReadFailure(page)).toHaveCount(0);

    // Leaving the work while a retry waits does not let the response change the selection.
    reads.work = 'fail';
    await page.reload();
    await expect(retry).toBeVisible();
    await page.getByRole('button', { name: persistenceLabels.loadProjects, exact: true }).click();
    await expect(workSelect.locator(`option[value="${other.project.id}"]`)).toHaveCount(1);
    reads.work = 'hold';
    await retry.click();
    await expect(workSelect.locator('option[disabled]')).toContainText('作品を読み込み中');
    await workSelect.selectOption(other.project.id);
    release();
    await expect(retry).toHaveCount(0);
    await expect(workSelect).toHaveValue(other.project.id);
    await expect(workReadFailure(page)).toHaveCount(0);
  },
);

preparedAuthorTest(
  'a failed module read can be retried from the review panel without losing unsaved text',
  async ({ page, authorizeAuthor }) => {
    const setup = await authorizeAuthor('desktop', undefined, { apiSetupOnly: true });
    const other = await seedWritingProject(setup.fetch, setup.origin, 'Module retry B', 'B manuscript.');
    const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', 'Module retry A', 'A manuscript.');
    let mode: 'pass' | 'fail' | 'hold' = 'fail';
    let reads = 0;
    let release!: () => void;
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    await page.route(
      url => url.pathname.endsWith(`/projects/${fixture.project.id}/modules`),
      async route => {
        reads += 1;
        if (mode === 'fail') return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
        if (mode === 'hold') await released;
        // A replaced read was already aborted by the page.
        await route.continue().catch(() => undefined);
      },
    );
    // The first read of the opened work fails.
    await authorizeAuthor('desktop', page, {
      path: new URL(`/desktop/projects/${fixture.project.id}/scenes/${fixture.scene.id}`, page.url()).toString(),
    });
    const projects = page.getByLabel('作品', { exact: true });
    await expect(manuscriptEditor(page)).toHaveText('A manuscript.');
    await page.getByRole('button', { name: persistenceLabels.loadProjects, exact: true }).click();
    await expect(projects.locator(`option[value="${other.project.id}"]`)).toHaveCount(1);
    await page.route(`**/api/v1/persistence/projects/${fixture.project.id}/documents/*`, route =>
      route.request().method() === 'GET' ? route.continue() : route.abort(),
    );
    const editor = manuscriptEditor(page);
    await editor.focus();
    await editor.press('Control+End');
    await editor.pressSequentially('未保存の追記');
    await expectDeviceDraft(page, 'A manuscript.未保存の追記');

    const review = page.locator('[data-workspace-panel="review"]');
    const retry = review.getByRole('button', { name: 'モジュールを再読み込み', exact: true });
    const showReview = async (): Promise<void> => {
      await useLayoutControl(page, 'レビュー');
      await page
        .getByRole('tablist', { name: workspaceLabels.panelTabs })
        .getByRole('tab', { name: persistenceLabels.proposalReview, exact: true })
        .click();
    };
    await showReview();
    await expect(retry).toBeVisible();

    const failedReads = reads;
    await retry.press('Enter');
    await expect(review).toBeFocused();
    await expect.poll(() => reads).toBe(failedReads + 1);
    await expect(retry).toBeVisible();

    mode = 'pass';
    await retry.click();
    await expect(review.getByRole('button', { name: /モジュールを再読み込み/u })).toHaveCount(0);
    await useLayoutControl(page, '執筆');
    await expect(projects).toHaveValue(fixture.project.id);
    await expect(editor).toHaveText('A manuscript.未保存の追記');

    // Leaving the work while a retry waits does not carry its result to the other work.
    mode = 'fail';
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await showReview();
    await expect(retry).toBeVisible();
    mode = 'hold';
    const heldReads = reads;
    await retry.click();
    await expect.poll(() => reads).toBe(heldReads + 1);
    await expect(review.getByRole('button', { name: 'モジュールを再読み込みしています…', exact: true })).toBeVisible();
    await useLayoutControl(page, '執筆');
    await projects.selectOption(other.project.id);
    release();
    await showReview();
    await expect(review.getByRole('button', { name: /モジュールを再読み込み/u })).toHaveCount(0);
    await useLayoutControl(page, '執筆');
    await expect(projects).toHaveValue(other.project.id);
    expect((await readPersistenceDrafts(page)).some(draft => draft.markdown === 'A manuscript.未保存の追記')).toBe(true);
  },
);

preparedAuthorTest(
  'an unavailable explicit scene route stays non-editable until the author selects a document',
  async ({ page, authorizeAuthor }) => {
    // Each document navigation creates a fresh runtime; restore the real test-scoped token through the isolated entry.
    expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
    const original = 'Untouched manuscript.';
    const addition = ' Unrelated draft.';
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Missing route desktop ${crypto.randomUUID()}`,
      original,
    );
    const editor = manuscriptEditor(page);
    await expect(editor).toHaveText(original);
    await appendManuscript(page, addition);
    await expect(editor).toHaveText(original + addition);
    await expectDeviceDraft(page, original + addition);
    const missingSceneId = crypto.randomUUID();
    const route = (projectId: string, sceneId?: string) => {
      const suffix = sceneId ? `/scenes/${sceneId}` : '';
      return new URL(`/desktop/projects/${projectId}${suffix}`, page.url()).toString();
    };

    await authorizeAuthor('desktop', page, { path: route(fixture.project.id, missingSceneId) });
    await expect(page.getByRole('heading', { name: '指定された文書が見つかりません' })).toBeVisible();
    await expect(manuscriptEditor(page)).toHaveCount(0);
    expect(new URL(page.url()).pathname).toContain(`/projects/${fixture.project.id}/scenes/${missingSceneId}`);
    const storedDraft = (await readPersistenceDrafts(page)).find(
      draft => draft.projectId === fixture.project.id && draft.documentId === fixture.scene.id,
    );
    expect(storedDraft?.markdown).toBe(original + addition);

    await openManuscriptScene(page, fixture.second);
    await expect(manuscriptEditor(page)).toBeVisible();
    expect(new URL(page.url()).pathname).toContain(`/projects/${fixture.project.id}/scenes/${fixture.second.id}`);
    await expect(manuscriptEditor(page)).toContainText('最初の本文。');

    await authorizeAuthor('desktop', page, { path: route(fixture.project.id, fixture.scene.id) });
    await expect(manuscriptEditor(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: fixture.scene.title, exact: true })).toBeVisible();
    expect(new URL(page.url()).pathname).toContain(`/projects/${fixture.project.id}/scenes/${fixture.scene.id}`);

    await authorizeAuthor('desktop', page, { path: route(fixture.project.id) });
    await expect(manuscriptEditor(page)).toBeVisible();
    expect(new URL(page.url()).pathname).toMatch(new RegExp(`/projects/${fixture.project.id}/scenes/[^/]+$`));

    const missingProjectId = crypto.randomUUID();
    await authorizeAuthor('desktop', page, { path: route(missingProjectId, missingSceneId) });
    await expect(manuscriptEditor(page)).toHaveCount(0);
    expect(new URL(page.url()).pathname).toContain(`/projects/${missingProjectId}/scenes/${missingSceneId}`);
    await expect(page.getByRole('alert')).toContainText('を読み込めませんでした');
    await expect(page.getByRole('heading', { name: '指定された文書が見つかりません' })).toHaveCount(0);
  },
);

preparedAuthorTest(
  'an anchor read failure leaves the confirmed manuscript readable and can be retried',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Anchor read recovery desktop ${crypto.randomUUID()}`,
      'Readable manuscript while evidence is unavailable.',
    );
    const writingUrl = page.url();
    const anchorUrl = new URL(
      `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.id}/anchors*`,
      writingUrl,
    ).toString();
    // The fixture renders its editor before its own anchor request completes.
    await page.goto('about:blank');
    let anchorReads = 0;
    await page.route(anchorUrl, async route => {
      anchorReads += 1;
      if (anchorReads === 1) return route.fulfill({ status: 503, json: { error: 'Evidence temporarily unavailable' } });
      return route.continue();
    });

    await authorizeAuthor('desktop', page, { path: writingUrl });
    await expect(manuscriptEditor(page)).toContainText('Readable manuscript while evidence is unavailable.');
    await expect(page.getByRole('alert')).toContainText('根拠');
    await openResearchInspector(page);
    const evidence = page.locator('.pg-knowledge section').filter({ has: page.getByRole('heading', { name: '本文の根拠', exact: true }) });
    await expect(evidence.getByText('このRevisionに本文の根拠はありません。', { exact: false })).toHaveCount(0);
    await expect(evidence.getByText('本文の根拠を取得できませんでした。', { exact: false })).toBeVisible();
    await evidence.getByRole('button', { name: '本文の根拠を再試行' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(evidence.getByText('このRevisionに本文の根拠はありません。', { exact: false })).toBeVisible();
    expect(anchorReads).toBe(2);
    await expect(manuscriptEditor(page)).toContainText('Readable manuscript while evidence is unavailable.');
  },
);

preparedAuthorTest('the manuscript opens and remains editable while its anchor read is pending', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
  const original = 'Readable while anchors are pending.';
  const addition = ' Typed while anchors are pending.';
  const fixture = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    `Pending anchor read desktop ${crypto.randomUUID()}`,
    original,
  );
  let releaseAnchors!: () => void;
  let reportAnchorRequest!: () => void;
  const anchorsReleased = new Promise<void>(resolve => {
    releaseAnchors = resolve;
  });
  const anchorRequestStarted = new Promise<void>(resolve => {
    reportAnchorRequest = resolve;
  });
  const anchorUrl = new URL(
    `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.id}/anchors*`,
    page.url(),
  ).toString();
  await page.route(anchorUrl, async route => {
    const response = await route.fetch();
    reportAnchorRequest();
    await anchorsReleased;
    await route.fulfill({ response });
  });

  try {
    await authorizeAuthor('desktop', page, { path: `/desktop/projects/${fixture.project.id}/scenes/${fixture.scene.id}` });
    await anchorRequestStarted;
    const editor = manuscriptEditor(page);
    await expect(editor).toHaveText(original);
    await expect(page.locator('.st-studio-topbar .pg-save-state').getByRole('status').filter({ hasText: '根拠を確認中' })).toBeVisible();
    await openResearchInspector(page);
    const evidence = page.locator('.pg-knowledge section').filter({ has: page.getByRole('heading', { name: '本文の根拠', exact: true }) });
    await expect(evidence.getByText('このRevisionに本文の根拠はありません。', { exact: false })).toHaveCount(0);
    await expect(evidence.getByText('本文の根拠を読み込んでいます。', { exact: false })).toBeVisible();
    const commands = page.locator('.pg-editor-selection-menu');
    if (!(await commands.evaluate(element => (element as HTMLDetailsElement).open))) await commands.locator('summary').click();
    await expect(commands.getByRole('button', { name: persistenceLabels.anchorSelection })).toBeDisabled();
    await commands.locator('summary').click();
    await appendManuscript(page, addition);
    await expect(editor).toHaveText(original + addition);
    await expectDeviceDraft(page, original + addition);
    releaseAnchors();
    await expect(page.locator('.st-studio-topbar .pg-save-state').getByRole('status').filter({ hasText: '根拠を確認中' })).toHaveCount(0);
    await expect(evidence.getByText('このRevisionに本文の根拠はありません。', { exact: false })).toBeVisible();
    await expect(editor).toHaveText(original + addition);
  } finally {
    releaseAnchors();
  }
});

preparedAuthorTest(
  'a pending anchor read from the previous scene cannot replace the selected manuscript',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Stale anchor read ${crypto.randomUUID()}`,
      'First scene manuscript.',
    );
    let releaseAnchors!: () => void;
    let reportAnchorRequest!: () => void;
    const anchorsReleased = new Promise<void>(resolve => {
      releaseAnchors = resolve;
    });
    const anchorRequestStarted = new Promise<void>(resolve => {
      reportAnchorRequest = resolve;
    });
    const anchorUrl = new URL(
      `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.id}/anchors*`,
      page.url(),
    ).toString();
    await page.route(anchorUrl, async route => {
      const response = await route.fetch();
      reportAnchorRequest();
      await anchorsReleased;
      await route.fulfill({ response }).catch(() => undefined);
    });

    try {
      await authorizeAuthor('desktop', page, { path: `/desktop/projects/${fixture.project.id}/scenes/${fixture.scene.id}` });
      await anchorRequestStarted;
      const secondScene = page.locator(
        `.pg-document-list .pg-outline-item[data-document-id="${fixture.second.id}"] > .pg-outline-row > .pg-outline-document`,
      );
      await secondScene.click();
      await expect(manuscriptEditor(page)).toContainText('最初の本文。');
      await expect(page.getByRole('heading', { name: fixture.second.title, exact: true })).toBeVisible();
      releaseAnchors();
      await expect(manuscriptEditor(page)).toContainText('最初の本文。');
      await expect(page.getByRole('heading', { name: fixture.second.title, exact: true })).toBeVisible();
    } finally {
      releaseAnchors();
    }
  },
);

preparedAuthorTest(
  'an anchor receipt for the previous scene cannot open the current scene Inspector',
  async ({ page, authorizeAuthor }) => {
    const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', 'Anchor receipt scope', 'First scene manuscript.');
    const path = `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.id}/anchors`;
    let release!: () => void;
    let committed!: () => void;
    const delivery = new Promise<void>(resolve => {
      release = resolve;
    });
    const saved = new Promise<void>(resolve => {
      committed = resolve;
    });
    await page.route(`**${path}`, async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      committed();
      await delivery;
      await route.fulfill({ response });
    });
    try {
      const editor = manuscriptEditor(page);
      await editor.press('Control+End');
      await editor.press('Shift+Home');
      await page.keyboard.press('Control+Shift+P');
      const anchor = page.getByRole('dialog').locator('[data-command-id="WRT-01.C"]');
      await expect(anchor).toBeEnabled();
      await anchor.press('Enter');
      await saved;
      await page.locator(`.pg-outline-item[data-document-id="${fixture.second.id}"] .pg-outline-document`).click();
      await expect(page).toHaveURL(new RegExp(`/scenes/${fixture.second.id}$`));
      const delivered = page.waitForResponse(
        response => new URL(response.url()).pathname === path && response.request().method() === 'POST',
      );
      release();
      await (await delivered).finished();
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(page.locator('[data-reference-panel="inspector"]')).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/scenes/${fixture.second.id}$`));
      await expect(manuscriptEditor(page)).toContainText('最初の本文。');
    } finally {
      release();
    }
  },
);

async function showSubjectTab(page: Page, name: '概要' | '関係' | '登場・参照' | '作中事実'): Promise<void> {
  await page.getByRole('tablist', { name: '対象の情報' }).getByRole('tab', { name, exact: true }).click();
}

test('Knowledge browse searches literal aliases and pages the same project at wide and narrow Desktop widths', async ({
  page,
  authorizeAuthor,
}) => {
  expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
  const fixture = await seedOAuthWritingFixture(authorizeAuthor, 'desktop', `Knowledge browse ${crypto.randomUUID()}`);
  const persistence = createPostgresPersistence(present(databaseUrl));
  const ids = Array.from({ length: 501 }, () => crypto.randomUUID() as KnowledgeNodeId);
  const duplicateIds = [present(ids[10]), present(ids[11])].sort();
  const longJapaneseName = '長い日本語の知識名'.repeat(30);
  try {
    await persistence.transaction(async transaction => {
      for (let index = 0; index < ids.length; index += 1) {
        await transaction.saveKnowledgeNode({
          projectId: fixture.project.id as ProjectId,
          id: present(ids[index]),
          type: index === 0 ? 'my_custom_type' : index % 2 ? 'person' : 'place',
          name: index === 10 || index === 11 ? '同じ名前' : index === 500 ? longJapaneseName : `Browse ${String(index).padStart(4, '0')}`,
          attributes: {},
          status: index % 2 ? 'confirmed' : 'proposed',
          expectedVersion: null,
        });
      }
      await transaction.saveKnowledgeAlias({
        projectId: fixture.project.id as ProjectId,
        id: crypto.randomUUID() as KnowledgeAliasId,
        nodeId: present(ids[500]),
        surface: 'Literal%_!Alias',
        normalized: 'literal%_!alias',
        scope: null,
        status: 'confirmed',
      });
      const unrelatedProject = await transaction.createProject({ title: `Knowledge browse unrelated ${crypto.randomUUID()}` });
      const unrelatedNode = crypto.randomUUID() as KnowledgeNodeId;
      await transaction.saveKnowledgeNode({
        projectId: unrelatedProject.id,
        id: unrelatedNode,
        type: 'person',
        name: 'unrelated decoy',
        attributes: {},
        status: 'confirmed',
        expectedVersion: null,
      });
      await transaction.saveKnowledgeAlias({
        projectId: unrelatedProject.id,
        id: crypto.randomUUID() as KnowledgeAliasId,
        nodeId: unrelatedNode,
        surface: 'Literal%_!Alias',
        normalized: 'literal%_!alias',
        scope: null,
        status: 'confirmed',
      });
    });
  } finally {
    await persistence.close();
  }

  const base = fixture.author.origin;
  const url = (query: string) => {
    const params = new URLSearchParams({ limit: '50', q: query, type: '', status: '' });
    return new URL(`/api/v1/persistence/projects/${fixture.project.id}/nodes?${params}`, base).toString();
  };
  const sameNameResponse = await fixture.author.fetch(url('同じ名前'));
  expect(sameNameResponse.ok()).toBe(true);
  const sameName = (await sameNameResponse.json()) as { nodes: Array<{ id: string }> };
  expect(sameName.nodes.map(node => node.id)).toEqual(duplicateIds);

  await openWritingProject(authorizeAuthor, page, 'desktop', fixture.project, fixture.scene);
  await openResearchInspector(page);
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(50);
  await expect(page.getByRole('button', { name: persistenceLabels.loadMoreKnowledge })).toBeVisible();
  await page.getByRole('button', { name: persistenceLabels.loadMoreKnowledge }).click();
  await expect(page.getByRole('status').filter({ hasText: '100件取得済み' })).toBeVisible();
  await expect(page.locator('.pg-knowledge-list')).toContainText('Browse 0050');

  const search = page.getByLabel('名前または別名で検索');
  let releaseContinuation!: () => void;
  let continuationStarted!: () => void;
  const continuationGate = new Promise<void>(resolve => {
    releaseContinuation = resolve;
  });
  const started = new Promise<void>(resolve => {
    continuationStarted = resolve;
  });
  const nodeRoute = new RegExp(`/api/v1/persistence/projects/${fixture.project.id}/nodes\\?`);
  const holdContinuation = async (route: import('@playwright/test').Route) => {
    const requestedUrl = new URL(route.request().url());
    if (requestedUrl.searchParams.has('cursor') && requestedUrl.searchParams.get('q') === '') {
      const response = await route.fetch();
      continuationStarted();
      await continuationGate;
      await route.fulfill({ response });
    } else await route.continue();
  };
  await page.route(nodeRoute, holdContinuation);
  await page.getByRole('button', { name: persistenceLabels.loadMoreKnowledge }).click();
  await started;
  await search.fill('Browse 0100');
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(1);
  releaseContinuation();
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(1);
  await expect(page.getByRole('button', { name: persistenceLabels.loadMoreKnowledge })).toHaveCount(0);
  await page.unroute(nodeRoute, holdContinuation);

  await search.fill('literal%_!alias');
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(1);
  await expect(page.locator('.pg-knowledge-list')).toContainText(longJapaneseName);
  await expect(page.getByText('すべての絞り込み結果を取得済み（1件）。')).toBeVisible();

  await search.fill('not present in this project');
  const typeFilter = page.getByLabel('種類で絞り込み');
  const statusFilter = page.getByLabel('状態で絞り込み');
  await typeFilter.selectOption('place');
  await statusFilter.selectOption('confirmed');
  await expect(page.getByText('条件に合う知識はありません。', { exact: true })).toBeVisible();
  const clearFilters = page.getByRole('button', { name: '検索条件をクリア' });
  await clearFilters.press('Enter');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(typeFilter).toHaveValue('');
  await expect(statusFilter).toHaveValue('');
  await expect(clearFilters).toHaveCount(0);
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(50);

  const failBrowse = async (route: import('@playwright/test').Route) => {
    if (new URL(route.request().url()).searchParams.get('q') === 'unavailable') await route.fulfill({ status: 503, body: 'unavailable' });
    else await route.continue();
  };
  await page.route(nodeRoute, failBrowse);
  await search.fill('unavailable');
  await expect(page.getByRole('alert')).toContainText('知識一覧を読み込めませんでした');
  await expect(page.locator('.pg-knowledge p[role=status]')).toContainText('知識の取得に失敗しました');
  await page.unroute(nodeRoute, failBrowse);

  await search.fill('');
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(50);
  const selectedNode = page.locator('.pg-knowledge-list li').filter({ hasText: 'Browse 0000' }).getByRole('button').first();
  await selectedNode.click();
  await showSubjectTab(page, '関係');
  const detail = page.getByRole('region', { name: persistenceLabels.nodeDetail });
  const relationDisclosure = detail.locator('details').filter({ hasText: '関係を追加' });
  await relationDisclosure.locator('summary').click();
  const targetSelect = relationDisclosure.locator('select');
  const targetNodeId = present(ids[1]);
  await targetSelect.selectOption(targetNodeId);
  await search.fill('Browse 0000');
  await expect(targetSelect).toHaveValue(targetNodeId);
  await expect(targetSelect.locator(`option[value="${targetNodeId}"]`)).toContainText('選択中');
  await search.fill('');
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(50);
  const textAnchorTarget = page.getByLabel('本文の根拠の知識先', { exact: true });
  await textAnchorTarget.selectOption(present(ids[2]));
  await search.fill('Browse 0000');
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(1);
  await expect(textAnchorTarget).toHaveValue(present(ids[2]));
  await expect(textAnchorTarget.locator(`option[value="${ids[2]}"]`)).toContainText('選択中');

  const retryQuery = 'Browse 0001';
  const canonicalPage = await fixture.author.fetch(url(retryQuery));
  expect(canonicalPage.ok()).toBe(true);
  const { nodes: unpagedNodes } = (await canonicalPage.json()) as { nodes: unknown[] };
  expect(unpagedNodes).toHaveLength(1);

  const browseLimits: Array<string | null> = [];
  const unpagedResponse = async (route: import('@playwright/test').Route) => {
    const request = new URL(route.request().url());
    browseLimits.push(request.searchParams.get('limit'));
    await route.fulfill({ json: { nodes: unpagedNodes } });
  };
  await page.route(nodeRoute, unpagedResponse);
  await search.fill(retryQuery);
  const browseError = page.locator('.pg-knowledge').getByRole('alert').filter({ hasText: '知識一覧を読み込めませんでした' });
  await expect(browseError).toBeVisible();
  await expect(page.locator('.pg-knowledge p[role=status]')).toContainText('知識の取得に失敗しました');
  await expect(page.locator('.pg-knowledge-list')).not.toContainText(retryQuery);
  expect(browseLimits).toEqual(['50']);
  await page.unroute(nodeRoute, unpagedResponse);

  const retryResponse = page.waitForResponse(response => {
    const request = new URL(response.url());
    return nodeRoute.test(response.url()) && request.searchParams.get('q') === retryQuery && request.searchParams.get('limit') === '50';
  });
  await browseError.getByRole('button', { name: '再試行' }).click();
  expect((await retryResponse).ok()).toBe(true);
  await expect(browseError).toHaveCount(0);
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(1);
  await expect(page.locator('.pg-knowledge-list')).toContainText(retryQuery);
  await expect(page.getByText('すべての絞り込み結果を取得済み（1件）。', { exact: true })).toBeVisible();
  await search.fill('');
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(50);
  await expect(page.getByLabel('種類で絞り込み').locator("option[value='my_custom_type']")).toBeAttached();

  // A mutation from a later page must restart the active filtered browse from
  // page one without injecting the now nonmatching node into the result set.
  await statusFilter.selectOption('proposed');
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(50);
  for (const expectedCount of [100, 150]) {
    await page.getByRole('button', { name: persistenceLabels.loadMoreKnowledge }).click();
    await expect(page.locator('.pg-knowledge-list li')).toHaveCount(expectedCount);
  }
  const mutationTarget = page.locator('.pg-knowledge-list li').filter({ hasText: 'Browse 0200' });
  await expect(mutationTarget).toHaveCount(1);
  await mutationTarget.getByRole('button').first().click();
  const anchorTarget = page.getByLabel('本文の根拠の知識先', { exact: true });
  const selectedId = await anchorTarget.inputValue();
  expect(selectedId).toBeTruthy();
  await mutationTarget.getByRole('button', { name: '内容を確認して確定' }).click();
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(50);
  await expect(mutationTarget).toHaveCount(0);
  await expect(page.getByRole('button', { name: persistenceLabels.loadMoreKnowledge })).toBeVisible();
  await expect(anchorTarget).toHaveValue(selectedId);
  await expect(anchorTarget.locator(`option[value="${selectedId}"]`)).toContainText('選択中');

  await page.setViewportSize({ width: 390, height: 844 });
  await statusFilter.selectOption('');
  await expect(page.locator('.pg-knowledge')).toBeVisible();
  await search.fill('literal%_!alias');
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(1);
  await expect(page.locator('.pg-knowledge-list')).toContainText(longJapaneseName);
  await search.fill('');
  await expect(page.locator('.pg-knowledge-list li')).toHaveCount(50);
  await page.getByRole('button', { name: persistenceLabels.loadMoreKnowledge }).click();
  await expect(page.getByRole('status').filter({ hasText: '100件取得済み' })).toBeVisible();
});

preparedAuthorTest(
  'a committed delete response for B preserves edited C, its selection, route, and recovery status',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
    const a = await seedOAuthWritingFixture(authorizeAuthor, 'desktop', `Delete response A ${crypto.randomUUID()}`, 'A manuscript.');
    const c = await createAdditionalScene(a.author.fetch, a.project.id, 'Scene C', 'c', 'C manuscript.');
    await openWritingProject(authorizeAuthor, page, 'desktop', a.project, a.scene);
    await openManuscriptScene(page, c);
    await openManuscriptScene(page, a.second);

    const heldDelete = await holdNextDocumentDelete(page, a.project.id, a.second.id);
    try {
      await deleteSelectedOutlineDocument(page);
      expect(await heldDelete.committed).toBe(200);

      const committedDocuments = await readProjectDocuments(a.author.fetch, a.project.id);
      expect(committedDocuments.some(document => document.id === a.second.id)).toBe(false);

      await openManuscriptScene(page, c);
      await failPersistenceDraftWrites(page);
      const editor = manuscriptEditor(page);
      const added = '追加入力C';
      await editor.focus();
      await editor.press('Control+End');
      await editor.pressSequentially(added);
      await expect(page.locator('.pg-editor').getByRole('alert')).toContainText(/Browser storage is full|quota|容量|回復|journal/i);
      const expectedMarkdown = `C manuscript.${added}`;
      await expect(editor).toContainText(added);
      expect(await readManuscriptMarkdown(page)).toBe(expectedMarkdown);
      await editor.press('Shift+ArrowLeft');
      const selectionBefore = await editor.evaluate(() => window.getSelection()?.toString() ?? '');
      expect(selectionBefore).toBe('C');
      const routeBefore = new URL(page.url()).pathname;
      expect(routeBefore).toContain(`/projects/${a.project.id}/scenes/${c.id}`);
      await expect(page.locator(`.pg-outline-item[data-document-id="${c.id}"] > .pg-outline-row > .pg-outline-document`)).toHaveAttribute(
        'aria-current',
        'page',
      );

      heldDelete.release();

      await expect(page.getByRole('heading', { name: c.title, exact: true })).toBeVisible();
      await expect(page.locator(`.pg-outline-item[data-document-id="${a.second.id}"]`)).toHaveCount(0);
      await expect
        .soft(page.locator(`.pg-outline-item[data-document-id="${c.id}"] > .pg-outline-row > .pg-outline-document`))
        .toHaveAttribute('aria-current', 'page');
      expect.soft(new URL(page.url()).pathname).toBe(routeBefore);
      expect.soft(await readManuscriptMarkdown(page)).toBe(expectedMarkdown);
      expect.soft(await editor.evaluate(() => window.getSelection()?.toString() ?? '')).toBe(selectionBefore);
      const protection = await openProtectionDetails(page);
      await expect.soft(protection.locator('button[popovertarget]')).toHaveText('この入力はまだ保護されていません');
      await expect.soft(protection).toContainText('現在の編集の回復記録を確認できません');
      expect.soft((await storedDocumentMarkdown(a.author.fetch, a.project.id, c.id)).markdown).toBe('C manuscript.');
    } finally {
      heldDelete.release();
      await heldDelete.remove();
    }
  },
);

preparedAuthorTest(
  'a delayed import does not move the author out of the manuscript opened meanwhile',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Import delayed ${crypto.randomUUID()}`,
      'Source manuscript.',
    );
    const archiveResponse = await fixture.author.fetch(`/api/v1/persistence/projects/${fixture.project.id}/archive`);
    expect(archiveResponse.ok(), await archiveResponse.text()).toBe(true);
    const file = { name: 'portable-work.json', mimeType: 'application/json', buffer: await archiveResponse.body() };
    const heldImport = await holdNextWorkImport(page, CARRIED);
    try {
      await openLibrary(page);
      await openWorkImport(page);
      await workTransfer(page).locator('input[type="file"]').setInputFiles(file);
      await confirmWorkImport(page);
      expect(await heldImport.committed).toBe(201);
      await workTransfer(page).getByRole('button', { name: '閉じる（処理は継続）' }).click();

      await page.getByRole('link', { name: '執筆を再開' }).click();
      const editor = manuscriptEditor(page);
      await editor.focus();
      await editor.press('Control+End');
      await editor.pressSequentially('追加入力');
      heldImport.release();
      await expectServerSaved(page);
      await expect(editor).toHaveText('Source manuscript.追加入力');
      expect(new URL(page.url()).pathname).toContain(`/projects/${fixture.project.id}/scenes/${fixture.scene.id}`);

      await openLibrary(page);
      expect(heldImport.projectId).toBeTruthy();
      await expect(page.locator(`a[href="/desktop/projects/${heldImport.projectId}"]`)).toBeVisible();
      await heldImport.remove();
      const heldReimport = await holdNextWorkImport(page, CARRIED);
      try {
        await openWorkImport(page);
        await workTransfer(page).locator('input[type="file"]').setInputFiles(file);
        await confirmWorkImport(page);
        await heldReimport.committed;
        heldReimport.release();
        await expect(workTransfer(page).locator(`a[href="/desktop/projects/${heldReimport.projectId}"]`)).toBeVisible();
        expect(heldReimport.projectId).toBe(heldImport.projectId);
        for (const count of Object.values(CARRIED)) await expect(workTransfer(page).getByRole('status')).toContainText(String(count));
      } finally {
        heldReimport.release();
        await heldReimport.remove();
      }
    } finally {
      heldImport.release();
      await heldImport.remove();
    }
  },
);

preparedAuthorTest('a departure ZIP is imported as a new work with its current manuscript', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
  const markdown = '｜東京《とうきょう》\n\n　朝。';
  const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', `Import ZIP ${crypto.randomUUID()}`, markdown);
  const zipResponse = await fixture.author.fetch(`/api/v1/persistence/projects/${fixture.project.id}/open-export`);
  expect(zipResponse.ok()).toBe(true);
  await openLibrary(page);
  const transfer = await openWorkImport(page);
  const input = transfer.locator('input[type="file"]');
  let imports = 0;
  const isImport = (request: Request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/persistence/import';
  page.on('request', request => {
    if (isImport(request)) imports++;
  });
  const importResponse = () => page.waitForResponse(response => isImport(response.request()));
  await input.setInputFiles({ name: 'broken.zip', mimeType: 'application/zip', buffer: Buffer.from('not a ZIP') });
  expect(imports).toBe(0);
  await confirmWorkImport(page);
  await expect(transfer.getByRole('alert')).toBeVisible();
  expect(imports).toBe(0);
  const archive = { name: 'work.zip', mimeType: 'application/zip', buffer: await zipResponse.body() };
  const firstResponse = importResponse();
  await input.setInputFiles(archive);
  expect(imports).toBe(0);
  await confirmWorkImport(page);
  const first = await firstResponse;
  expect(first.status()).toBe(201);
  const imported = await first.json();
  expect(imported.replayed).toBe(false);
  await expect(transfer.locator(`a[href="/desktop/projects/${imported.project.id}"]`)).toBeVisible();
  expect(imported.project.id).not.toBe(fixture.project.id);
  expect(imports).toBe(1);
  const replayResponse = importResponse();
  await input.setInputFiles(archive);
  expect(imports).toBe(1);
  await confirmWorkImport(page);
  const replay = await replayResponse;
  expect(replay.status()).toBe(201);
  expect(await replay.json()).toMatchObject({ replayed: true, project: { id: imported.project.id } });
  await expect(transfer.locator(`a[href="/desktop/projects/${imported.project.id}"]`)).toBeVisible();
  expect(imports).toBe(2);
  await transfer.locator(`a[href="/desktop/projects/${imported.project.id}"]`).click();
  await expect.poll(() => new URL(page.url()).pathname).toContain(`/projects/${imported.project.id}/scenes/`);
  await expect.poll(() => readManuscriptMarkdown(page)).toBe(markdown);
  await expectServerSaved(page);
});

/** The open scene sits under a chapter with a one-letter key; dragging `second` onto that chapter renumbers there. */
async function openSceneUnderChapter(page: Page, authorizeAuthor: Parameters<typeof createOAuthWritingFixture>[0]) {
  const { project, scene, second, author } = await createOAuthWritingFixture(authorizeAuthor, page);
  const route = `/api/v1/persistence/projects/${project.id}/documents`;
  const headers = { Origin: new URL(page.url()).origin };
  const created = await author.fetch(route, {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
    data: { kind: 'chapter', title: '移動先の章', orderKey: 'c', markdown: '' },
  });
  expect(created.status()).toBe(201);
  const { document: chapter } = (await created.json()) as { document: { id: string } };
  const { document: open } = (await (await author.fetch(`${route}/${scene.id}`)).json()) as { document: { version: number } };
  const reparented = await author.fetch(`${route}/${scene.id}/metadata`, {
    method: 'PATCH',
    headers,
    data: { parentId: chapter.id, expectedVersion: open.version },
  });
  expect(reparented.ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: scene.title, exact: true })).toBeVisible();

  const row = (id: string) => page.locator(`.pg-outline-item[data-document-id="${id}"] > .pg-outline-row`);
  const orderKey = async () =>
    ((await (await author.fetch(`${route}/${scene.id}`)).json()) as { document: { orderKey: string } }).document.orderKey;
  const dragSecondIntoChapter = () => row(second.id).locator('.pg-outline-drag').dragTo(row(chapter.id).locator('.pg-outline-document'));
  return { project, chapter, scene, second, author, route, headers, orderKey, dragSecondIntoChapter };
}

async function openSelectedOutlineActions(page: Page) {
  await page
    .locator('.pg-outline-row')
    .filter({ has: page.locator('[role="treeitem"][aria-selected="true"]') })
    .getByRole('button', { name: /の構成操作$/u })
    .click();
}

async function deleteSelectedOutlineDocument(page: Page) {
  await openSelectedOutlineActions(page);
  await page.getByRole('dialog', { name: '文書の名前と位置' }).getByRole('button', { name: persistenceLabels.deleteDocument }).click();
  await page.getByRole('dialog', { name: persistenceLabels.deleteDocument }).getByRole('button', { name: '削除', exact: true }).click();
}

async function openRootDocumentCreation(page: Page) {
  await page.locator('[data-workspace-panel="outline"]').getByRole('button', { name: '＋ 作品の直下に追加' }).click();
}

async function renameOpenDocument(page: Page, title: string) {
  await openSelectedOutlineActions(page);
  const dialog = page.getByRole('dialog', { name: '文書の名前と位置' });
  await dialog.getByLabel('文書名').fill(title);
  await dialog.getByRole('button', { name: '変更を適用' }).click();
}

preparedAuthorTest('outline row creation and deletion act on that row, not the open scene', async ({ page, authorizeAuthor }) => {
  const { project, chapter, scene, second, author, route } = await openSceneUnderChapter(page, authorizeAuthor);
  const row = (id: string) => page.locator(`[data-document-id="${id}"] > .pg-outline-row`);
  const action = (id: string) => row(id).getByRole('button', { name: /の構成操作$/u });
  const actions = page.getByRole('dialog', { name: '文書の名前と位置' });
  const title = `追加シーン ${crypto.randomUUID()}`;
  await action(chapter.id).click();
  await actions.getByRole('button', { name: '配下に追加' }).click();
  const creation = page.getByRole('dialog', { name: '文書を追加' });
  await expect(creation.getByLabel('種類')).toHaveValue('scene');
  await creation.getByLabel('文書名').fill(title);
  await creation.getByRole('button', { name: persistenceLabels.create, exact: true }).click();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  const response = await author.fetch(route);
  expect(response.ok()).toBe(true);
  const { documents } = (await response.json()) as { documents: Array<{ id: string; title: string; parentId: string | null }> };
  const created = documents.find(document => document.title === title);
  expect(created?.parentId).toBe(chapter.id);
  expect(documents.filter(document => document.parentId === chapter.id).map(document => document.id)).toEqual([scene.id, created?.id]);

  await action(second.id).click();
  await actions.getByRole('button', { name: persistenceLabels.deleteDocument }).click();
  const confirmation = page.getByRole('dialog', { name: persistenceLabels.deleteDocument });
  await confirmation.getByRole('button', { name: 'キャンセル' }).click();
  await expect(action(second.id)).toBeFocused();
  await expect(row(second.id)).toBeVisible();
  await action(second.id).click();
  await actions.getByRole('button', { name: persistenceLabels.deleteDocument }).click();
  await confirmation.getByRole('button', { name: '削除', exact: true }).click();
  await expect(row(second.id)).toHaveCount(0);
  expect((await readProjectDocuments(author.fetch, project.id)).some(document => document.id === second.id)).toBe(false);
  await expect(row(present(created?.id)).getByRole('treeitem')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
});

preparedAuthorTest(
  'outline actions place a different scene before the open scene without changing selection',
  async ({ page, authorizeAuthor }) => {
    const { project, chapter, scene, second } = await openSceneUnderChapter(page, authorizeAuthor);
    const trigger = page.getByRole('button', { name: `${second.title}の構成操作`, exact: true });
    const dialog = page.getByRole('dialog', { name: '文書の名前と位置' });
    await trigger.click();
    await dialog.getByLabel('文書名').fill('取り消す名前');
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(dialog.getByLabel('文書名')).toHaveValue(second.title);
    await dialog.getByLabel('文書名').fill('章の先頭');
    await dialog.getByLabel('移動先').selectOption(chapter.id);
    await dialog.getByLabel('挿入位置').selectOption(scene.id);
    // The whole destination is stated before it is confirmed.
    await expect(dialog).toContainText(`の1番目（「${scene.title}」の前）に移動します。`);
    await expect(dialog).toContainText(`「${second.title}（シーン）`);
    await dialog.getByRole('button', { name: '変更を適用' }).click();
    const children = page.locator(
      `.pg-outline-item[data-document-id="${chapter.id}"] > .pg-document-children > .pg-outline-item[data-document-id]`,
    );
    await expect(children.first()).toHaveAttribute('data-document-id', second.id);
    await expect(children.first()).toContainText('章の先頭');
    await expect(children.nth(1)).toHaveAttribute('data-document-id', scene.id);
    await expect(page.getByRole('heading', { name: scene.title, exact: true })).toBeVisible();
    await expect(page.locator('[role="treeitem"][aria-selected="true"]')).toBeFocused();
    const row = (id: string) => page.locator(`.pg-outline-item[data-document-id="${id}"] > .pg-outline-row`);
    const returnToRoot = async () => {
      await row(second.id).getByRole('button', { name: '章の先頭の構成操作' }).click();
      await dialog.getByLabel('移動先').selectOption('');
      await expect(dialog).toContainText('を「作品の直下」の末尾に移動します。');
      await dialog.getByRole('button', { name: '変更を適用' }).click();
      await expect(children).toHaveCount(1);
    };
    // The same gap is reached with the pointer, without changing the manuscript selection.
    await returnToRoot();
    await row(second.id)
      .locator('.pg-outline-drag')
      .dragTo(row(scene.id).locator('.pg-outline-document'), {
        targetPosition: { x: 40, y: 3 },
      });
    await expect(children.first()).toHaveAttribute('data-document-id', second.id);
    await expect(children.nth(1)).toHaveAttribute('data-document-id', scene.id);

    await returnToRoot();
    const source = row(second.id).getByRole('treeitem');
    const status = page.getByRole('status').filter({ hasText: '移動先：' });
    const destination = '移動先の章 の 1 番目';
    const chooseGap = async () => {
      await source.focus();
      await page.keyboard.press('Shift+Space');
      await expect(status).toBeAttached();
      for (let attempt = 0; attempt < 8 && !(await status.textContent())?.includes(destination); attempt += 1) {
        await page.keyboard.press('ArrowUp');
      }
      await expect(status).toContainText(destination);
      await expect(page.locator('.pg-outline-insert-line')).toBeVisible();
    };
    await chooseGap();
    await page.keyboard.press('Escape');
    await expect(status).toHaveCount(0);
    await expect(source).toBeFocused();
    await expect(children).toHaveCount(1);
    await chooseGap();
    // The database commits the move but its response is late. Returning to the manuscript must win the focus race.
    let markCommitted!: () => void;
    let release!: () => void;
    const committed = new Promise<void>(resolve => {
      markCommitted = resolve;
    });
    const delivery = new Promise<void>(resolve => {
      release = resolve;
    });
    await page.route(`**/api/v1/persistence/projects/${project.id}/documents/${second.id}/metadata`, async route => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      markCommitted();
      await delivery;
      await route.fulfill({ response });
    });
    await page.keyboard.press('Enter');
    const editor = manuscriptEditor(page);
    let refreshed: Promise<unknown> | undefined;
    try {
      await committed;
      await editor.focus();
      await expect(editor).toBeFocused();
      refreshed = Promise.all(
        ['modules', 'contributions', 'snapshot'].map(path =>
          page
            .waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${project.id}/${path}`)
            .then(response => response.finished()),
        ),
      );
    } finally {
      release();
    }
    // The real post-mutation rereads complete before the library would restore its stale focus.
    await refreshed;
    await expect(children.first()).toHaveAttribute('data-document-id', second.id);
    await expect(children.nth(1)).toHaveAttribute('data-document-id', scene.id);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(editor).toBeFocused();
    await expect(page.getByRole('heading', { name: scene.title, exact: true })).toBeVisible();
  },
);

preparedAuthorTest('outline actions are discarded when history changes to a copy of the work', async ({ page, authorizeAuthor }) => {
  const { project, second, author, headers } = await openSceneUnderChapter(page, authorizeAuthor);
  const exported = await author.fetch(`/api/v1/persistence/projects/${project.id}/archive`);
  expect(exported.ok()).toBe(true);
  const imported = await author.fetch('/api/v1/persistence/import', {
    method: 'POST',
    headers,
    data: await exported.json(),
  });
  expect(imported.status()).toBe(201);
  const { project: copy } = (await imported.json()) as { project: { id: string } };
  expect(copy.id).not.toBe(project.id);
  const outline = page.locator('[data-workspace-panel="outline"]');
  const projects = outline.getByLabel('作品', { exact: true });
  const trigger = outline.getByRole('button', { name: `${second.title}の構成操作`, exact: true });
  const dialog = page.getByRole('dialog', { name: '文書の名前と位置' });
  await outline.getByRole('button', { name: persistenceLabels.loadProjects, exact: true }).click();
  await expect(projects.locator(`option[value="${copy.id}"]`)).toHaveCount(1);
  await projects.selectOption(copy.id);
  await expect(trigger).toBeVisible();
  await projects.selectOption(project.id);
  await expect(trigger).toBeVisible();
  await trigger.click();
  await dialog.getByLabel('文書名').fill('別作品に持ち込まない名前');
  await page.goBack();
  await expect(projects).toHaveValue(copy.id);
  await expect(trigger).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await page.goForward();
  await expect(projects).toHaveValue(project.id);
  await expect(trigger).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

preparedAuthorTest('renaming the open scene succeeds after dragging another document renumbers it', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
  const { project, chapter, scene, author, route, headers, orderKey, dragSecondIntoChapter } = await openSceneUnderChapter(
    page,
    authorizeAuthor,
  );
  // Another tab adds a sibling the shown list does not have: the place is not sent, and the list is read again.
  const added = await author.fetch(route, {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
    data: { parentId: chapter.id, kind: 'scene', title: '別タブの場面', orderKey: 'z', markdown: '' },
  });
  expect(added.status()).toBe(201);
  const sent: string[] = [];
  page.on('request', request => {
    if (request.method() === 'PATCH' && request.url().endsWith('/metadata')) sent.push(request.url());
  });
  await dragSecondIntoChapter();
  await expect(page.getByText('順序は変更していません')).toBeVisible();
  await expect(page.locator('.pg-outline-document', { hasText: '別タブの場面' })).toBeVisible();
  expect(sent).toEqual([]);
  // A place chosen on an older project version conflicts.
  const read = await author.fetch(`/api/v1/persistence/projects/${project.id}`);
  const { project: latest } = (await read.json()) as { project: { version: number } };
  const { document: open } = (await (await author.fetch(`${route}/${scene.id}`)).json()) as { document: { version: number } };
  const stale = await author.fetch(`${route}/${scene.id}/metadata`, {
    method: 'PATCH',
    headers,
    data: { position: 1, expectedVersion: open.version, projectVersion: latest.version - 1 },
  });
  expect(stale.status()).toBe(409);
  await dragSecondIntoChapter();
  // The open scene keeps its place but receives a fixed-width key, which advances its version.
  await expect.poll(orderKey).toBe('0000000001');
  await renameOpenDocument(page, '改題した場面');
  await expect(page.getByRole('heading', { name: '改題した場面', exact: true })).toBeVisible();
});

preparedAuthorTest('a one-step change from another tab stays a conflict after a drag', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
  const { scene, author, route, headers, dragSecondIntoChapter } = await openSceneUnderChapter(page, authorizeAuthor);
  const { document: current } = (await (await author.fetch(`${route}/${scene.id}`)).json()) as { document: { version: number } };
  // Another tab advances the open scene by one version onto the very key the drag would give it, so the drag leaves it.
  const external = await author.fetch(`${route}/${scene.id}/metadata`, {
    method: 'PATCH',
    headers,
    data: { orderKey: '0000000001', expectedVersion: current.version },
  });
  expect(external.ok()).toBe(true);
  const moved = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/metadata'));
  await dragSecondIntoChapter();
  expect((await moved).ok()).toBe(true);
  const renamed = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/metadata'));
  await renameOpenDocument(page, '改題した場面');
  expect((await renamed).status()).toBe(409);
});

preparedAuthorTest(
  'a failed outline read can be retried without losing the open text or adopting a stale list',
  async ({ page, authorizeAuthor }) => {
    const setup = await authorizeAuthor('desktop', undefined, { apiSetupOnly: true });
    const other = await seedWritingProject(setup.fetch, setup.origin, 'Outline retry B', 'B manuscript.');
    const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', 'Outline retry A', 'A manuscript.');
    await page.getByRole('button', { name: persistenceLabels.loadProjects, exact: true }).click();
    const projects = page.getByLabel('作品', { exact: true });
    await expect(projects.locator(`option[value="${other.project.id}"]`)).toHaveCount(1);

    const listPath = `/api/v1/persistence/projects/${fixture.project.id}/documents`;
    let mode: 'pass' | 'fail' | 'hold' = 'fail';
    let reads = 0;
    let release!: () => void;
    let delivery!: Promise<void>;
    const hold = (): void => {
      mode = 'hold';
      delivery = new Promise<void>(resolve => {
        release = resolve;
      });
    };
    await page.route(
      url => url.pathname === listPath,
      async route => {
        if (route.request().method() !== 'GET') return route.continue();
        reads += 1;
        if (mode === 'fail') return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
        if (mode === 'hold') await delivery;
        // A replaced read was already aborted by the page.
        await route.continue().catch(() => undefined);
      },
    );

    const outline = page.locator('[data-workspace-panel="outline"]');
    const alert = outline.getByRole('alert');
    const retry = alert.getByRole('button', { name: '目次を再取得', exact: true });
    const items = (documentId: string) => outline.locator(`.pg-outline-item[data-document-id="${documentId}"]`);

    // The first read of the work fails, twice in a row, and then succeeds.
    await projects.selectOption(other.project.id);
    await expect(items(other.scene.id)).toHaveCount(1);
    await projects.selectOption(fixture.project.id);
    await expect(retry).toBeVisible();
    const failedReads = reads;
    await retry.press('Enter');
    await expect(outline.getByRole('searchbox', { name: '構成を検索', exact: true })).toBeFocused();
    await expect.poll(() => reads).toBe(failedReads + 1);
    await expect(retry).toBeVisible();

    // Leaving the work while the retry of its first read is waiting does not let the response reach the other outline.
    hold();
    const firstHeldReads = reads;
    await retry.click();
    await expect.poll(() => reads).toBe(firstHeldReads + 1);
    await projects.selectOption(other.project.id);
    await expect(items(other.scene.id)).toHaveCount(1);
    release();
    await expect(items(fixture.scene.id)).toHaveCount(0);
    await expect(items(other.scene.id)).toHaveCount(1);
    await expect(alert).toHaveCount(0);

    mode = 'fail';
    await projects.selectOption(fixture.project.id);
    await expect(retry).toBeVisible();
    mode = 'pass';
    await retry.click();
    await expect(alert).toHaveCount(0);
    await expect(items(fixture.scene.id)).toHaveCount(1);

    // A later read of the shown outline fails while the manuscript holds unsaved text.
    await openManuscriptScene(page, fixture.scene);
    await page.route(`**${listPath}/*`, route => (route.request().method() === 'GET' ? route.continue() : route.abort()));
    const editor = manuscriptEditor(page);
    await editor.focus();
    await editor.press('Control+End');
    await editor.pressSequentially('未保存の追記');
    await expectDeviceDraft(page, 'A manuscript.未保存の追記');
    mode = 'fail';
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(retry).toBeVisible();
    const failedRefreshReads = reads;
    await retry.click();
    await expect.poll(() => reads).toBe(failedRefreshReads + 1);
    await expect(retry).toBeVisible();
    await expect(editor).toHaveText('A manuscript.未保存の追記');
    mode = 'pass';
    await retry.click();
    await expect(alert).toHaveCount(0);
    await expect(items(fixture.scene.id)).toHaveCount(1);
    await expect(editor).toHaveText('A manuscript.未保存の追記');

    // Leaving the work while a retry is waiting does not let its response replace the current outline.
    mode = 'fail';
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(retry).toBeVisible();
    hold();
    const heldReads = reads;
    await retry.click();
    await expect.poll(() => reads).toBe(heldReads + 1);
    await projects.selectOption(other.project.id);
    await expect(items(other.scene.id)).toHaveCount(1);
    release();
    await expect(items(fixture.scene.id)).toHaveCount(0);
    await expect(items(other.scene.id)).toHaveCount(1);
    await expect(alert).toHaveCount(0);
    expect((await readPersistenceDrafts(page)).some(draft => draft.markdown === 'A manuscript.未保存の追記')).toBe(true);
  },
);

preparedAuthorTest('deleting the still-selected document safely selects the first remaining scene', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
  const a = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    `Delete transition A ${crypto.randomUUID()}`,
    'A manuscript.',
  );
  await openManuscriptScene(page, a.second);
  const heldDelete = await holdNextDocumentDelete(page, a.project.id, a.second.id);
  try {
    await deleteSelectedOutlineDocument(page);
    expect(await heldDelete.committed).toBe(200);
    heldDelete.release();

    await expect(page.getByRole('heading', { name: a.scene.title, exact: true })).toBeVisible();
    await expect(
      page.locator(`.pg-outline-item[data-document-id="${a.scene.id}"] > .pg-outline-row > .pg-outline-document`),
    ).toHaveAttribute('aria-current', 'page');
    await expect(page.locator(`.pg-outline-item[data-document-id="${a.second.id}"]`)).toHaveCount(0);
    expect(new URL(page.url()).pathname).toContain(`/projects/${a.project.id}/scenes/${a.scene.id}`);
    expect(await readManuscriptMarkdown(page)).toBe('A manuscript.');
    expect((await readProjectDocuments(a.author.fetch, a.project.id)).some(document => document.id === a.second.id)).toBe(false);
  } finally {
    heldDelete.release();
    await heldDelete.remove();
  }
});

preparedAuthorTest(
  'input added to B while deletion is pending stays visible when IndexedDB protection fails',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Delete pending input ${crypto.randomUUID()}`,
      'A manuscript.',
    );
    await openManuscriptScene(page, fixture.second);
    const heldDelete = await holdNextDocumentDelete(page, fixture.project.id, fixture.second.id);
    try {
      await deleteSelectedOutlineDocument(page);
      expect(await heldDelete.committed).toBe(200);

      await failPersistenceDraftWrites(page);
      const editor = manuscriptEditor(page);
      await editor.focus();
      await editor.press('Control+End');
      await editor.pressSequentially('追加入力B');
      await expect(page.locator('.pg-editor').getByRole('alert')).toContainText(/Browser storage is full|quota|容量|回復|journal/i);
      const expectedMarkdown = '最初の本文。\n次の文章です。追加入力B';
      expect(await readManuscriptMarkdown(page)).toBe(expectedMarkdown);

      heldDelete.release();

      await expect(page.getByRole('heading', { name: fixture.second.title, exact: true })).toBeVisible();
      expect.soft(new URL(page.url()).pathname).toContain(`/projects/${fixture.project.id}/scenes/${fixture.second.id}`);
      expect.soft(await readManuscriptMarkdown(page)).toBe(expectedMarkdown);
      const protection = await openProtectionDetails(page);
      await expect.soft(protection.locator('button[popovertarget]')).toHaveText('この入力はまだ保護されていません');
      await expect.soft(protection).toContainText('現在の編集の回復記録を確認できません');
      expect
        .soft((await readProjectDocuments(fixture.author.fetch, fixture.project.id)).some(document => document.id === fixture.second.id))
        .toBe(false);
    } finally {
      heldDelete.release();
      await heldDelete.remove();
    }
  },
);

preparedAuthorTest(
  'input added to B while deletion is pending is protected before the safe transition',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Delete protected pending input ${crypto.randomUUID()}`,
      'A manuscript.',
    );
    await openManuscriptScene(page, fixture.second);
    const heldDelete = await holdNextDocumentDelete(page, fixture.project.id, fixture.second.id);
    try {
      await deleteSelectedOutlineDocument(page);
      expect(await heldDelete.committed).toBe(200);

      const editor = manuscriptEditor(page);
      await editor.focus();
      await editor.press('Control+End');
      await editor.pressSequentially('追加入力B');
      const expectedMarkdown = '最初の本文。\n次の文章です。追加入力B';
      await expect(editor).toContainText('追加入力B');
      await expectDeviceDraft(page, expectedMarkdown);
      expect(
        (await readPersistenceDrafts(page)).some(draft => draft.documentId === fixture.second.id && draft.markdown === expectedMarkdown),
      ).toBe(true);

      heldDelete.release();

      await expect(page.getByRole('heading', { name: fixture.scene.title, exact: true })).toBeVisible();
      await expect(page.locator(`.pg-outline-item[data-document-id="${fixture.second.id}"]`)).toHaveCount(0);
      await expect(
        page.locator(`.pg-outline-item[data-document-id="${fixture.scene.id}"] > .pg-outline-row > .pg-outline-document`),
      ).toHaveAttribute('aria-current', 'page');
      expect(new URL(page.url()).pathname).toContain(`/projects/${fixture.project.id}/scenes/${fixture.scene.id}`);
      expect(await readManuscriptMarkdown(page)).toBe('A manuscript.');
      expect(
        (await readPersistenceDrafts(page)).some(draft => draft.documentId === fixture.second.id && draft.markdown === expectedMarkdown),
      ).toBe(true);
      expect(
        (await readProjectDocuments(fixture.author.fetch, fixture.project.id)).some(document => document.id === fixture.second.id),
      ).toBe(false);
    } finally {
      heldDelete.release();
      await heldDelete.remove();
    }
  },
);

preparedAuthorTest(
  'a failed outline refresh after committed deletion keeps the selected editor and route',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Delete outline failure ${crypto.randomUUID()}`,
      'A manuscript.',
    );
    await openManuscriptScene(page, fixture.second);
    const heldDelete = await holdNextDocumentDelete(page, fixture.project.id, fixture.second.id);
    const outlinePath = `/api/v1/persistence/projects/${fixture.project.id}/documents`;
    const isOutlineRoute = (url: URL): boolean => url.pathname === outlinePath;
    const failOutlineRefresh = async (route: import('@playwright/test').Route): Promise<void> => {
      const url = new URL(route.request().url());
      if (route.request().method() === 'GET' && url.searchParams.get('limit') === '1000') {
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'temporary outline failure' }) });
      } else await route.continue();
    };
    try {
      await deleteSelectedOutlineDocument(page);
      expect(await heldDelete.committed).toBe(200);
      await page.route(isOutlineRoute, failOutlineRefresh);
      heldDelete.release();

      await expect(page.locator('.pg-alert').filter({ hasText: '目次を再取得できませんでした' })).toBeVisible();
      await expect.soft(page.getByRole('heading', { name: fixture.second.title, exact: true })).toBeVisible();
      expect.soft(new URL(page.url()).pathname).toContain(`/projects/${fixture.project.id}/scenes/${fixture.second.id}`);
      const editorCount = await manuscriptEditor(page).count();
      expect.soft(editorCount).toBe(1);
      if (editorCount === 1) expect.soft(await readManuscriptMarkdown(page)).toBe('最初の本文。\n次の文章です。');
      expect
        .soft((await readProjectDocuments(fixture.author.fetch, fixture.project.id)).some(document => document.id === fixture.second.id))
        .toBe(false);
    } finally {
      heldDelete.release();
      await heldDelete.remove();
      try {
        await page.unroute(isOutlineRoute, failOutlineRefresh);
      } catch {
        /* Browser teardown already removed the route. */
      }
    }
  },
);

preparedAuthorTest(
  'an unknown delete response after PostgreSQL commit does not clear the selected manuscript',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Delete response unknown ${crypto.randomUUID()}`,
      'A manuscript.',
    );
    await openManuscriptScene(page, fixture.second);
    const heldDelete = await holdNextDocumentDelete(page, fixture.project.id, fixture.second.id);
    try {
      await deleteSelectedOutlineDocument(page);
      expect(await heldDelete.committed).toBe(200);
      heldDelete.abort();

      await expect(page.getByRole('alert').filter({ hasText: 'Failed to fetch' })).toBeVisible();
      await expect(page.getByRole('heading', { name: fixture.second.title, exact: true })).toBeVisible();
      expect(new URL(page.url()).pathname).toContain(`/projects/${fixture.project.id}/scenes/${fixture.second.id}`);
      expect(await readManuscriptMarkdown(page)).toBe('最初の本文。\n次の文章です。');
      expect(
        (await readProjectDocuments(fixture.author.fetch, fixture.project.id)).some(document => document.id === fixture.second.id),
      ).toBe(false);
    } finally {
      heldDelete.release();
      await heldDelete.remove();
    }
  },
);

preparedAuthorTest('a Knowledge save error stays with the visible form across Desktop layouts', async ({ page, authorizeAuthor }) => {
  const { project } = await createOAuthWritingFixture(authorizeAuthor, page);
  const error = 'Knowledge candidate temporarily unavailable';
  await page.route(
    url => url.pathname.startsWith(`/api/v1/persistence/projects/${project.id}/nodes/`),
    async route => {
      if (route.request().method() === 'PUT') await route.fulfill({ status: 503, json: { error } });
      else await route.continue();
    },
  );
  const alert = page.getByRole('alert').filter({ hasText: error });
  const submit = async () => {
    const name = page.getByLabel('知識候補を追加');
    if (!(await name.isVisible())) await page.locator('.pg-knowledge-tools > summary').click();
    await expect(name).toBeVisible();
    await name.fill('入力を保持する候補');
    await page.getByRole('button', { name: persistenceLabels.saveCandidate, exact: true }).click();
    await expect(alert).toHaveCount(1);
    await expect(alert).toBeVisible();
    await expect(page.getByLabel('知識候補を追加')).toHaveValue('入力を保持する候補');
  };

  await openResearchInspector(page);
  const panelMenu = page.locator('details.st-workspace-panel-menu');
  const togglePanelMenu = panelMenu.locator('summary');
  await expect(panelMenu).toHaveJSProperty('open', false);
  await openWorkspacePanelMenu(page);
  await page.getByRole('button', { name: '原稿を隠す', exact: true }).click();
  await expect(page.locator('[data-workspace-panel="editor"]')).toHaveCount(0);
  if (await panelMenu.evaluate(menu => (menu as HTMLDetailsElement).open)) await togglePanelMenu.click();
  await expect(panelMenu).toHaveJSProperty('open', false);
  await submit();
  await openWorkspacePanelMenu(page);
  await page.getByRole('button', { name: '原稿を表示', exact: true }).click();
  await expect(page.locator('[data-workspace-panel="editor"]')).toBeVisible();
  await expect(panelMenu).toHaveJSProperty('open', false);
  await expect(alert).toHaveCount(0);
  await page.getByRole('tab', { name: '知識と根拠', exact: true }).click();
  await expect(alert).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await submit();
});

preparedAuthorTest(
  'Knowledge candidate retries reconcile uncertain creates without blocking deliberate same-name candidates',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
    const setup = await authorizeAuthor('desktop', undefined, { apiSetupOnly: true });
    const other = await seedWritingProject(setup.fetch, setup.origin, 'Knowledge retry B', 'B manuscript.');
    const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', `Knowledge create retry ${crypto.randomUUID()}`);
    const persistence = createPostgresPersistence(present(databaseUrl));
    const projectId = fixture.project.id as ProjectId;
    const readNodes = () => persistence.read(reader => reader.listKnowledgeNodes(projectId, 100));
    const existingIds = new Set((await readNodes()).map(node => node.id));
    const lostName = `応答だけ喪失 ${crypto.randomUUID()}`;
    const preCommitName = `確定前失敗 ${crypto.randomUUID()}`;
    const normalName = `正常作成 ${crypto.randomUUID()}`;
    const duplicateName = `同名別候補 ${crypto.randomUUID()}`;
    let loseResponseFor: string | null = null;
    let failBeforeCommitFor: string | null = null;
    let blockReconciliationFor: string | null = null;
    let lostId: string | null = null;
    let preCommitId: string | null = null;
    const lostReconciliationIds: string[] = [];
    const lostPutIds: string[] = [];
    const nodeRoute = new RegExp(`/api/v1/persistence/projects/${fixture.project.id}/nodes/[^/?]+$`);
    const interceptNodeSave = async (route: import('@playwright/test').Route) => {
      const request = route.request();
      const nodeId = present(new URL(request.url()).pathname.split('/').at(-1));
      if (request.method() === 'GET' && nodeId === lostId) lostReconciliationIds.push(nodeId);
      if (request.method() === 'GET' && blockReconciliationFor === nodeId) {
        blockReconciliationFor = null;
        await route.fulfill({ status: 503, json: { error: 'temporary reconciliation failure' } });
        return;
      }
      if (request.method() !== 'PUT') {
        await route.continue();
        return;
      }
      const body = request.postDataJSON() as { name: string };
      if (body.name === lostName) lostPutIds.push(nodeId);
      if (body.name === failBeforeCommitFor) {
        failBeforeCommitFor = null;
        preCommitId = nodeId;
        await route.fulfill({ status: 503, json: { error: 'temporary save failure' } });
        return;
      }
      if (body.name === loseResponseFor) {
        loseResponseFor = null;
        lostId = nodeId;
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        blockReconciliationFor = nodeId;
        await route.abort();
        return;
      }
      await route.continue();
    };

    try {
      await page.route(nodeRoute, interceptNodeSave);
      await openResearchInspector(page);
      const name = page.getByLabel('知識候補を追加');
      if (!(await name.isVisible())) await page.locator('.pg-knowledge-tools > summary').click();
      const submit = page.locator('.pg-knowledge-tools form button[type=submit]');
      const save = async (value: string) => {
        await name.fill(value);
        await submit.click();
      };

      await save(normalName);
      await expect(page.locator('.pg-notice')).toContainText('知識候補を保存しました');
      await expect(name).toHaveValue('');
      let nodes = await readNodes();
      expect(nodes).toHaveLength(existingIds.size + 1);
      expect(nodes.filter(node => node.name === normalName)).toMatchObject([{ type: 'person', status: 'proposed', attributes: {} }]);

      const type = page.locator('.pg-knowledge-tools form').getByLabel('種類');
      await type.selectOption('term');
      loseResponseFor = lostName;
      await save(lostName);
      await expect(page.getByRole('alert')).toContainText('結果を確認できません');
      await expect(name).toHaveValue(lostName);
      expect(lostId).toBeTruthy();
      nodes = await readNodes();
      expect(nodes).toHaveLength(existingIds.size + 2);
      expect(nodes.filter(node => node.name === lostName)).toMatchObject([
        { id: lostId, type: 'term', name: lostName, status: 'proposed', attributes: {} },
      ]);

      // Retrying another work must not overwrite this work's uncertain intent or expose its input there.
      // The analysis layout has Knowledge selected in the right tab group; reveal the outline first.
      await page.getByRole('button', { name: '構成へ', exact: true }).click();
      const outline = page.locator('[data-workspace-panel="outline"]');
      await expect(outline).toBeVisible();
      const projects = outline.getByLabel('作品', { exact: true });
      await outline.getByRole('button', { name: persistenceLabels.loadProjects, exact: true }).click();
      await projects.selectOption(other.project.id);
      await expect(manuscriptEditor(page)).toHaveText('B manuscript.');
      await openResearchInspector(page);
      if (!(await name.isVisible())) await page.locator('.pg-knowledge-tools > summary').click();
      await expect(name).toHaveValue('');
      await expect(type).toHaveValue('person');
      await save('別作品の候補');
      await expect(name).toHaveValue('');
      await page.getByRole('button', { name: '構成へ', exact: true }).click();
      await expect(outline).toBeVisible();
      await projects.selectOption(fixture.project.id);
      await expect(projects).toHaveValue(fixture.project.id);
      await openResearchInspector(page);
      if (!(await name.isVisible())) await page.locator('.pg-knowledge-tools > summary').click();
      await expect(name).toHaveValue(lostName);
      await expect(type).toHaveValue('term');
      await expect(submit).toHaveText('保存結果を再確認');
      await expect(submit).toBeEnabled();

      const lostReadsBeforeRetry = lostReconciliationIds.length;
      await submit.click();
      await expect(page.locator('.pg-notice')).toContainText('知識候補を保存しました');
      await expect(name).toHaveValue('');
      expect(lostReconciliationIds.length).toBeGreaterThan(lostReadsBeforeRetry);
      expect(lostReconciliationIds.every(id => id === lostId)).toBe(true);
      expect(lostPutIds).toEqual([lostId]);
      nodes = await readNodes();
      expect(nodes).toHaveLength(existingIds.size + 2);
      expect(nodes.filter(node => node.name === lostName)).toMatchObject([
        { id: lostId, type: 'term', name: lostName, status: 'proposed', attributes: {} },
      ]);

      await type.selectOption('person');
      failBeforeCommitFor = preCommitName;
      await save(preCommitName);
      await expect(page.getByRole('alert')).toContainText('temporary save failure');
      await expect(name).toHaveValue(preCommitName);
      expect(preCommitId).toBeTruthy();
      nodes = await readNodes();
      expect(nodes).toHaveLength(existingIds.size + 2);
      expect(nodes.some(node => node.id === preCommitId)).toBe(false);

      await submit.click();
      await expect(page.locator('.pg-notice')).toContainText('知識候補を保存しました');
      await expect(name).toHaveValue('');
      nodes = await readNodes();
      expect(nodes).toHaveLength(existingIds.size + 3);
      expect(nodes.filter(node => node.name === preCommitName)).toMatchObject([
        { id: preCommitId, type: 'person', name: preCommitName, status: 'proposed', attributes: {} },
      ]);

      await save(duplicateName);
      await expect(page.locator('.pg-notice')).toContainText('知識候補を保存しました');
      await expect(name).toHaveValue('');
      await save(duplicateName);
      await expect(page.locator('.pg-notice')).toContainText('知識候補を保存しました');
      await expect(name).toHaveValue('');
      nodes = await readNodes();
      const sameNameNodes = nodes.filter(node => node.name === duplicateName);
      expect(sameNameNodes).toHaveLength(2);
      expect(new Set(sameNameNodes.map(node => node.id)).size).toBe(2);
      expect(nodes).toHaveLength(existingIds.size + 5);
    } finally {
      if (!page.isClosed()) await page.unroute(nodeRoute, interceptNodeSave);
      await persistence.close();
    }
  },
);

preparedAuthorTest(
  'PostgreSQL project pages expose records beyond 200 and deep links retain the requested identity',
  async ({ page, authorizeAuthor }) => {
    if (!databaseUrl) throw new Error('The browser acceptance server must use a disposable PostgreSQL database');
    const author = await authorizeAuthor('desktop');
    const origin = new URL(page.url()).origin;
    const title = `Project pagination ${crypto.randomUUID()}`;
    // Create the linked project via the authenticated route before seeding the newer pages.
    const created = await author.fetch(new URL('/api/v1/persistence/projects', origin).toString(), {
      method: 'POST',
      headers: { Origin: origin },
      data: { title: `${title} 0` },
    });
    expect(created.status()).toBe(201);
    const { project: target } = (await created.json()) as { project: { id: string; title: string } };

    // Only the read path is under test for the other projects. Use the same production
    // persistence command as POST to populate two complete pages in the isolated fixture.
    const persistence = createPostgresPersistence(databaseUrl);
    try {
      await persistence.transaction(async transaction => {
        for (let index = 1; index < 405; index++) {
          await transaction.createProject({ title: `${title} ${index}` });
        }
      });
    } finally {
      await persistence.close();
    }

    let pageRequests = 0;
    await page.route(
      url => url.pathname === '/api/v1/persistence/projects',
      async route => {
        if (route.request().method() === 'GET') pageRequests++;
        await route.continue();
      },
    );
    await authorizeAuthor('desktop', page, { path: `/desktop/projects/${target.id}` });
    await expect(workspaceHeading(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: target.title, exact: true })).toBeVisible();
    await expect(page.getByLabel('作品', { exact: true })).toHaveValue(target.id);
    expect(pageRequests, 'a direct project link must request its target without enumerating the project library').toBe(0);

    const library = page.getByLabel('作品と文書');
    const firstPageResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === '/api/v1/persistence/projects' && !url.searchParams.has('cursor');
    });
    await library.getByRole('button', { name: persistenceLabels.loadProjects }).click();
    const firstPage = (await (await firstPageResponse).json()) as { projects: Array<{ id: string }>; nextCursor: string | null };
    expect(firstPage.projects).toHaveLength(200);
    expect(firstPage.nextCursor).toBeTruthy();
    await expect(library.getByRole('button', { name: persistenceLabels.loadMoreProjects })).toBeVisible();
    const secondPageResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === '/api/v1/persistence/projects' && url.searchParams.has('cursor');
    });
    await library.getByRole('button', { name: persistenceLabels.loadMoreProjects }).click();
    const secondPage = (await (await secondPageResponse).json()) as { projects: Array<{ id: string }>; nextCursor: string | null };
    expect(secondPage.projects).toHaveLength(200);
    expect(secondPage.projects.some(item => !firstPage.projects.some(first => first.id === item.id))).toBe(true);
    await expect(page.getByLabel('作品', { exact: true }).locator(`option[value="${target.id}"]`)).toBeAttached();
    await expect(page.getByText(/読み込み済みの作品: 40[0-1]/u)).toBeVisible();
    expect(pageRequests).toBe(2);

    const missingId = crypto.randomUUID();
    await authorizeAuthor('desktop', page, { path: `/desktop/projects/${missingId}` });
    const editorAlert = page.locator('.pg-editor-column').getByRole('alert');
    await expect(editorAlert).toContainText(missingId);
    await expect(editorAlert).toHaveCount(1);
    await expect(page.getByRole('alert')).toHaveCount(1);
    await expect(page.getByLabel('作品', { exact: true })).toHaveValue(missingId);
    expect(pageRequests, 'an unavailable direct link must not silently fall back to library enumeration').toBe(2);
  },
);

preparedAuthorTest(
  'outline supports guarded keyboard navigation, search, zoom and narrow Desktop sizing',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl).toBeTruthy();
    const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', `Outline ${crypto.randomUUID()}`);
    const headers = { Origin: new URL(page.url()).origin };
    const create = async (parentId: string | undefined, kind: string, title: string, orderKey: string) => {
      const response = await fixture.author.fetch(`/api/v1/persistence/projects/${fixture.project.id}/documents`, {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
        data: { ...(parentId ? { parentId } : {}), kind, title, orderKey, markdown: '' },
      });
      expect(response.status()).toBe(201);
      return ((await response.json()) as { document: { id: string; title: string } }).document;
    };
    const volume = await create(undefined, 'volume', 'Volume One', '0');
    const chapter = await create(volume.id, 'chapter', 'Chapter One', '0');
    const nestedScene = await create(chapter.id, 'scene', `Outline scene ${crypto.randomUUID()}`, '0');
    await authorizeAuthor('desktop', page, { path: `/desktop/projects/${fixture.project.id}/scenes/${nestedScene.id}` });
    const outline = page.locator('[data-workspace-panel="outline"]');
    const rows = outline.locator('.pg-outline-document');
    await rows.first().focus();
    await rows.first().press('ArrowDown');
    await expect(rows.nth(1)).toBeFocused();
    await rows.nth(1).press('Home');
    await expect(rows.first()).toBeFocused();
    const leaf = outline.getByRole('treeitem', { name: `${nestedScene.title} シーン` });
    await leaf.focus();
    await leaf.press('ArrowRight');
    await expect(leaf).toBeFocused();
    await outline.getByLabel('構成を検索').fill(nestedScene.title);
    await expect(outline.locator('.pg-outline-document')).toHaveCount(3);
    await expect(leaf).toBeVisible();
    const chapterRow = outline.locator('.pg-outline-document').filter({ hasText: 'Chapter One' });
    await chapterRow.focus();
    await chapterRow.press('Tab');
    await expect(outline.getByRole('button', { name: 'Chapter Oneを拡大' })).toBeFocused();
    await outline.getByRole('button', { name: 'Chapter Oneを拡大' }).press('Enter');
    await expect(outline.getByRole('navigation', { name: '構成の階層' })).toContainText('Chapter One');
    const search = outline.getByLabel('構成を検索');
    await search.fill('no matching outline item');
    await expect(outline.locator('.pg-outline-document')).toHaveCount(0);
    await expect(outline.getByText('一致する文書名はありません。')).toBeVisible();
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused();
    await expect(leaf).toBeVisible();
    await expect(outline.getByRole('navigation', { name: '構成の階層' })).toContainText(chapter.title);
    await search.fill(volume.title);
    await expect(outline.getByRole('status').filter({ hasText: 'この範囲にはありません。' })).toBeVisible();
    await outline.getByRole('button', { name: '全体', exact: true }).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue(volume.title);
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(volume.title);
    await expect(outline.getByText(/この範囲にはありません。/u)).toHaveCount(0);
    await page.setViewportSize({ width: 320, height: 900 });
    await authorizeAuthor('desktop', page, { path: `/desktop/projects/${fixture.project.id}/scenes/${nestedScene.id}` });
    await expect(page.getByRole('heading', { name: nestedScene.title, exact: true })).toBeVisible();
    await expect(page.locator('.pg-outline-document').first()).toBeVisible();
    await page.evaluate(() => {
      document.body.style.zoom = '200%';
    });
    await expect(page.locator('.pg-outline-document').first()).toBeVisible();
  },
);

preparedAuthorTest(
  'Headless Tree reparent drag moves an unselected document through the canonical API',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl).toBeTruthy();
    const { project, scene, second, author } = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Headless DnD ${crypto.randomUUID()}`,
    );
    const outline = page.locator('[data-workspace-panel="outline"]');
    const source = outline.locator(`.pg-outline-item[data-document-id="${second.id}"] > .pg-outline-row > .pg-outline-drag`);
    const target = outline.locator(`.pg-outline-item[data-document-id="${scene.id}"] > .pg-outline-row > .pg-outline-document`);
    await expect(source).toBeVisible();
    await source.dragTo(target);
    await expect
      .poll(async () => {
        const response = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents/${second.id}`);
        return response.ok() ? ((await response.json()) as { document: { parentId: string | null } }).document.parentId : null;
      })
      .toBe(scene.id);
    await expect(
      outline.locator(`.pg-outline-item[data-document-id="${scene.id}"] .pg-outline-item[data-document-id="${second.id}"]`),
    ).toBeVisible();
    await expect(target).toHaveAttribute('aria-current', 'page');
  },
);

preparedAuthorTest(
  'Headless Tree renames an unselected document without replacing the active manuscript',
  async ({ page, authorizeAuthor }) => {
    expect(databaseUrl).toBeTruthy();
    const { project, scene, second, author } = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Headless rename ${crypto.randomUUID()}`,
    );
    const outline = page.locator('[data-workspace-panel="outline"]');
    await expect(outline.getByRole('tree', { name: '作品の構成' })).toBeVisible();
    const row = outline.locator(`.pg-outline-item[data-document-id="${second.id}"] > .pg-outline-row`);
    const item = row.getByRole('treeitem', { name: new RegExp(second.title, 'u') });
    await item.focus();
    await item.press('F2');
    const editor = row.getByRole('textbox', { name: `${second.title}の名前を変更` });
    await expect(editor).toBeVisible();
    const title = 'アウトライン名称変更';
    await editor.fill(title);
    await editor.press('Enter');
    await expect
      .poll(async () => {
        const response = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents/${second.id}`);
        return response.ok() ? ((await response.json()) as { document: { title: string } }).document.title : '';
      })
      .toBe(title);
    await expect(row.getByRole('treeitem', { name: new RegExp(title, 'u') })).toBeVisible();
    await expect(page.getByRole('heading', { name: scene.title, exact: true })).toBeVisible();
    await expect(outline.locator(`.pg-outline-item[data-document-id="${scene.id}"] .pg-outline-document`)).toHaveAttribute(
      'aria-current',
      'page',
    );
  },
);

async function moveEditorIntoDesktopStack(page: Page): Promise<void> {
  await useLayoutControl(page, '調査');
  await openLayoutEditing(page);
  // The research preset shows the inspector; the outline is its inactive tab and has no panel element.
  await placeEditor(page, 0.5, 'inspector');
  await expect(
    page.getByRole('tablist', { name: workspaceLabels.panelTabs }).getByRole('tab', { name: '原稿', exact: true }),
  ).toBeVisible();
}

async function holdNextDocumentSave(page: Page, projectId: string, documentId: string) {
  let release!: () => void;
  let reached!: () => void;
  let captureBody!: (body: unknown) => void;
  let closing = false;
  let requestBodySettled = false;
  const released = new Promise<void>(resolve => {
    release = resolve;
  });
  const requestReached = new Promise<void>(resolve => {
    reached = resolve;
  });
  const requestBody = new Promise<unknown>(resolve => {
    captureBody = resolve;
  });
  const url = new URL(`/api/v1/persistence/projects/${projectId}/documents/${documentId}`, page.url()).toString();
  const handler = async (route: import('@playwright/test').Route): Promise<void> => {
    if (route.request().method() !== 'PATCH') {
      await route.continue();
      return;
    }
    const body = route.request().postDataJSON();
    if (requestBodySettled) {
      await route.continue();
      return;
    }
    requestBodySettled = true;
    reached();
    captureBody(body);
    await released;
    if (!closing) await route.continue();
  };
  await page.route(url, handler);
  return {
    requestReached,
    requestBody,
    release,
    async remove() {
      closing = true;
      if (!page.isClosed()) {
        try {
          await page.unroute(url, handler);
        } catch {
          /* Browser teardown already removed the route. */
        }
      }
    },
  };
}

async function createAdditionalScene(
  fetch: AuthorApiFetch,
  projectId: string,
  title: string,
  orderKey: string,
  markdown: string,
): Promise<{ id: string; title: string }> {
  const response = await fetch(`/api/v1/persistence/projects/${projectId}/documents`, {
    method: 'POST',
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    data: { kind: 'scene', title, orderKey, markdown },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { document: { id: string; title: string } }).document;
}

async function readProjectDocuments(fetch: AuthorApiFetch, projectId: string): Promise<Array<{ id: string; title: string }>> {
  const response = await fetch(`/api/v1/persistence/projects/${projectId}/documents`);
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { documents: Array<{ id: string; title: string }> }).documents;
}

async function failPersistenceDraftWrites(page: Page): Promise<void> {
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (this.name === 'persistenceDrafts') throw new DOMException('Acceptance quota failure', 'QuotaExceededError');
      return key === undefined ? put.call(this, value) : put.call(this, value, key);
    };
  });
}

async function setPersistenceDraftWritesFailing(page: Page, fail: boolean): Promise<void> {
  await page.evaluate(shouldFail => {
    const state = window as Window & { __acceptanceDraftPut?: typeof IDBObjectStore.prototype.put; __acceptanceDraftFail?: boolean };
    if (!state.__acceptanceDraftPut) {
      const put = IDBObjectStore.prototype.put;
      state.__acceptanceDraftPut = put;
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
        const current = window as Window & { __acceptanceDraftFail?: boolean };
        if (this.name === 'persistenceDrafts' && current.__acceptanceDraftFail)
          throw new DOMException('Acceptance quota failure', 'QuotaExceededError');
        return key === undefined ? put.call(this, value) : put.call(this, value, key);
      };
    }
    state.__acceptanceDraftFail = shouldFail;
  }, fail);
}

const CARRIED = { unresolvedAnchors: 3, omittedRecords: 2 };
/** Holds the committed import response; `carried` replaces the counts of what the import could not carry over. */
async function holdNextWorkImport(
  page: Page,
  carried?: { unresolvedAnchors: number; omittedRecords: number },
): Promise<{
  committed: Promise<number>;
  projectId: string;
  release(): void;
  remove(): Promise<void>;
}> {
  let openGate!: () => void;
  let resolveCommitted!: (status: number) => void;
  let rejectCommitted!: (error: unknown) => void;
  let projectId = '';
  let released = false;
  const gate = new Promise<void>(resolve => {
    openGate = resolve;
  });
  const committed = new Promise<number>((resolve, reject) => {
    resolveCommitted = resolve;
    rejectCommitted = reject;
  });
  const url = new URL('/api/v1/persistence/import', page.url()).toString();
  const handler = async (route: import('@playwright/test').Route): Promise<void> => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    try {
      const response = await route.fetch();
      const body = (await response.json()) as { project?: { id?: string } };
      projectId = body.project?.id ?? '';
      resolveCommitted(response.status());
      await gate;
      await route.fulfill(carried ? { response, json: { ...body, ...carried } } : { response });
    } catch (error) {
      rejectCommitted(error);
      throw error;
    }
  };
  await page.route(url, handler);
  return {
    committed,
    get projectId() {
      return projectId;
    },
    release() {
      if (released) return;
      released = true;
      openGate();
    },
    async remove() {
      try {
        await page.unroute(url, handler);
      } catch {
        /* Browser teardown already removed the route. */
      }
    },
  };
}

async function holdNextDocumentDelete(
  page: Page,
  projectId: string,
  documentId: string,
): Promise<{
  committed: Promise<number>;
  release(): void;
  abort(): void;
  remove(): Promise<void>;
}> {
  let openGate!: () => void;
  let resolveCommitted!: (status: number) => void;
  let rejectCommitted!: (error: unknown) => void;
  let released = false;
  let abortResponse = false;
  const gate = new Promise<void>(resolve => {
    openGate = resolve;
  });
  const committed = new Promise<number>((resolve, reject) => {
    resolveCommitted = resolve;
    rejectCommitted = reject;
  });
  const url = new URL(`/api/v1/persistence/projects/${projectId}/documents/${documentId}`, page.url()).toString();
  const handler = async (route: import('@playwright/test').Route): Promise<void> => {
    if (route.request().method() !== 'DELETE') {
      await route.continue();
      return;
    }
    try {
      const response = await route.fetch();
      resolveCommitted(response.status());
      await gate;
      if (abortResponse) await route.abort('failed');
      else await route.fulfill({ response });
    } catch (error) {
      rejectCommitted(error);
      throw error;
    }
  };
  await page.route(url, handler);
  const release = (): void => {
    if (released) return;
    released = true;
    openGate();
  };
  return {
    committed,
    release,
    abort() {
      abortResponse = true;
      release();
    },
    async remove() {
      try {
        await page.unroute(url, handler);
      } catch {
        /* Browser teardown already removed the route. */
      }
    },
  };
}

function waitForDocumentSaveResponse(page: Page, projectId: string, documentId: string, markdown: string) {
  const expectedHash = createHash('sha256').update(markdown).digest('hex');
  const expectedPath = `/api/v1/persistence/projects/${projectId}/documents/${documentId}`;
  return page.waitForResponse(
    response => {
      const request = response.request();
      if (request.method() !== 'PATCH' || new URL(request.url()).pathname !== expectedPath) return false;
      return (request.postDataJSON() as { resultingSha256?: string } | null)?.resultingSha256 === expectedHash;
    },
    { timeout: 15_000 },
  );
}

async function storedDocumentMarkdown(
  fetch: AuthorApiFetch,
  projectId: string,
  documentId: string,
): Promise<{ markdown: string; revisionId: string }> {
  const response = await fetch(`/api/v1/persistence/projects/${projectId}/documents/${documentId}`);
  expect(response.ok(), await response.text()).toBe(true);
  const result = (await response.json()) as { revision: { id: string; markdown: string } };
  return { markdown: result.revision.markdown, revisionId: result.revision.id };
}

async function installMoveBeforeProbe(page: Page, forceAppendFallback: boolean): Promise<boolean> {
  const supported = await page.evaluate(
    () => typeof (HTMLElement.prototype as HTMLElement & { moveBefore?: unknown }).moveBefore === 'function',
  );
  await page.addInitScript(forceFallback => {
    const prototype = HTMLElement.prototype as HTMLElement & { moveBefore?: (this: HTMLElement, node: Node, child: Node | null) => void };
    const nativeMoveBefore = prototype.moveBefore;
    const probeWindow = window as Window & { __codexiaMoveBeforeCount?: number };
    probeWindow.__codexiaMoveBeforeCount = 0;
    if (forceFallback || typeof nativeMoveBefore !== 'function') {
      Object.defineProperty(prototype, 'moveBefore', { configurable: true, value: undefined });
      return;
    }
    Object.defineProperty(prototype, 'moveBefore', {
      configurable: true,
      value(this: HTMLElement, node: Node, child: Node | null) {
        probeWindow.__codexiaMoveBeforeCount = (probeWindow.__codexiaMoveBeforeCount ?? 0) + 1;
        return nativeMoveBefore.call(this, node, child);
      },
    });
  }, forceAppendFallback);
  return supported && !forceAppendFallback;
}

for (const forceAppendFallback of [false, true]) {
  preparedAuthorTest(
    `CodeMirror undo, redo, selection, and scroll survive a guarded desktop panel switch during save (${forceAppendFallback ? 'append fallback' : 'moveBefore when supported'})`,
    async ({ page, authorizeAuthor }) => {
      expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
      const usesMoveBefore = await installMoveBeforeProbe(page, forceAppendFallback);
      await page.setViewportSize({ width: 1280, height: 900 });
      const original = Array.from({ length: 72 }, (_, index) => `第${index + 1}行。作者が同じ文章を読み戻せます。`).join('\n');
      const { project, scene, author } = await createOAuthWritingFixture(
        authorizeAuthor,
        page,
        'desktop',
        `Editor lifetime ${crypto.randomUUID()}`,
        original,
      );
      await moveEditorIntoDesktopStack(page);

      const editor = manuscriptEditor(page);
      const inserted = 'X';
      const heldSave = await holdNextDocumentSave(page, project.id, scene.id);
      const changePanel = async (showEditor: boolean): Promise<void> => {
        const tabs = page.getByRole('tablist', { name: workspaceLabels.panelTabs });
        const tab = tabs.getByRole('tab', { name: showEditor ? '原稿' : '知識と根拠', exact: true });
        await tab.click();
        if (!showEditor) await expect(editor).toHaveCount(0);
        else await expect(editor).toBeVisible();
      };
      await changePanel(true);
      const retainedContent = await page.locator('.cm-content').elementHandle();
      expect(retainedContent).not.toBeNull();

      try {
        const initialRevision = await storedDocumentMarkdown(author.fetch, project.id, scene.id);
        expect(initialRevision.markdown).toBe(original);
        await editor.click();
        const caret = await editor.evaluate(element => {
          const selection = element.ownerDocument.getSelection();
          const focus = selection?.focusNode;
          const line = (focus instanceof Element ? focus : focus?.parentElement)?.closest('.cm-line');
          if (!selection?.isCollapsed || !focus || !line?.textContent || !element.contains(line)) {
            throw new Error('Click must place a single caret within a rendered manuscript line');
          }
          const prefix = document.createRange();
          prefix.selectNodeContents(line);
          prefix.setEnd(focus, selection.focusOffset);
          return { text: line.textContent, prefixLength: prefix.toString().length };
        });
        // Infer the expected position from the browser caret and the input fixture,
        // independently of the save command built by the editor.
        const lineStart = original.indexOf(caret.text);
        expect(lineStart).toBeGreaterThanOrEqual(0);
        const offset = lineStart + caret.prefixLength;
        const beforeCaret = original.slice(0, offset);
        const afterCaret = original.slice(offset);
        const editedMarkdown = beforeCaret + inserted + afterCaret;
        await editor.pressSequentially(inserted);
        await expectDeviceDraft(page, editedMarkdown);
        await heldSave.requestReached;
        const saveBody = (await heldSave.requestBody) as {
          changes: Array<{ fromUtf16: number; toUtf16: number; insert: string }>;
          resultingSha256: string;
        };
        expect(saveBody.changes).toEqual([{ fromUtf16: offset, toUtf16: offset, insert: inserted }]);
        expect(createHash('sha256').update(editedMarkdown).digest('hex')).toBe(saveBody.resultingSha256);

        const scroller = page.locator('.cm-scroller');
        const scrollTop = await scroller.evaluate(element => {
          element.scrollTop = Math.min(300, element.scrollHeight - element.clientHeight);
          return element.scrollTop;
        });
        const switchingAway = changePanel(false);
        heldSave.release();
        await switchingAway;
        expect(
          await present(retainedContent).evaluate(element => {
            const container = element.closest<HTMLElement>('.pg-preserved-editor-container');
            return {
              connected: element.isConnected,
              parked: container?.parentElement?.classList.contains('pg-preserved-editor-parking'),
              parkingHidden: container?.parentElement instanceof HTMLElement ? container.parentElement.hidden : false,
              hidden: container?.hidden,
              inert: container?.inert,
              ariaHidden: container?.getAttribute('aria-hidden'),
            };
          }),
        ).toEqual({ connected: true, parked: true, parkingHidden: true, hidden: true, inert: true, ariaHidden: 'true' });
        await expect.poll(async () => (await storedDocumentMarkdown(author.fetch, project.id, scene.id)).markdown).toBe(editedMarkdown);
        const firstSaved = await storedDocumentMarkdown(author.fetch, project.id, scene.id);
        expect(firstSaved.revisionId).not.toBe(initialRevision.revisionId);

        await changePanel(true);
        await expect.poll(() => present(retainedContent).evaluate(element => element.isConnected)).toBe(true);
        expect(await page.locator('.cm-content').evaluate((element, previous) => element === previous, retainedContent)).toBe(true);
        expect(
          await present(retainedContent).evaluate(element => {
            const container = element.closest<HTMLElement>('.pg-preserved-editor-container');
            return { hidden: container?.hidden, inert: container?.inert, ariaHidden: container?.getAttribute('aria-hidden') };
          }),
        ).toEqual({ hidden: false, inert: false, ariaHidden: null });
        const moveBeforeCalls = await page.evaluate(
          () => (window as Window & { __codexiaMoveBeforeCount?: number }).__codexiaMoveBeforeCount ?? 0,
        );
        if (usesMoveBefore) expect(moveBeforeCalls).toBeGreaterThan(0);
        else expect(moveBeforeCalls).toBe(0);
        await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBe(scrollTop);
        const undoResponse = waitForDocumentSaveResponse(page, project.id, scene.id, original);
        await editor.press('Control+z');
        await expect(editor).toBeFocused();
        const focusContext = await editor.evaluate(element => ({
          active: document.activeElement === element,
          inert: Boolean(element.closest('[inert]')),
          ariaHidden: Boolean(element.closest('[aria-hidden="true"]')),
          modalCount: document.querySelectorAll('[role="dialog"][aria-modal="true"]').length,
        }));
        expect(focusContext).toEqual({ active: true, inert: false, ariaHidden: false, modalCount: 0 });
        expect((await undoResponse).ok()).toBe(true);
        await expect.poll(async () => (await storedDocumentMarkdown(author.fetch, project.id, scene.id)).markdown).toBe(original);
        const undone = await storedDocumentMarkdown(author.fetch, project.id, scene.id);
        expect(undone.revisionId).not.toBe(firstSaved.revisionId);

        await changePanel(false);
        await changePanel(true);
        const redoResponse = waitForDocumentSaveResponse(page, project.id, scene.id, editedMarkdown);
        await editor.press('Control+Shift+z');
        expect((await redoResponse).ok()).toBe(true);
        await expect.poll(async () => (await storedDocumentMarkdown(author.fetch, project.id, scene.id)).markdown).toBe(editedMarkdown);
        const redone = await storedDocumentMarkdown(author.fetch, project.id, scene.id);
        expect(redone.revisionId).not.toBe(undone.revisionId);
        const nextEdit = `${beforeCaret}${inserted}……${afterCaret}`;
        const paletteMenu = page.locator('.pg-editor-palette-menu');
        if (!(await paletteMenu.evaluate(element => (element as HTMLDetailsElement).open))) await paletteMenu.locator('summary').click();
        const symbolMenu = page.locator('.pg-editor-symbol-menu');
        const symbolResponse = waitForDocumentSaveResponse(page, project.id, scene.id, nextEdit);
        await symbolMenu.getByRole('button', { name: '三点リーダーを挿入' }).click();
        expect((await symbolResponse).ok()).toBe(true);
        await expect.poll(async () => (await storedDocumentMarkdown(author.fetch, project.id, scene.id)).markdown).toBe(nextEdit);
        await expect(editor).toBeFocused();
        const typedEdit = `${beforeCaret}${inserted}……y${afterCaret}`;
        const typingResponse = page.waitForResponse(
          response =>
            response.request().method() === 'PATCH' &&
            new URL(response.url()).pathname === `/api/v1/persistence/projects/${project.id}/documents/${scene.id}`,
          { timeout: 15_000 },
        );
        await page.keyboard.press('y');
        const typedSave = await typingResponse;
        expect(typedSave.ok()).toBe(true);
        expect((typedSave.request().postDataJSON() as { resultingSha256: string }).resultingSha256).toBe(
          createHash('sha256').update(typedEdit).digest('hex'),
        );
        await expect.poll(async () => (await storedDocumentMarkdown(author.fetch, project.id, scene.id)).markdown).toBe(typedEdit);
        await expect(paletteMenu).not.toHaveAttribute('open', '');

        await openRevisionHistory(page);
        const revisionsResponse = await author.fetch(
          new URL(`/api/v1/persistence/projects/${project.id}/documents/${scene.id}/revisions?limit=50`, page.url()).toString(),
        );
        expect(revisionsResponse.ok(), await revisionsResponse.text()).toBe(true);
        const revisions = ((await revisionsResponse.json()) as { revisions: Array<{ id: string }> }).revisions;
        const originalRevisionIndex = revisions.findIndex(revision => revision.id === initialRevision.revisionId);
        expect(originalRevisionIndex).toBeGreaterThanOrEqual(0);
        const originalRevision = page.locator('.pg-revisions article').nth(originalRevisionIndex);
        await originalRevision.getByRole('button', { name: persistenceLabels.restoreRevision }).click();
        await confirmRevisionRestore(page);
        await expect(page.locator('.pg-notice')).toContainText('新しいPostgreSQL Revisionとして復元しました');
        const restoredRevision = await storedDocumentMarkdown(author.fetch, project.id, scene.id);
        expect(restoredRevision.markdown).toBe(original);
        await changePanel(false);
        await changePanel(true);
        await editor.focus();
        await editor.press('Control+z');
        await expect
          .poll(async () => (await storedDocumentMarkdown(author.fetch, project.id, scene.id)).revisionId)
          .toBe(restoredRevision.revisionId);
      } finally {
        await heldSave.remove();
        heldSave.release();
      }
    },
  );
}

test('an assertion supported from another document can be confirmed and its open evidence follows later changes', async ({
  page,
  authorizeAuthor,
}) => {
  expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
  const { project, scene, second, author } = await seedOAuthWritingFixture(authorizeAuthor, 'desktop');
  const root = `/api/v1/persistence/projects/${project.id}`;
  const headers = { Origin: author.origin };
  const write = async (method: 'PUT' | 'POST', path: string, data: object) => {
    const response = await author.fetch(`${root}${path}`, { method, headers, data });
    expect(response.ok(), await response.text()).toBe(true);
  };
  const nodeId = crypto.randomUUID();
  const assertionId = crypto.randomUUID();
  const sceneAnchor = crypto.randomUUID();
  const otherAnchor = crypto.randomUUID();
  await write('PUT', `/nodes/${nodeId}`, { type: 'place', name: '塔', attributes: {}, status: 'confirmed', expectedVersion: null });
  const anchor = (id: string, revisionId: string) => ({ id, revisionId, fromUtf16: 0, toUtf16: 5, status: 'confirmed' });
  await write('POST', `/documents/${scene.id}/anchors`, { ...anchor(sceneAnchor, present(scene.headRevisionId)), nodeId });
  // The supporting anchor has no link to the node: only the assertion leads to it.
  await write('POST', `/documents/${second.id}/anchors`, anchor(otherAnchor, present(second.headRevisionId)));
  await write('PUT', `/assertions/${assertionId}`, {
    proposition: { kind: 'knowledge-statement/v1', nodeId, statement: '塔は青い。' },
    modality: 'fact',
    perspective: 'author',
    narrativeTime: {},
    confidence: null,
    status: 'proposed',
    expectedVersion: null,
  });
  await write('POST', `/assertions/${assertionId}/evidence`, { evidenceId: sceneAnchor, role: 'context' });
  await write('POST', `/assertions/${assertionId}/evidence`, { evidenceId: otherAnchor, role: 'supports' });

  await openWritingProject(authorizeAuthor, page, 'desktop', project, scene);
  await expect(manuscriptEditor(page)).toBeVisible();
  await openResearchInspector(page);
  await page.getByLabel('本文の根拠の知識先').selectOption(nodeId);
  await showSubjectTab(page, '作中事実');
  const statements = page.getByRole('region', { name: '保存済み命題' });
  await statements.getByRole('button', { name: '命題を確定' }).click();
  await expect(statements).toContainText('塔は青い。 · 世界の事実 · 作者 · 作者確定');
  await statements.getByText('関連する根拠を確認', { exact: true }).click();
  await expect(statements).toContainText(`支持 · ${second.title}`);
  await expect(statements).toContainText(`文脈 · ${scene.title}`);

  const preview = statements.getByRole('region', { name: '見直し候補' });
  const other = preview.locator('details').filter({ hasText: second.title });
  const first = preview.locator('details').filter({ hasText: scene.title });
  const fillDraft = async (value: string) => {
    await statements.getByRole('button', { name: '項目と値を編集', exact: true }).click();
    await statements.getByRole('textbox', { name: '設定項目' }).fill('色');
    await statements.getByRole('textbox', { name: '設定値' }).fill(value);
    await statements.getByRole('button', { name: '変更の影響を確認' }).click();
    await expect(preview).toContainText('変更案への判断は、変更を保存すると記録します。');
  };
  // A decision on the saved value stays as it was when a discarded change was judged differently.
  await statements.getByRole('button', { name: '保存済みの設定を見直す' }).click();
  await other.locator('summary').first().click();
  await other.getByLabel('見直しの判断').selectOption('keep');
  await expect(other).toContainText('未確認・要修正 0件');
  await fillDraft('赤');
  await other.locator('summary').first().click();
  await other.getByLabel('見直しの判断').selectOption('revise');
  await expect(other).toContainText('未確認・要修正 1件');
  await statements.getByRole('button', { name: '入力を元に戻す' }).click();
  await other.locator('summary').first().click();
  await expect(other.getByLabel('見直しの判断')).toHaveValue('keep');
  await expect(other).not.toContainText('再確認が必要です。');

  await fillDraft('白');
  await expect(preview).toContainText('支持 ·');
  await other.locator('summary').first().click();
  await other.getByLabel('見直しの判断').selectOption('checked');
  await expect(other).toContainText('未確認・要修正 0件');
  await first.locator('summary').first().click();
  await first.getByLabel('見直しの判断').selectOption('keep');
  await expect(first).toContainText('未確認・要修正 0件');
  const save = statements.getByRole('button', { name: '変更を候補として保存' });
  await expect(save).toBeEnabled();
  const path = `**/assertions/${assertionId}/evidence*`;
  let releaseEvidence!: () => void;
  const pendingEvidence = new Promise<void>(resolve => {
    releaseEvidence = resolve;
  });
  await page.route(path, async route => {
    await pendingEvidence;
    // A project refresh can also replace the node read and abort its earlier request.
    if (!route.request().failure())
      await route.continue().catch(error => {
        if (!route.request().failure() && !String(error).includes('Route is already handled')) throw error;
      });
  });

  const reviewPath = `**/assertions/${assertionId}/reviews`;
  let failReviews!: () => void;
  const pendingReviews = new Promise<void>(resolve => {
    failReviews = resolve;
  });
  await page.route(reviewPath, async route => {
    await pendingReviews;
    if (!route.request().failure())
      await route.fulfill({ status: 500 }).catch(error => {
        if (!route.request().failure() && !String(error).includes('Route is already handled')) throw error;
      });
  });

  try {
    // A link added elsewhere arrives with the next project version; both evidence and review history must be reread.
    await write('POST', `/assertions/${assertionId}/evidence`, { evidenceId: otherAnchor, role: 'contradicts' });
    try {
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await expect(statements).toContainText('関連する本文を調べています。');
      await expect(save).toHaveCount(0);
    } finally {
      releaseEvidence();
      await page.unroute(path);
    }
    await expect(statements).toContainText('判断を読み込んでいます。');
    await expect(save).toHaveCount(0);
    failReviews();
    await expect(statements).toContainText('判断を読み込めませんでした。');
    await expect(save).toHaveCount(0);
    await expect(statements.getByLabel('見直しの判断')).toHaveCount(0);
  } finally {
    failReviews();
    await page.unroute(reviewPath);
  }
  await statements.getByRole('button', { name: '再試行' }).click();
  await expect(statements).not.toContainText('判断を読み込めませんでした。');
  await expect(preview).toContainText('反証 ·');
  await expect(other).toContainText('前回の判断は「確認済み」');
  await expect(first).toContainText('未確認・要修正 0件');
  await expect(save).toBeEnabled();
  await expect(statements).toContainText(`反証 · ${second.title}`);

  // Saving the change records its decisions; reopening the work restores what remains.
  await other.locator('summary').first().click();
  await other.getByLabel('見直しの判断').selectOption('revise');
  await save.click();
  await expect(statements).toContainText('色：白 · 世界の事実 · 作者 · 候補');
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await openResearchInspector(page);
  await page.getByLabel('本文の根拠の知識先').selectOption(nodeId);
  await showSubjectTab(page, '作中事実');
  await statements.getByRole('button', { name: '保存済みの設定を見直す' }).click();
  await other.locator('summary').first().click();
  await expect(other.getByLabel('見直しの判断')).toHaveValue('revise');
  await expect(other).toContainText('未確認・要修正 1件');
  await first.locator('summary').first().click();
  await expect(first.getByLabel('見直しの判断')).toHaveValue('keep');
  await expect(first).toContainText('未確認・要修正 0件');

  await statements.getByText('関連する根拠を確認', { exact: true }).click();
  await write('POST', `/assertions/${assertionId}/evidence`, { evidenceId: otherAnchor, role: 'supports' });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(statements).toContainText(`支持 · ${second.title}`);
  await statements.getByRole('button', { name: '命題を確定' }).click();
  await expect(statements).toContainText('色：白 · 世界の事実 · 作者 · 作者確定');
  await fillDraft('黒');
  await first.locator('summary').first().click();
  await expect(first).toContainText('前回の判断は「意図的に維持」');

  // From the subject's impact to the quoted manuscript and back: the draft and its candidates stay, and the manuscript left is one step away.
  await other.locator('summary').first().click();
  await other.getByRole('button', { name: /原稿を開く/u }).click();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('最初の本文');
  await expect(statements).toContainText('下書き: 色：黒');
  await expect(preview).toContainText('変更案への判断は、変更を保存すると記録します。');
  await page.getByRole('button', { name: '参照前の原稿へ戻る', exact: true }).click();
  await expect(page.getByRole('heading', { name: scene.title })).toBeVisible();

  // Without write permission everything stays readable, and no form takes input or sends anything; drafts are kept.
  const detail = page.getByRole('region', { name: persistenceLabels.nodeDetail });
  const alias = detail.getByRole('textbox', { name: '別名候補' });
  // The session check can remount the detail with its disclosures closed.
  const disclose = async (label: string) => {
    const disclosure = detail.locator(`details:has(> summary:text-is("${label}"))`);
    if ((await disclosure.getAttribute('open')) === null) await disclosure.locator('> summary').click();
  };
  await showSubjectTab(page, '概要');
  await disclose('別名を追加');
  await alias.fill('尖塔');
  await showSubjectTab(page, '作中事実');
  await disclose('命題候補を作成');
  const candidate = detail.getByRole('textbox', { name: '命題', exact: true });
  await candidate.fill('塔は高い。');
  const sessionPath = '**/api/session';
  await page.route(sessionPath, async route => {
    const response = await route.fetch();
    const session = (await response.json()) as Record<string, unknown>;
    const principal = { role: 'member', createProjects: false, projects: [{ projectId: project.id, permissions: ['read'] }] };
    await route.fulfill({ response, json: { ...session, principal } });
  });
  const recheckSession = () => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await recheckSession();
  await expect(page.getByText('この作品の知識を変更する権限がありません。参照と影響の確認だけができます。')).toBeVisible();
  await expect(statements).toContainText('保持している下書き: 色：黒');
  await expect(statements.getByRole('button', { name: '項目と値を編集', exact: true })).toHaveCount(0);
  await expect(save).toHaveCount(0);
  await expect(statements.getByRole('button', { name: '命題を退役' })).toBeDisabled();
  await statements.getByRole('button', { name: '保存済みの設定を見直す' }).click();
  await other.locator('summary').first().click();
  await expect(other.getByLabel('見直しの判断')).toBeDisabled();
  const writes: string[] = [];
  const recordWrite = (request: import('@playwright/test').Request) => {
    if (request.method() !== 'GET' && new URL(request.url()).pathname.startsWith(root)) writes.push(request.url());
  };
  page.on('request', recordWrite);
  const submit = (field: import('@playwright/test').Locator) =>
    field.evaluate(element => (element as HTMLInputElement).form?.requestSubmit());
  await disclose('命題候補を作成');
  await expect(candidate).toHaveValue('塔は高い。');
  await expect(candidate).toBeDisabled();
  await expect(detail.getByRole('textbox', { name: '視点' })).toBeDisabled();
  await submit(candidate);
  await showSubjectTab(page, '概要');
  await disclose('別名を追加');
  await expect(alias).toHaveValue('尖塔');
  await expect(alias).toBeDisabled();
  await submit(alias);
  await showSubjectTab(page, '関係');
  await disclose('関係を追加');
  await expect(detail.getByRole('textbox', { name: '関係の種類' })).toBeDisabled();
  await expect(detail.getByRole('combobox', { name: '関係先' })).toBeDisabled();
  await submit(detail.getByRole('textbox', { name: '関係の種類' }));
  await showSubjectTab(page, '作中事実');
  expect(writes).toEqual([]);
  page.off('request', recordWrite);
  await page.unroute(sessionPath);
  await recheckSession();
  await expect(statements.getByRole('button', { name: '項目と値を編集', exact: true })).toBeVisible();
  await disclose('命題候補を作成');
  await expect(candidate).toBeEnabled();
  await expect(candidate).toHaveValue('塔は高い。');

  // Saving the manuscript changes the quoted text; the open list does not keep the old quote.
  await expect(statements).not.toContainText('書き直した本文。');
  await replaceManuscript(page, '書き直した本文。');
  await expectServerSaved(page);
  await expect(preview).toContainText('書き直した本文。');
  await expect(first).toContainText('前回の判断は「意図的に維持」');
  await expect(statements.getByText('関連する根拠を確認', { exact: true }).locator('..')).toContainText('書き直した本文。');

  // Retiring the assertion elsewhere must leave the unsaved change readable and discardable.
  const latest = await author.fetch(`${root}/assertions/${assertionId}`);
  expect(latest.ok()).toBe(true);
  const { assertion } = (await latest.json()) as { assertion: { version: number } };
  await write('PUT', `/assertions/${assertionId}`, {
    proposition: { kind: 'knowledge-statement/v1', nodeId, statement: '塔は青い。' },
    modality: 'fact',
    perspective: 'author',
    narrativeTime: {},
    confidence: null,
    status: 'retired',
    expectedVersion: assertion.version,
  });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(statements).toContainText('以前の下書きは反映していません');
  await expect(statements).toContainText('色：黒');
  await expect(save).toHaveCount(0);
  await statements.getByRole('button', { name: '以前の下書きを破棄' }).click();
  await expect(statements).not.toContainText('色：黒');
  await expect(statements).toContainText('塔は青い。 · 世界の事実 · 作者 · 退役');
});

async function openResearchInspector(page: import('@playwright/test').Page) {
  // A visible contenteditable can precede the CodeMirror EditorView being
  // connected after reload. Focusing and observing CodeMirror's focus class
  // proves the editor is ready before its navigation guard runs.
  await manuscriptEditor(page).focus();
  await expect(page.locator('.cm-editor')).toHaveClass(/cm-focused/u);
  await useLayoutControl(page, '調査');
  await expect(page.locator('[data-workspace-panel="inspector"]')).toBeVisible();
  const knowledgeTools = page.locator('.pg-knowledge-tools');
  if ((await knowledgeTools.count()) && !(await knowledgeTools.evaluate(element => (element as HTMLDetailsElement).open))) {
    await knowledgeTools.locator('summary').click();
  }
}

preparedAuthorTest('replays ambiguous project and document creates with retained client intent', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
  const projectTitle = `Replay project ${crypto.randomUUID()}`;
  const documentTitle = `Replay scene ${crypto.randomUUID()}`;
  let projectTimeoutInjected = false;
  let documentTimeoutInjected = false;
  const projectBodies: Array<{ id?: string; title: string }> = [];
  const documentBodies: Array<{ documentId?: string; idempotencyKey?: string; title: string }> = [];
  await page.route('**/api/v1/persistence/projects', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataJSON() as { id?: string; title: string };
    projectBodies.push(body);
    if (!projectTimeoutInjected) {
      projectTimeoutInjected = true;
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      await route.fulfill({ status: 504, contentType: 'application/json', body: JSON.stringify({ error: 'synthetic gateway timeout' }) });
      return;
    }
    await route.continue();
  });
  await page.route('**/api/v1/persistence/projects/*/documents', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataJSON() as { documentId?: string; idempotencyKey?: string; title: string };
    expect(body).not.toHaveProperty('idempotencyKey');
    const idempotencyKey = await route.request().headerValue('idempotency-key');
    expect(idempotencyKey).toBeTruthy();
    documentBodies.push({ ...body, idempotencyKey: present(idempotencyKey) });
    if (!documentTimeoutInjected) {
      documentTimeoutInjected = true;
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      await route.fulfill({ status: 504, contentType: 'application/json', body: JSON.stringify({ error: 'synthetic gateway timeout' }) });
      return;
    }
    await route.continue();
  });

  let projectReadMissed = false;
  await page.route('**/api/v1/persistence/projects/*', async route => {
    const id = projectBodies[0]?.id;
    if (
      projectTimeoutInjected &&
      !projectReadMissed &&
      route.request().method() === 'GET' &&
      new URL(route.request().url()).pathname === `/api/v1/persistence/projects/${id}`
    ) {
      projectReadMissed = true;
      await route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
      return;
    }
    await route.continue();
  });
  let documentReadMissed = false;
  await page.route('**/api/v1/persistence/projects/*/documents/*', async route => {
    const id = documentBodies[0]?.documentId;
    if (
      documentTimeoutInjected &&
      !documentReadMissed &&
      route.request().method() === 'GET' &&
      new URL(route.request().url()).pathname.endsWith(`/documents/${id}`)
    ) {
      documentReadMissed = true;
      await route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
      return;
    }
    await route.continue();
  });

  const author = await authorizeAuthor('desktop');
  await createWorkFromLibrary(page, projectTitle);
  const libraryAlert = page.getByRole('alert');
  await expect(libraryAlert).toHaveText('synthetic gateway timeout');
  await expect(page.getByRole('alert')).toHaveCount(1);
  expect(projectReadMissed).toBe(true);
  await expect(page.getByLabel('作品名', { exact: true })).toHaveValue(projectTitle);
  await page.getByRole('dialog').getByRole('button', { name: persistenceLabels.create, exact: true }).click();
  await expect(page.getByRole('heading', { name: projectTitle, exact: true })).toBeVisible();

  const projectsResponse = await author.fetch('/api/v1/persistence/projects?limit=100');
  expect(projectsResponse.ok()).toBe(true);
  const { projects } = (await projectsResponse.json()) as { projects: Array<{ id: string; title: string }> };
  expect(projects.filter(item => item.title === projectTitle)).toHaveLength(1);
  expect(projectBodies).toHaveLength(2);
  expect(projectBodies[1]).toEqual(projectBodies[0]);

  // A completed intent is cleared, so an independent same-title submission
  // must allocate a fresh project id rather than replaying the prior create.
  await openLibrary(page);
  await createWorkFromLibrary(page, projectTitle);
  await expect.poll(() => projectBodies.length).toBe(3);
  const projectId = projectBodies[2]?.id;
  expect(projectId).toBeTruthy();
  await expect.poll(() => new URL(page.url()).pathname).toContain(`/projects/${present(projectId)}`);
  const projectsAfterSameTitle = await author.fetch('/api/v1/persistence/projects?limit=100');
  expect(projectsAfterSameTitle.ok()).toBe(true);
  const afterSameTitle = (await projectsAfterSameTitle.json()) as { projects: Array<{ id: string; title: string }> };
  expect(afterSameTitle.projects.filter(item => item.title === projectTitle)).toHaveLength(2);
  expect(projectBodies).toHaveLength(3);
  expect(projectId).not.toBe(projectBodies[0]?.id);

  const editorAlert = page.getByRole('main', { name: '原稿編集' }).getByRole('alert');
  const createDocument = page.getByRole('dialog', { name: '文書を追加' });
  await openRootDocumentCreation(page);
  await createDocument.getByLabel('文書名').fill(documentTitle);
  await createDocument.getByRole('button', { name: persistenceLabels.create, exact: true }).click();
  await expect(editorAlert).toHaveText('synthetic gateway timeout');
  await expect(editorAlert).toHaveCount(1);
  expect(documentReadMissed).toBe(true);
  await openRootDocumentCreation(page);
  await expect(createDocument.getByLabel('文書名')).toHaveValue(documentTitle);
  await createDocument.getByRole('button', { name: persistenceLabels.create, exact: true }).click();
  await expect(page.getByRole('heading', { name: documentTitle, exact: true })).toBeVisible();

  const documentsResponse = await author.fetch(`/api/v1/persistence/projects/${projectId}/documents`);
  expect(documentsResponse.ok()).toBe(true);
  const documents = ((await documentsResponse.json()) as { documents: Array<{ id: string; title: string }> }).documents;
  expect(documents.filter(item => item.title === documentTitle)).toHaveLength(1);
  expect(documentBodies).toHaveLength(2);
  expect(documentBodies[1]).toEqual(documentBodies[0]);

  await openRootDocumentCreation(page);
  await createDocument.getByLabel('文書名').fill(documentTitle);
  await createDocument.getByRole('button', { name: persistenceLabels.create, exact: true }).click();
  await expect
    .poll(async () => {
      const response = await author.fetch(`/api/v1/persistence/projects/${projectId}/documents`);
      const { documents } = (await response.json()) as { documents: Array<{ id: string; title: string }> };
      return documents.filter(item => item.title === documentTitle).length;
    })
    .toBe(2);
  const afterSecondCreate = await author.fetch(`/api/v1/persistence/projects/${projectId}/documents`);
  const allDocuments = ((await afterSecondCreate.json()) as { documents: Array<{ id: string; title: string }> }).documents;
  expect(allDocuments.filter(item => item.title === documentTitle)).toHaveLength(2);
  expect(documentBodies).toHaveLength(3);
  expect(documentBodies[2]?.documentId).not.toBe(documentBodies[0]?.documentId);
  expect(documentBodies[2]?.idempotencyKey).not.toBe(documentBodies[0]?.idempotencyKey);

  // A response proving that the requested ID belongs to another document
  // must release the old creation intent; ambiguous 504 + 404 above must not.
  const collisionTitle = `Collision scene ${crypto.randomUUID()}`;
  const existingReadResponse = await author.fetch(`/api/v1/persistence/projects/${projectId}/documents/${present(allDocuments[0]).id}`);
  expect(existingReadResponse.ok()).toBe(true);
  const existingRead = (await existingReadResponse.json()) as {
    document: { id: string; title: string; [key: string]: unknown };
    revision: { documentId?: string; [key: string]: unknown } | null;
  };
  let collidingAttempt: { documentId: string; idempotencyKey: string; title: string } | undefined;
  let collisionReadCount = 0;
  await page.route('**/api/v1/persistence/projects/*/documents', async route => {
    if (route.request().method() === 'POST' && !collidingAttempt) {
      const body = route.request().postDataJSON() as { documentId: string; title: string };
      expect(body).not.toHaveProperty('idempotencyKey');
      const idempotencyKey = await route.request().headerValue('idempotency-key');
      expect(idempotencyKey).toBeTruthy();
      collidingAttempt = { ...body, idempotencyKey: present(idempotencyKey) };
      await route.fulfill({ status: 409, json: { error: 'synthetic document ID collision' } });
      return;
    }
    await route.fallback();
  });
  await page.route('**/api/v1/persistence/projects/*/documents/*', async route => {
    if (
      route.request().method() === 'GET' &&
      collidingAttempt &&
      collisionReadCount === 0 &&
      new URL(route.request().url()).pathname.endsWith(`/documents/${collidingAttempt.documentId}`)
    ) {
      collisionReadCount += 1;
      await route.fulfill({
        status: 200,
        json: {
          ...existingRead,
          document: { ...existingRead.document, id: collidingAttempt.documentId },
          revision: existingRead.revision ? { ...existingRead.revision, documentId: collidingAttempt.documentId } : null,
        },
      });
      return;
    }
    await route.fallback();
  });
  await openRootDocumentCreation(page);
  await createDocument.getByLabel('文書名').fill(collisionTitle);
  await createDocument.getByRole('button', { name: persistenceLabels.create, exact: true }).click();
  await expect(editorAlert).toContainText('同じ文書IDに別の文書が存在');
  expect(collisionReadCount).toBe(1);
  expect(collidingAttempt?.documentId).toBeTruthy();
  await openRootDocumentCreation(page);
  await createDocument.getByRole('button', { name: persistenceLabels.create, exact: true }).click();
  await expect.poll(() => documentBodies.length).toBe(4);
  expect(documentBodies[3]?.documentId).not.toBe(collidingAttempt?.documentId);
  expect(documentBodies[3]?.idempotencyKey).not.toBe(collidingAttempt?.idempotencyKey);
  await expect(page.getByRole('heading', { name: collisionTitle, exact: true })).toBeVisible();
});

test('[TEST-DATA-001-001] Git store selector cannot bypass PostgreSQL-only authoring', async ({ page, authorizeAuthor }) => {
  await page.route('**/api/v1/persistence/status', async route => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ available: false, provider: null }) });
  });
  await authorizeAuthor('desktop', page, {
    path: '/desktop/?store=git',
    expectedView: page.getByRole('heading', { name: '保存先へ接続できません' }),
  });
  await expect(page.getByRole('heading', { name: '保存先へ接続できません' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('保存基盤が利用できません');
  await expect(workspaceHeading(page)).toHaveCount(0);
});

preparedAuthorTest(
  'desktop standalone authoring opens the first project and document forms from the empty editor',
  async ({ page, authorizeAuthor }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    let showProject = false;
    await page.route(
      url => url.pathname === '/api/v1/persistence/projects',
      async route => {
        if (!showProject && route.request().method() === 'GET') return route.fulfill({ json: { projects: [], nextCursor: null } });
        if (route.request().method() !== 'POST') return route.continue();
        const response = await route.fetch();
        showProject = response.ok();
        await route.fulfill({ response });
      },
    );
    await authorizeAuthor('desktop', page, { path: '/desktop/' });
    const firstProject = page.getByRole('button', { name: '新しい作品' });
    await firstProject.click();
    const projectName = page.getByLabel('作品名', { exact: true });
    await expect(projectName).toBeFocused();
    await page.getByRole('dialog').getByRole('button', { name: '閉じる', exact: true }).click();
    await expect(firstProject).toBeVisible();
    await firstProject.click();
    await expect(projectName).toBeFocused();
    await projectName.fill(`Empty state desktop ${crypto.randomUUID()}`);
    await page.getByRole('dialog').getByRole('button', { name: persistenceLabels.create, exact: true }).click();
    await expect(page.getByText('編集を始める文書を作成してください。', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '最初の文書を作成' }).click();
    const documentName = page.getByLabel('文書名', { exact: true });
    await expect(documentName).toBeFocused();
    await documentName.fill('最初のシーン');
    await page.getByRole('dialog', { name: '文書を追加' }).getByRole('button', { name: persistenceLabels.create, exact: true }).click();
    const editor = manuscriptEditor(page);
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.insertText('はじめの本文。');
    await expect(editor).toHaveText('はじめの本文。');
    await expectServerSaved(page);
  },
);

test('PostgreSQL workspace saves, recovers, detects conflicts, and links Knowledge to 本文の根拠s', async ({
  browser,
  page,
  authorizeAuthor,
}) => {
  expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
  const contentSecurityPolicyViolations: string[] = [];
  page.on('console', message => {
    if (message.type() === 'error' && message.text().includes('Content Security Policy')) {
      contentSecurityPolicyViolations.push(message.text());
    }
  });
  const projectTitle = `Database acceptance ${crypto.randomUUID()}`;
  const documentTitle = `Scene ${crypto.randomUUID()}`;
  const firstDraft = '第一稿😀\n人物は青い塔を見た。';

  await authorizeAuthor('desktop', page, { path: '/desktop/?acceptance=database' });
  await createWorkFromLibrary(page, projectTitle);

  await expect(page.getByRole('heading', { name: projectTitle })).toBeVisible();
  const createDocument = page.getByRole('dialog', { name: '文書を追加' });
  await openRootDocumentCreation(page);
  await createDocument.getByLabel('文書名').fill(documentTitle);
  await createDocument.getByRole('button', { name: persistenceLabels.create, exact: true }).click();

  const editor = manuscriptEditor(page);
  await expect(editor).toBeVisible();
  await replaceManuscript(page, firstDraft);
  await expectServerSaved(page);
  await expectNoUnsavedDeviceChanges(page);

  await editor.press('Control+A');
  await page.locator('.pg-editor-selection-menu > summary').click();
  await page.getByRole('button', { name: persistenceLabels.anchorSelection }).click();
  await expect(page.locator('.pg-notice')).toContainText('本文の根拠を保存しました');
  await openResearchInspector(page);
  const evidence = page.locator('.pg-evidence-list');
  await expect(evidence).toContainText(firstDraft);

  await page.getByLabel('知識候補を追加').fill('青い塔');
  await page.getByRole('button', { name: persistenceLabels.saveCandidate }).click();
  const knowledge = page.locator('.pg-knowledge-list').getByRole('listitem').filter({ hasText: '青い塔' });
  await expect(knowledge).toBeVisible();
  await knowledge.getByRole('button', { name: '内容を確認して確定' }).click();
  await expect(knowledge).toContainText('作者確定');
  await evidence.getByRole('button', { name: /第一稿/u }).click();
  await evidence.getByRole('button', { name: '知識リンクを確定' }).click();
  await expect(page.locator('.pg-notice')).toContainText('知識参照を作者確認済みとして保存しました');
  await expect(evidence).toContainText('確定先: 青い塔');
  const context = page.getByRole('region', { name: persistenceLabels.nodeDetail });
  await context.locator('.kci__edit-disclosure').filter({ hasText: '別名を追加' }).locator('summary').click();
  await context.getByLabel('別名候補').fill('塔');
  await context.getByRole('button', { name: '別名候補を追加' }).click();
  await expect(context).toContainText('塔 · 候補');
  await context.getByRole('button', { name: '別名を確定' }).click();
  await expect(context).toContainText('塔 · 作者確定');
  await showSubjectTab(page, '作中事実');
  await context.locator('.kci__edit-disclosure').filter({ hasText: '命題候補を作成' }).locator('summary').click();
  const useQuote = context.getByRole('button', { name: '引用を命題の下書きに使う' });
  await useQuote.click();
  await expect(context.getByRole('textbox', { name: '命題', exact: true })).toHaveValue(firstDraft);
  await context.getByRole('textbox', { name: '命題', exact: true }).fill('塔は青い。');
  await expect(useQuote).toBeDisabled();
  await context.getByRole('button', { name: '命題候補を保存' }).click();
  await expect(context).toContainText('塔は青い。 · 世界の事実 · 作者 · 候補');
  await context.getByRole('button', { name: '命題を確定' }).click();
  await expect(context).toContainText('塔は青い。 · 世界の事実 · 作者 · 作者確定');
  const statements = context.getByRole('region', { name: '保存済み命題' });
  await statements.getByText('関連する根拠を確認', { exact: true }).click();
  await expect(statements).toContainText(`支持 · ${documentTitle}`);
  await expect(statements.getByRole('button', { name: 'この命題に根拠を追加' })).toHaveCount(0);
  await expect(statements.getByRole('button', { name: /根拠を原稿で確認/u })).toContainText(firstDraft);
  const editFact = statements.getByRole('button', { name: '項目と値を編集', exact: true });
  await editFact.click();
  await statements.getByRole('textbox', { name: '設定項目' }).fill('色');
  const factValue = statements.getByRole('textbox', { name: '設定値' });
  await factValue.fill('白');
  await statements.getByRole('button', { name: '変更の影響を確認' }).click();
  const impact = statements.getByRole('region', { name: '見直し候補' });
  await expect(impact).toContainText('見直し候補 · 1文書');
  await impact.locator('summary').filter({ hasText: documentTitle }).click();
  await expect(impact.getByRole('button', { name: /原稿を開く/u })).toContainText(firstDraft);
  await editFact.click();
  await factValue.fill('赤');
  await expect(impact).toHaveCount(0);
  await expect(statements.getByRole('button', { name: '変更を候補として保存' })).toHaveCount(0);
  await page.getByRole('dialog', { name: '項目と値を編集' }).getByRole('button', { name: '閉じる（下書き保持）' }).click();
  await showSubjectTab(page, '登場・参照');
  const backlinks = page.getByRole('region', { name: persistenceLabels.nodeEvidence });
  await expect(backlinks).toContainText(documentTitle);
  await expect(backlinks).toContainText(firstDraft);
  await expect(backlinks).toContainText('確定リンク · 確認済みの根拠');
  await backlinks.getByRole('button', { name: /第一稿/u }).click();
  await expect(page.locator('.pg-notice')).toContainText('現在のRevisionの根拠箇所を選択しました');
  // CodeMirror represents line breaks as separate DOM nodes, not textContent.
  const readEditor = () =>
    editor.locator('.cm-line').evaluateAll(lines =>
      lines
        .map(line => {
          const copy = line.cloneNode(true) as Element;
          copy.querySelectorAll('.cm-placeholder').forEach(node => {
            node.remove();
          });
          return copy.textContent ?? '';
        })
        .join('\n'),
    );
  await expect.poll(readEditor).toBe(firstDraft);

  await openRevisionHistory(page);
  const initialRevision = page.locator('.pg-revisions article').filter({ hasText: '（空の原稿）' });
  await expect(initialRevision).toBeVisible();
  const restoreAnchorReads: URL[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname.endsWith('/anchors')) restoreAnchorReads.push(url);
  });
  const restored = page.waitForResponse(
    response => response.ok() && response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/restore'),
  );
  await initialRevision.getByRole('button', { name: persistenceLabels.restoreRevision }).click();
  await confirmRevisionRestore(page);
  await expect(page.locator('.pg-notice')).toContainText('新しいPostgreSQL Revisionとして復元しました');
  await expect.poll(readEditor).not.toContain(firstDraft);
  await openResearchInspector(page);
  await expect(backlinks).toContainText('本文から削除');
  await expect(backlinks).toContainText(firstDraft);
  const restoreResponse = await restored;
  const { revision: restoredRevision } = (await restoreResponse.json()) as { revision: { id: string } };
  const restoredAnchorPath = new URL(restoreResponse.url()).pathname.replace(/\/restore$/u, '/anchors');
  expect(
    restoreAnchorReads.filter(url => url.pathname === restoredAnchorPath && url.searchParams.get('revision') === restoredRevision.id),
  ).toHaveLength(1);
  await backlinks.getByRole('button', { name: /第一稿/u }).click();
  await expect(page.locator('.pg-notice')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('');
  await expect.poll(readEditor).toBe('');

  // An independent browser profile has its own writer lock and recovery journal, but shares the PostgreSQL revision.
  const otherPage = await browser.newPage();
  otherPage.on('console', message => {
    if (message.type() === 'error' && message.text().includes('Content Security Policy')) {
      contentSecurityPolicyViolations.push(message.text());
    }
  });
  await authorizeAuthor('desktop', otherPage, { path: '/desktop/?store=postgres' });
  await otherPage.getByRole('link', { name: new RegExp(projectTitle, 'u') }).click();
  await expect(workspaceHeading(otherPage)).toBeVisible();
  const otherDocument = otherPage.locator('.pg-document-list').getByRole('treeitem', { name: new RegExp(documentTitle, 'u') });
  await expect(otherDocument).toBeVisible();
  await otherDocument.click();
  const otherEditor = manuscriptEditor(otherPage);
  await expect(otherEditor).toHaveAttribute('contenteditable', 'true');
  await expect(otherEditor).not.toContainText(firstDraft);

  const winningDraft = 'PostgreSQL側の先行Revision';
  const recoveredDraft = '別端末の回復Draft';
  await replaceManuscript(page, winningDraft);
  await expectServerSaved(page);
  await replaceManuscript(otherPage, recoveredDraft);
  await expect(otherPage.getByRole('heading', { name: persistenceLabels.revisionConflict })).toBeVisible({ timeout: 15_000 });
  await expect(otherPage.locator('.pg-conflict')).toContainText(winningDraft);
  await expect(otherPage.locator('.pg-conflict')).toContainText(recoveredDraft);
  await otherPage.getByRole('button', { name: '比較後、この回復Draftを最新版へ適用' }).click();
  await expectDeviceDraft(otherPage, recoveredDraft);
  await otherPage.getByRole('button', { name: '今すぐ保存' }).click();
  await expectServerSaved(otherPage);
  await expect(otherEditor).toContainText(recoveredDraft);

  await otherPage.route('**/api/v1/persistence/projects/*/documents/*', async route => {
    if (route.request().method() === 'PATCH') await route.abort();
    else await route.continue();
  });
  const interruptedDraft = '再読み込み後に復旧するDraft';
  await replaceManuscript(otherPage, interruptedDraft);
  await expectDeviceDraft(otherPage, interruptedDraft);
  await expectServerSaveFailure(otherPage);
  await otherPage.unroute('**/api/v1/persistence/projects/*/documents/*');
  await otherPage.reload();
  await authorizeAuthor('desktop', otherPage, { continueCurrentPage: true });
  await expect(workspaceHeading(otherPage)).toBeVisible();
  await expect(otherPage.locator('.pg-document-list').getByRole('treeitem', { name: new RegExp(documentTitle, 'u') })).toBeVisible();
  await otherPage
    .locator('.pg-document-list')
    .getByRole('treeitem', { name: new RegExp(documentTitle, 'u') })
    .click();
  const recoveredEditor = manuscriptEditor(otherPage);
  await expect(recoveredEditor).toContainText(interruptedDraft);
  await expectServerSaved(otherPage);
  await otherPage.close();
  expect(contentSecurityPolicyViolations).toEqual([]);
});

test('Knowledge relation pagination keeps the forty-first fetched relation actionable', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl).toBeTruthy();
  const { project, author } = await createOAuthWritingFixture(authorizeAuthor, page);
  const path = `/api/v1/persistence/projects/${project.id}/nodes`;
  const headers = { Origin: new URL(page.url()).origin };
  const source = crypto.randomUUID(),
    target = crypto.randomUUID();
  for (const [id, name] of [
    [source, '関係の中心'],
    [target, '関係先'],
  ]) {
    const response = await author.fetch(`${path}/${id}`, {
      method: 'PUT',
      headers,
      data: {
        type: 'person',
        name,
        attributes: {},
        status: 'confirmed',
        expectedVersion: null,
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }
  for (let i = 0; i < 41; i++) {
    const response = await author.fetch(`${path}/${source}/relations`, {
      method: 'POST',
      headers,
      data: {
        id: crypto.randomUUID(),
        targetId: target,
        type: `関係 ${String(i).padStart(2, '0')}`,
        attributes: {},
        validity: {},
        status: 'proposed',
        expectedVersion: null,
      },
    });
    expect(response.status(), await response.text()).toBe(201);
  }
  const data = await author.fetch(`${path}/${source}`);
  const { relations } = (await data.json()) as { relations: Array<{ id: string; type: string; status: string }> };
  expect(relations).toHaveLength(41);
  const last = present(relations[40]);
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  // Wait for the persisted document and recovery journal to finish activation
  // before requesting a guarded workspace layout transition.
  await expect(manuscriptEditor(page)).toBeVisible();
  await expect(page.getByRole('heading', { name: '日本語の原稿', exact: true })).toBeVisible();
  await openResearchInspector(page);
  await page.getByLabel('本文の根拠の知識先').selectOption(source);
  await showSubjectTab(page, '関係');
  const context = page.getByRole('region', { name: persistenceLabels.nodeDetail });
  await expect(context.locator('.kci__graph-row')).toHaveCount(40);
  await context.getByRole('button', { name: '次の関係', exact: true }).click();
  const row = context.locator('.kci__graph-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(last.type);
  await row.getByRole('button', { name: '関係を確定' }).click();
  await expect
    .poll(async () => {
      const response = await author.fetch(`${path}/${source}`);
      const result = (await response.json()) as { relations: Array<{ id: string; status: string }> };
      return result.relations.find(relation => relation.id === last.id)?.status;
    })
    .toBe('confirmed');
});

preparedAuthorTest('desktop move destinations exclude descendants and identify same-title paths', async ({ page, authorizeAuthor }) => {
  const author = await authorizeAuthor('desktop');
  const origin = new URL(page.url()).origin;
  const document = (title: string, kind: string, parentId: string | null) => ({
    id: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    title,
    kind,
    parentId,
    orderKey: title,
    markdown: title,
  });
  const volume = document('移動する巻', 'volume', null);
  const child = document('子章', 'chapter', volume.id);
  const grandchild = document('孫シーン', 'scene', child.id);
  const firstParent = document('別巻甲', 'volume', null);
  const secondParent = document('別巻乙', 'volume', null);
  const first = document('同名の章', 'chapter', firstParent.id);
  const second = document('同名の章', 'chapter', secondParent.id);
  const longTitle = '海辺の町で長く待ち続けた人びとが最後に交わした手紙をめぐる長い章の記録';
  const earlier = { ...document(longTitle, 'chapter', secondParent.id), orderKey: 'x' };
  const later = { ...document(longTitle, 'chapter', secondParent.id), orderKey: 'y' };
  const archive = await author.fetch('/api/v1/persistence/import', {
    method: 'POST',
    headers: { Origin: origin },
    data: {
      format: 'codexia-work/v1',
      project: { title: `Move ${crypto.randomUUID()}`, settings: {} },
      documents: [volume, child, grandchild, firstParent, secondParent, first, second, earlier, later],
      knowledge: { nodes: [], aliases: [], relations: [] },
      evidence: {
        anchors: [],
        mentions: [],
        assertions: [],
        assertionEvidence: [],
        unresolved: { anchors: [], mentions: [], assertionEvidence: [] },
      },
      moduleRecords: [],
      omittedRecords: [],
    },
  });
  expect(archive.status()).toBe(201);
  const { project } = (await archive.json()) as { project: { id: string } };
  const projectRoute = `/api/v1/persistence/projects/${project.id}/documents`;
  await authorizeAuthor('desktop', page, { path: `/desktop/projects/${project.id}/scenes/${volume.id}` });
  await expect(manuscriptEditor(page)).toContainText(volume.markdown);
  const scope = page.locator('[data-workspace-panel="outline"]');
  const actions = scope.locator(`[data-document-id="${volume.id}"] > .pg-outline-row`).getByRole('button', { name: /の構成操作$/u });
  await actions.click();
  const dialog = page.getByRole('dialog', { name: '文書の名前と位置' });
  const targets = dialog.getByRole('combobox', { name: '移動先', exact: true });
  for (const unavailable of [volume, child, grandchild]) await expect(targets.locator(`option[value="${unavailable.id}"]`)).toHaveCount(0);
  await expect(targets.locator(`option[value="${first.id}"]`)).toContainText('別巻甲');
  await expect(targets.locator(`option[value="${second.id}"]`)).toContainText('別巻乙');

  // Long candidates with the same name are told apart, in full, before the move is confirmed.
  await targets.selectOption(later.id);
  await expect(dialog).toContainText(`「${longTitle}（章） — 別巻乙 同名の2件目（目次順）」の末尾に移動します。`);
  await targets.selectOption(first.id);
  const candidate = await author.fetch(`${projectRoute}/${first.id}`);
  expect(candidate.ok()).toBe(true);
  const { document: current } = (await candidate.json()) as { document: { version: number } };
  const reassigned = await author.fetch(`${projectRoute}/${first.id}/metadata`, {
    method: 'PATCH',
    headers: { Origin: origin },
    data: { parentId: child.id, expectedVersion: current.version },
  });
  expect(reassigned.ok()).toBe(true);
  await dialog.getByRole('button', { name: '変更を適用' }).click();
  await expect(page.getByText('Document hierarchy cannot contain a cycle', { exact: true }).first()).toBeVisible();
  const unchanged = await author.fetch(`${projectRoute}/${volume.id}`);
  expect(unchanged.ok()).toBe(true);
  expect(((await unchanged.json()) as { document: { parentId: string | null } }).document.parentId).toBeNull();
  await actions.click();
  await expect(targets.locator(`option[value="${first.id}"]`)).toHaveCount(0);
  await targets.selectOption(second.id);
  await dialog.getByRole('button', { name: '変更を適用' }).click();
  await expect
    .poll(async () => {
      const response = await author.fetch(`${projectRoute}/${volume.id}`);
      return ((await response.json()) as { document: { parentId: string | null } }).document.parentId;
    })
    .toBe(second.id);
});

preparedAuthorTest('revision comparison separates distant manuscript edits', async ({ page, authorizeAuthor }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page);
  const path = `/api/v1/persistence/projects/${project.id}/documents/${scene.id}`;
  const response = await author.fetch(path);
  expect(response.ok()).toBe(true);
  let { revision } = (await response.json()) as { revision: { id: string; markdown: string } };
  const middle = Array.from({ length: 200 }, (_, index) => `変わらない第 ${index} 段落には｜青空《あおぞら》が続きます。\n\n`).join('');
  for (const value of [`冒頭は旧稿。\n\n${middle}結末には旧稿。\n`, `冒頭は改稿。\n\n${middle}結末には新しい追加行。\n`]) {
    const saved = await author.fetch(path, {
      method: 'PATCH',
      headers: { Origin: new URL(page.url()).origin, 'Idempotency-Key': crypto.randomUUID(), 'X-Client-Id': 'revision-diff-fixture' },
      data: {
        baseRevisionId: revision.id,
        changes: [{ fromUtf16: 0, toUtf16: revision.markdown.length, insert: value }],
        resultingSha256: createHash('sha256').update(value).digest('hex'),
      },
    });
    expect(saved.ok()).toBe(true);
    ({ revision } = (await saved.json()) as { revision: typeof revision });
  }
  await authorizeAuthor('desktop', page, { path: `/desktop/projects/${project.id}/scenes/${scene.id}` });
  await expect(manuscriptEditor(page)).toContainText('冒頭は改稿。');
  await openRevisionHistory(page);
  const previous = page
    .getByRole('region', { name: persistenceLabels.revisionHistory })
    .locator('article')
    .filter({ hasText: '冒頭は旧稿。' });
  const diff = previous.locator('.pg-revision-diff-preview');
  await expect(diff).toHaveCount(0);
  await previous.getByText('最新版との違い', { exact: true }).click();
  const hunks = diff.locator('.pg-revision-diff-hunk');
  await expect(hunks).toHaveCount(2);
  await expect(diff).toContainText(revision.id);
  await expect(diff).toContainText('結末には新しい追加行。');
  await expect(diff).not.toContainText('第 100 段落');
  await page.setViewportSize({ width: 320, height: 760 });
  expect(await hunks.first().evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length)).toBe(1);
});

preparedAuthorTest(
  'a 501-document PostgreSQL work opens its final scene through the canonical deep link',
  async ({ page, authorizeAuthor }) => {
    const author = await authorizeAuthor('desktop');
    const title = `Long outline ${crypto.randomUUID()}`;
    const documents = Array.from({ length: 501 }, (_, i) => ({
      id: crypto.randomUUID(),
      parentId: null,
      kind: 'scene',
      title: `Large scene ${i + 1}`,
      orderKey: String(i).padStart(8, '0'),
      markdown: `本文 ${i + 1}`,
      revisionId: crypto.randomUUID(),
    }));
    const response = await author.fetch(new URL('/api/v1/persistence/import', page.url()).toString(), {
      method: 'POST',
      headers: { Origin: new URL(page.url()).origin },
      data: {
        format: 'codexia-work/v1',
        project: { title, settings: {} },
        documents,
        knowledge: { nodes: [], aliases: [], relations: [] },
        evidence: {
          anchors: [],
          mentions: [],
          assertions: [],
          assertionEvidence: [],
          unresolved: { anchors: [], mentions: [], assertionEvidence: [] },
        },
        moduleRecords: [],
        omittedRecords: [],
      },
    });
    expect(response.status()).toBe(201);
    const { project } = (await response.json()) as { project: { id: string } };
    const last = present(documents[500]);
    await authorizeAuthor('desktop', page, { path: `/desktop/projects/${project.id}/scenes/${last.id}` });
    await expect(manuscriptEditor(page)).toHaveText(last.markdown);
    const outline = page.locator('[data-workspace-panel="outline"]');
    await expect(outline.locator('.pg-outline-item')).toHaveCount(501);
    await expect(outline.locator(`[data-document-id="${last.id}"] .pg-outline-document`)).toHaveAttribute('aria-current', 'page');
    const create = page.getByRole('dialog', { name: '文書を追加' });
    await openRootDocumentCreation(page);
    await create.getByLabel('文書名').fill('Large scene 502');
    await create.getByLabel('種類').selectOption('scene');
    await create.getByRole('button', { name: persistenceLabels.create, exact: true }).click();
    await expect(outline.locator('.pg-outline-item')).toHaveCount(502);
    await expect(page.getByRole('heading', { name: 'Large scene 502', exact: true })).toBeVisible();
  },
);

test('an evidence link opens Knowledge outside the current filter and ignores a late selection', async ({ page, authorizeAuthor }) => {
  const { project, scene, author } = await createOAuthWritingFixture(authorizeAuthor, page);
  const origin = new URL(page.url()).origin;
  const headers = { Origin: origin };
  const path = `/api/v1/persistence/projects/${project.id}`;
  const hidden = crypto.randomUUID();
  const visible = crypto.randomUUID();
  for (const [id, name] of [
    [hidden, '絞り込み外の知識'],
    [visible, '一覧に表示する知識'],
  ] as const) {
    const response = await author.fetch(`${path}/nodes/${id}`, {
      method: 'PUT',
      headers,
      data: {
        type: 'person',
        name,
        attributes: {},
        status: 'confirmed',
        expectedVersion: null,
      },
    });
    expect(response.ok()).toBe(true);
  }
  const anchorId = crypto.randomUUID();
  const anchorPath = `${path}/documents/${scene.id}/anchors`;
  const anchor = await author.fetch(anchorPath, {
    method: 'POST',
    headers,
    data: {
      id: anchorId,
      revisionId: scene.headRevisionId,
      fromUtf16: 0,
      toUtf16: 7,
      status: 'confirmed',
    },
  });
  expect(anchor.ok()).toBe(true);
  const mention = await author.fetch(`${anchorPath}/${anchorId}/mentions`, {
    method: 'POST',
    headers,
    data: { nodeId: hidden, status: 'confirmed' },
  });
  expect(mention.ok()).toBe(true);
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await openResearchInspector(page);
  await page.getByLabel('名前または別名で検索').fill('一覧に表示する知識');
  const results = page.locator('.pg-knowledge-list li');
  await expect(results).toHaveCount(1);
  await expect(results).toContainText('一覧に表示する知識');
  const evidenceLink = page.getByRole('button', { name: '知識の根拠を表示', exact: true });
  const detail = page.getByRole('region', { name: persistenceLabels.nodeDetail });

  const detailPath = (url: URL) => url.pathname === `${path}/nodes/${hidden}`;
  const requestedDetail = page.waitForRequest(request => detailPath(new URL(request.url())));
  await evidenceLink.click();
  await requestedDetail;
  await expect(detail.getByRole('heading', { name: '絞り込み外の知識' })).toBeVisible();
  await showSubjectTab(page, '登場・参照');
  const linkedEvidence = page.getByRole('region', { name: persistenceLabels.nodeEvidence });
  await expect(linkedEvidence).toContainText('最初の本文。');
  await linkedEvidence.getByRole('button').first().click();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString().trim())).toBe('最初の本文。');
  await expect(detail.getByRole('heading', { name: '絞り込み外の知識' })).toBeVisible();
  await expect(page.getByRole('tab', { name: '登場・参照' })).toHaveAttribute('aria-selected', 'true');
  await results.getByRole('button', { name: /一覧に表示する知識/ }).click();

  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route(detailPath, async route => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response }).catch(() => undefined);
  });
  const lateRequest = page.waitForRequest(request => detailPath(new URL(request.url())));
  try {
    await evidenceLink.click();
    await lateRequest;
    await results.getByRole('button', { name: /一覧に表示する知識/ }).click();
    await expect(detail.getByRole('heading', { name: '一覧に表示する知識' })).toBeVisible();
  } finally {
    release();
  }
  await page.unrouteAll({ behavior: 'wait' });
  await expect(detail.getByRole('heading', { name: '一覧に表示する知識' })).toBeVisible();
  await expect(detail.getByRole('heading', { name: '絞り込み外の知識' })).toHaveCount(0);
});

// Coordinator wiring on the real workspace: document sessions, selection intents and the IME boundary through CodeMirror.

async function holdDocumentRead(
  page: Page,
  projectId: string,
  documentId: string,
): Promise<{ started: Promise<void>; release: () => void }> {
  const path = `/api/v1/persistence/projects/${projectId}/documents/${documentId}`;
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const seen = new Promise<void>(resolve => {
    started = resolve;
  });
  await page.route(
    url => url.pathname === path,
    async route => {
      if (route.request().method() !== 'GET') return route.continue();
      started();
      await gate;
      await route.continue();
    },
  );
  return { started: seen, release };
}

const outlineDocument = (page: Page, documentId: string) =>
  page.locator(`.pg-outline-item[data-document-id="${documentId}"] .pg-outline-document`);

preparedAuthorTest(
  "A to B to A on the real workspace restores each document's own unsent text and never mixes sessions",
  async ({ page, authorizeAuthor }) => {
    const { scene, second } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, 'Alpha.');
    const editor = manuscriptEditor(page);
    await editor.press('Control+End');
    await page.keyboard.insertText(' Alpha edit.');
    await expect(editor).toHaveText('Alpha. Alpha edit.');

    await outlineDocument(page, second.id).click();
    await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
    const secondBase = await readManuscriptMarkdown(page);
    expect(secondBase).not.toContain('Alpha');
    await editor.press('Control+End');
    await page.keyboard.insertText(' Beta edit.');
    await expect.poll(() => readManuscriptMarkdown(page)).toBe(`${secondBase} Beta edit.`);

    await outlineDocument(page, scene.id).click();
    await expect(page.getByRole('heading', { name: scene.title, exact: true })).toBeVisible();
    await expect(editor).toHaveText('Alpha. Alpha edit.');
    expect(await readManuscriptMarkdown(page)).toBe('Alpha. Alpha edit.');
    expect(new URL(page.url()).pathname).toContain(scene.id);

    await outlineDocument(page, second.id).click();
    await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
    await expect.poll(() => readManuscriptMarkdown(page)).toBe(`${secondBase} Beta edit.`);

    const drafts = await readPersistenceDrafts(page);
    const stored = (documentId: string) => drafts.find(draft => draft.documentId === documentId)?.markdown;
    expect(stored(scene.id)).toBe('Alpha. Alpha edit.');
    expect(stored(second.id)).toBe(`${secondBase} Beta edit.`);
  },
);

preparedAuthorTest(
  'a read for an older selection that arrives after a newer selection never replaces the newer document',
  async ({ page, authorizeAuthor }) => {
    const a = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, 'A manuscript.');
    const c = await createAdditionalScene(a.author.fetch, a.project.id, 'Scene C', 'c', 'C manuscript.');
    await page.reload();
    await authorizeAuthor('desktop', page, { continueCurrentPage: true });
    await openManuscriptScene(page, a.scene);
    const held = await holdDocumentRead(page, a.project.id, a.second.id);
    try {
      await outlineDocument(page, a.second.id).click();
      await held.started;
      await outlineDocument(page, c.id).click();
      await expect(page.getByRole('heading', { name: c.title, exact: true })).toBeVisible();
      await expect(manuscriptEditor(page)).toHaveText('C manuscript.');
      await test.step('E2E phase: synchronize superseded read', async () => {
        const late = page.waitForResponse(
          response => new URL(response.url()).pathname.endsWith(`/documents/${a.second.id}`) && response.request().method() === 'GET',
        );
        held.release();
        const response = await late;
        await response.finished();
        expect(response.ok()).toBe(true);
        await expect(page.getByRole('heading', { name: c.title, exact: true })).toBeVisible();
        await expect(manuscriptEditor(page)).toHaveText('C manuscript.');
        await expect(outlineDocument(page, c.id)).toHaveAttribute('aria-current', 'page');
        await expect(outlineDocument(page, a.second.id)).not.toHaveAttribute('aria-current', 'page');
      });
    } finally {
      held.release();
    }
  },
);

test('[TEST-UI-004-001] an IME composition that starts while the next manuscript loads keeps the current manuscript and its text', async ({
  page,
  authorizeAuthor,
}) => {
  const { project, scene, second } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, 'Before composing.');
  const editor = manuscriptEditor(page);
  const hold = await holdDocumentRead(page, project.id, second.id);
  const typed = 'Before composing. typed before composing.';
  try {
    await outlineDocument(page, second.id).click();
    await hold.started;
    await editor.press('Control+End');
    await page.keyboard.insertText(' typed before composing.');
    await editor.evaluate(element => element.dispatchEvent(new CompositionEvent('compositionstart', { data: 'にほん', bubbles: true })));
    hold.release();
    await expect(page.locator('.pg-editor-column').getByRole('alert')).toContainText('日本語入力の変換が完了していません');
    await expect(page.getByRole('heading', { name: scene.title, exact: true })).toBeVisible();
    await expect(editor).toHaveText(typed);
    await editor.evaluate(element => element.dispatchEvent(new CompositionEvent('compositionend', { data: '日本', bubbles: true })));
  } finally {
    hold.release();
  }
  await page.unrouteAll({ behavior: 'wait' });
  await outlineDocument(page, second.id).click();
  await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
  await outlineDocument(page, scene.id).click();
  await expect(page.getByRole('heading', { name: scene.title, exact: true })).toBeVisible();
  await expect(editor).toHaveText(typed);
});

preparedAuthorTest(
  "undo, redo and the cursor survive a document round trip only through the document's own session",
  async ({ page, authorizeAuthor }) => {
    const { scene, second } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, 'One.');
    const editor = manuscriptEditor(page);
    await editor.press('Control+End');
    await page.keyboard.insertText(' Two.');
    await page.keyboard.insertText(' Three.');
    await expect(editor).toHaveText('One. Two. Three.');
    await editor.press('Control+z');
    const afterUndo = await readManuscriptMarkdown(page);
    expect(afterUndo).not.toBe('One. Two. Three.');
    await editor.press('Control+Shift+z');
    await expect(editor).toHaveText('One. Two. Three.');
    await outlineDocument(page, second.id).click();
    await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
    await outlineDocument(page, scene.id).click();
    await expect(page.getByRole('heading', { name: scene.title, exact: true })).toBeVisible();
    await expect(editor).toHaveText('One. Two. Three.');
    await editor.press('Control+End');
    await page.keyboard.insertText(' Four.');
    await expect(editor).toHaveText('One. Two. Three. Four.');
    await editor.press('Control+z');
    await expect.poll(() => readManuscriptMarkdown(page)).not.toBe('One. Two. Three. Four.');
  },
);

preparedAuthorTest(
  'typed text and its evidence reach React at a bounded rate through the real editor, and the newest text is always shown',
  async ({ page, authorizeAuthor }) => {
    await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, '# Title\n\nBody text.');
    const editor = manuscriptEditor(page);
    await editor.focus();
    await editor.press('Control+Home');
    await editor.press('End');
    await page.evaluate(() => {
      const target = document.querySelector('.pg-document-list');
      const w = window as unknown as { __outlineMutations: number };
      w.__outlineMutations = 0;
      if (target)
        new MutationObserver(records => {
          w.__outlineMutations += records.length;
        }).observe(target, { subtree: true, childList: true, characterData: true });
    });
    const result = await page.evaluate(async () => {
      const started = performance.now();
      for (let index = 0; index < 60; index += 1) {
        document.execCommand('insertText', false, 'x');
        await new Promise(resolve => setTimeout(resolve, 8));
      }
      return performance.now() - started;
    });
    await expect.poll(() => readManuscriptMarkdown(page)).toBe(`# Title${'x'.repeat(60)}\n\nBody text.`);
    await expect(page.locator('.pg-document-list')).toContainText(`Title${'x'.repeat(60)}`);
    const mutations = await page.evaluate(() => (window as unknown as { __outlineMutations: number }).__outlineMutations);
    const keystrokes = 60;
    // Publishing per keystroke would mutate the outline at least once per keystroke; a bounded rate does so per interval.
    expect(mutations, `outline mutations during ${Math.round(result)}ms of typing`).toBeLessThan(keystrokes);
  },
);

preparedAuthorTest(
  'a 401 from the real transport stops unsent writes and the same author resumes with the same text',
  async ({ page, authorizeAuthor }) => {
    const { scene, second } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, 'Before.');
    await page.clock.install();
    const writes: string[] = [];
    page.on('request', request => {
      if (request.method() === 'PATCH' && request.url().includes(`/documents/${scene.id}`)) writes.push(request.url());
    });
    const editor = manuscriptEditor(page);
    await editor.press('Control+End');
    await page.keyboard.insertText(' Unsent edit.');
    await expect(editor).toHaveText('Before. Unsent edit.');
    await page.route(
      url => url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/auth/') && !url.pathname.includes('/oauth'),
      route =>
        route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Authentication required', code: 'UNAUTHORIZED' }),
        }),
    );
    // Background requests of the profile's panels can also observe the 401 first and hide the workspace; the click then
    // has nothing to act on. Either request reaching the single receiver is the case under test.
    await outlineDocument(page, second.id)
      .click({ timeout: 5_000 })
      .catch(() => undefined);
    await expect(page.getByRole('heading', { name: persistenceLabels.recheckSession })).toBeVisible();
    const before = writes.length;
    await test.step('E2E phase: advance blocked session timer and verify retained draft', async () => {
      await page.clock.fastForward(2500);
      expect(writes.length, 'no write is sent while the session is blocked').toBe(before);
      expect((await readPersistenceDrafts(page)).find(draft => draft.documentId === scene.id)?.markdown).toBe('Before. Unsent edit.');
    });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.getByRole('button', { name: '再試行', exact: true }).click({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: persistenceLabels.recheckSession })).toBeHidden();
    await expect(manuscriptEditor(page)).toHaveText('Before. Unsent edit.');
    await expectServerSaved(page);
    expect(writes.length).toBeGreaterThan(before);

    await test.step('an observed owner change preserves the old draft before releasing the old writer on reload', async () => {
      const heldWriters = () => page.evaluate(async () => (await navigator.locks.query()).held?.map(lock => lock.name) ?? []);
      const previousWriters = await heldWriters();
      expect(previousWriters).toHaveLength(1);
      const privateDraft = 'Before. Unsent edit. Old owner only.';
      await page.route('**/api/v1/persistence/projects/*/documents/*', route =>
        route.request().method() === 'PATCH' ? route.abort() : route.continue(),
      );
      await replaceManuscript(page, privateDraft);
      const oldDraft = (await readPersistenceDrafts(page)).find(draft => draft.documentId === scene.id && draft.markdown === privateDraft);
      expect(oldDraft).toBeDefined();

      // Keep the real PostgreSQL/OAuth fixture; change only the browser's confirmed session identity observation.
      await page.route('**/api/session', async route => {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        await route.fulfill({ response, json: { ...(await response.json()), userId: 'alternate-owner-fixture' } });
      });
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await expect(page.getByRole('alert').filter({ hasText: '認証された作者が変わりました' })).toBeVisible();
      expect(await heldWriters()).toEqual(previousWriters);
      expect(
        (await readPersistenceDrafts(page)).find(draft => draft.documentId === scene.id && draft.markdown === privateDraft),
      ).toBeDefined();
      await page.getByRole('button', { name: '下書きを保護して再読み込み' }).click();
      await expect(manuscriptEditor(page)).toHaveText('Before. Unsent edit.');
      await expect(manuscriptEditor(page)).toHaveAttribute('contenteditable', 'true');
      const newWriters = await heldWriters();
      expect(newWriters).toHaveLength(1);
      expect(newWriters).not.toEqual(previousWriters);
      expect(
        (await readPersistenceDrafts(page)).find(draft => draft.documentId === scene.id && draft.markdown === privateDraft),
      ).toBeDefined();
    });
  },
);

// Each feature of the workspace owns the reads it starts: one read per semantic scope, and a result that arrives
// after its key has changed is not shown.
async function seedOwnershipNodes(projectId: string, names: string[]): Promise<KnowledgeNodeId[]> {
  expect(databaseUrl, 'the browser acceptance server must use a disposable PostgreSQL database').toBeTruthy();
  const persistence = createPostgresPersistence(present(databaseUrl));
  const ids = names.map(() => crypto.randomUUID() as KnowledgeNodeId);
  try {
    await persistence.transaction(async transaction => {
      for (const [index, name] of names.entries()) {
        await transaction.saveKnowledgeNode({
          projectId: projectId as ProjectId,
          id: present(ids[index]),
          type: 'person',
          name,
          attributes: {},
          status: 'confirmed',
          expectedVersion: null,
        });
      }
    });
  } finally {
    await persistence.close();
  }
  return ids;
}

preparedAuthorTest(
  'selecting a Knowledge node reads its detail, its evidence and the project documents once',
  async ({ page, authorizeAuthor }) => {
    const fixture = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', `Feature ownership reads ${crypto.randomUUID()}`);
    const [nodeA] = await seedOwnershipNodes(fixture.project.id, ['Ownership A', 'Ownership B']);
    await page.reload();
    await authorizeAuthor('desktop', page, { continueCurrentPage: true });
    await openResearchInspector(page);
    await expect(page.locator('.pg-knowledge-list li')).toHaveCount(2);

    const projectApi = `/api/v1/persistence/projects/${fixture.project.id}`;
    const reads: string[] = [];
    const observe = (request: Request) => {
      if (request.method() !== 'GET') return;
      const { pathname } = new URL(request.url());
      if (pathname === `${projectApi}/nodes/${nodeA}`) reads.push('detail');
      else if (pathname === `${projectApi}/nodes/${nodeA}/evidence`) reads.push('evidence');
      else if (pathname === `${projectApi}/documents`) reads.push('documents');
    };
    page.on('request', observe);
    await page.locator('.pg-knowledge-list li').filter({ hasText: 'Ownership A' }).getByRole('button').first().click();
    await expect(
      page.getByRole('region', { name: persistenceLabels.nodeDetail }).getByRole('heading', { name: 'Ownership A', exact: true }),
    ).toBeVisible();
    await showSubjectTab(page, '登場・参照');
    await expect(page.getByRole('region', { name: persistenceLabels.nodeEvidence })).toContainText(
      'この知識にリンクされた根拠はありません。',
    );
    page.off('request', observe);
    test.info().annotations.push({ type: 'reads-on-node-selection', description: JSON.stringify(reads) });
    console.log(`reads on node selection: ${JSON.stringify(reads)}`);

    // The Knowledge feature reads the detail and the evidence of the node once, and the outline already holds the
    // documents, so the inspector asks for none.
    expect(reads.filter(read => read === 'detail')).toHaveLength(1);
    expect(reads.filter(read => read === 'evidence')).toHaveLength(1);
    expect(reads.filter(read => read === 'documents')).toHaveLength(0);
  },
);

preparedAuthorTest(
  'evidence that arrives for a node the author left is not shown for the node that is selected',
  async ({ page, authorizeAuthor }) => {
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Feature ownership late evidence ${crypto.randomUUID()}`,
    );
    const [nodeA, nodeB] = await seedOwnershipNodes(fixture.project.id, ['Late A', 'Late B']);
    await page.reload();
    await authorizeAuthor('desktop', page, { continueCurrentPage: true });
    await openResearchInspector(page);
    await expect(page.locator('.pg-knowledge-list li')).toHaveCount(2);

    const evidenceOfA = new RegExp(`/api/v1/persistence/projects/${fixture.project.id}/nodes/${nodeA}/evidence`);
    let release!: () => void;
    let held!: () => void;
    let markStaleAnswered!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const reached = new Promise<void>(resolve => {
      held = resolve;
    });
    const staleEvidenceResponse = new Promise<void>(resolve => {
      markStaleAnswered = resolve;
    });
    let settleStaleRequest!: (outcome: { kind: 'response'; response: Response } | { kind: 'failed'; error: string }) => void;
    const staleRequestOutcome = new Promise<{ kind: 'response'; response: Response } | { kind: 'failed'; error: string }>(resolve => {
      settleStaleRequest = resolve;
    });
    // The held answer for A names B in its mention link: if it were applied to the selection of B, B would show it.
    const staleBody = JSON.stringify({
      evidence: [
        {
          anchor: {
            id: crypto.randomUUID(),
            projectId: fixture.project.id,
            documentId: fixture.scene.id,
            revisionId: crypto.randomUUID(),
            fromUtf16: 0,
            toUtf16: 3,
            status: 'confirmed',
          },
          quote: 'STALE-QUOTE',
          mentions: [{ link: { id: crypto.randomUUID(), nodeId: nodeB, status: 'confirmed' }, node: null }],
          assertions: [],
        },
      ],
    });
    let heldRequest: Request | undefined;
    const hold = async (route: Route) => {
      heldRequest = route.request();
      held();
      await gate;
      await route.fulfill({ status: 200, contentType: 'application/json', body: staleBody }).finally(markStaleAnswered);
    };
    await page.route(evidenceOfA, hold);
    const observeStaleResponse = (response: Response) => {
      if (response.request() === heldRequest) settleStaleRequest({ kind: 'response', response });
    };
    const observeStaleFailure = (request: Request) => {
      if (request === heldRequest) settleStaleRequest({ kind: 'failed', error: request.failure()?.errorText ?? 'unknown failure' });
    };
    page.on('response', observeStaleResponse);
    page.on('requestfailed', observeStaleFailure);
    const list = page.locator('.pg-knowledge-list');
    await list.locator('li').filter({ hasText: 'Late A' }).getByRole('button').first().click();
    await reached;
    await list.locator('li').filter({ hasText: 'Late B' }).getByRole('button').first().click();
    await expect(
      page.getByRole('region', { name: persistenceLabels.nodeDetail }).getByRole('heading', { name: 'Late B', exact: true }),
    ).toBeVisible();
    await showSubjectTab(page, '登場・参照');
    await expect(page.getByRole('region', { name: persistenceLabels.nodeEvidence })).toContainText('Late Bの根拠');
    await test.step('E2E phase: deliver stale evidence and assert selected node', async () => {
      expect(heldRequest).toBeDefined();
      release();
      const outcome = await staleRequestOutcome;
      if (outcome.kind === 'response') {
        expect(await outcome.response.finished()).toBeNull();
        expect(outcome.response.ok()).toBe(true);
        await staleEvidenceResponse;
      } else {
        // Selection may abort the obsolete read before the deliberately delayed answer is delivered.
        expect(outcome.error).toMatch(/ABORTED/u);
      }
      const evidence = page.getByRole('region', { name: persistenceLabels.nodeEvidence });
      await expect(evidence).toContainText('Late Bの根拠');
      await expect(evidence).not.toContainText('STALE-QUOTE');
      page.off('response', observeStaleResponse);
      page.off('requestfailed', observeStaleFailure);
      await page.unroute(evidenceOfA, hold);
    });
  },
);

async function holdRevisionHistory(page: Page, matches: (url: URL) => boolean) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const hold = async (route: Route) => {
    await gate;
    // End the test-owned route only at cleanup; assertions require the product to abandon it first.
    await route.abort().catch(() => undefined);
  };
  await page.route(matches, hold);
  return async () => {
    release();
    await page.unroute(matches, hold);
  };
}

preparedAuthorTest(
  'closing the Revision history abandons the page that is still on its way and shows nothing for it',
  async ({ page, authorizeAuthor }) => {
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Feature ownership revision abort ${crypto.randomUUID()}`,
    );
    const revisionsUrl = `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.id}/revisions`;
    const abandoned: string[] = [];
    page.on('requestfailed', request => {
      if (new URL(request.url()).pathname === revisionsUrl) abandoned.push(request.failure()?.errorText ?? '');
    });
    // Never give the product an answer before it has closed the history and aborted the read.
    const matches = ({ pathname }: URL) => pathname === revisionsUrl;
    const release = await holdRevisionHistory(page, matches);
    try {
      await Promise.all([page.waitForRequest(request => matches(new URL(request.url())), { timeout: 4_000 }), openRevisionHistory(page)]);
      await expect(page.getByRole('status').filter({ hasText: 'Revision履歴を読み込んでいます。' })).toBeVisible();
      await page.getByRole('button', { name: persistenceLabels.revisionHistory, exact: true }).click();
      await expect(page.getByRole('region', { name: persistenceLabels.revisionHistory, exact: true })).toHaveCount(0);
      await expect.poll(() => abandoned.length).toBeGreaterThan(0);
      expect(abandoned[0]).toMatch(/ABORTED/u);
      await expect(page.getByRole('status').filter({ hasText: 'Revision履歴を読み込んでいます。' })).toHaveCount(0);
    } finally {
      await release();
    }
  },
);

preparedAuthorTest(
  "a Knowledge write that finishes after the author selected another node does not cancel the new selection's reads",
  async ({ page, authorizeAuthor }) => {
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `Feature ownership stale write ${crypto.randomUUID()}`,
    );
    const [nodeA, nodeB] = await seedOwnershipNodes(fixture.project.id, ['Write A', 'Write B']);
    await page.reload();
    await authorizeAuthor('desktop', page, { continueCurrentPage: true });
    await openResearchInspector(page);
    const list = page.locator('.pg-knowledge-list');
    await expect(list.locator('li')).toHaveCount(2);
    const detail = page.getByRole('region', { name: persistenceLabels.nodeDetail });

    await list.locator('li').filter({ hasText: 'Write A' }).getByRole('button').first().click();
    await expect(detail.getByRole('heading', { name: 'Write A', exact: true })).toBeVisible();
    await detail.locator('summary').filter({ hasText: '別名を追加' }).click();
    await detail.getByLabel('別名候補', { exact: true }).fill('late alias');

    const projectApi = `/api/v1/persistence/projects/${fixture.project.id}`;
    let releaseWrite!: () => void;
    let writeHeld!: () => void;
    const writeGate = new Promise<void>(resolve => {
      releaseWrite = resolve;
    });
    const writeReached = new Promise<void>(resolve => {
      writeHeld = resolve;
    });
    let heldWrite: Request | undefined;
    await page.route(
      url => url.pathname === `${projectApi}/nodes/${nodeA}/aliases`,
      async route => {
        heldWrite = route.request();
        writeHeld();
        await writeGate;
        await route.continue();
      },
    );
    let releaseRead!: () => void;
    let readHeld!: () => void;
    const readGate = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    const readReached = new Promise<void>(resolve => {
      readHeld = resolve;
    });
    await detail.getByRole('button', { name: '別名候補を追加' }).click();
    await writeReached;

    // The author moves to B while A's write is on its way, and B's own detail read is still waiting.
    await page.route(
      url => url.pathname === `${projectApi}/nodes/${nodeB}`,
      async route => {
        readHeld();
        await readGate;
        await route.continue();
      },
    );
    await list.locator('li').filter({ hasText: 'Write B' }).getByRole('button').first().click();
    await readReached;
    const readsOfA: string[] = [];
    page.on('request', request => {
      const { pathname } = new URL(request.url());
      if (request.method() === 'GET' && pathname.startsWith(`${projectApi}/nodes/${nodeA}`)) readsOfA.push(pathname);
    });
    // A's write succeeds now. It was sent, so it is kept; it must not abandon B's read or start reads of A.
    await test.step('E2E phase: complete old-node write while new-node read waits', async () => {
      expect(heldWrite?.method()).toBe('POST');
      const writeResponse = page.waitForResponse(response => response.request() === heldWrite);
      releaseWrite();
      const response = await writeResponse;
      expect(response.status()).toBe(201);
      expect(await response.finished()).toBeNull();
    });
    releaseRead();
    await expect(page.getByRole('status').filter({ hasText: '知識詳細を読み込んでいます。' })).toHaveCount(0);
    await showSubjectTab(page, '登場・参照');
    await expect(page.getByRole('region', { name: persistenceLabels.nodeEvidence })).toContainText(
      'この知識にリンクされた根拠はありません。',
    );
    expect(readsOfA).toEqual([]);
  },
);

preparedAuthorTest(
  'a Revision history page that was waiting when the session was lost is gone after the same author resumes',
  async ({ page, authorizeAuthor }) => {
    const { second } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, 'Before.');
    const revisionsUrl = (url: URL) => /\/documents\/[^/]+\/revisions$/u.test(url.pathname);
    const release = await holdRevisionHistory(page, revisionsUrl);
    try {
      await Promise.all([
        page.waitForRequest(request => revisionsUrl(new URL(request.url())), { timeout: 4_000 }),
        openRevisionHistory(page),
      ]);
      await expect(page.getByRole('status').filter({ hasText: 'Revision履歴を読み込んでいます。' })).toBeVisible();
      // The session is lost while that page is still waiting; the answer for it never arrives.
      const expire = (route: Route) =>
        route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Authentication required', code: 'UNAUTHORIZED' }),
        });
      const apiUrl = (url: URL) =>
        url.pathname.startsWith('/api/') &&
        !url.pathname.startsWith('/api/auth/') &&
        !url.pathname.includes('/oauth') &&
        !revisionsUrl(url);
      await page.route(apiUrl, expire);
      await outlineDocument(page, second.id)
        .click({ timeout: 5_000 })
        .catch(() => undefined);
      await expect(page.getByRole('heading', { name: persistenceLabels.recheckSession })).toBeVisible();
      await page.unroute(apiUrl, expire);
      await page.getByRole('button', { name: '再試行', exact: true }).click({ timeout: 15_000 });
      await expect(page.getByRole('heading', { name: persistenceLabels.recheckSession })).toBeHidden();
      // The same author resumed on the same document and head. The list that waited for the lost session is not
      // left open and loading; the waiting request was abandoned, so a new read can proceed.
      await expect(page.getByRole('status').filter({ hasText: 'Revision履歴を読み込んでいます。' })).toHaveCount(0);
      await expect(page.getByRole('region', { name: persistenceLabels.revisionHistory, exact: true })).toHaveCount(0);
    } finally {
      await release();
    }
    await openRevisionHistory(page);
    await expect(page.getByRole('region', { name: persistenceLabels.revisionHistory, exact: true })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Revision履歴を読み込んでいます。' })).toHaveCount(0);
  },
);

preparedAuthorTest(
  'refreshing the work list finds a work updated between pages and keeps the selection and the draft',
  async ({ page, authorizeAuthor }) => {
    const setup = await authorizeAuthor('desktop', page, { apiSetupOnly: true });
    const seed = async (title: string) => (await seedWritingProject(setup.fetch, setup.origin, title, '本文。')).project;
    const newest = await seed(`一覧先頭 ${crypto.randomUUID()}`);
    const older = await seed(`一覧後続 ${crypto.randomUUID()}`);
    const updated = await seed(`途中更新 ${crypto.randomUUID()}`);
    let moved = false;
    let held: Promise<void> | undefined;
    await page.route(
      url => url.pathname === '/api/v1/persistence/projects',
      async route => {
        if (route.request().method() !== 'GET') return route.continue();
        const cursor = new URL(route.request().url()).searchParams.get('cursor');
        // After the update the work sorts ahead of the cursor, so the continuation no longer returns it.
        const body = cursor
          ? { projects: [older], nextCursor: moved ? null : 'after-older' }
          : { projects: moved ? [updated, newest] : [newest], nextCursor: moved ? 'after-newest' : 'after-first' };
        if (cursor === 'after-first') moved = true;
        if (cursor) await held;
        return route.fulfill({ json: body });
      },
    );
    const fixture = await createOAuthWritingFixture(
      authorizeAuthor,
      page,
      'desktop',
      `一覧再読込 ${crypto.randomUUID()}`,
      '保存済みの本文。',
    );

    const outline = page.locator('[data-workspace-panel="outline"]');
    const works = outline.getByLabel('作品', { exact: true });
    const option = (id: string) => works.locator(`option[value="${id}"]`);
    await outline.getByRole('button', { name: persistenceLabels.loadProjects, exact: true }).click();
    await outline.getByRole('button', { name: persistenceLabels.loadMoreProjects, exact: true }).click();
    await expect(option(older.id)).toHaveCount(1);
    await expect(option(updated.id)).toHaveCount(0);
    await replaceManuscript(page, '未保存の下書き。');

    await outline.getByRole('button', { name: '作品一覧を最新にする', exact: true }).click();
    await expect(option(updated.id)).toHaveCount(1);
    await expect(option(older.id)).toHaveCount(0);
    await expect(works).toHaveValue(fixture.project.id);
    await expect(option(fixture.project.id)).toHaveCount(1);
    await expect.poll(() => readManuscriptMarkdown(page)).toBe('未保存の下書き。');

    // A refresh while a continuation is pending abandons it; its late response is not adopted.
    let release!: () => void;
    held = new Promise<void>(resolve => {
      release = resolve;
    });
    await outline.getByRole('button', { name: persistenceLabels.loadMoreProjects, exact: true }).click();
    await expect(outline.getByRole('button', { name: '作品一覧を読み込み中', exact: true })).toBeVisible();
    await outline.getByRole('button', { name: '作品一覧を最新にする', exact: true }).click();
    await expect(outline.getByRole('button', { name: persistenceLabels.loadMoreProjects, exact: true })).toBeEnabled();
    release();
    held = undefined;
    await expect(option(older.id)).toHaveCount(0);

    await outline.getByRole('button', { name: persistenceLabels.loadMoreProjects, exact: true }).click();
    await expect(option(older.id)).toHaveCount(1);
    await expect(option(updated.id)).toHaveCount(1);
  },
);

preparedAuthorTest(
  'Knowledge and Story lists reach one subject detail, walk relations back, and keep same-named subjects apart',
  async ({ page, authorizeAuthor }) => {
    const fixture = await seedOAuthWritingFixture(
      authorizeAuthor,
      'desktop',
      `Subject reference ${crypto.randomUUID()}`,
      '蒼井が港を歩く。',
    );
    const projectId = fixture.project.id;
    const aoi = crypto.randomUUID() as KnowledgeNodeId;
    const ren = crypto.randomUUID() as KnowledgeNodeId;
    const persistence = createPostgresPersistence(present(databaseUrl));
    try {
      await persistence.transaction(async transaction => {
        for (const [id, name, attributes] of [
          [aoi, '蒼井', { storyEntityId: 'char-aoi' }],
          [ren, '蓮', {}],
        ] as const)
          await transaction.saveKnowledgeNode({
            projectId: projectId as ProjectId,
            id,
            type: 'person',
            name,
            attributes,
            status: 'confirmed',
            expectedVersion: null,
          });
        await transaction.saveKnowledgeRelation({
          projectId: projectId as ProjectId,
          id: crypto.randomUUID() as KnowledgeRelationId,
          sourceId: aoi,
          targetId: ren,
          type: '幼なじみ',
          attributes: {},
          validity: {},
          status: 'confirmed',
          expectedVersion: null,
        });
      });
    } finally {
      await persistence.close();
    }
    // A linked entity, and another person of the same name that nothing associates with Knowledge.
    const seeds = [
      ...['char-aoi', 'char-other'].map(
        id => ['story.entities.create', { type: 'character', id, name: '蒼井', operationId: `seed-${id}` }] as const,
      ),
      [
        'story.entities.create',
        { type: 'thread', id: 'thread-aoi', name: '蒼井の伏線', keywords: ['蒼井'], operationId: 'seed-thread-aoi' },
      ] as const,
      // The manuscript term of a Knowledge node exists once the author links the node to a reference document.
      ['search.terms.linkKnowledge', { knowledgeId: aoi, targetPath: `documents/${fixture.scene.id}.md` }] as const,
    ];
    for (const [action, input] of seeds) {
      const created = await fixture.author.fetch(`/api/projects/${projectId}/actions/${action}`, { method: 'POST', data: { input } });
      expect(created.ok(), await created.text()).toBe(true);
      const { changeSets } = (await created.json()) as { changeSets: Array<{ id: string }> };
      const path = `/api/v1/persistence/projects/${projectId}/changesets/${present(changeSets[0]).id}`;
      const proposed = await fixture.author.fetch(path);
      expect(proposed.ok(), await proposed.text()).toBe(true);
      const { changeSet } = (await proposed.json()) as { changeSet: { version: number } };
      const approval = await fixture.author.fetch(`${path}/approve`, { method: 'POST', data: { expectedVersion: changeSet.version } });
      expect(approval.ok(), await approval.text()).toBe(true);
      const { changeSet: approved } = (await approval.json()) as { changeSet: { version: number } };
      const applied = await fixture.author.fetch(`${path}/apply`, { method: 'POST', data: { expectedVersion: approved.version } });
      expect(applied.ok(), await applied.text()).toBe(true);
    }

    await openWritingProject(authorizeAuthor, page, 'desktop', fixture.project, fixture.scene);
    await openResearchInspector(page);
    const detail = page.getByRole('region', { name: persistenceLabels.nodeDetail });
    const knowledgeList = page.locator('.pg-knowledge-list');
    const storyList = page.getByRole('region', { name: 'Storyの人物・設定' });
    const tabs = page.getByRole('tablist', { name: '対象の情報' });

    await page.getByRole('button', { name: persistenceLabels.read, exact: true }).click();
    await page.getByRole('button', { name: '蒼井、用語を開く', exact: true }).click();
    await expect(detail.getByRole('heading', { name: '蒼井', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '用語の参照文書を開く' })).toBeVisible();
    await page.getByRole('button', { name: persistenceLabels.backToEditing, exact: true }).click();

    await storyList.getByRole('button', { name: /知識と関連あり/u }).click();
    await expect(detail.getByRole('heading', { name: '蒼井', exact: true })).toBeVisible();
    await expect(page.locator(`[data-subject-kind="knowledge"][data-subject-id="${aoi}"]`)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Story「蒼井」' })).toBeVisible();

    await knowledgeList.getByRole('button', { name: /蒼井/u }).click();
    await showSubjectTab(page, '関係');
    await detail.getByRole('button', { name: /関係先の詳細を表示: 蓮/u }).click();
    await detail.getByRole('button', { name: 'この知識の詳細へ移る' }).click();
    await expect(detail.getByRole('heading', { name: '蓮', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '前の対象へ戻る' }).click();
    await expect(detail.getByRole('heading', { name: '蒼井', exact: true })).toBeVisible();
    await expect(tabs.getByRole('tab', { name: '関係' })).toHaveAttribute('aria-selected', 'true');
    await tabs.getByRole('tab', { name: '関係' }).press('ArrowRight');
    await expect(tabs.getByRole('tab', { name: '登場・参照' })).toBeFocused();
    await expect(detail.getByRole('heading', { name: '別名' })).toBeHidden();
    await expect(manuscriptEditor(page)).toBeVisible();

    await storyList.getByRole('button', { name: /^蒼井\s+人物.*Storyのみ$/u }).click();
    const storyOnly = page.getByRole('region', { name: 'Story「蒼井」' });
    await expect(storyOnly).toContainText('出所: Story');
    await expect(page.getByText('関連付けられた知識はありません（Storyのみ）。')).toBeVisible();
    await expect(detail).toHaveCount(0);

    await storyOnly.getByRole('button', { name: '作品の設定で編集' }).click();
    const inspector = page.locator('[data-reference-panel="module:story.inspector"]');
    await expect(inspector.getByRole('region', { name: '選択した項目' })).toBeVisible();
    await inspector.getByRole('button', { name: '設定項目を作る', exact: true }).click();
    const creation = inspector.getByRole('region', { name: '設定項目の作成' });
    const editing = inspector.getByRole('region', { name: '項目の編集' });
    await expect(creation).toBeVisible();
    await expect(editing).toBeVisible();
    // Project the member's session and server action catalog through the existing UI permission boundary.
    const sessionPath = '**/api/session';
    const actionsPath = `**/api/projects/${projectId}/actions`;
    await page.route(sessionPath, async route => {
      const response = await route.fetch();
      const session = (await response.json()) as Record<string, unknown>;
      const principal = { role: 'member', createProjects: false, projects: [{ projectId, permissions: ['read'] }] };
      await route.fulfill({ response, json: { ...session, principal } });
    });
    await page.route(actionsPath, async route => {
      const response = await route.fetch();
      const result = (await response.json()) as { actions: Array<{ effect: string }> };
      await route.fulfill({ response, json: { ...result, actions: result.actions.filter(action => action.effect === 'read') } });
    });
    const recheckSession = () => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await recheckSession();
    // Session revalidation closes the transient reference panel before the new authority is known.
    await expect(inspector).toHaveCount(0);
    await expect(storyOnly).toBeVisible();
    await expect(storyOnly.getByRole('button', { name: '作品の設定で編集' })).toHaveCount(0);
    // A member may still open the same Story panel via the normal workspace panel menu.
    await openWorkspacePanelMenu(page);
    const actionCatalog = page.waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${projectId}/actions`);
    await page.locator('.st-workspace-panel-menu').getByRole('button', { name: '作品の設定を表示', exact: true }).click();
    expect((await actionCatalog).ok()).toBe(true);
    const memberInspector = page.locator('[data-workspace-panel="module:story.inspector"]');
    await memberInspector.getByRole('combobox', { name: '作品の設定項目' }).selectOption('char-other');
    await expect(memberInspector.getByRole('region', { name: '選択した項目' })).toBeVisible();
    await expect(memberInspector.getByRole('region', { name: '設定項目の作成' })).toBeHidden();
    await expect(memberInspector.getByRole('region', { name: '項目の編集' })).toBeHidden();
    await expect(memberInspector.getByRole('button', { name: /設定項目を作る|作成フォームを閉じる/u })).toBeHidden();
    await memberInspector.getByText('元データを見る', { exact: true }).click();
    await expect(memberInspector.locator('pre').filter({ hasText: '蒼井' }).first()).toBeVisible();
    await memberInspector.getByRole('button', { name: '「蒼井」を知識と根拠で開く' }).click();
    await expect(storyOnly).toBeVisible();
    await expect(storyOnly.getByRole('button', { name: '作品の設定で編集' })).toHaveCount(0);
    await page.unroute(sessionPath);
    await page.unroute(actionsPath);
    await recheckSession();
    // The transient Knowledge reference is closed on revalidation, revealing the placed Story panel.
    await expect(memberInspector.getByRole('button', { name: '設定項目を作る', exact: true })).toBeVisible();
    await expect(memberInspector.getByRole('region', { name: '項目の編集' })).toBeVisible();
    await page.getByRole('tab', { name: '知識と根拠', exact: true }).click();
    await storyList.getByRole('button', { name: /^蒼井\s+人物.*Storyのみ$/u }).click();
    await showSubjectTab(page, '概要');
    await expect(storyOnly.getByRole('button', { name: '作品の設定で編集' })).toBeVisible();
    await expect(inspector).toHaveCount(0);
    await expect(storyOnly).toBeVisible();

    await storyList.getByRole('button', { name: /蒼井の伏線/u }).click();
    await showSubjectTab(page, '登場・参照');
    const thread = page.getByRole('region', { name: '伏線の経過' });
    await thread.getByRole('button', { name: '経過を確認' }).click();
    const sceneLink = thread.getByRole('button', { name: /^場面「.*」の原稿を開く$/u }).first();
    await expect(sceneLink).toBeEnabled();
    await sceneLink.click();
    await expect(manuscriptEditor(page)).toBeVisible();
  },
);
