import type { KnowledgeNodeId, ProjectId } from "@codexia/persistence-contracts";
import { createPostgresPersistence } from "@codexia/persistence-postgres";
import type { Page, Request, Route } from "@playwright/test";
import { expect, test } from "./author-oauth-fixture";
import { createOAuthWritingFixture, manuscriptEditor, openRevisionHistory } from "./postgres-fixture";

// Each feature of the workspace owns the reads it starts. These cases observe that ownership from the browser:
// one read per semantic scope, and a result that arrives after its key has changed is not shown.

const databaseUrl = process.env.CODEXIA_E2E_DATABASE_URL;

async function seedNodes(projectId: string, names: string[]): Promise<KnowledgeNodeId[]> {
  expect(databaseUrl, "the browser acceptance server must use a disposable PostgreSQL database").toBeTruthy();
  const persistence = createPostgresPersistence(databaseUrl!);
  const ids = names.map(() => crypto.randomUUID() as KnowledgeNodeId);
  try {
    await persistence.transaction(async transaction => {
      for (const [index, name] of names.entries()) {
        await transaction.saveKnowledgeNode({ projectId: projectId as ProjectId, id: ids[index]!, type: "person", name, attributes: {}, status: "confirmed", expectedVersion: null });
      }
    });
  } finally {
    await persistence.close();
  }
  return ids;
}

async function openKnowledgePanel(page: Page) {
  await manuscriptEditor(page).focus();
  await expect(page.locator(".cm-editor")).toHaveClass(/cm-focused/u);
  await page.getByRole("toolbar", { name: "ワークスペース配置" }).getByRole("button", { name: "調査", exact: true }).click();
  await expect(page.locator('[data-workspace-panel="inspector"]')).toBeVisible();
}

test("selecting a Knowledge node reads its detail, its evidence and the project documents once", async ({ page, authorizeAuthor }) => {
  const fixture = await createOAuthWritingFixture(authorizeAuthor, page, "desktop", `Feature ownership reads ${crypto.randomUUID()}`);
  const [nodeA] = await seedNodes(fixture.project.id, ["Ownership A", "Ownership B"]);
  await page.reload();
  await authorizeAuthor("desktop", page, { continueCurrentPage: true });
  await openKnowledgePanel(page);
  await expect(page.locator(".pg-knowledge-list li")).toHaveCount(2);

  const projectApi = `/api/v1/persistence/projects/${fixture.project.id}`;
  const reads: string[] = [];
  const observe = (request: Request) => {
    if (request.method() !== "GET") return;
    const { pathname } = new URL(request.url());
    if (pathname === `${projectApi}/nodes/${nodeA}`) reads.push("detail");
    else if (pathname === `${projectApi}/nodes/${nodeA}/evidence`) reads.push("evidence");
    else if (pathname === `${projectApi}/documents`) reads.push("documents");
  };
  page.on("request", observe);
  await page.locator(".pg-knowledge-list li").filter({ hasText: "Ownership A" }).getByRole("button").first().click();
  await expect(page.getByRole("region", { name: "Knowledge詳細" }).getByRole("heading", { name: "Ownership A", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Knowledgeの根拠" })).toContainText("このKnowledgeにリンクされた根拠はありません。");
  page.off("request", observe);
  test.info().annotations.push({ type: "reads-on-node-selection", description: JSON.stringify(reads) });
  console.log(`reads on node selection: ${JSON.stringify(reads)}`);

  // The Knowledge feature reads the detail and the evidence of the node once, and the outline already holds the
  // documents, so the inspector asks for none.
  expect(reads.filter(read => read === "detail")).toHaveLength(1);
  expect(reads.filter(read => read === "evidence")).toHaveLength(1);
  expect(reads.filter(read => read === "documents")).toHaveLength(0);
});

test("evidence that arrives for a node the author left is not shown for the node that is selected", async ({ page, authorizeAuthor }) => {
  const fixture = await createOAuthWritingFixture(authorizeAuthor, page, "desktop", `Feature ownership late evidence ${crypto.randomUUID()}`);
  const [nodeA, nodeB] = await seedNodes(fixture.project.id, ["Late A", "Late B"]);
  await page.reload();
  await authorizeAuthor("desktop", page, { continueCurrentPage: true });
  await openKnowledgePanel(page);
  await expect(page.locator(".pg-knowledge-list li")).toHaveCount(2);

  const evidenceOfA = new RegExp(`/api/v1/persistence/projects/${fixture.project.id}/nodes/${nodeA}/evidence`);
  let release!: () => void;
  let held!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const reached = new Promise<void>(resolve => {
    held = resolve;
  });
  // The held answer for A names B in its mention link: if it were applied to the selection of B, B would show it.
  const staleBody = JSON.stringify({
    evidence: [
      {
        anchor: { id: crypto.randomUUID(), projectId: fixture.project.id, documentId: fixture.scene.id, revisionId: crypto.randomUUID(), fromUtf16: 0, toUtf16: 3, status: "confirmed" },
        quote: "STALE-QUOTE",
        mentions: [{ link: { id: crypto.randomUUID(), nodeId: nodeB, status: "confirmed" }, node: null }],
        assertions: [],
      },
    ],
  });
  const hold = async (route: Route) => {
    held();
    await gate;
    // The page may have abandoned the request while it was held; then there is nothing left to answer.
    await route.fulfill({ status: 200, contentType: "application/json", body: staleBody }).catch(() => undefined);
  };
  await page.route(evidenceOfA, hold);
  const list = page.locator(".pg-knowledge-list");
  await list.locator("li").filter({ hasText: "Late A" }).getByRole("button").first().click();
  await reached;
  await list.locator("li").filter({ hasText: "Late B" }).getByRole("button").first().click();
  await expect(page.getByRole("region", { name: "Knowledge詳細" }).getByRole("heading", { name: "Late B", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Knowledgeの根拠" })).toContainText("Late Bの根拠");
  release();
  await page.waitForTimeout(500);
  const evidence = page.getByRole("region", { name: "Knowledgeの根拠" });
  await expect(evidence).toContainText("Late Bの根拠");
  await expect(evidence).not.toContainText("STALE-QUOTE");
  await page.unroute(evidenceOfA, hold);
});

test("closing the Revision history abandons the page that is still on its way and shows nothing for it", async ({ page, authorizeAuthor }) => {
  const fixture = await createOAuthWritingFixture(authorizeAuthor, page, "desktop", `Feature ownership revision abort ${crypto.randomUUID()}`);
  const revisionsUrl = `/api/v1/persistence/projects/${fixture.project.id}/documents/${fixture.scene.id}/revisions`;
  let held!: () => void;
  const reached = new Promise<void>(resolve => {
    held = resolve;
  });
  const abandoned: string[] = [];
  page.on("requestfailed", request => {
    if (new URL(request.url()).pathname === revisionsUrl) abandoned.push(request.failure()?.errorText ?? "");
  });
  // The request is held at the network layer, so the page can only abandon its wait; the server is never told to undo anything.
  await page.route(
    url => url.pathname === revisionsUrl,
    async () => {
      held();
      await new Promise(() => undefined);
    },
  );
  await openRevisionHistory(page);
  await reached;
  await expect(page.getByRole("status").filter({ hasText: "古いRevision履歴を読み込んでいます。" })).toBeVisible();
  await page.getByRole("button", { name: "Revision履歴", exact: true }).click();
  await expect(page.getByRole("region", { name: "Revision履歴", exact: true })).toHaveCount(0);
  await expect.poll(() => abandoned.length).toBeGreaterThan(0);
  expect(abandoned[0]).toMatch(/ABORTED/u);
  await expect(page.getByRole("status").filter({ hasText: "古いRevision履歴を読み込んでいます。" })).toHaveCount(0);
});
