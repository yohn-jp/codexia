import { randomUUID } from 'node:crypto';
import type { ProposalStatus } from '@codexia/contracts';
import type { ChangeSet } from '@codexia/persistence-contracts';
import { createPostgresPersistence } from '@codexia/persistence-postgres';
import type { Page } from '@playwright/test';
import { CoreStore } from '../../packages/core/src/index.js';
import { type AuthorSession, expect, test } from './author-oauth-fixture';
import { createOAuthWritingFixture, manuscriptEditor as editor } from './postgres-fixture';

const rootPath = '/api/v1/persistence/projects';

const zukanPath = 'meta/scriptorium/modules/story/zukan-suggestions.jsonl';
const scenePath = 'plot/volumes/vol-review/chapters/ch-review/scenes/scene-review.yaml';
const manuscriptPath = 'manuscript/vol-review/ch-review/scene-review.md';
const correctionsPath = 'meta/scriptorium/modules/speaker/corrections.jsonl';

interface Project {
  id: string;
  title: string;
}

interface ProposalActionResult {
  ok: boolean;
  snapshot: unknown;
  data?: Record<string, unknown>;
  proposals?: Array<{ id: string; operations: Array<{ id: string; writes: Array<{ path: string; content: string | null }> }> }>;
  error?: { code: string; message: string };
}

async function readReviewFiles(projectId: string, paths: readonly string[]): Promise<Map<string, string>> {
  const databaseUrl = process.env.CODEXIA_E2E_DATABASE_URL;
  if (!databaseUrl) throw new Error('Browser acceptance requires its disposable PostgreSQL database');
  const persistence = createPostgresPersistence(databaseUrl);
  try {
    const reader = await new CoreStore({ persistence }).reader(projectId);
    const files = new Map<string, string>();
    for (const path of paths) {
      const file = await reader.read(path);
      if (file) files.set(path, file.content);
    }
    return files;
  } finally {
    await persistence.close();
  }
}

async function createReviewProject(author: AuthorSession): Promise<Project> {
  const { origin } = author;
  const title = `Review Contributions ${randomUUID()}`;
  const projectResponse = await author.fetch(`${origin}/api/projects`, { method: 'POST', headers: { Origin: origin }, data: { title } });
  expect(projectResponse.status(), await projectResponse.text()).toBe(201);
  const project = (await projectResponse.json()) as Project;
  const snapshotResponse = await author.fetch(`/api/projects/${encodeURIComponent(project.id)}/snapshot?projection=editor`);
  expect(snapshotResponse.ok(), await snapshotResponse.text()).toBe(true);
  const current = (await snapshotResponse.json()) as { snapshot: { projectId: string; projectVersion: number } };
  expect(current.snapshot.projectId).toBe(project.id);
  const suggestion = {
    id: 'zukan-review-queue-item',
    entityId: 'char-akari',
    blockPath: 'lead.0',
    proposedText: 'Akari collects old maps.',
    evidence: [{ quote: '『この古地図を探している。』', sceneId: 'scene-review' }],
    status: 'pending',
    source: 'manuscript',
    kind: 'habit',
    sourceSessionId: null,
    sourceTurnRange: null,
    confidence: 'high',
    createdAt: '2026-10-17T00:00:00.000Z',
    updatedAt: '2026-10-17T00:00:00.000Z',
  };
  const fixtureFiles = {
    'bible/characters/char-akari/profile.yaml': [
      'id: char-akari',
      'type: character',
      'name: Akari',
      'aliases: [Akari]',
      'notes:',
      '  lead: []',
      '  sections: []',
      'voicePatterns:',
      '  firstPerson: [私]',
      '',
    ].join('\n'),
    'bible/characters/char-sumi/profile.yaml': [
      'id: char-sumi',
      'type: character',
      'name: Sumi',
      'aliases: [Sumi]',
      'notes:',
      '  lead: []',
      '  sections: []',
      'voicePatterns:',
      '  firstPerson: [僕]',
      '',
    ].join('\n'),
    [manuscriptPath]: '# Review Scene\n\n『この古地図を探している。』\n',
    [zukanPath]: `${JSON.stringify(suggestion)}\n`,
  } satisfies Record<string, string>;
  const writes = [
    {
      path: 'plot/volumes/vol-review/volume.yaml',
      revision: null,
      content: 'id: vol-review\ntype: volume\nname: Review Volume\norder: 1\n',
    },
    {
      path: 'plot/volumes/vol-review/chapters/ch-review/chapter.yaml',
      revision: null,
      content: 'id: ch-review\ntype: chapter\nname: Review Chapter\nvolume: vol-review\norder: 1\n',
    },
    {
      path: scenePath,
      revision: null,
      content: [
        'id: scene-review',
        'type: scene',
        'name: Review Scene',
        'volume: vol-review',
        'chapter: ch-review',
        'order: 1',
        'appears: [char-akari, char-sumi]',
        'speakerCount: 2',
        `manuscript: ${manuscriptPath}`,
        '',
      ].join('\n'),
    },
    ...Object.entries(fixtureFiles).map(([path, content]) => ({ path, revision: null, content })),
  ];
  const operation = {
    id: randomUUID(),
    generation: 0,
    projectId: project.id,
    baseProjectVersion: current.snapshot.projectVersion,
    effect: 'structure',
    reads: writes.map(({ path, revision }) => ({ path, revision })),
    writes,
    message: 'Seed Story and Speaker review data in PostgreSQL',
  };
  const proposalResponse = await author.fetch(`${origin}/api/projects/${encodeURIComponent(project.id)}/proposals`, {
    method: 'POST',
    headers: { Origin: origin },
    data: { id: randomUUID(), snapshot: current.snapshot, operations: [operation] },
  });
  expect(proposalResponse.status(), await proposalResponse.text()).toBe(201);
  const proposal = (await proposalResponse.json()) as { id: string };
  const approvalResponse = await author.fetch(`${origin}/api/projects/${encodeURIComponent(project.id)}/approvals`, {
    method: 'POST',
    headers: { Origin: origin },
    data: { proposalId: proposal.id, operationIds: [operation.id] },
  });
  expect(approvalResponse.status(), await approvalResponse.text()).toBe(204);
  const applyResponse = await author.fetch(`${origin}/api/projects/${encodeURIComponent(project.id)}/apply`, {
    method: 'POST',
    headers: { Origin: origin },
    data: operation,
  });
  expect(applyResponse.status(), await applyResponse.text()).toBe(201);
  const seededFiles = await readReviewFiles(project.id, [zukanPath, scenePath, manuscriptPath]);
  expect(seededFiles.get(zukanPath)).toContain('zukan-review-queue-item');
  expect(seededFiles.get(scenePath)).toContain('char-akari');
  expect(seededFiles.get(manuscriptPath)).toContain('この古地図を探している');
  return project;
}

function actionResponse(response: { url(): string; request(): { method(): string } }, actionId: string): boolean {
  const url = new URL(response.url());
  return response.request().method() === 'POST' && url.pathname.endsWith(`/actions/${actionId}`);
}

async function openWorkspaceContributionPanel(page: Page, id: string, title: string): Promise<ReturnType<Page['locator']>> {
  const toolbar = page.getByRole('toolbar', { name: 'ワークスペース配置' });
  await toolbar.getByRole('button', { name: '調査', exact: true }).click();
  const menu = toolbar.locator('.st-workspace-panel-menu');
  await menu.locator('summary').click();
  await menu.getByRole('searchbox', { name: 'パネルを検索' }).fill(title);
  await menu.getByRole('button', { name: `${title}を表示`, exact: true }).click();
  const panel = page.locator(`[data-workspace-panel="module:${id}"]`);
  await expect(panel).toBeVisible();
  return panel;
}

async function openWorkspaceReviewPanel(page: Page): Promise<void> {
  const toolbar = page.getByRole('toolbar', { name: 'ワークスペース配置' });
  await toolbar.getByRole('button', { name: 'レビュー', exact: true }).click();
  await page.getByRole('tablist', { name: 'パネル' }).getByRole('tab', { name: '提案レビュー', exact: true }).click();
  await expect(page.locator('[data-workspace-panel="review"]')).toBeVisible();
}

async function readProposalStatus(author: AuthorSession, projectId: string, proposalId: string): Promise<ProposalStatus> {
  const response = await author.fetch(`/api/projects/${encodeURIComponent(projectId)}/proposals/${encodeURIComponent(proposalId)}`);
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as ProposalStatus;
}

test('Core presents native Knowledge review without Story or Speaker contributions', async ({ page, authorizeAuthor }) => {
  // The Core profile lane proves that optional modules are absent.
  // biome-ignore lint/suspicious/noSkippedTests: the selected profile owns this acceptance case.
  test.skip(process.env.CODEXIA_PROFILE === 'full', 'This case verifies the Core-only contribution boundary.');
  const { project, author } = await createOAuthWritingFixture(
    authorizeAuthor,
    page,
    'desktop',
    '日本語の原稿',
    '最初の本文。\n次の文章です。',
  );
  const projectPath = `/api/v1/persistence/projects/${project.id}`;
  const projectResponse = await author.fetch(projectPath);
  expect(projectResponse.ok()).toBe(true);
  const { project: current } = (await projectResponse.json()) as { project: { version: number } };
  const nodeId = randomUUID();
  const proposalResponse = await author.fetch(`${projectPath}/changesets`, {
    method: 'POST',
    headers: { Origin: author.origin, 'Idempotency-Key': randomUUID() },
    data: {
      projectVersion: current.version,
      operations: [
        {
          type: 'knowledge.node.save',
          command: {
            projectId: project.id,
            id: nodeId,
            type: 'person',
            name: '灯台守の候補',
            attributes: {},
            status: 'proposed',
            expectedVersion: null,
          },
        },
      ],
    },
  });
  expect(proposalResponse.status()).toBe(201);
  const { changeSet } = (await proposalResponse.json()) as { changeSet: { id: string } };

  const contributionResponse = await author.fetch(`/api/projects/${project.id}/contributions`);
  expect(contributionResponse.ok()).toBe(true);
  const contributions = (await contributionResponse.json()) as Array<{ module: string }>;
  expect(contributions.filter(({ module }) => module === 'story' || module === 'speaker')).toEqual([]);

  const workspace = page.getByRole('toolbar', { name: 'ワークスペース配置' });
  const panelMenu = workspace.locator('.st-workspace-panel-menu');
  await panelMenu.locator('summary').click();
  await expect(panelMenu.getByRole('button', { name: 'Zukan suggestionsを表示' })).toHaveCount(0);
  await expect(panelMenu.getByRole('button', { name: '話者確認キューを表示' })).toHaveCount(0);
  await panelMenu.locator('summary').click();
  await openWorkspaceReviewPanel(page);
  const card = page.locator('.native-changeset-card');
  await expect(card).toContainText(changeSet.id);
  await expect(card).toContainText('灯台守の候補');
  await expect(card.getByRole('button', { name: '承認する' })).toBeEnabled();
  const canonicalNode = await author.fetch(`${projectPath}/nodes/${nodeId}`);
  expect(canonicalNode.status()).toBe(404);
});

test('full profile renders Story and Speaker review queues and turns both author decisions into unapproved Core proposals', async ({
  page,
  authorizeAuthor,
}) => {
  test.setTimeout(180_000);
  // The Full profile lane provides Story and Speaker review contributions.
  // biome-ignore lint/suspicious/noSkippedTests: the selected profile owns this acceptance case.
  test.skip(process.env.CODEXIA_PROFILE !== 'full', 'Story and Speaker review contributions are selected by the full profile.');
  const initialAuthor = await authorizeAuthor('desktop', undefined, { apiSetupOnly: true });
  const project = await createReviewProject(initialAuthor);
  // Open the seeded project through its canonical route. A prior workspace
  // selection can otherwise keep an older document active during async guards.
  const author = await authorizeAuthor('desktop', page, { path: `/desktop/projects/${encodeURIComponent(project.id)}` });
  await expect(page.getByRole('heading', { name: 'Database workspace' })).toBeVisible();
  await expect(page.locator('.pg-document-list')).toContainText('Review Volume', { timeout: 30_000 });
  await expect(page.locator('.pg-document-list')).toContainText('Review Scene');

  const zukanListResponse = page.waitForResponse(response => actionResponse(response, 'story.zukan-suggestions.list'), { timeout: 60_000 });
  const zukanPanel = await openWorkspaceContributionPanel(page, 'story.zukan-review', 'Zukan suggestions');
  const zukanResponse = await zukanListResponse;
  expect(zukanResponse.ok()).toBe(true);
  const zukanResult = (await zukanResponse.json()) as {
    ok: boolean;
    data?: { pendingCount?: number; suggestions?: Array<Record<string, unknown>> };
  };
  expect(zukanResult.ok).toBe(true);
  expect(zukanResult.data?.pendingCount).toBe(1);
  expect(zukanResult.data?.suggestions?.some(item => item.id === 'zukan-review-queue-item' && item.status === 'pending')).toBe(true);
  await expect(zukanPanel.locator('[data-contribution="story.zukan-review"]')).toBeVisible();
  await expect(
    zukanPanel.locator('[data-contribution="story.zukan-review"]').getByRole('heading', { name: 'Zukan suggestions' }),
  ).toBeVisible();
  await expect(zukanPanel.getByText('1 pending suggestion(s)')).toBeVisible();
  await expect(zukanPanel.getByText('Akari collects old maps.')).toBeVisible();

  const zukanProposalResponse = page.waitForResponse(response => actionResponse(response, 'story.zukan-suggestions.reject'), {
    timeout: 30_000,
  });
  await zukanPanel.getByRole('button', { name: 'Propose rejection' }).click();
  const zukanAction = await zukanProposalResponse;
  expect(zukanAction.ok()).toBe(true);
  const zukanProposalResult = (await zukanAction.json()) as ProposalActionResult;
  expect(zukanProposalResult.ok).toBe(true);
  expect(zukanProposalResult.data?.suggestion).toMatchObject({ id: 'zukan-review-queue-item', status: 'rejected' });
  const zukanProposalId = zukanProposalResult.proposals?.[0]?.id;
  expect(zukanProposalId).toBeTruthy();
  const zukanStatus = await readProposalStatus(author, project.id, zukanProposalId!);
  expect(zukanStatus.state).toBe('proposed');
  expect(zukanStatus.approvedOperationIds).toEqual([]);
  expect(zukanStatus.applications).toEqual([]);
  expect(zukanStatus.appliedOperationIds).toEqual([]);
  expect(zukanStatus.proposal.operations[0]?.writes.map(write => write.path)).toContain(zukanPath);
  // A profile refresh may remount the module and clear its transient notice.
  // The proposal must still leave the canonical suggestion pending until approval.
  await expect(zukanPanel.getByText('1 pending suggestion(s)')).toBeVisible();
  await expect(zukanPanel.getByText('Akari collects old maps.')).toBeVisible();

  const speakerQueueResponse = page.waitForResponse(response => actionResponse(response, 'speaker.review.queue'), { timeout: 120_000 });
  const speakerPanel = await openWorkspaceContributionPanel(page, 'speaker.review', '話者確認キュー');
  const speakerResponse = await speakerQueueResponse;
  expect(speakerResponse.ok()).toBe(true);
  const speakerResult = (await speakerResponse.json()) as {
    ok: boolean;
    data?: { rows?: Array<{ sceneId?: string; attribution?: { text?: string; confidence?: string } }> };
  };
  expect(speakerResult.ok).toBe(true);
  const unresolved =
    speakerResult.data?.rows?.filter(row => row.sceneId === 'scene-review' && row.attribution?.confidence !== 'high') ?? [];
  expect(unresolved.length).toBeGreaterThan(0);
  expect(unresolved.some(row => row.attribution?.text === '『この古地図を探している。』')).toBe(true);

  await expect(speakerPanel.locator('[data-contribution="speaker.review"]')).toBeVisible();
  await expect(speakerPanel.getByRole('heading', { name: '未確定・低信頼の話者帰属' })).toBeVisible();
  await expect(speakerPanel.getByText('『この古地図を探している。』')).toBeVisible();
  await expect(speakerPanel.getByText(new RegExp(`${unresolved.length} 件。`))).toBeVisible();

  const speakerRow = speakerPanel.locator('article').filter({ hasText: '『この古地図を探している。』' }).first();
  await speakerRow.getByLabel('話者').selectOption('char-akari');
  const speakerProposalResponse = page.waitForResponse(response => actionResponse(response, 'speaker.override'), { timeout: 30_000 });
  await speakerRow.getByRole('button', { name: 'この話者をレビュー案として確定' }).click();
  const speakerAction = await speakerProposalResponse;
  expect(speakerAction.ok()).toBe(true);
  const speakerProposalResult = (await speakerAction.json()) as ProposalActionResult;
  expect(speakerProposalResult.ok).toBe(true);
  const speakerProposalId = speakerProposalResult.proposals?.[0]?.id;
  expect(speakerProposalId).toBeTruthy();
  const speakerStatus = await readProposalStatus(author, project.id, speakerProposalId!);
  expect(speakerStatus.state).toBe('proposed');
  expect(speakerStatus.approvedOperationIds).toEqual([]);
  expect(speakerStatus.applications).toEqual([]);
  expect(speakerStatus.appliedOperationIds).toEqual([]);
  expect(speakerStatus.proposal.operations[0]?.writes.map(write => write.path)).toEqual(
    expect.arrayContaining([scenePath, correctionsPath]),
  );
  // A module refresh can remount its transient status; the canonical speaker
  // attribution must remain unresolved until the Core proposal is applied.
  await expect(speakerPanel.getByRole('heading', { name: '未確定・低信頼の話者帰属' })).toBeVisible();
  await expect(speakerPanel.getByText('『この古地図を探している。』')).toBeVisible();

  const proposedFiles = await readReviewFiles(project.id, [zukanPath, scenePath, correctionsPath]);
  expect(JSON.parse(proposedFiles.get(zukanPath)!.trim()).status).toBe('pending');
  expect(proposedFiles.get(scenePath)).not.toMatch(/^speakerOverrides:/mu);
  expect(proposedFiles.has(correctionsPath)).toBe(false);

  await page.getByRole('tablist', { name: 'パネル' }).getByRole('tab', { name: '作品と構成', exact: true }).click();
  await page
    .locator('.pg-document-list')
    .getByRole('treeitem', { name: /Review Scene/u })
    .click();
  await expect(page.getByRole('heading', { name: 'Review Scene' })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/desktop/projects/${encodeURIComponent(project.id)}/scenes/[0-9a-f-]+`));
  const selectedSceneId = new URL(page.url()).pathname.split('/scenes/')[1];
  expect(selectedSceneId).toBeTruthy();
  await openWorkspaceReviewPanel(page);
  await expect(page.locator('.proposal-review').getByRole('heading', { name: '確認待ちの提案' })).toBeVisible();
  await page.reload();
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await openWorkspaceReviewPanel(page);
  const zukanCard = page.locator('.module-proposal-card').filter({ hasText: zukanProposalId! });
  const speakerCard = page.locator('.module-proposal-card').filter({ hasText: speakerProposalId! });
  await expect(zukanCard).toContainText('承認待ち');
  await expect(speakerCard).toContainText('承認待ち');
  await zukanCard.getByRole('button', { name: '承認して PostgreSQL Revision' }).click();
  await expect(zukanCard).toContainText('PostgreSQL 保存済み');
  const approvedZukanStatus = await readProposalStatus(author, project.id, zukanProposalId!);
  const zukanOperationIds = zukanProposalResult.proposals?.[0]?.operations.map(operation => operation.id) ?? [];
  expect(approvedZukanStatus.approvedOperationIds).toEqual(zukanOperationIds);
  expect(approvedZukanStatus.appliedOperationIds).toEqual(zukanOperationIds);
  expect(approvedZukanStatus.applications).toHaveLength(zukanOperationIds.length);

  await page.reload();
  await expect(page).toHaveURL(new RegExp(`/desktop/projects/${encodeURIComponent(project.id)}/scenes/${selectedSceneId}`));
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await openWorkspaceReviewPanel(page);
  await expect(zukanCard).toContainText('PostgreSQL 保存済み');
  await expect(speakerCard).toContainText('承認待ち');
  const finalFiles = await readReviewFiles(project.id, [zukanPath, scenePath, correctionsPath]);
  expect(JSON.parse(finalFiles.get(zukanPath)!.trim()).status).toBe('rejected');
  expect(finalFiles.get(scenePath)).not.toMatch(/^speakerOverrides:/mu);
  expect(finalFiles.has(correctionsPath)).toBe(false);
});

test('Desktop publishing preserves proposal, scope, expiration, reader isolation, and revocation', async ({
  page,
  browser,
  request,
  authorizeAuthor,
}) => {
  // The Publishing contribution exists only in the Full profile lane.
  // biome-ignore lint/suspicious/noSkippedTests: the selected profile owns this acceptance case.
  test.skip(process.env.CODEXIA_PROFILE !== 'full', 'The publishing contribution is selected by the full profile.');
  const author = await authorizeAuthor('desktop');
  const origin = new URL(page.url()).origin;
  const publicReaderOrigin = new URL(origin);
  const projectResponse = await author.fetch(`${origin}${rootPath}`, {
    method: 'POST',
    data: { title: `Publishing root share ${randomUUID()}` },
  });
  expect(projectResponse.status(), await projectResponse.text()).toBe(201);
  const { project } = (await projectResponse.json()) as { project: { id: string } };
  const projectId = project.id;
  const createDocument = async (input: { kind: string; title: string; orderKey: string; markdown: string; parentId?: string | null }) => {
    const response = await author.fetch(`${origin}${rootPath}/${projectId}/documents`, {
      method: 'POST',
      headers: { 'Idempotency-Key': randomUUID() },
      data: input,
    });
    expect(response.status(), await response.text()).toBe(201);
    return response.json() as Promise<{ document: { id: string } }>;
  };
  const volume = await createDocument({ kind: 'volume', title: '第一巻', orderKey: 'a', markdown: '' });
  const chapter = await createDocument({ kind: 'chapter', title: '第二章', orderKey: 'a', markdown: '', parentId: volume.document.id });
  const chapterScene = await createDocument({
    kind: 'scene',
    title: '同じタイトル',
    orderKey: 'a',
    markdown: 'CHAPTER-ONLY BODY\n',
    parentId: chapter.document.id,
  });
  const otherChapterScene = await createDocument({
    kind: 'scene',
    title: '別の節',
    orderKey: 'b',
    markdown: 'ANOTHER CHAPTER BODY\n',
    parentId: chapter.document.id,
  });
  const rootScene = await createDocument({
    kind: 'scene',
    title: '同じタイトル',
    orderKey: 'a',
    markdown: 'ROOT-ONLY BODY\n',
    parentId: null,
  });
  await createDocument({ kind: 'note', title: 'PRIVATE NOTE', orderKey: 'b', markdown: 'PRIVATE NOTE BODY\n', parentId: null });
  type ShareProposal = { proposalId: string; changeSet: Pick<ChangeSet, 'id' | 'projectId'> };
  const shareChangeSetPath = (id: string) => `${origin}${rootPath}/${projectId}/changesets/${encodeURIComponent(id)}`;
  const approveAndApply = async (proposal: ShareProposal, verifyApprovalOnly?: () => Promise<void>) => {
    expect(proposal.changeSet).toEqual({ id: proposal.proposalId, projectId });
    const path = shareChangeSetPath(proposal.proposalId);
    const proposedResponse = await author.fetch(path);
    expect(proposedResponse.status(), await proposedResponse.text()).toBe(200);
    const { changeSet } = (await proposedResponse.json()) as { changeSet: ChangeSet };
    expect(changeSet).toMatchObject({ id: proposal.proposalId, projectId, status: 'proposed' });
    expect(changeSet.operations).toHaveLength(1);
    expect(changeSet.operations[0]).toMatchObject({
      type: 'module.record.save',
      command: { projectId, moduleId: 'publishing', key: 'share-grants' },
    });

    const approval = await author.fetch(`${path}/approve`, {
      method: 'POST',
      data: { expectedVersion: changeSet.version },
    });
    expect(approval.status(), await approval.text()).toBe(200);
    const { changeSet: approved } = (await approval.json()) as { changeSet: ChangeSet };
    expect(approved).toMatchObject({ id: changeSet.id, projectId, status: 'approved' });
    await verifyApprovalOnly?.();
    const applied = await author.fetch(`${path}/apply`, {
      method: 'POST',
      data: { expectedVersion: approved.version },
    });
    expect(applied.status(), await applied.text()).toBe(200);
    expect(await applied.json()).toMatchObject({ changeSet: { id: changeSet.id, projectId, status: 'applied' } });
  };
  // Apply and read the expiring grant before proposing another revision of share-grants.
  const shortExpiryResponse = await author.fetch(`${origin}/api/projects/${projectId}/actions/publishing.shares.create`, {
    method: 'POST',
    data: { input: { kind: 'scene', id: rootScene.document.id, label: '短時間リンク', expiresInHours: 8 / 3600 } },
  });
  expect(shortExpiryResponse.ok(), await shortExpiryResponse.text()).toBe(true);
  const shortExpiryAction = (await shortExpiryResponse.json()) as {
    data: ShareProposal & { token: string; share: { id: string; expiresAt: string } };
  };
  await approveAndApply(shortExpiryAction.data);
  const shortExpiryUrl = new URL(`/r/publishing/${projectId}/${shortExpiryAction.data.token}`, publicReaderOrigin.origin);
  const shortExpiryBase = `${origin}/api/public/projects/${projectId}/modules/publishing/share/${encodeURIComponent(shortExpiryAction.data.token)}`;
  const liveGrant = await request.get(shortExpiryBase);
  expect(liveGrant.status()).toBe(200);
  expect(await liveGrant.json()).toMatchObject({ rootScenes: [{ id: rootScene.document.id }] });

  await authorizeAuthor('desktop', page, { path: `/desktop/projects/${projectId}/scenes/${chapterScene.document.id}` });
  await expect(editor(page)).toBeVisible();

  const menu = page.locator('.st-workspace-panel-menu');
  await menu.locator('summary').click();
  await menu.getByRole('button', { name: '読み取り専用共有リンクを表示', exact: true }).click();
  const panel = page.locator('[data-workspace-panel="module:publishing.share-links"]');
  const scope = panel.getByRole('combobox', { name: '範囲', exact: true });
  const target = panel.getByRole('combobox', { name: '対象', exact: true });
  await scope.selectOption('volume');
  await expect(target).toHaveValue(volume.document.id);
  await scope.selectOption('chapter');
  await expect(target).toHaveValue(chapter.document.id);
  await scope.selectOption('scene');
  await expect(target).toHaveValue(rootScene.document.id);
  await expect(target.locator('option')).toHaveText([
    '作品直下 / 同じタイトル',
    '第一巻 / 第二章 / 同じタイトル',
    '第一巻 / 第二章 / 別の節',
  ]);
  await target.selectOption(rootScene.document.id);
  await panel.getByLabel('表示名').fill('作品直下リンク');
  const shareResponse = page.waitForResponse(response => {
    const url = new URL(response.url());
    return response.request().method() === 'POST' && url.pathname.endsWith('/actions/publishing.shares.create');
  });
  await panel.getByRole('button', { name: 'リンク発行の提案を作成', exact: true }).click();
  const actionResponse = await shareResponse;
  expect(actionResponse.ok(), await actionResponse.text()).toBe(true);
  const actionBody = (await actionResponse.json()) as {
    ok: boolean;
    data: ShareProposal & { token: string; share: { id: string } };
  };
  expect(actionBody.ok).toBe(true);
  expect(actionResponse.request().postDataJSON()).toMatchObject({ input: { kind: 'scene', id: rootScene.document.id } });
  await expect(panel).toContainText('発行提案中：作品直下 / 同じタイトル');
  await expect(panel).toContainText('提案作成時点では読者はまだ開けません');
  await expect(panel).toContainText(`提案 ${actionBody.data.proposalId}`);

  const issuedUrl = new URL(await panel.locator('code').innerText());
  expect(issuedUrl.origin).toBe(publicReaderOrigin.origin);
  expect(issuedUrl.pathname).toBe(`/r/publishing/${projectId}/${actionBody.data.token}`);
  const readerContext = await browser.newContext();
  const readerPage = await readerContext.newPage();
  const publicReaderRequests: string[] = [];
  readerPage.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/public/projects/')) publicReaderRequests.push(url.origin);
  });
  try {
    await readerPage.goto(issuedUrl.toString());
    await expect(readerPage.getByRole('heading', { name: '共有された原稿' })).toBeVisible();
    await expect(readerPage.getByRole('alert')).toContainText('共有リンクは無効か、期限切れです。');

    expect((await readerContext.request.get(shareChangeSetPath(actionBody.data.proposalId))).status()).toBe(401);
    const publicBase = `${origin}/api/public/projects/${projectId}/modules/publishing/share/${encodeURIComponent(actionBody.data.token)}`;
    await approveAndApply(actionBody.data, async () => {
      expect((await readerContext.request.get(publicBase)).status()).toBe(404);
    });

    const catalogueResponse = await readerContext.request.get(publicBase);
    expect(catalogueResponse.ok(), await catalogueResponse.text()).toBe(true);
    const catalogue = (await catalogueResponse.json()) as {
      sceneCount: number;
      rootScenes: Array<{ id: string; title: string }>;
      tree: unknown[];
    };
    expect(catalogue.sceneCount).toBe(1);
    expect(catalogue.rootScenes).toEqual([{ id: rootScene.document.id, title: '同じタイトル' }]);
    expect(catalogue.tree).toEqual([]);
    await expect.poll(() => publicReaderRequests.length).toBeGreaterThan(0);
    expect(publicReaderRequests.every(requestOrigin => requestOrigin === publicReaderOrigin.origin)).toBe(true);
    await readerPage.goto(issuedUrl.toString());
    const selected = await readerContext.request.get(`${publicBase}/scenes/${encodeURIComponent(rootScene.document.id)}`);
    expect(selected.ok(), await selected.text()).toBe(true);
    expect(await selected.json()).toMatchObject({ id: rootScene.document.id, body: 'ROOT-ONLY BODY\n' });
    const other = await readerContext.request.get(`${publicBase}/scenes/${encodeURIComponent(chapterScene.document.id)}`);
    expect(other.status()).toBe(404);
    const secondChapterScene = await readerContext.request.get(`${publicBase}/scenes/${encodeURIComponent(otherChapterScene.document.id)}`);
    expect(secondChapterScene.status()).toBe(404);
    await expect(readerPage.getByRole('region', { name: '作品直下のシーン' }).getByRole('button')).toHaveText('同じタイトル');
    await readerPage.getByRole('button', { name: '同じタイトル', exact: true }).click();
    await expect(readerPage.getByText('ROOT-ONLY BODY')).toBeVisible();
    await expect(readerPage.getByText('CHAPTER-ONLY BODY')).toHaveCount(0);

    const revokeResponse = await author.fetch(`${origin}/api/projects/${projectId}/actions/publishing.shares.revoke`, {
      method: 'POST',
      data: { input: { id: actionBody.data.share.id } },
    });
    expect(revokeResponse.ok(), await revokeResponse.text()).toBe(true);
    const revokeAction = (await revokeResponse.json()) as { data: ShareProposal };
    expect((await readerContext.request.get(publicBase)).ok(), 'proposed revocation does not affect the published snapshot').toBe(true);
    await approveAndApply(revokeAction.data, async () => {
      expect((await readerContext.request.get(publicBase)).ok()).toBe(true);
    });
    await readerPage.goto(issuedUrl.toString());
    await expect(readerPage.getByRole('alert')).toContainText('共有リンクは無効か、期限切れです。');

    await expect.poll(async () => (await readerContext.request.get(shortExpiryBase)).status(), { timeout: 30_000 }).toBe(404);
    await readerPage.goto(shortExpiryUrl.toString());
    await expect(readerPage.getByRole('alert')).toContainText('共有リンクは無効か、期限切れです。');

    const listResponse = await author.fetch(`${origin}/api/projects/${projectId}/actions/publishing.shares.list`, {
      method: 'POST',
      data: { input: {} },
    });
    expect(listResponse.ok(), await listResponse.text()).toBe(true);
    const list = (await listResponse.json()) as {
      data: { shares: Array<{ id: string; active: boolean; expiresAt: string; revokedAt?: string }> };
    };
    const revokedShare = list.data.shares.find(share => share.id === actionBody.data.share.id);
    expect(revokedShare?.active).toBe(false);
    expect(revokedShare?.revokedAt).toBeTruthy();
    const expiredShare = list.data.shares.find(share => share.id === shortExpiryAction.data.share.id);
    expect(expiredShare).toMatchObject({ active: false, expiresAt: shortExpiryAction.data.share.expiresAt });
    expect(expiredShare?.revokedAt).toBeUndefined();
    expect(Date.parse(shortExpiryAction.data.share.expiresAt)).toBeLessThanOrEqual(Date.now());
  } finally {
    await readerContext.close();
  }
});
