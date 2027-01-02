import { createHash } from 'node:crypto';
import type { DocumentId, ProjectId, RevisionId } from '@codexia/persistence-contracts';
import { createPostgresPersistence } from '@codexia/persistence-postgres';
import type { Page, Request, Route } from '@playwright/test';
import { persistenceLabels } from '../../app/src/persistence/labels.js';
import { type AuthorSession, expect, test } from './author-oauth-fixture';
import { workspaceHeading } from './author-oauth-server';
import {
  createOAuthWritingFixture,
  createWorkFromLibrary,
  expectDeviceDraft,
  expectServerSaved,
  manuscriptEditor,
  openLibrary,
  openWorkspacePanelMenu,
  readManuscriptMarkdown,
  replaceManuscript,
  requestWorkspaceCommand,
  useLayoutControl,
} from './postgres-fixture';

const databaseUrl = process.env.CODEXIA_E2E_DATABASE_URL;
const originalMarkdown = '最初の本文。\n次の文章です。';

async function proposeNode(author: AuthorSession, projectId: string, label: string, id = crypto.randomUUID()) {
  const projectResponse = await author.fetch(`/api/v1/persistence/projects/${projectId}`);
  expect(projectResponse.ok(), await projectResponse.text()).toBe(true);
  const { project } = (await projectResponse.json()) as { project: { version: number } };
  const response = await author.fetch(`/api/v1/persistence/projects/${projectId}/changesets`, {
    method: 'POST',
    headers: { Origin: author.origin, 'Idempotency-Key': crypto.randomUUID() },
    data: {
      projectVersion: project.version,
      operations: [
        {
          type: 'knowledge.node.save',
          command: {
            projectId,
            id,
            type: 'person',
            name: label,
            attributes: { source: 'acceptance' },
            status: 'proposed',
            expectedVersion: null,
          },
        },
      ],
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  const result = (await response.json()) as { changeSet: { id: string } };
  return { id, changeSetId: result.changeSet.id };
}

/** A record left by the removed proposal path; the author only reads it as history. */
async function seedProposalHistory(projectId: string, message: string) {
  const id = crypto.randomUUID();
  const operation = {
    id: crypto.randomUUID(),
    generation: 0,
    projectId,
    baseProjectVersion: 1,
    effect: 'metadata',
    reads: [],
    writes: [{ path: `meta/review-feed/${id}.yaml`, revision: null, content: 'status: proposed\n' }],
    message,
  };
  const proposal = { id, snapshot: { projectId, projectVersion: 1 }, operations: [operation], source: 'author' };
  const persistence = createPostgresPersistence(databaseUrl as string);
  try {
    await persistence.transaction(tx =>
      tx.saveModuleRecord({
        projectId: projectId as ProjectId,
        moduleId: 'core.authority.proposals',
        key: `proposal:${id}`,
        value: { proposal, state: 'proposed', approvedOperationIds: [], applications: [], appliedOperationIds: [], stale: false },
        expectedVersion: null,
      }),
    );
  } finally {
    await persistence.close();
  }
  return id;
}

async function proposeMerge(author: AuthorSession, projectId: string) {
  const sourceId = crypto.randomUUID();
  const targetId = crypto.randomUUID();
  const origin = author.origin;
  for (const [id, name] of [
    [sourceId, '統合元人物'],
    [targetId, '統合先人物'],
  ]) {
    const saved = await author.fetch(`/api/v1/persistence/projects/${projectId}/nodes/${id}`, {
      method: 'PUT',
      headers: { Origin: origin },
      data: { type: 'person', name, attributes: { createdFor: 'native-merge-review' }, status: 'confirmed', expectedVersion: null },
    });
    expect(saved.ok(), await saved.text()).toBe(true);
  }
  const projectResponse = await author.fetch(`/api/v1/persistence/projects/${projectId}`);
  expect(projectResponse.ok(), await projectResponse.text()).toBe(true);
  const { project } = (await projectResponse.json()) as { project: { version: number } };
  const previewResponse = await author.fetch(`/api/projects/${projectId}/actions/core.knowledge.merge.preview`, {
    method: 'POST',
    headers: { Origin: origin },
    data: { input: { sourceId, targetId, projectVersion: project.version } },
  });
  expect(previewResponse.ok(), await previewResponse.text()).toBe(true);
  const preview = (await previewResponse.json()) as { ok: true; data: { previewDigest: string; projectVersion: number } };
  const proposalResponse = await author.fetch(`/api/projects/${projectId}/actions/core.knowledge.merge.propose`, {
    method: 'POST',
    headers: { Origin: origin },
    data: {
      input: {
        sourceId,
        targetId,
        projectVersion: preview.data.projectVersion,
        previewDigest: preview.data.previewDigest,
        idempotencyKey: crypto.randomUUID(),
      },
    },
  });
  expect(proposalResponse.ok(), await proposalResponse.text()).toBe(true);
  const proposal = (await proposalResponse.json()) as { ok: true; data: { changeSet: { id: string; version: number } } };
  return { sourceId, targetId, preview, changeSet: proposal.data.changeSet };
}

async function openReview(page: Page) {
  const menu = page.locator('.st-workspace-panel-menu > summary');
  const panelMenu = page.locator('.st-workspace-panel-menu');
  const show = page.getByRole('button', { name: '提案レビューを表示' });
  if (!(await show.isVisible())) await openWorkspacePanelMenu(page);
  if (await show.count()) await show.click();
  if (await panelMenu.evaluate((element: HTMLDetailsElement) => element.open)) await menu.click();
  await expect(panelMenu).not.toHaveAttribute('open', '');
  await expect(page.getByRole('heading', { name: persistenceLabels.changeProposals, exact: true })).toBeVisible();
}

async function returnToEditor(page: Page) {
  await useLayoutControl(page, '執筆');
}

test('[TEST-CORE-002-001] desktop native author review keeps approval separate from apply and preserves the manuscript', async ({
  page,
  authorizeAuthor,
}) => {
  expect(databaseUrl, 'native review browser checks require the disposable PostgreSQL fixture').toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, scene, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Native review desktop',
    originalMarkdown,
  );
  const proposal = await proposeNode(author, project.id, 'レビュー対象 desktop');

  // Keep the manuscript dirty and recoverable while the native review refreshes projections.
  await page.route(`**/api/v1/persistence/projects/${project.id}/documents/${scene.id}`, async route => {
    if (route.request().method() === 'PATCH') await route.abort();
    else await route.continue();
  });
  const editor = manuscriptEditor(page);
  const draft = '提案レビュー中も保持する未保存の原稿😀';
  await replaceManuscript(page, draft);
  await expectDeviceDraft(page, draft);

  await page.keyboard.press('Control+Shift+P');
  const commandSearch = page.getByRole('dialog');
  // Search shares the toolbar button's condition: history stays closed while the manuscript is unsaved.
  await commandSearch.getByRole('textbox').fill('Revision履歴');
  await expect(commandSearch.locator('[data-command-id="WRT-02.A"]')).toBeDisabled();
  await commandSearch.getByRole('textbox').fill('提案一覧');
  await commandSearch.locator('[data-command-id="REV-01.A"]').press('Enter');
  await expect(page.locator('.native-changeset-card')).toContainText(proposal.changeSetId);
  await expect(page.locator('.native-changeset-card')).toContainText(proposal.id);
  await expect(page.locator('.native-changeset-card')).toContainText('"expectedVersion": null');
  const review = page.getByRole('region', { name: persistenceLabels.changeProposals });
  const confirmed = review.getByRole('status', { name: '提案の操作結果' });
  await expect(
    review
      .getByRole('region', { name: '未確認', exact: true })
      .locator('.native-changeset-select[data-status=proposed]')
      .filter({ hasText: proposal.changeSetId }),
  ).toHaveCount(1);
  await expect(confirmed).toBeEmpty();
  const priorRegion = await confirmed.evaluateHandle(node => node);
  await page.getByRole('button', { name: persistenceLabels.approve }).click();
  await expect(page.locator('.native-changeset-card')).toContainText('承認済み・未適用');
  await expect(confirmed).toHaveText('承認を確認しました。適用は別の明示操作です。');
  expect(await confirmed.evaluate((node, prior) => node === prior, priorRegion)).toBe(true);
  const approved = await author.fetch(`/api/v1/persistence/projects/${project.id}/changesets/${proposal.changeSetId}`);
  expect(approved.ok()).toBe(true);
  const { changeSet: approvedChangeSet } = (await approved.json()) as { changeSet: { status: string; version: number } };
  expect(approvedChangeSet.status).toBe('approved');
  await expect(
    review
      .getByRole('region', { name: '承認済み・適用待ち', exact: true })
      .locator('.native-changeset-select[data-status=approved]')
      .filter({ hasText: proposal.changeSetId }),
  ).toHaveCount(1);
  expect(Number.isInteger(approvedChangeSet.version)).toBe(true);
  const beforeApply = await author.fetch(`/api/v1/persistence/projects/${project.id}/nodes?limit=100`);
  expect(beforeApply.status()).toBe(200);
  expect(((await beforeApply.json()) as { nodes: Array<{ id: string }> }).nodes.some(node => node.id === proposal.id)).toBe(false);

  const applyPath = `**/api/v1/persistence/projects/${project.id}/changesets/${proposal.changeSetId}/apply`;
  const applyVersions: number[] = [];
  let simulatedLoss = true;
  await page.route(applyPath, async route => {
    applyVersions.push((JSON.parse(route.request().postData() ?? '{}') as { expectedVersion: number }).expectedVersion);
    if (simulatedLoss) {
      simulatedLoss = false;
      await route.abort();
    } else await route.continue();
  });
  await page.getByRole('button', { name: persistenceLabels.applyApproved }).click();
  await expect(review.getByRole('alert')).toContainText('適用receiptはまだ確認できません。再試行は同じChangeSet versionで行います。');
  await expect(confirmed).toBeEmpty();
  // The unknown outcome is read again before the same version can be retried.
  await expect(page.getByRole('button', { name: persistenceLabels.applyApproved })).toBeDisabled();
  await review.getByRole('button', { name: '最新状態を再確認' }).click();
  await page.getByRole('button', { name: persistenceLabels.applyApproved }).click();
  await expect(page.getByRole('region', { name: persistenceLabels.applyReceipt })).toBeVisible();
  await review.getByText('操作の記録・技術詳細', { exact: true }).click();
  const audit = review.getByRole('region', { name: '変更操作の記録' });
  await expect(audit).toContainText('作者');
  await expect(page.locator('.native-changeset-card').getByText('適用済み', { exact: true })).toHaveCount(1);
  for (const label of ['結果', '作成日時', '操作', '対象']) {
    await expect(audit.getByText(label, { exact: true })).toHaveCount(0);
  }
  await expect(audit).toContainText('適用日時');
  await expect(audit).toContainText('変更記録の版');
  await page.getByText('変更監査ログ', { exact: true }).click();
  const auditLog = page.getByRole('region', { name: '保存済みの変更監査ログ' });
  const appliedRecord = auditLog.getByRole('listitem').filter({ hasText: proposal.id });
  await expect(auditLog.getByText(/確定した変更を表示します/)).toBeVisible();
  await expect(appliedRecord).not.toContainText('適用済み');
  await expect(appliedRecord).toContainText('作者');
  // The card names the document; identifiers stay in the closed record details.
  const documentRecord = auditLog.getByRole('listitem').filter({ hasText: scene.id }).first();
  await expect(documentRecord).toContainText(`現在の文書名「${scene.title}（シーン）`);
  await expect(documentRecord).not.toContainText(scene.id, { useInnerText: true });
  await documentRecord.getByText('記録の詳細').click();
  await expect(documentRecord).toContainText(`document: ${scene.id}`, { useInnerText: true });
  await appliedRecord.getByText('記録の詳細').click();
  await expect(appliedRecord).toContainText(proposal.id, { useInnerText: true });
  await appliedRecord.getByRole('button', { name: '変更の詳細を確認' }).click();
  await expect(page.locator('.native-changeset-card')).toContainText(proposal.changeSetId);
  expect(applyVersions).toEqual([approvedChangeSet.version, approvedChangeSet.version]);
  const afterApply = await author.fetch(`/api/v1/persistence/projects/${project.id}/nodes?limit=100`);
  expect(afterApply.status()).toBe(200);
  expect(((await afterApply.json()) as { nodes: Array<{ id: string }> }).nodes.some(node => node.id === proposal.id)).toBe(true);
  await returnToEditor(page);
  await expect(editor).toBeVisible();
  await expect(editor).toHaveText(draft);
  const document = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents/${scene.id}`);
  const stored = (await document.json()) as { document: { version: number }; revision: { markdown: string } };
  expect(stored.revision.markdown).not.toContain(draft);

  // The log names a document as it is now: after a rename, and by identifier once it is no longer listed.
  const documentPath = `/api/v1/persistence/projects/${project.id}/documents/${scene.id}`;
  const headers = { Origin: author.origin };
  const renamed = await author.fetch(`${documentPath}/metadata`, {
    method: 'PATCH',
    headers,
    data: { title: '改名した場面', expectedVersion: stored.document.version },
  });
  expect(renamed.ok(), await renamed.text()).toBe(true);
  const openAuditLog = async () => {
    await page.reload();
    await openReview(page);
    await page.getByText('変更監査ログ', { exact: true }).click();
  };
  await openAuditLog();
  await expect(auditLog.getByRole('listitem').first()).toContainText('現在の文書名「改名した場面（シーン）');
  const version = ((await (await author.fetch(documentPath)).json()) as { document: { version: number } }).document.version;
  const removed = await author.fetch(documentPath, { method: 'DELETE', headers, data: { expectedVersion: version } });
  expect(removed.ok(), await removed.text()).toBe(true);
  await openAuditLog();
  await expect(auditLog.getByRole('listitem').filter({ hasText: scene.id }).first()).toContainText(
    `現在の文書名を取得できません（document: ${scene.id}）`,
    { useInnerText: true },
  );
});

test('applying an approved restore refreshes the open manuscript without reloading the page', async ({ page, authorizeAuthor }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, scene, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Restore in review',
    originalMarkdown,
  );
  const currentMarkdown = '復元前の本文。';
  await replaceManuscript(page, currentMarkdown);
  await expectServerSaved(page);

  const documentPath = `/api/v1/persistence/projects/${project.id}/documents/${scene.id}`;
  const head = await author.fetch(documentPath);
  expect(head.ok(), await head.text()).toBe(true);
  const { revision } = (await head.json()) as { revision: { id: string; markdown: string } };
  expect(revision.markdown).toBe(currentMarkdown);
  const proposal = await author.fetch(`/api/projects/${project.id}/actions/core.operation.restore`, {
    method: 'POST',
    headers: { Origin: author.origin },
    data: {
      input: {
        documentId: scene.id,
        baseRevisionId: revision.id,
        sourceRevisionId: scene.headRevisionId,
        idempotencyKey: crypto.randomUUID(),
      },
    },
  });
  expect(proposal.ok(), await proposal.text()).toBe(true);
  const result = (await proposal.json()) as { ok: true; data: { changeSet: { id: string } } };
  expect(result.ok).toBe(true);

  await openReview(page);
  await page.locator('.native-changeset-select').filter({ hasText: result.data.changeSet.id }).click();
  await page.getByRole('button', { name: persistenceLabels.approve }).click();
  await expect(page.locator('.native-changeset-card')).toContainText('承認済み・未適用');
  await page.getByRole('button', { name: persistenceLabels.applyApproved }).click();
  await expect(page.getByRole('region', { name: persistenceLabels.applyReceipt })).toBeVisible();
  await returnToEditor(page);
  await expect.poll(() => readManuscriptMarkdown(page)).toBe(originalMarkdown);
});

test('native save preview rejects a change that splits the immutable revision emoji', async ({ page, authorizeAuthor }) => {
  if (!databaseUrl) throw new Error('native save preview requires a disposable PostgreSQL fixture');
  const { project, scene } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', 'Native save preview', '前😀後');
  const projectId = project.id as ProjectId;
  const documentId = scene.id as DocumentId;
  const headRevisionId = scene.headRevisionId as RevisionId | null;
  if (!headRevisionId) throw new Error('native save preview fixture has no head revision');

  const persistence = createPostgresPersistence(databaseUrl);
  const create = async (offset: number, resulting: string) =>
    persistence.transaction(transaction =>
      transaction.createChangeSet({
        projectId,
        authorId: 'author',
        idempotencyKey: crypto.randomUUID(),
        readSet: [{ resource: 'document', id: documentId, expectedVersion: 1, expectedRevisionId: headRevisionId }],
        writeSet: [{ resource: 'document', id: documentId }],
        provenance: { source: 'author', actorId: 'author', details: {} },
        operations: [
          {
            type: 'document.save',
            command: {
              projectId,
              documentId,
              baseRevisionId: headRevisionId,
              changes: [{ fromUtf16: offset, toUtf16: offset, insert: '新' }],
              resultingSha256: createHash('sha256').update(resulting).digest('hex'),
              authorId: 'author',
              clientId: 'preview-browser-test',
              idempotencyKey: crypto.randomUUID(),
            },
          },
        ],
      }),
    );
  const [valid, invalid] = await (async () => {
    try {
      // The public native proposal API does not create document-write ChangeSets.
      // Use the real persistence ingress for stored proposals and the real browser read path.
      const valid = await create(3, '前😀新後');
      const invalid = await create(2, '前\ud83d新\ude00後');
      return [valid.changeSet.id, invalid.changeSet.id];
    } finally {
      await persistence.close();
    }
  })();
  await openReview(page);
  await page.locator('.native-changeset-select').filter({ hasText: valid }).click();
  await expect(page.getByRole('region', { name: '検証済み原稿差分' })).toContainText('新');
  await page.locator('.native-changeset-select').filter({ hasText: invalid }).click();
  await expect(page.getByText('変更範囲を基準Revisionに照合できません。', { exact: false })).toBeVisible();
  await expect(page.getByRole('region', { name: '検証済み原稿差分' })).toHaveCount(0);
});

test('native rejection leaves canonical Knowledge unchanged and stale application remains recoverable', async ({
  page,
  authorizeAuthor,
}) => {
  expect(databaseUrl).toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Native review decisions',
    originalMarkdown,
  );
  const rejected = await proposeNode(author, project.id, '却下される候補');
  const stale = await proposeNode(author, project.id, '競合する候補');
  await openReview(page);
  await page.locator('.native-changeset-select').filter({ hasText: rejected.changeSetId }).click();
  await page.getByRole('button', { name: '却下する' }).click();
  await expect(page.locator('.native-changeset-card')).toContainText('却下');
  const unchanged = await author.fetch(`/api/v1/persistence/projects/${project.id}/nodes?limit=100`);
  expect(unchanged.status()).toBe(200);
  expect(((await unchanged.json()) as { nodes: Array<{ id: string }> }).nodes.some(node => node.id === rejected.id)).toBe(false);

  await page.locator('.native-changeset-select').filter({ hasText: stale.changeSetId }).click();
  await page.getByRole('button', { name: persistenceLabels.approve }).click();
  await expect(page.locator('.native-changeset-card')).toContainText('承認済み・未適用');
  const conflictingWrite = await author.fetch(`/api/v1/persistence/projects/${project.id}/nodes/${stale.id}`, {
    method: 'PUT',
    headers: { Origin: author.origin },
    data: { type: 'person', name: '別操作で先に確定', attributes: {}, status: 'confirmed', expectedVersion: null },
  });
  expect(conflictingWrite.ok(), await conflictingWrite.text()).toBe(true);
  await page.getByRole('button', { name: persistenceLabels.applyApproved }).click();
  await expect(page.getByRole('alert')).toContainText('前提条件が更新されています');
  const authoritative = await author.fetch(`/api/v1/persistence/projects/${project.id}/changesets/${stale.changeSetId}`);
  const latest = (await authoritative.json()) as { changeSet: { status: string }; receipt?: unknown };
  expect(latest.changeSet.status).toBe('approved');
  expect(latest.receipt).toBeUndefined();
  await expect(page.getByRole('button', { name: persistenceLabels.applyApproved })).toBeDisabled();
  await page.getByRole('button', { name: '最新状態を再確認' }).click();
  await expect(page.getByRole('button', { name: persistenceLabels.applyApproved })).toBeEnabled();
});

test('[TEST-UI-006-004] native apply reconciles a response lost after the database committed', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl).toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Committed apply with lost response',
    originalMarkdown,
  );
  const proposal = await proposeNode(author, project.id, '応答断後に照合する候補');
  await openReview(page);
  await page.locator('.native-changeset-select').filter({ hasText: proposal.changeSetId }).click();
  await page.getByRole('button', { name: persistenceLabels.approve }).click();
  await expect(page.locator('.native-changeset-card')).toContainText('承認済み・未適用');

  let applyRequests = 0;
  await page.route(`**/api/v1/persistence/projects/${project.id}/changesets/${proposal.changeSetId}/apply`, async route => {
    applyRequests += 1;
    const committedResponse = await route.fetch();
    expect(committedResponse.ok()).toBe(true);
    await committedResponse.body();
    await route.abort('connectionreset');
  });
  await page.getByRole('button', { name: persistenceLabels.applyApproved }).click();
  const receipt = page.getByRole('region', { name: persistenceLabels.applyReceipt });
  await expect(receipt).toBeVisible();
  expect(applyRequests).toBe(1);
  const [detail, nodes] = await Promise.all([
    author.fetch(`/api/v1/persistence/projects/${project.id}/changesets/${proposal.changeSetId}`),
    author.fetch(`/api/v1/persistence/projects/${project.id}/nodes?limit=100`),
  ]);
  expect(detail.status()).toBe(200);
  expect(nodes.status()).toBe(200);
  const applied = (await detail.json()) as { changeSet: { status: string }; receipt?: { changeSet: { id: string } } };
  expect(applied.changeSet.status).toBe('applied');
  expect(applied.receipt?.changeSet.id).toBe(proposal.changeSetId);
  expect(((await nodes.json()) as { nodes: Array<{ id: string }> }).nodes.some(node => node.id === proposal.id)).toBe(true);
});

test('author review reads native ChangeSets from the unified feed and keeps one actionable Core card', async ({
  page,
  authorizeAuthor,
}) => {
  expect(databaseUrl).toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Unified author review feed',
    originalMarkdown,
  );
  const coreProposalId = await seedProposalHistory(project.id, 'Core feed proposal');
  const native = await proposeNode(author, project.id, 'Native feed proposal');
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await expect(manuscriptEditor(page)).toBeVisible();
  let feedReads = 0;
  let nativeListReads = 0;
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/review-feed')) feedReads += 1;
    if (/\/changesets$/u.test(path)) nativeListReads += 1;
  });
  await openReview(page);
  await page.getByText(/^過去の提案記録/u).click();
  const coreCard = page.locator('.proposal-card').filter({ hasText: coreProposalId });
  await expect(coreCard).toHaveCount(1);
  await expect(coreCard).toContainText('Core feed proposal');
  await expect(coreCard.getByRole('button')).toHaveCount(0);
  const nativeCard = page.locator('.native-changeset-card');
  await expect(nativeCard).toContainText(native.changeSetId);
  await expect(nativeCard).toContainText('提案');
  await expect(page.getByRole('button', { name: persistenceLabels.approve })).toBeEnabled();
  expect(feedReads).toBe(1);
  expect(nativeListReads).toBe(0);
});

test('author review shows durable Core status once when IndexedDB journal is unavailable', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl).toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', 'Unavailable review journal', originalMarkdown);
  const coreProposalId = await seedProposalHistory(project.id, 'Server-only Core review');
  await page.addInitScript(() =>
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      get() {
        throw new Error('IndexedDB unavailable in acceptance test');
      },
    }),
  );
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await openReview(page);
  await page.getByText(/^過去の提案記録/u).click();
  const feed = page
    .locator('details')
    .filter({ has: page.locator('summary').filter({ hasText: /^過去の提案記録/u }) })
    .first();
  await expect(feed).toContainText('Server-only Core review');
  await expect(feed).toContainText(coreProposalId);
  await expect(page.getByRole('heading', { name: '一括適用の提案はありません。' })).toBeVisible();
  expect(await page.locator('.proposal-card').filter({ hasText: coreProposalId }).count()).toBe(1);
});

test('interrupted review refresh keeps an approved ChangeSet read-only until a successful refresh', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl).toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Interrupted ChangeSet refresh',
    originalMarkdown,
  );
  const proposal = await proposeNode(author, project.id, '再読込まで適用できない候補');
  await openReview(page);
  await page.locator('.native-changeset-select').filter({ hasText: proposal.changeSetId }).click();
  await page.getByRole('button', { name: persistenceLabels.approve }).click();

  const review = page.getByRole('region', { name: persistenceLabels.changeProposals });
  const apply = review.getByRole('button', { name: persistenceLabels.applyApproved });
  const refresh = review.getByRole('button', { name: '最新状態を再確認' });
  await expect(apply).toBeEnabled();

  const feed = `**/api/v1/persistence/projects/${project.id}/review-feed**`;
  await page.route(
    feed,
    route =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Review feed unavailable', code: 'SERVICE_UNAVAILABLE' }),
      }),
    { times: 1 },
  );
  await refresh.click();
  await expect(review.getByRole('alert')).toContainText('最新状態を再確認');
  await expect(review.locator('.native-changeset-card')).toContainText('承認済み・未適用');
  await expect(apply).toBeDisabled();

  await refresh.click();
  await expect(apply).toBeEnabled();
  const detail = await author.fetch(`/api/v1/persistence/projects/${project.id}/changesets/${proposal.changeSetId}`);
  const current = (await detail.json()) as { changeSet: { status: string }; receipt?: unknown };
  expect(current.changeSet.status).toBe('approved');
  expect(current.receipt).toBeUndefined();
});

test('author review surfaces a missing feed without requesting the native ChangeSet list', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl).toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Unavailable author review feed',
    originalMarkdown,
  );
  const proposal = await proposeNode(author, project.id, 'Proposal behind unavailable feed');
  let listReads = 0;
  await page.route(
    `**/api/v1/persistence/projects/${project.id}/review-feed**`,
    route =>
      route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Not found', code: 'NOT_FOUND' }) }),
    { times: 1 },
  );
  page.on('request', request => {
    if (/\/changesets$/u.test(new URL(request.url()).pathname)) listReads += 1;
  });
  await openReview(page);
  const review = page.getByRole('region', { name: persistenceLabels.changeProposals });
  await expect(review.getByRole('alert')).toContainText('最新状態を再確認');
  await expect(review.getByRole('heading', { name: /提案[がは]ありません/u })).toHaveCount(0);
  await expect(review.getByRole('button', { name: persistenceLabels.approve })).toHaveCount(0);
  await review.getByRole('button', { name: '最新状態を再確認' }).click();
  await expect(review.locator('.native-changeset-card')).toContainText(proposal.changeSetId);
  await expect(review.getByRole('alert')).toHaveCount(0);
  expect(listReads).toBe(0);
});

test('desktop author review presents exact native merge effects and refreshes canonical state after approved apply', async ({
  page,
  authorizeAuthor,
}) => {
  expect(databaseUrl, 'native merge review browser checks require the disposable PostgreSQL fixture').toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Native merge review desktop',
    originalMarkdown,
  );
  const merge = await proposeMerge(author, project.id);
  const before = await author.fetch(`/api/v1/persistence/projects/${project.id}/nodes/${merge.sourceId}`);
  expect(before.ok(), await before.text()).toBe(true);
  expect(((await before.json()) as { node: { status: string } }).node.status).toBe('confirmed');
  await openReview(page);
  await page.locator('.native-changeset-select').filter({ hasText: merge.changeSet.id }).click();
  const card = page.locator('.native-changeset-card');
  const mergeRegion = card.getByRole('region', { name: '知識の統合提案' });
  await expect(mergeRegion).toContainText('統合元人物');
  await expect(mergeRegion).toContainText('統合先人物');
  await expect(mergeRegion).toContainText(merge.sourceId);
  await expect(mergeRegion).toContainText(merge.targetId);
  await expect(mergeRegion).toContainText(merge.preview.data.previewDigest);
  await expect(mergeRegion).toContainText('Preview conflicts: なし');
  await expect(mergeRegion).toContainText('実際の書き込み対象: 別名 1 件 · 関係 0 件 · 根拠リンク 0 件 · 命題 0 件');
  await expect(mergeRegion.getByText('統合計画と対象リソースを確認')).toBeVisible();
  await page.getByRole('button', { name: persistenceLabels.approve }).click();
  await expect(card).toContainText('承認済み・未適用');
  const unchanged = await author.fetch(`/api/v1/persistence/projects/${project.id}/nodes/${merge.sourceId}`);
  expect(unchanged.ok(), await unchanged.text()).toBe(true);
  expect(((await unchanged.json()) as { node: { status: string } }).node.status).toBe('confirmed');
  await page.getByRole('button', { name: persistenceLabels.applyApproved }).click();
  const receipt = page.getByRole('region', { name: persistenceLabels.applyReceipt });
  await expect(receipt).toBeVisible();
  const [appliedSource, appliedTarget] = await Promise.all([
    author.fetch(`/api/v1/persistence/projects/${project.id}/nodes/${merge.sourceId}`),
    author.fetch(`/api/v1/persistence/projects/${project.id}/nodes/${merge.targetId}`),
  ]);
  expect(appliedSource.ok(), await appliedSource.text()).toBe(true);
  expect(appliedTarget.ok(), await appliedTarget.text()).toBe(true);
  expect(((await appliedSource.json()) as { node: { status: string } }).node.status).toBe('retired');
  expect(((await appliedTarget.json()) as { node: { attributes: Record<string, unknown> } }).node.attributes.createdFor).toBe(
    'native-merge-review',
  );
  await receipt.getByText('receiptの詳細', { exact: true }).click();
  await expect(receipt).toContainText(merge.changeSet.id);
  const detail = await author.fetch(`/api/v1/persistence/projects/${project.id}/changesets/${merge.changeSet.id}`);
  const final = (await detail.json()) as { receipt: { results: Array<{ auditId: string }> } };
  const auditId = final.receipt.results[0]?.auditId ?? '';
  expect(auditId).toBeTruthy();
  await expect(receipt).toContainText(auditId);
});

test('project switch fences a late unified-feed response and withdrawn author scope hides controls', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl).toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Native review response fence',
    originalMarkdown,
  );
  await proposeNode(author, project.id, '旧作品だけの候補');
  const oldFeedResponse = await author.fetch(`/api/v1/persistence/projects/${project.id}/review-feed?limit=100`);
  const oldFeed = await oldFeedResponse.json();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let held = false;
  await page.route(new RegExp(`/api/v1/persistence/projects/${project.id}/review-feed\\?limit=100$`), async route => {
    held = true;
    await gate;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(oldFeed) }).catch(() => undefined);
  });
  try {
    await openReview(page);
    await expect.poll(() => held, { message: 'Old project review feed reaches its held route' }).toBe(true);
    await expect(page.locator('[data-workspace-panel="outline"]')).toBeVisible();
    await expect(manuscriptEditor(page)).toBeVisible();
    const targetTitle = `切替先 ${crypto.randomUUID()}`;
    await openLibrary(page);
    await createWorkFromLibrary(page, targetTitle);
    await expect(page.locator('body')).toContainText(targetTitle);
  } finally {
    release();
  }
  const reviewTab = page.getByRole('tab', { name: persistenceLabels.proposalReview });
  if (await reviewTab.isVisible()) await reviewTab.click();
  await expect(page.getByRole('heading', { name: persistenceLabels.changeProposals, exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '一括適用の提案はありません。' })).toBeVisible();
  await expect(page.locator('.native-changeset-card')).toHaveCount(0);

  // The standalone session DTO authorizes editing through authorScope.
  // A permissions array was a retired Hosted contract and never affected this UI.
  // Recheck the already-authorized author after simulating scope withdrawal,
  // without starting a second OAuth flow or relaxing the approval boundary.
  await page.route('**/api/session', async route => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const body = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, body: JSON.stringify({ ...body, authorScope: '' }) });
  });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  const missingAuthorControls = page.getByRole('alert').filter({ hasText: '原稿編集権限がありません' });
  await expect(missingAuthorControls).toBeVisible();
  await expect(workspaceHeading(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: persistenceLabels.approve })).toHaveCount(0);
});

test('native assertion review exposes modality in the primary change fields', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl).toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, author } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', undefined, originalMarkdown);
  const projectResponse = await author.fetch(`/api/v1/persistence/projects/${project.id}`);
  expect(projectResponse.ok()).toBe(true);
  const { project: current } = (await projectResponse.json()) as { project: { version: number } };
  const response = await author.fetch(`/api/v1/persistence/projects/${project.id}/changesets`, {
    method: 'POST',
    headers: { Origin: author.origin, 'Idempotency-Key': crypto.randomUUID() },
    data: {
      projectVersion: current.version,
      operations: [
        {
          type: 'evidence.assertion.save',
          command: {
            projectId: project.id,
            id: crypto.randomUUID(),
            proposition: { statement: '未確認の推測' },
            modality: 'hypothesis',
            perspective: 'author',
            narrativeTime: {},
            confidence: null,
            status: 'proposed',
            expectedVersion: null,
          },
        },
      ],
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  await openReview(page);
  const fields = page.locator('.native-review-fields');
  await expect(fields.getByText('種別', { exact: true })).toBeVisible();
  await expect(fields.getByText('仮説', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: persistenceLabels.approve })).toBeVisible();
});

test('a work record requested after applying a ChangeSet is not adopted once the session was lost and resumed', async ({
  page,
  authorizeAuthor,
}) => {
  expect(databaseUrl, 'native review browser checks require the disposable PostgreSQL fixture').toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const title = `Late work record ${crypto.randomUUID()}`;
  const { project, author } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', title, originalMarkdown);
  await proposeNode(author, project.id, '遅延reload対象');
  const recordResponse = await author.fetch(`/api/v1/persistence/projects/${project.id}`);
  const record = (await recordResponse.json()) as { project: { title: string } };
  const staleBody = JSON.stringify({ ...record, project: { ...record.project, title: 'STALE-WORK-TITLE' } });

  await openReview(page);
  await page.getByRole('button', { name: persistenceLabels.approve }).click();
  await expect(page.locator('.native-changeset-card')).toContainText('承認済み・未適用');

  // The record that the apply asks for is held; it will be answered late with a different title.
  const recordPath = `/api/v1/persistence/projects/${project.id}`;
  const recordUrl = (url: URL) => url.pathname === recordPath;
  let release!: () => void;
  let heldRequest: Request | undefined;
  let answered = false;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const holdRecord = async (route: Route) => {
    if (heldRequest || route.request().method() !== 'GET') return route.continue();
    heldRequest = route.request();
    await gate;
    await route
      .fulfill({ status: 200, contentType: 'application/json', body: staleBody })
      .catch(() => undefined)
      .finally(() => {
        answered = true;
      });
  };
  await page.route(recordUrl, holdRecord);
  try {
    await page.getByRole('button', { name: persistenceLabels.applyApproved }).click();
    await expect(page.getByRole('region', { name: persistenceLabels.applyReceipt })).toBeVisible();
    await expect.poll(() => Boolean(heldRequest), { message: 'Applied work record reaches its held route' }).toBe(true);

    // The session is lost and the same author resumes before the held answer arrives.
    const expire = (route: Route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Authentication required', code: 'UNAUTHORIZED' }),
      });
    const sessionUrl = (url: URL) => url.pathname === '/api/session';
    await test.step('E2E phase: observe expired session and resume', async () => {
      await page.route(sessionUrl, expire);
      // Use the existing browser resume path rather than depending on incidental panel requests.
      await Promise.all([
        page.waitForResponse(response => sessionUrl(new URL(response.url())) && response.status() === 401, { timeout: 8_000 }),
        page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))),
      ]);
      await expect(page.getByRole('heading', { name: persistenceLabels.recheckSession })).toBeVisible();
      await page.unroute(sessionUrl, expire);
      await page.getByRole('button', { name: '再試行', exact: true }).click({ timeout: 15_000 });
      await expect(page.getByRole('heading', { name: persistenceLabels.recheckSession })).toBeHidden();
    });

    await test.step('E2E phase: synchronize late record outcome', async () => {
      const request = heldRequest;
      if (!request) throw new Error('The held work record request was not captured');
      release();
      await expect.poll(() => answered, { message: 'Late work record route settles after release' }).toBe(true);
      // Query the original request; a failure may already have occurred during session invalidation.
      const response = await request.response();
      if (response) {
        await response.finished();
        expect(response.status()).toBe(200);
      } else {
        expect(request.failure()).not.toBeNull();
      }
      test.info().annotations.push({ type: 'late-record-outcome', description: response ? 'response-delivered' : 'request-abandoned' });
    });
  } finally {
    release();
    await page.unroute(recordUrl, holdRecord);
  }
  await expect(page.getByText('STALE-WORK-TITLE')).toHaveCount(0);
});

test('a proposal is reviewed and applied beside the manuscript with the same ChangeSet as the review list', async ({
  page,
  authorizeAuthor,
}) => {
  expect(databaseUrl, 'native review browser checks require the disposable PostgreSQL fixture').toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, scene, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Native review nearby',
    originalMarkdown,
  );
  const base = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents/${scene.id}`);
  const { revision } = (await base.json()) as { revision: { id: string } };
  const after = originalMarkdown.replace('最初の', '書き直した');
  const proposed = await author.fetch(`/api/projects/${project.id}/actions/core.operation.save`, {
    method: 'POST',
    headers: { Origin: author.origin },
    data: {
      input: {
        documentId: scene.id,
        baseRevisionId: revision.id,
        changes: [{ fromUtf16: 0, toUtf16: 3, insert: '書き直した' }],
        idempotencyKey: crypto.randomUUID(),
      },
    },
  });
  expect(proposed.ok(), await proposed.text()).toBe(true);
  const { data } = (await proposed.json()) as { data: { changeSet: { id: string } } };
  const { changeSet } = data;
  await page.reload();

  const mark = page.getByRole('button', { name: 'この箇所への提案を確認' });
  await mark.click();
  const card = page.getByRole('dialog', { name: `${scene.title}への提案` });
  await expect(card.getByRole('region', { name: '検証済み原稿差分' })).toContainText('書き直した');

  // Closing returns to the mark and changes nothing.
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(mark).toBeFocused();
  expect(await readManuscriptMarkdown(page)).toBe(originalMarkdown);

  await mark.click();
  await card.getByRole('button', { name: persistenceLabels.approve }).click();
  await expect(card).toContainText('承認済み・未適用');
  // A lost apply response leaves the outcome unknown; the card decides again only after reading the state.
  await page.route('**/changesets/*/apply', route => route.abort(), { times: 1 });
  await card.getByRole('button', { name: persistenceLabels.applyApproved }).click();
  await expect(card.getByRole('button', { name: persistenceLabels.applyApproved })).toBeDisabled();
  await card.getByRole('button', { name: '最新状態を再確認' }).click();
  await expect(card.getByRole('button', { name: persistenceLabels.applyApproved })).toBeEnabled();

  // Closing the card while the apply is in flight must not drop the reconciliation of its result.
  let release = () => {};
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route('**/changesets/*/apply', async route => {
    await held;
    await route.continue();
  });
  const applying = page.waitForRequest('**/changesets/*/apply');
  await card.getByRole('button', { name: persistenceLabels.applyApproved }).click();
  await applying;
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  release();
  await expect.poll(() => readManuscriptMarkdown(page)).toBe(after);
  await openReview(page);
  await expect(page.locator('.native-changeset-card')).toContainText(changeSet.id);
});

test('the ChangeSet workspace reviews every change beside a protected manuscript and returns to it', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl, 'native review browser checks require the disposable PostgreSQL fixture').toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, scene, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Native review workspace',
    originalMarkdown,
  );
  const base = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents/${scene.id}`);
  const { revision } = (await base.json()) as { revision: { id: string } };
  const proposed = await author.fetch(`/api/projects/${project.id}/actions/core.operation.save`, {
    method: 'POST',
    headers: { Origin: author.origin },
    data: {
      input: {
        documentId: scene.id,
        baseRevisionId: revision.id,
        changes: [
          { fromUtf16: 0, toUtf16: 3, insert: '書き直した' },
          { fromUtf16: 7, toUtf16: 9, insert: 'その次' },
        ],
        idempotencyKey: crypto.randomUUID(),
      },
    },
  });
  expect(proposed.ok(), await proposed.text()).toBe(true);
  const { data } = (await proposed.json()) as { data: { changeSet: { id: string } } };
  await page.reload();

  // Opening the proposal from the manuscript carries its ChangeSet and operation into the workspace.
  await page.getByRole('button', { name: 'この箇所への提案を確認' }).first().click();
  await page
    .getByRole('dialog', { name: `${scene.title}への提案` })
    .getByRole('button', { name: 'ChangeSetを開く' })
    .click();
  const workspace = page.getByRole('region', { name: 'ChangeSet作業画面' });
  await expect(workspace.locator('.native-changeset-card')).toContainText(data.changeSet.id);
  expect(new URL(page.url()).searchParams.get('changes')).toBe(data.changeSet.id);
  const diff = workspace.getByRole('region', { name: '検証済み原稿差分' });
  await expect(diff.locator('ins')).toHaveText(['書き直した', 'その次']);
  await workspace.getByRole('radio', { name: '左右で比較' }).check();
  await expect(diff.getByRole('heading', { name: '変更前' })).toBeVisible();
  await workspace.getByRole('radio', { name: '完成形' }).check();
  await expect(diff).toContainText('未適用の完成形');
  await expect(diff.locator('pre')).toContainText('書き直した本文');
  await diff.getByRole('button', { name: '次の変更' }).click();
  await expect(diff).toContainText('変更 2 / 2');
  await page.screenshot({ path: test.info().outputPath('workspace-1440.png') });

  // Reading changes nothing, and the same choices survive a round trip to the target screen.
  await workspace.getByRole('button', { name: '対象の画面で見る' }).click();
  await expect(workspace).toHaveCount(0);
  expect(await readManuscriptMarkdown(page)).toBe(originalMarkdown);
  await page.getByRole('button', { name: 'ChangeSetレビューへ戻る' }).click();
  await expect(workspace.getByRole('radio', { name: '完成形' })).toBeChecked();
  await expect(diff).toContainText('変更 2 / 2');
  await expect(workspace.locator('.native-changeset-card')).toContainText(data.changeSet.id);

  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(workspace.getByRole('button', { name: persistenceLabels.approve })).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('workspace-1024.png') });
  await page.setViewportSize({ width: 720, height: 450 });
  await expect(workspace.getByRole('button', { name: persistenceLabels.approve })).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath('workspace-200.png') });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.press('Escape');
  await expect(workspace).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has('changes')).toBe(false);

  // The address opens the workspace directly, and a work keeps its history after the proposal is decided.
  await page.goto(`${author.origin}/desktop/projects/${project.id}?changes=`);
  await workspace.getByRole('button', { name: '却下する' }).click();
  await expect(
    workspace.getByRole('region', { name: '履歴', exact: true }).locator('.native-changeset-select[data-status=rejected]'),
  ).toHaveCount(1);
  await workspace.getByRole('button', { name: '執筆に戻る' }).click();
  expect(await readManuscriptMarkdown(page)).toBe(originalMarkdown);
});

test('one ChangeSet is reached from a character and a term and returns to each target', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl, 'native review browser checks require the disposable PostgreSQL fixture').toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, author } = await createOAuthWritingFixture(authorizeAuthor, page, 'desktop', 'Native review targets', originalMarkdown);
  const projectPath = `/api/v1/persistence/projects/${project.id}`;
  const post = async (path: string, data: unknown) => {
    const response = await author.fetch(path, {
      method: 'POST',
      headers: { Origin: author.origin, 'Idempotency-Key': crypto.randomUUID() },
      data,
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()) as { changeSet: { id: string; version: number } };
  };
  const propose = async (operations: unknown[]) => {
    const response = await author.fetch(projectPath);
    const { project: current } = (await response.json()) as { project: { version: number } };
    return (await post(`${projectPath}/changesets`, { projectVersion: current.version, operations })).changeSet;
  };
  const nodeId = crypto.randomUUID();
  const node = { type: 'person', name: '灯台守', attributes: {}, status: 'confirmed' };
  const saved = await author.fetch(`${projectPath}/nodes/${nodeId}`, {
    method: 'PUT',
    headers: { Origin: author.origin },
    data: { ...node, expectedVersion: null },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const termId = crypto.randomUUID();
  const term = { type: 'term', name: '潮騒', attributes: {}, status: 'confirmed' };
  const savedTerm = await author.fetch(`${projectPath}/nodes/${termId}`, {
    method: 'PUT',
    headers: { Origin: author.origin },
    data: { ...term, expectedVersion: null },
  });
  expect(savedTerm.ok(), await savedTerm.text()).toBe(true);
  const changeSet = await propose([
    { type: 'knowledge.node.save', command: { projectId: project.id, id: nodeId, ...node, name: '老灯台守', expectedVersion: 1 } },
    { type: 'knowledge.node.save', command: { projectId: project.id, id: termId, ...term, name: '波の音', expectedVersion: 1 } },
  ]);
  await page.reload();

  const workspace = page.getByRole('region', { name: 'ChangeSet作業画面' });
  const operation = (index: number) => workspace.locator(`[data-operation-index="${index}"]`);
  const openFromMarker = async (label: string) => {
    await page
      .getByRole('button', { name: `${label}への提案1件を確認` })
      .first()
      .click();
    await page
      .getByRole('dialog', { name: `${label}への提案` })
      .getByRole('button', { name: 'ChangeSetを開く' })
      .click();
    await expect(workspace.locator('.native-changeset-card')).toContainText(changeSet.id);
  };

  // Character: the knowledge screen's marker opens the same operation, and the target screen leads back.
  await useLayoutControl(page, '調査');
  await openFromMarker('灯台守');
  await expect(operation(0)).toBeFocused();
  await operation(0).getByRole('button', { name: '対象の画面で見る' }).click();
  await expect(workspace).toBeHidden();
  await page.getByRole('button', { name: 'ChangeSetレビューへ戻る' }).click();

  // Terminology: the same ChangeSet leads to its other subject and back from that subject's marker.
  await operation(1).getByRole('button', { name: '対象の画面で見る' }).click();
  await openFromMarker('潮騒');
  await expect(operation(1)).toBeFocused();

  // Two history entries for the same set select different operations. Browser Back/Forward must read the address,
  // rather than reusing the last explicit marker request.
  await page.evaluate(() => {
    const address = new URL(window.location.href);
    address.searchParams.set('op', '0');
    window.history.pushState(window.history.state, '', address);
  });
  await page.goBack();
  await expect(operation(1)).toBeFocused();
  expect(new URL(page.url()).searchParams.get('op')).toBe('1');
  await page.goForward();
  await expect(operation(0)).toBeFocused();
  expect(new URL(page.url()).searchParams.get('op')).toBe('0');
  await page.goBack();
  await expect(operation(1)).toBeFocused();
  expect(await readManuscriptMarkdown(page)).toBe(originalMarkdown);
});

test('the workspace follows the address across history and recovers when a target cannot be opened', async ({ page, authorizeAuthor }) => {
  expect(databaseUrl, 'native review browser checks require the disposable PostgreSQL fixture').toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project, scene, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    'Native review history',
    originalMarkdown,
  );
  const created = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents`, {
    method: 'POST',
    headers: { Origin: author.origin, 'Idempotency-Key': crypto.randomUUID() },
    data: { kind: 'scene', orderKey: 'z', title: '別の場面', markdown: originalMarkdown },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const other = ((await created.json()) as { document: { id: string } }).document;
  const propose = async (documentId: string) => {
    const base = await author.fetch(`/api/v1/persistence/projects/${project.id}/documents/${documentId}`);
    const { revision } = (await base.json()) as { revision: { id: string } };
    const response = await author.fetch(`/api/projects/${project.id}/actions/core.operation.save`, {
      method: 'POST',
      headers: { Origin: author.origin },
      data: {
        input: {
          documentId,
          baseRevisionId: revision.id,
          changes: [{ fromUtf16: 0, toUtf16: 3, insert: '書き直した' }],
          idempotencyKey: crypto.randomUUID(),
        },
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return ((await response.json()) as { data: { changeSet: { id: string } } }).data.changeSet.id;
  };
  const projectPath = `/api/v1/persistence/projects/${project.id}`;
  const [source, projectRead] = await Promise.all([author.fetch(`${projectPath}/documents/${other.id}`), author.fetch(projectPath)]);
  expect(source.ok()).toBe(true);
  expect(projectRead.ok()).toBe(true);
  const { revision: sourceRevision } = (await source.json()) as { revision: { id: string } };
  const { project: current } = (await projectRead.json()) as { project: { version: number } };
  const evidenceProposal = await author.fetch(`${projectPath}/changesets`, {
    method: 'POST',
    headers: { Origin: author.origin, 'Idempotency-Key': crypto.randomUUID() },
    data: {
      projectVersion: current.version,
      operations: [
        {
          type: 'evidence.anchor.save',
          command: {
            projectId: project.id,
            id: crypto.randomUUID(),
            documentId: other.id,
            revisionId: sourceRevision.id,
            fromUtf16: 0,
            toUtf16: 3,
            quoteSha256: createHash('sha256').update(originalMarkdown.slice(0, 3)).digest('hex'),
            status: 'proposed',
            expectedVersion: null,
          },
        },
      ],
    },
  });
  expect(evidenceProposal.ok(), await evidenceProposal.text()).toBe(true);
  const evidenceId = ((await evidenceProposal.json()) as { changeSet: { id: string } }).changeSet.id;
  const onOther = await propose(other.id);
  const onScene = await propose(scene.id);
  await page.reload();
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));

  const workspace = page.getByRole('region', { name: 'ChangeSet作業画面' });
  const card = workspace.locator('.native-changeset-card');
  const shownId = () => new URL(page.url()).searchParams.get('changes');
  await requestWorkspaceCommand(page, 'ChangeSet作業画面を開く');
  await expect(card).toContainText(onScene);
  await workspace.locator('.native-changeset-select').filter({ hasText: onOther }).click();
  await expect(card).toContainText(onOther);
  expect(shownId()).toBe(onOther);
  await page.goBack();
  await expect(workspace).toHaveCount(0);
  await page.goForward();
  await expect(card).toContainText(onOther);
  expect(shownId()).toBe(onOther);

  await page.route(`**/api/v1/persistence/projects/${project.id}/documents/${other.id}**`, route => route.abort());
  await workspace.getByRole('button', { name: '対象の画面で見る' }).click();
  await expect(workspace).toBeVisible();
  await expect(card).toContainText(onOther);
  await expect(workspace.getByRole('alert').filter({ hasText: '参照先を開けませんでした' })).toBeVisible();
  expect(await readManuscriptMarkdown(page)).toBe(originalMarkdown);
  await page.unroute(`**/api/v1/persistence/projects/${project.id}/documents/${other.id}**`);
  await workspace.locator('.native-changeset-select').filter({ hasText: evidenceId }).click();
  await expect(card).toContainText(evidenceId);
  await workspace.getByRole('button', { name: '引用元Revisionを確認' }).click();
  const openSource = workspace.getByRole('button', { name: '原稿で確認' });
  await expect(openSource).toBeVisible();
  await page.route(`**/api/v1/persistence/projects/${project.id}/documents/${other.id}**`, route => route.abort());
  await openSource.click();
  await expect(workspace).toBeVisible();
  expect(shownId()).toBe(evidenceId);
  expect(new URL(page.url()).searchParams.get('op')).toBe('0');
  await expect(workspace.getByRole('alert').filter({ hasText: '参照先を開けませんでした' })).toBeVisible();
  expect(await readManuscriptMarkdown(page)).toBe(originalMarkdown);

  // The old reference may fail after a different ChangeSet was opened in the same work.
  const sourcePath = `**/api/v1/persistence/projects/${project.id}/documents/${other.id}**`;
  await page.unroute(sourcePath);
  let release!: () => void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  let heldRequest: Request | undefined;
  let answered = false;
  const holdSource = async (route: Route) => {
    if (heldRequest || route.request().method() !== 'GET') return route.continue();
    heldRequest = route.request();
    await held;
    await route.abort().catch(() => undefined);
    answered = true;
  };
  await page.route(sourcePath, holdSource);
  try {
    await openSource.click();
    await expect.poll(() => Boolean(heldRequest)).toBe(true);
    await expect(workspace).toBeHidden();
    await requestWorkspaceCommand(page, 'ChangeSet作業画面を開く');
    await workspace.locator('.native-changeset-select').filter({ hasText: onScene }).click();
    await expect(card).toContainText(onScene);
    expect(shownId()).toBe(onScene);
  } finally {
    release();
    await expect.poll(() => answered).toBe(true);
    await page.unroute(sourcePath, holdSource);
  }
  await expect(card).toContainText(onScene);
  expect(shownId()).toBe(onScene);
  await expect(workspace.getByRole('alert').filter({ hasText: '参照先を開けませんでした' })).toHaveCount(0);
  expect(await readManuscriptMarkdown(page)).toBe(originalMarkdown);
  expect(errors).toEqual([]);
});
