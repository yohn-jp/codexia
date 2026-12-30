import { randomUUID } from 'node:crypto';
import type { ProposalStatus } from '@codexia/contracts';
import { createPostgresPersistence } from '@codexia/persistence-postgres';
import type { Page } from '@playwright/test';
import { persistenceLabels } from '../../app/src/persistence/labels.js';
import { workspaceLabels } from '../../app/src/workspace/labels.js';
import { CoreStore } from '../../packages/core/src/index.js';
import { type AuthorSession, expect, test } from './author-oauth-fixture';
import { workspaceHeading } from './author-oauth-server';
import {
  createOAuthWritingFixture,
  expectServerSaved,
  openProtectionDetails,
  replaceManuscript,
  useLayoutControl,
} from './postgres-fixture';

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

async function createReviewProject(
  author: AuthorSession,
  variant: 'default' | 'second-scene' | 'scene-impact' = 'default',
): Promise<Project> {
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
      content:
        'id: ch-review\ntype: chapter\nname: 『東の岬で最後に拾った地図』の来歴をたどりながら旅人と灯台守の証言を照合する章\nvolume: vol-review\norder: 1\n',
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
        ...(variant === 'scene-impact'
          ? [
              'world_time: {earliest: 1, latest: 1}',
              'location: loc-harbor',
              'state_events:',
              '  - sceneId: scene-review',
              '    kind: attribute',
              '    subject: char-akari',
              '    payload: {predicate: rank, value: Captain}',
              '    status: confirmed',
            ]
          : []),
        `manuscript: ${manuscriptPath}`,
        '',
      ].join('\n'),
    },
    ...Object.entries(fixtureFiles).map(([path, content]) => ({ path, revision: null, content })),
  ];
  if (variant === 'second-scene') {
    const otherManuscript = 'manuscript/vol-review/ch-review/scene-other.md';
    writes.push(
      {
        path: 'plot/volumes/vol-review/chapters/ch-review/scenes/scene-other.yaml',
        revision: null,
        content: `id: scene-other\ntype: scene\nname: Other Scene\nvolume: vol-review\nchapter: ch-review\norder: 2\nmanuscript: ${otherManuscript}\n`,
      },
      { path: otherManuscript, revision: null, content: '# Other Scene\n\nOther scene.\n' },
    );
  }
  if (variant === 'scene-impact') {
    writes.push(
      { path: 'bible/locations/loc-harbor.yaml', revision: null, content: 'id: loc-harbor\ntype: location\nname: Harbor\n' },
      { path: 'bible/locations/loc-hall.yaml', revision: null, content: 'id: loc-hall\ntype: location\nname: Hall\n' },
    );
    for (const [id, name, order, related] of [
      ['watch', 'Harbor Watch', 2, true],
      ['signal', 'Harbor Signal', 3, true],
      ['market', 'Market Day', 4, false],
    ] as const) {
      const base = `plot/volumes/vol-review/chapters/ch-${id}`;
      const manuscript = `manuscript/vol-review/ch-${id}/scene-${id}.md`;
      writes.push(
        {
          path: `${base}/chapter.yaml`,
          revision: null,
          content: `id: ch-${id}\ntype: chapter\nname: ${name}\nvolume: vol-review\norder: ${order}\n`,
        },
        {
          path: `${base}/scenes/scene-${id}.yaml`,
          revision: null,
          content: [
            `id: scene-${id}`,
            'type: scene',
            `name: ${name}`,
            'volume: vol-review',
            `chapter: ch-${id}`,
            'order: 1',
            `world_time: {earliest: ${order}, latest: ${order}}`,
            ...(related ? ['appears: [char-akari]'] : []),
            `manuscript: ${manuscript}`,
            '',
          ].join('\n'),
        },
        { path: manuscript, revision: null, content: `# ${name}\n\nAkari walked past the harbor.\n` },
      );
    }
  }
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
  const toolbar = page.getByRole('toolbar', { name: workspaceLabels.toolbar });
  await useLayoutControl(page, '調査');
  const menu = toolbar.locator('.st-workspace-panel-menu');
  await menu.locator('summary').click();
  await menu.getByRole('searchbox', { name: 'パネルを検索' }).fill(title);
  await menu.getByRole('button', { name: `${title}を表示`, exact: true }).click();
  const panel = page.locator(`[data-workspace-panel="module:${id}"]`);
  await expect(panel).toBeVisible();
  return panel;
}

async function openWorkspaceReviewPanel(page: Page): Promise<void> {
  await useLayoutControl(page, 'レビュー');
  await page
    .getByRole('tablist', { name: workspaceLabels.panelTabs })
    .getByRole('tab', { name: persistenceLabels.proposalReview, exact: true })
    .click();
  await expect(page.locator('[data-workspace-panel="review"]')).toBeVisible();
}

async function readChangeSet(author: AuthorSession, projectId: string, changeSetId: string) {
  const response = await author.fetch(
    `/api/v1/persistence/projects/${encodeURIComponent(projectId)}/changesets/${encodeURIComponent(changeSetId)}`,
  );
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { changeSet: { status: string; operations: unknown[] } }).changeSet;
}

async function readProposalStatus(author: AuthorSession, projectId: string, proposalId: string): Promise<ProposalStatus> {
  const response = await author.fetch(`/api/projects/${encodeURIComponent(projectId)}/proposals/${encodeURIComponent(proposalId)}`);
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as ProposalStatus;
}

const coreOnlyTest = test.extend({ optionalModules: false });

coreOnlyTest('Core presents native Knowledge review without Story or Speaker contributions', async ({ page, authorizeAuthor }) => {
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

  const workspace = page.getByRole('toolbar', { name: workspaceLabels.toolbar });
  const panelMenu = workspace.locator('.st-workspace-panel-menu');
  await panelMenu.locator('summary').click();
  await expect(panelMenu.getByRole('button', { name: '図鑑への提案を表示' })).toHaveCount(0);
  await expect(panelMenu.getByRole('button', { name: '話者確認キューを表示' })).toHaveCount(0);
  await panelMenu.locator('summary').click();
  await openWorkspaceReviewPanel(page);
  const card = page.locator('.native-changeset-card');
  await expect(card).toContainText(changeSet.id);
  await expect(card).toContainText('灯台守の候補');
  await expect(card.getByRole('button', { name: persistenceLabels.approve })).toBeEnabled();
  const canonicalNode = await author.fetch(`${projectPath}/nodes/${nodeId}`);
  expect(canonicalNode.status()).toBe(404);
});

test('Story selections isolate late detail, relationship and save responses', async ({ page, authorizeAuthor }) => {
  // biome-ignore lint/suspicious/noSkippedTests: the selected profile owns this acceptance case.
  test.skip(process.env.CODEXIA_PROFILE !== 'full', 'Story is selected by the full profile.');
  const initial = await authorizeAuthor('desktop', undefined, { apiSetupOnly: true });
  const project = await createReviewProject(initial, 'second-scene');
  await authorizeAuthor('desktop', page, { path: `/desktop/projects/${encodeURIComponent(project.id)}` });
  const panel = await openWorkspaceContributionPanel(page, 'story.inspector', '作品の設定');
  const selection = panel.getByRole('combobox', { name: '作品の設定項目' });
  await expect(selection.locator('option').filter({ hasText: 'Akari' })).toBeAttached();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route('**/api/projects/*/actions/story.entities.get', async route => {
    const body = route.request().postDataJSON() as { input: { id: string } };
    if (body.input.id !== 'char-akari') return route.continue();
    await gate;
    return route.continue();
  });
  try {
    await selection.selectOption('char-akari');
    await selection.selectOption('char-sumi');
    await expect(panel.getByRole('textbox', { name: '名前または題名' })).toHaveValue('Sumi');
    const late = page.waitForResponse(
      response =>
        actionResponse(response, 'story.entities.get') &&
        (response.request().postDataJSON() as { input: { id: string } }).input.id === 'char-akari',
    );
    release();
    await (await late).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(panel.getByRole('textbox', { name: '名前または題名' })).toHaveValue('Sumi');
    await expect(selection).toHaveValue('char-sumi');
  } finally {
    release();
  }
  let releaseLinks!: () => void;
  const linksGate = new Promise<void>(resolve => {
    releaseLinks = resolve;
  });
  await page.route('**/api/projects/*/actions/story.entities.backlinks', async route => {
    const body = route.request().postDataJSON() as { input: { id: string } };
    if (body.input.id === 'char-akari') await linksGate;
    return route.continue();
  });
  let failAppearances = true;
  await page.route('**/api/projects/*/actions/story.entities.appearances', route =>
    failAppearances && (route.request().postDataJSON() as { input: { id: string } }).input.id === 'char-sumi'
      ? route.abort()
      : route.continue(),
  );
  try {
    await selection.selectOption('char-akari');
    await expect(panel.getByRole('textbox', { name: '名前または題名' })).toHaveValue('Akari');
    await selection.selectOption('char-sumi');
    await expect(panel.getByRole('textbox', { name: '名前または題名' })).toHaveValue('Sumi');
    await expect(panel.getByRole('region', { name: '登場する場面' }).getByRole('alert')).toBeVisible();
    const previousLinks = page.waitForResponse(
      response =>
        actionResponse(response, 'story.entities.backlinks') &&
        (response.request().postDataJSON() as { input: { id: string } }).input.id === 'char-akari',
    );
    releaseLinks();
    await (await previousLinks).finished();
    await expect(panel.getByRole('textbox', { name: '名前または題名' })).toHaveValue('Sumi');
    await expect(panel.getByRole('button', { name: '変更を提案' })).toBeEnabled();
    failAppearances = false;
    await selection.selectOption('');
    await expect(selection).toHaveValue('');
    await expect(panel.getByRole('textbox', { name: '名前または題名' })).toHaveCount(0);
    await selection.selectOption('char-sumi');
    await expect(panel.getByRole('textbox', { name: '名前または題名' })).toHaveValue('Sumi');
    await expect(panel.getByRole('region', { name: '登場する場面' }).getByRole('alert')).toHaveCount(0);
  } finally {
    releaseLinks();
  }

  const navigator = await openWorkspaceContributionPanel(page, 'story.navigator', '物語の構成');
  let releaseOldSave!: () => void;
  let releaseNewSave!: () => void;
  const oldSave = new Promise<void>(resolve => {
    releaseOldSave = resolve;
  });
  const newSave = new Promise<void>(resolve => {
    releaseNewSave = resolve;
  });
  const action = 'story.scene.metadata.update';
  await page.route(`**/api/projects/*/actions/${action}`, async route => {
    const body = route.request().postDataJSON() as { input: { sceneId: string } };
    await (body.input.sceneId === 'scene-review' ? oldSave : newSave);
    return route.continue();
  });
  const submit = navigator.getByRole('button', { name: '場面情報の変更を提案' });
  const selected = navigator.getByRole('region', { name: '選択した場面' });
  const responseFor = (sceneId: string) =>
    page.waitForResponse(
      response =>
        actionResponse(response, action) && (response.request().postDataJSON() as { input: { sceneId: string } }).input.sceneId === sceneId,
    );
  try {
    await navigator.getByRole('button', { name: 'Review Scene', exact: true }).click();
    await expect(selected.getByRole('heading', { name: 'Review Scene' })).toBeVisible();
    await submit.click();
    await expect(submit).toBeDisabled();
    await navigator.getByRole('button', { name: 'Other Scene', exact: true }).click();
    await expect(selected.getByRole('heading', { name: 'Other Scene' })).toBeVisible();
    await submit.click();
    await expect(submit).toBeDisabled();
    const prior = responseFor('scene-review');
    releaseOldSave();
    await (await prior).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(submit).toBeDisabled();
    const current = responseFor('scene-other');
    releaseNewSave();
    await (await current).finished();
    await expect(submit).toBeEnabled();
  } finally {
    releaseOldSave();
    releaseNewSave();
  }
});

test('Story checks registered scene impact before proposing and returns from the manuscript to the same preview', async ({
  page,
  authorizeAuthor,
}) => {
  // biome-ignore lint/suspicious/noSkippedTests: the full profile provides the Story panel.
  test.skip(process.env.CODEXIA_PROFILE !== 'full', 'Story is selected by the full profile.');
  const initial = await authorizeAuthor('desktop', undefined, { apiSetupOnly: true });
  const project = await createReviewProject(initial, 'scene-impact');
  const baseline = await readReviewFiles(project.id, [scenePath, manuscriptPath]);
  await authorizeAuthor('desktop', page, { path: `/desktop/projects/${encodeURIComponent(project.id)}` });
  const navigator = await openWorkspaceContributionPanel(page, 'story.navigator', '物語の構成');
  await navigator.getByRole('button', { name: 'Review Scene', exact: true }).click();
  const metadata = navigator.getByRole('region', { name: '場面情報の編集' });
  await metadata.getByRole('combobox', { name: '場所', exact: true }).selectOption('loc-hall');
  await metadata.getByRole('listbox', { name: '登場する項目', exact: true }).selectOption(['char-sumi']);
  const [metadataPreview] = await Promise.all([
    page.waitForResponse(response => actionResponse(response, 'story.world-state.impact')),
    metadata.getByRole('button', { name: '変更の影響を確認', exact: true }).click(),
  ]);
  expect(metadataPreview.request().postDataJSON().input.patch).toEqual({ location: 'loc-hall', appears: ['char-sumi'] });
  expect((await metadataPreview.json()).ok).toBe(true);
  await expect(metadata.getByText('場所と登場する項目の変更', { exact: false })).toBeVisible();

  const outlineTab = page.getByRole('tab', { name: '作品と構成', exact: true });
  const editor = page.locator('[data-workspace-panel="editor"]');
  const sourceDocument = page
    .locator('[data-workspace-panel="outline"]')
    .getByRole('treeitem', { name: 'Review Scene シーン', exact: true });
  await outlineTab.click();
  await sourceDocument.click();
  await expect(editor.getByRole('heading', { name: 'Review Scene', exact: true })).toBeVisible();
  const panel = await openWorkspaceContributionPanel(page, 'story.world-state', '作中世界の状態');
  const temporal = panel.getByRole('region', { name: '物語内の時間と場面の状態' });
  await temporal.getByRole('combobox', { name: '場面', exact: true }).selectOption('scene-review');
  const start = temporal.getByLabel('開始日');
  const end = temporal.getByLabel('終了日');
  const analyze = temporal.getByRole('button', { name: '変更の影響を確認', exact: true });
  const propose = temporal.getByRole('button', { name: '物語内の時間の変更を提案' });
  const action = 'story.world-state.impact';
  let release!: () => void;
  const delay = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route(`**/api/projects/*/actions/${action}`, async route => {
    const { input } = route.request().postDataJSON() as { input: { patch: { world_time: { latest: number } } } };
    if (input.patch.world_time?.latest === 6) await delay;
    return route.continue();
  });

  try {
    await start.fill('6');
    await end.fill('6');
    const pending = page.waitForRequest(request => request.url().endsWith(`/actions/${action}`));
    await analyze.click();
    await pending;
    await expect(propose).toBeDisabled();
    await end.fill('7');
    release();
    await expect(temporal.getByText('入力が変わりました。', { exact: false })).toBeVisible();
    await expect(temporal.getByRole('list', { name: '見直す場面' })).toHaveCount(0);
    await expect(propose).toBeDisabled();

    const [response] = await Promise.all([
      page.waitForResponse(
        response => actionResponse(response, action) && response.request().postDataJSON().input.patch.world_time.latest === 7,
      ),
      analyze.click(),
    ]);
    const { data } = await response.json();
    expect(data.impact.affected.map((item: { sceneId: string }) => item.sceneId)).toEqual(['scene-watch', 'scene-signal']);
    const affected = temporal.getByRole('list', { name: '見直す場面' });
    await expect(affected).toContainText('Harbor Watch');
    await expect(affected).toContainText('Harbor Signal');
    await expect(affected).not.toContainText('Market Day');
    await expect(temporal.getByText('対象外 1場面', { exact: false })).toBeVisible();
    await page.route(`**/api/v1/persistence/projects/${project.id}/documents/*`, route =>
      route.request().method() === 'PATCH'
        ? route.fulfill({ status: 503, json: { error: 'Synthetic save interruption' } })
        : route.continue(),
    );
    const draft = '本文移動の後も残る未保存原稿。';
    await replaceManuscript(page, draft);
    await affected.getByRole('button', { name: /scene-watch.*現在の本文を開く/u }).click();
    await expect(page.locator('.cm-content')).toContainText('Harbor Watch');
    if (!(await panel.isVisible())) await page.getByRole('tab', { name: '作中世界の状態', exact: true }).click();
    await expect(start).toHaveValue('6');
    await expect(end).toHaveValue('7');
    await expect(affected).toContainText('Harbor Watch');

    const proposal = page.waitForRequest(request => request.url().endsWith('/actions/story.scene.metadata.update'));
    await propose.click();
    const { input } = (await proposal).postDataJSON();
    expect(input.patch).toEqual({ world_time: { earliest: 6, latest: 7 } });
    expect(input.baseRevision).toBe(data.impact.source.revision);
    await outlineTab.click();
    await sourceDocument.click();
    await expect(editor.locator('.cm-content')).toHaveText(draft);
    expect(await readReviewFiles(project.id, [scenePath, manuscriptPath])).toEqual(baseline);
    // A committed manuscript revision changes the host basis without discarding touched panel inputs.
    await page.unroute(`**/api/v1/persistence/projects/${project.id}/documents/*`);
    await replaceManuscript(page, '保存した新しい本文。');
    const protection = await openProtectionDetails(page);
    const save = protection.getByRole('button', { name: /今すぐ保存|作品への保存を再試行|保存結果を確認して再試行/u });
    await expect
      .poll(
        async () =>
          ((await save.count()) > 0 && (await save.isEnabled())) ||
          (await page.locator('.pg-save-state').getAttribute('data-state')) === 'saved',
      )
      .toBe(true);
    if ((await save.count()) && (await save.isEnabled())) await save.click();
    await expectServerSaved(page);
    if (!(await panel.isVisible())) await page.getByRole('tab', { name: '作中世界の状態', exact: true }).click();
    await expect(start).toHaveValue('6');
    await expect(end).toHaveValue('7');
    await expect(affected).toHaveCount(0);
    await expect(propose).toBeDisabled();
    await expect(analyze).toBeDisabled();
  } finally {
    release();
  }
});

test('full profile renders Story and Speaker review queues and turns both author decisions into unapproved Core proposals', async ({
  page,
  authorizeAuthor,
}) => {
  test.setTimeout(28_000);
  // The Full profile lane provides Story and Speaker review contributions.
  // biome-ignore lint/suspicious/noSkippedTests: the selected profile owns this acceptance case.
  test.skip(process.env.CODEXIA_PROFILE !== 'full', 'Story and Speaker review contributions are selected by the full profile.');
  const initialAuthor = await authorizeAuthor('desktop', undefined, { apiSetupOnly: true });
  const project = await createReviewProject(initialAuthor);
  // Open the seeded project through its canonical route. A prior workspace
  // selection can otherwise keep an older document active during async guards.
  const author = await authorizeAuthor('desktop', page, { path: `/desktop/projects/${encodeURIComponent(project.id)}` });
  await expect(workspaceHeading(page)).toBeVisible();
  await expect(page.locator('.pg-document-list')).toContainText('Review Volume');
  await expect(page.locator('.pg-document-list')).toContainText('Review Scene');

  // A long chapter title must not push the Story controls past the edge of the manuscript's side panel.
  await page.setViewportSize({ width: 1180, height: 900 });
  for (const [id, title, field] of [
    ['story.inspector', '作品の設定', '作品の設定項目'],
    ['story.continuity', '伏線と時系列', '章'],
  ] as const) {
    const panel = await openWorkspaceContributionPanel(page, id, title);
    const select = panel.getByRole('combobox', { name: field, exact: true });
    await expect(select.locator('option').nth(1)).toBeAttached();
    expect(
      await select.evaluate(element => {
        const control = element.getBoundingClientRect();
        const frame = element.closest('[data-workspace-panel]')?.getBoundingClientRect();
        return Boolean(frame && control.left >= frame.left && control.right <= frame.right);
      }),
    ).toBe(true);
  }
  const [zukanResponse, zukanPanel] = await Promise.all([
    page.waitForResponse(response => actionResponse(response, 'story.zukan-suggestions.list')),
    openWorkspaceContributionPanel(page, 'story.zukan-review', '図鑑への提案'),
  ]);
  expect(zukanResponse.ok()).toBe(true);
  const zukanResult = (await zukanResponse.json()) as {
    ok: boolean;
    data?: { pendingCount?: number; suggestions?: Array<Record<string, unknown>> };
  };
  expect(zukanResult.ok).toBe(true);
  expect(zukanResult.data?.pendingCount).toBe(1);
  expect(zukanResult.data?.suggestions?.some(item => item.id === 'zukan-review-queue-item' && item.status === 'pending')).toBe(true);
  await expect(zukanPanel.locator('[data-contribution="story.zukan-review"]')).toBeVisible();
  await expect(zukanPanel.getByText('確認待ち：1件')).toBeVisible();
  await expect(zukanPanel.getByText('Akari collects old maps.')).toBeVisible();

  const [zukanAction] = await Promise.all([
    page.waitForResponse(response => actionResponse(response, 'story.zukan-suggestions.reject')),
    zukanPanel.getByRole('button', { name: '却下を提案' }).click(),
  ]);
  expect(zukanAction.ok()).toBe(true);
  const zukanProposalResult = (await zukanAction.json()) as ProposalActionResult;
  expect(zukanProposalResult.ok).toBe(true);
  expect(zukanProposalResult.data?.suggestion).toMatchObject({ id: 'zukan-review-queue-item', status: 'rejected' });
  const zukanProposalId = zukanProposalResult.proposals?.[0]?.id;
  if (!zukanProposalId) throw new Error('The zukan action returned no proposal id');
  expect(zukanProposalId).toBeTruthy();
  const zukanStatus = await readProposalStatus(author, project.id, zukanProposalId);
  expect(zukanStatus.state).toBe('proposed');
  expect(zukanStatus.approvedOperationIds).toEqual([]);
  expect(zukanStatus.applications).toEqual([]);
  expect(zukanStatus.appliedOperationIds).toEqual([]);
  expect(zukanStatus.proposal.operations[0]?.writes.map(write => write.path)).toContain(zukanPath);
  // A profile refresh may remount the module and clear its transient notice.
  // The proposal must still leave the canonical suggestion pending until approval.
  await expect(zukanPanel.getByText('確認待ち：1件')).toBeVisible();
  await expect(zukanPanel.getByText('Akari collects old maps.')).toBeVisible();

  const [speakerResponse, speakerPanel] = await Promise.all([
    page.waitForResponse(response => actionResponse(response, 'speaker.review.queue')),
    openWorkspaceContributionPanel(page, 'speaker.review', '話者確認キュー'),
  ]);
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
  const [speakerAction] = await Promise.all([
    page.waitForResponse(response => actionResponse(response, 'speaker.override')),
    speakerRow.getByRole('button', { name: 'この話者をレビュー案として確定' }).click(),
  ]);
  expect(speakerAction.ok()).toBe(true);
  const speakerProposalResult = (await speakerAction.json()) as { ok: boolean; data?: { changeSet?: { id: string } } };
  expect(speakerProposalResult.ok).toBe(true);
  const speakerChangeSetId = speakerProposalResult.data?.changeSet?.id;
  if (!speakerChangeSetId) throw new Error('The speaker action returned no ChangeSet id');
  const speakerChangeSet = await readChangeSet(author, project.id, speakerChangeSetId);
  expect(speakerChangeSet.status).toBe('proposed');
  expect(speakerChangeSet.operations).toHaveLength(2);
  expect(JSON.stringify(speakerChangeSet.operations)).toContain(correctionsPath);
  // A module refresh can remount its transient status; the canonical speaker
  // attribution must remain unresolved until the Core proposal is applied.
  await expect(speakerPanel.getByRole('heading', { name: '未確定・低信頼の話者帰属' })).toBeVisible();
  await expect(speakerPanel.getByText('『この古地図を探している。』')).toBeVisible();

  const proposedFiles = await readReviewFiles(project.id, [zukanPath, scenePath, correctionsPath]);
  expect(JSON.parse(proposedFiles.get(zukanPath)?.trim() ?? '').status).toBe('pending');
  expect(proposedFiles.get(scenePath)).not.toMatch(/^speakerOverrides:/mu);
  expect(proposedFiles.has(correctionsPath)).toBe(false);

  await page.getByRole('tablist', { name: workspaceLabels.panelTabs }).getByRole('tab', { name: '作品と構成', exact: true }).click();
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
  const zukanCard = page.locator('.module-proposal-card').filter({ hasText: zukanProposalId });
  const speakerCard = page.locator('.native-changeset-select').filter({ hasText: speakerChangeSetId });
  await expect(zukanCard).toContainText('承認待ち');
  await expect(speakerCard).toHaveAttribute('data-status', 'proposed');
  await zukanCard.getByRole('button', { name: '承認して PostgreSQL Revision' }).click();
  await expect(zukanCard).toContainText('PostgreSQL 保存済み');
  const approvedZukanStatus = await readProposalStatus(author, project.id, zukanProposalId);
  const zukanOperationIds = zukanProposalResult.proposals?.[0]?.operations.map(operation => operation.id) ?? [];
  expect(approvedZukanStatus.approvedOperationIds).toEqual(zukanOperationIds);
  expect(approvedZukanStatus.appliedOperationIds).toEqual(zukanOperationIds);
  expect(approvedZukanStatus.applications).toHaveLength(zukanOperationIds.length);

  await page.reload();
  await expect(page).toHaveURL(new RegExp(`/desktop/projects/${encodeURIComponent(project.id)}/scenes/${selectedSceneId}`));
  await authorizeAuthor('desktop', page, { continueCurrentPage: true });
  await openWorkspaceReviewPanel(page);
  await expect(zukanCard).toContainText('PostgreSQL 保存済み');
  await expect(speakerCard).toHaveAttribute('data-status', 'proposed');
  const finalFiles = await readReviewFiles(project.id, [zukanPath, scenePath, correctionsPath]);
  expect(JSON.parse(finalFiles.get(zukanPath)?.trim() ?? '').status).toBe('rejected');
  expect(finalFiles.get(scenePath)).not.toMatch(/^speakerOverrides:/mu);
  expect(finalFiles.has(correctionsPath)).toBe(false);
});
