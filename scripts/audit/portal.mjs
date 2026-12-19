#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readApprovedOpenapi } from '../../packages/http-contract/scripts/approved-openapi.mjs';
import { LIKEC4_OPERATIONS_VIEW_ID, LIKEC4_SOURCE_PATH, LIKEC4_VERSION, LIKEC4_VIEW_ID } from '../architecture/contract.mjs';
import { LIKEC4_PUBLIC_BUNDLE, LIKEC4_PUBLIC_LICENSE } from '../architecture/webcomponent.mjs';
import { primaryNavigationGroups, primaryRoute } from '../pages-ui/navigation.mjs';
import { inspectHtml } from '../shared/html-document.mjs';
import { verifyDocsMarkdown } from './export.mjs';
import { generateManualActions } from './manual-actions.mjs';
import { containsCredentialPattern } from './publication-policy.mjs';
import { verifySpecifications } from './specifications.mjs';
import { statusBadge } from './status.mjs';

const self = fileURLToPath(import.meta.url);
const YAML = createRequire(new URL('../../packages/http-contract/package.json', import.meta.url))('yaml');
const CANONICAL_ORIGIN = 'https://yohn-jp.github.io/codexia';
const PRIMARY_ROUTES = primaryNavigationGroups.flatMap(({ items }) => items.map(([id]) => primaryRoute(id)));
const MAX_SITE_BYTES = 900 * 1024 * 1024;
const SHA = /^[a-f0-9]{40}$/u;
const SNAPSHOT_OUTPUT = /^(?:repomix\.json|docs\.md|part-\d{4,}\.json)$/u;
const REVIEW_OUTPUTS = new Set(['gemini-review.md', 'gemini-diff.md', 'preview.json', 'rules.json', 'index.md', 'index.html']);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const esc = value => String(value).replace(/[&<>"']/gu, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function readPageFile(path, encoding, message = 'Expected a regular Pages file') {
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    assert.ok(fstatSync(fd).isFile(), message);
    return readFileSync(fd, encoding);
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'EMLINK'].includes(error.code)) throw new Error(message, { cause: error });
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function canonicalOrigin(value) {
  assert.ok(value === CANONICAL_ORIGIN, 'Pages origin must be the canonical public repository site');
  return value;
}

function page(site, route) {
  const path = route === '/' ? 'index.html' : route.endsWith('/') ? `${route.slice(1)}index.html` : route.slice(1);
  return join(site, path);
}

function likec4Provenance(site, sourceSha) {
  const atlasPath = join(site, 'architecture', 'manifest.json');
  if (!existsSync(atlasPath)) return undefined;
  const atlas = JSON.parse(readPageFile(atlasPath, 'utf8'));
  const diagrams = atlas.diagrams?.filter(item => item.renderer === 'likec4');
  for (const [id, viewId] of [
    ['system-1', LIKEC4_VIEW_ID],
    ['system-3', LIKEC4_OPERATIONS_VIEW_ID],
  ]) {
    assert.ok(
      diagrams?.some(item => item.id === id && item.viewId === viewId),
      `LikeC4 ${id} view missing`,
    );
  }
  assert.equal(atlas.sourceSha, sourceSha, 'LikeC4 Atlas source mismatch');
  const lockPath = 'scripts/architecture/pnpm-lock.yaml';
  const atSource = path => execFileSync('git', ['show', `${sourceSha}:${path}`]);
  const modelDigest = sha256(atSource(LIKEC4_SOURCE_PATH));
  const lock = atSource(lockPath);
  const version = JSON.parse(atSource('scripts/architecture/package.json').toString('utf8')).dependencies?.likec4;
  assert.equal(version, LIKEC4_VERSION, 'Unexpected LikeC4 generator version');
  const lockDocuments = YAML.parseAllDocuments(lock.toString('utf8')).map(document => {
    assert.equal(document.errors.length, 0, 'Invalid LikeC4 pnpm lock');
    return document.toJS();
  });
  const manifests = lockDocuments.filter(document => document?.importers?.['.']?.dependencies?.likec4);
  assert.equal(manifests.length, 1, 'Expected exactly one pinned LikeC4 pnpm importer');
  const imported = manifests[0].importers['.'].dependencies.likec4;
  assert.equal(imported.specifier, version, 'LikeC4 pnpm specifier mismatch');
  assert.ok(
    imported.version === version || imported.version?.startsWith(`${version}(`),
    'LikeC4 pnpm resolution differs from the pinned version',
  );
  const integrity = manifests[0].packages?.[`likec4@${version}`]?.resolution?.integrity;
  assert.match(integrity ?? '', /^sha512-[A-Za-z0-9+/=]+$/u, 'LikeC4 pnpm lock integrity missing');
  const views = new Set();
  for (const diagram of diagrams) {
    assert.equal(diagram.sourceModel, LIKEC4_SOURCE_PATH, 'LikeC4 model path mismatch');
    assert.equal(diagram.sourceModelSha256, modelDigest, 'LikeC4 model digest mismatch');
    assert.equal(diagram.artifact, LIKEC4_PUBLIC_BUNDLE, 'LikeC4 web component path mismatch');
    assert.match(diagram.viewId ?? '', /^[a-zA-Z][a-zA-Z0-9_-]*$/u, 'Invalid LikeC4 view ID');
    assert.ok(!views.has(diagram.viewId), 'Duplicate LikeC4 view ID');
    views.add(diagram.viewId);
  }
  const outputs = [LIKEC4_PUBLIC_BUNDLE, LIKEC4_PUBLIC_LICENSE].map(name => {
    const path = `architecture/${name}`;
    const content = readPageFile(join(site, path));
    assert.ok(content.length > 0, 'Empty LikeC4 publication artifact');
    return { path, sha256: sha256(content) };
  });
  return {
    sourceSha,
    generatedAt: new Date().toISOString(),
    publication: 'public',
    model: { path: LIKEC4_SOURCE_PATH, sha256: modelDigest },
    generator: { name: 'likec4', version, integrity, lockPath, lockSha256: sha256(lock) },
    views: diagrams.map(({ id, viewId }) => ({ id, viewId })),
    outputs,
  };
}

function makeRoutes(site, sourceSha, origin, audit) {
  const snapshotBranches = [...new Set((audit.branches ?? []).map(branch => branch.sha))]
    .filter(sha => audit.snapshots?.[sha]?.status !== 'blocked')
    .sort();
  const reviewBranches = Object.entries(audit.reviews ?? {})
    .filter(([, review]) => ['ready', 'partial'].includes(review.status))
    .map(([sha]) => sha)
    .sort();
  const requirementsReady = existsSync(page(site, '/requirements/html/'));
  const designSearchReady = requirementsReady && existsSync(join(site, 'design-search', 'pagefind-entry.json'));
  const traceabilityReady = requirementsReady && existsSync(page(site, '/requirements/traceability/'));
  const rootLinks = [
    ...PRIMARY_ROUTES.filter(
      route => ![primaryRoute('api'), primaryRoute('requirements')].includes(route) || existsSync(page(site, route)),
    ).map(route => route.slice(1)),
    'manifest.json',
    ...snapshotBranches.flatMap(sha => [`snapshots/${sha}/`, `snapshots/${sha}/repomix.json`]),
    ...reviewBranches.map(sha => `reviews/${sha}/index.html`),
  ];
  const staticRoutes = [
    {
      route: '/',
      label: '開発ポータル',
      description: '設計・要求・API契約・CI観測・ソース監査への入口。',
      category: '概要',
      sourceSha,
      generationStatus: 'ready',
      coverageStatus: 'site-routes',
      dataKind: 'build-snapshot',
      externalDocumentationUrl: 'https://github.com/yohn-jp/codexia/tree/main/docs',
      internalLinks: rootLinks,
    },
    {
      route: primaryRoute('specifications'),
      label: '設計書・要求一覧',
      description: 'StrictDocの設計正本・要求・トレーサビリティを閲覧します。',
      category: '検証',
      sourceSha,
      generationStatus: existsSync(page(site, '/requirements/html/')) ? 'ready' : 'unavailable',
      coverageStatus: 'see-manifest',
      dataKind: 'build-snapshot',
      externalDocumentationUrl: 'https://github.com/yohn-jp/codexia/tree/main/docs/requirements',
      internalLinks: existsSync(page(site, '/requirements/html/'))
        ? ['../../', 'docs/requirements/REQUIREMENT-REGISTER.sdoc-TRACE.html']
        : ['../../'],
    },
    {
      route: primaryRoute('requirements'),
      label: '実装トレーサビリティ',
      description: '要求と実装の対応関係、実行証拠、未解決の追跡不足をソースSHA別に確認します。',
      category: '検証',
      sourceSha,
      generationStatus: traceabilityReady ? 'ready' : 'unavailable',
      coverageStatus: 'obligation-and-surface-status',
      dataKind: 'build-snapshot',
      externalDocumentationUrl: `https://github.com/yohn-jp/codexia/tree/${sourceSha}/docs/verification/TRACEABILITY-REGISTER.sdoc`,
      internalLinks: traceabilityReady ? ['../../', '../html/', 'traceability.json'] : ['../../'],
    },
    ...(existsSync(page(site, '/api/'))
      ? [
          {
            route: primaryRoute('api'),
            label: 'API仕様',
            description: 'TypeSpecから生成した現行・計画中のOpenAPI契約。実際の稼働状況とは区別します。',
            category: '契約',
            sourceSha,
            generationStatus: 'ready',
            coverageStatus: 'current-and-target-contract',
            dataKind: 'build-snapshot',
            externalDocumentationUrl: `https://github.com/yohn-jp/codexia/tree/${sourceSha}/packages/http-contract/src`,
            internalLinks: ['../', 'codexia.openapi.yaml', 'manifest.json'],
          },
        ]
      : []),
    {
      route: primaryRoute('architecture'),
      label: '設計アトラス',
      description: 'LikeC4と設計正本から生成した構成図・関連図を探索します。',
      category: '設計',
      sourceSha,
      generationStatus: existsSync(page(site, '/architecture/')) ? 'ready' : 'unavailable',
      coverageStatus: 'see-manifest',
      dataKind: 'build-snapshot',
      externalDocumentationUrl: `https://github.com/yohn-jp/codexia/tree/${sourceSha}/docs`,
      internalLinks: ['../'],
    },
    {
      route: primaryRoute('ci'),
      label: 'CI観測',
      description: 'PR単位のGitHub Actions実行時間・待機・依存関係を観測します。',
      category: '検証',
      generationStatus: existsSync(page(site, '/ci/')) ? 'ready' : 'unavailable',
      coverageStatus: 'live-public-actions-api',
      dataKind: 'browser-live',
      externalDocumentationUrl: 'https://github.com/yohn-jp/codexia/actions',
      internalLinks: ['../'],
    },
    {
      route: primaryRoute('actions'),
      label: '手動実行ワークフロー',
      description: '手動実行可能なワークフローを探してGitHub Actionsへ移動します。',
      category: '運用',
      sourceSha,
      generationStatus: existsSync(page(site, '/actions/')) ? 'ready' : 'unavailable',
      coverageStatus: 'workflow-dispatch-inventory',
      dataKind: 'build-snapshot',
      externalDocumentationUrl: 'https://github.com/yohn-jp/codexia/actions',
      internalLinks: ['../'],
    },
    {
      route: primaryRoute('security'),
      label: 'コードスキャン',
      description: 'GitHubのコードスキャン結果を認証付きで取得し、端末に保存します。結果は公開しません。',
      category: 'セキュリティ',
      generationStatus: existsSync(page(site, '/security/')) ? 'ready' : 'unavailable',
      coverageStatus: 'authorized-main-alerts',
      dataKind: 'browser-authenticated',
      externalDocumentationUrl: 'https://github.com/yohn-jp/codexia/security/code-scanning',
      internalLinks: ['../'],
    },
    {
      route: primaryRoute('audit'),
      label: 'ソース監査',
      description: 'ソーススナップショットとレビュー入力資料を取得します。レビュー済みとは扱いません。',
      category: '監査',
      generationStatus: existsSync(page(site, '/audit/')) ? 'ready' : 'unavailable',
      coverageStatus: audit.branches?.length ? 'branch-head-snapshots' : 'empty',
      dataKind: 'branch-head-snapshot',
      observedAt: audit.observedAt,
      internalLinks: ['../', '../manifest.json'],
    },
  ];
  const entries = new Map(staticRoutes.map(item => [item.route, item]));
  const routes = ['/', ...PRIMARY_ROUTES].map(route => entries.get(route)).filter(Boolean);
  for (const sha of snapshotBranches) {
    const snapshot = audit.snapshots[sha];
    routes.push({
      route: `/snapshots/${sha}/`,
      label: `ソーススナップショット ${sha.slice(0, 12)}`,
      description: 'Repomixソース一覧と完全性マニフェスト。',
      category: '監査',
      sourceSha: sha,
      generationStatus: 'ready',
      coverageStatus: snapshot.status,
      dataKind: 'branch-head-snapshot',
      observedAt: audit.observedAt,
      externalDocumentationUrl: `https://github.com/yohn-jp/codexia/tree/${sha}`,
      internalLinks: [`../../audit/#sha-${sha}`, 'manifest.json', ...snapshot.outputs.map(item => item.name)],
    });
  }
  for (const sha of reviewBranches) {
    const review = audit.reviews[sha],
      outputs = JSON.parse(readFileSync(join(site, 'reviews', sha, 'manifest.json'), 'utf8')).outputs;
    routes.push({
      route: `/reviews/${sha}/`,
      label: `レビュー入力資料 ${sha.slice(0, 12)}`,
      description: 'レビュー用に選定した資料。AIレビューの結果ではありません。',
      category: '監査',
      sourceSha: sha,
      generationStatus: 'ready',
      coverageStatus: review.status,
      dataKind: 'branch-head-snapshot',
      observedAt: audit.observedAt,
      externalDocumentationUrl: `https://github.com/yohn-jp/codexia/tree/${sha}`,
      internalLinks: [`../../audit/#sha-${sha}`, 'manifest.json', ...outputs.map(item => item.name)],
    });
  }
  const likec4 = likec4Provenance(site, sourceSha);
  const scalar = existsSync(join(site, 'api', 'manifest.json'))
    ? JSON.parse(readPageFile(join(site, 'api', 'manifest.json'), 'utf8'))
    : undefined;
  assert.ok(!scalar || scalar.sourceSha === sourceSha, 'Scalar API reference source mismatch');
  return {
    schemaVersion: 1,
    siteOrigin: origin,
    sourceSha,
    ...(designSearchReady ? { designSearch: { sourceSha } } : {}),
    generatedAt: new Date().toISOString(),
    ...(likec4 ? { likec4 } : {}),
    ...(scalar ? { scalar } : {}),
    routes,
  };
}

const ARROW_ICON =
  '<svg class="cx-tool-arrow" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>';
const SEARCH_ICON =
  '<svg class="cx-search-icon" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>';

function renderPortal(manifest, audit) {
  const snapshotSet = new Set(manifest.routes.filter(x => x.route.startsWith('/snapshots/')).map(x => x.sourceSha));
  const reviewSet = new Set(manifest.routes.filter(x => x.route.startsWith('/reviews/')).map(x => x.sourceSha));
  const labels = {
    'obligation-and-surface-status': '要求と実装の対応',
    'workflow-dispatch-inventory': '手動実行の対象',
    empty: '該当なし',
    'build-snapshot': 'ビルド時点',
    'browser-live': 'ブラウザー観測',
    'browser-authenticated': 'ブラウザー内で認証',
    'authorized-main-alerts': 'GitHub API読み取り専用・main',
    'branch-head-snapshot': 'ブランチの記録時点',
    'see-manifest': '収録範囲はマニフェスト参照',
    'current-and-target-contract': '現行・計画中のAPI契約',
    'live-public-actions-api': '公開Actions API',
    'branch-head-snapshots': '観測済みのブランチ',
  };
  const label = value => esc(labels[value] ?? value);
  const tools = routes =>
    routes
      .map(route => manifest.routes.find(item => item.route === route))
      .filter(Boolean)
      .map(item => {
        const available = item.generationStatus === 'ready';
        const target = item.route.slice(1);
        const detail =
          item.route === '/audit/'
            ? `<details class="cx-pages-disclosure"><summary>観測した${(audit.branches ?? []).length}ブランチ・収録状況</summary><div class="cx-pages-disclosure-content"><ul class="cx-pages-branch-list">${(
                audit.branches ?? []
              )
                .map(branch => {
                  const sha = branch.sha,
                    snapshot = audit.snapshots?.[sha],
                    review = audit.reviews?.[sha];
                  const snapLink = snapshotSet.has(sha)
                    ? `<a href="snapshots/${sha}/">スナップショット詳細 · ${esc(sha)}</a> · <a href="snapshots/${sha}/repomix.json" download="codexia-${sha}-repomix.json">JSONを保存</a>`
                    : `スナップショット ${statusBadge(snapshot?.status)} · ${esc(sha)}`;
                  const reviewStatus = review?.status ?? 'unavailable';
                  const reviewText = reviewSet.has(sha)
                    ? `<a href="reviews/${sha}/index.html">レビュー資料 ${statusBadge(review.status)}</a>`
                    : statusBadge(reviewStatus);
                  return `<li id="portal-sha-${esc(sha)}"><div class="cx-pages-branch-main"><strong>${esc(branch.branch)}</strong>${statusBadge(snapshot?.status ?? 'unavailable')}</div><p>${snapLink}</p><p>レビュー入力資料 · ${reviewText}</p></li>`;
                })
                .join(
                  '',
                )}</ul><p><a class="cx-pages-action" href="manifest.json">監査マニフェストを見る</a> <a class="cx-pages-action" href="audit/">ソース監査へ移動</a></p></div></details>`
            : '';
        const status = available ? '' : `<span class="cx-tool-status" data-state="unavailable">${statusBadge('unavailable')}</span>`;
        return `<li class="cx-tool"><h3><a href="${esc(target)}">${esc(item.label)}${ARROW_ICON}</a>${status}</h3><p>${esc(item.description)}</p><small>${label(item.dataKind)} · ${label(item.coverageStatus)}</small>${detail}</li>`;
      })
      .join('\n');
  const searchAssets = manifest.designSearch
    ? '<link rel="stylesheet" href="design-search/pagefind-ui.css"><script src="design-search/pagefind-ui.js" defer></script><script src="design-search/init.js" defer></script>'
    : '';
  const search = manifest.designSearch
    ? `<section class="cx-pages-search" aria-labelledby="design-search-title" lang="ja"><h2 id="design-search-title">設計文書を探す</h2><p class="cx-pages-footnote">設計正本・要求・UIDを横断検索します。検索結果から文書を開けます。</p><div class="cx-search-field">${SEARCH_ICON}<div id="design-search"></div><kbd class="cx-search-hint">Ctrl+/</kbd></div></section>`
    : '';
  const overview = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Codexia 開発ポータル</title>${searchAssets}</head><body><main class="cx-pages-container cx-pages-main"><div class="cx-portal-intro"><header class="cx-pages-hero"><h1>Codexia 開発ポータル</h1><p class="cx-pages-lede">設計から実装をたどり、CIの実行記録と監査資料を確認できます。</p></header>${search}</div>${primaryNavigationGroups.map(({ label, items }) => `<section class="cx-tools"><h2>${esc(label)}</h2><ul>${tools(items.map(([id]) => primaryRoute(id)))}</ul></section>`).join('')}<footer class="cx-pages-footer"><p class="cx-pages-source-line"><span>公開サイトのビルド元SHA</span><code class="cx-pages-code">${esc(manifest.sourceSha)}</code></p><h2>プロジェクトの参照先</h2><div class="cx-pages-actions"><a class="cx-pages-action" href="https://github.com/yohn-jp/codexia/tree/${esc(manifest.sourceSha)}/docs">設計正本（GitHub）</a><a class="cx-pages-action" href="https://github.com/yohn-jp/codexia">リポジトリ</a><a class="cx-pages-action" href="https://github.com/yohn-jp/codexia/actions">Actions実行履歴</a></div><small>設計図はビルド時点、CIはブラウザーで取得した公開データ、監査資料は観測されたソースの記録です。表示状態はリリース認定や全CI成功を意味しません。</small></footer></main></body></html>\n`;
  return overview;
}

function renderSnapshotLanding(sha, snapshot, branchLabels) {
  const parts = (snapshot.outputs ?? []).filter(item => item.name.startsWith('part-'));
  const full = (snapshot.outputs ?? []).find(item => item.name === 'repomix.json');
  assert.ok(full, 'Snapshot full export is missing');
  const docsLink = (snapshot.outputs ?? []).some(item => item.name === 'docs.md')
    ? `<a class="cx-pages-action" href="docs.md" download="codexia-${sha}-docs.md">mainの設計文書を保存</a>`
    : '';
  const status = ['ready', 'partial'].includes(snapshot.status) ? snapshot.status : 'unavailable';
  const partLinks = parts
    .map(
      item =>
        `<li><div class="cx-pages-file-entry"><a class="cx-pages-action" href="${esc(item.name)}" download="codexia-${sha}-${esc(item.name)}">${esc(item.name)}を保存</a><span>${item.bytes} バイト${item.scope ? ` · ${esc(item.scope)}` : ''}</span></div><span class="cx-pages-output-detail">SHA-256 <code class="cx-pages-code">${esc(item.sha256)}</code></span></li>`,
    )
    .join('');
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ソーススナップショット ${sha}</title></head><body><main class="cx-pages-container cx-pages-main"><header class="cx-pages-hero"><h1>ソーススナップショット</h1><p class="cx-pages-lede">観測したブランチHEADから生成したソース資料です。</p><div class="cx-pages-meta"><span class="cx-pages-meta-label">ソースSHA</span><code class="cx-pages-code">${sha}</code><span class="cx-pages-meta-label">観測対象</span><span>${branchLabels.map(esc).join(', ') || 'ブランチHEAD'}</span>${statusBadge(status)}<span>${snapshot.fileCount} ファイル収録 · ${snapshot.excludedCount} 件除外</span></div><div class="cx-pages-actions"><a class="cx-pages-action cx-pages-action--primary" href="repomix.json" download="codexia-${sha}-repomix.json">全体JSONを保存</a>${docsLink}<a class="cx-pages-action" href="manifest.json" download="codexia-${sha}-manifest.json">マニフェストを保存</a><a class="cx-pages-action" href="repomix.json">JSONを表示</a><a class="cx-pages-action" href="../../audit/#sha-${sha}">監査画面でこのSHAを開く</a></div><p class="cx-pages-footnote">マニフェストには収録範囲・除外対象・各成果物のSHA-256が記録されています。</p></header><section><h2>スナップショットのファイル</h2>${parts.length ? `<details class="cx-pages-disclosure"><summary>分割ファイルを表示 (${parts.length}件)</summary><div class="cx-pages-disclosure-content"><ul class="cx-pages-output-list">${partLinks}</ul></div></details>` : '<p class="cx-pages-footnote">分割ファイルはありません。</p>'}</section></main></body></html>\n`;
}

function generateSnapshotPages(site, audit) {
  for (const sha of [...new Set((audit.branches ?? []).map(branch => branch.sha))]) {
    assert.match(sha, SHA, 'Invalid snapshot source identifier');
    const snapshot = audit.snapshots?.[sha];
    if (!snapshot || snapshot.status === 'blocked') continue;
    assert.ok(['ready', 'partial'].includes(snapshot.status), 'Invalid snapshot status');
    assert.ok(Array.isArray(snapshot.outputs), 'Snapshot outputs are unavailable');
    for (const output of snapshot.outputs) assert.ok(SNAPSHOT_OUTPUT.test(output.name), 'Invalid snapshot output name');
    const labels = audit.branches.filter(branch => branch.sha === sha).map(branch => branch.branch);
    const directory = join(site, 'snapshots', sha);
    assert.ok(existsSync(directory), 'Snapshot directory is missing');
    writeFileSync(join(directory, 'index.html'), renderSnapshotLanding(sha, snapshot, labels));
  }
}

function renderUnavailable(item, sourceSha) {
  const local = item.route.split('/').filter(Boolean).length >= 2 ? '../../' : '../';
  const fallback = item.externalDocumentationUrl
    ? `<a class="cx-pages-action" href="${esc(item.externalDocumentationUrl)}">関連するGitHubのソースを見る</a>`
    : '';
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(item.label)}は利用できません</title></head><body><main class="cx-pages-container cx-pages-main"><section class="cx-pages-empty" data-state="unavailable"><h1>${esc(item.label)}は利用できません</h1><p>このページはビルド元SHA <code class="cx-pages-code">${esc(sourceSha)}</code> では生成されませんでした。</p><p>別の機能はポータルから開けます。</p><div class="cx-pages-actions"><a class="cx-pages-action cx-pages-action--primary" href="${local}">開発ポータルへ戻る</a>${fallback}</div></section></main></body></html>\n`;
}

function inventory(site) {
  const files = [];
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      const absolute = join(dir, name),
        stat = lstatSync(absolute),
        rel = relative(site, absolute).split(sep).join('/');
      assert.ok(!stat.isSymbolicLink(), 'Symlink in Pages artifact');
      if (stat.isDirectory()) walk(absolute);
      else {
        assert.ok(stat.isFile(), 'Non-regular Pages artifact');
        assert.ok(
          !/(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519))(?:$|\/)/iu.test(rel),
          'Sensitive filename in Pages artifact',
        );
        assert.ok(!/\.(?:pem|key|p12|pfx|sqlite(?:-wal|-shm)?|db)$/iu.test(rel), 'Private or database artifact');
        files.push({ absolute, rel, bytes: stat.size });
      }
    }
  }
  walk(site);
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  assert.ok(totalBytes <= MAX_SITE_BYTES, `Pages artifact exceeds the 900 MiB publication budget (${totalBytes} bytes)`);
  return files;
}

function inspectSecrets(files) {
  for (const file of files) {
    const bytes = readPageFile(file.absolute);
    if (bytes.includes(0)) continue;
    const content = bytes.toString('utf8');
    assert.ok(!containsCredentialPattern(content), `Credential-like value in public artifact: ${file.rel}`);
  }
}

function localTarget(site, htmlPath, href, origin) {
  if (!href || /^(?:mailto:|tel:|data:|javascript:)/iu.test(href)) return null;
  const pageRel = relative(site, htmlPath).split(sep).join('/');
  const pageDir = pageRel;
  let targetUrl;
  try {
    targetUrl = new URL(href, `${origin}/${pageDir}`);
  } catch {
    throw new Error('Invalid local HTML link');
  }
  if (targetUrl.origin !== new URL(origin).origin) return null;
  const prefix = new URL(`${origin}/`).pathname;
  assert.ok(targetUrl.pathname.startsWith(prefix), 'Same-origin link escapes the project base path');
  let relPath = decodeURIComponent(targetUrl.pathname.slice(prefix.length));
  if (!relPath || targetUrl.pathname.endsWith('/')) relPath += 'index.html';
  const normalized = resolve(site, relPath);
  assert.ok(normalized === site || normalized.startsWith(site + sep), 'Link escapes the Pages artifact');
  return { path: normalized, fragment: targetUrl.hash ? decodeURIComponent(targetUrl.hash.slice(1)) : '' };
}

function allowedOutputs(outputs, allowed) {
  assert.ok(Array.isArray(outputs), 'Output manifest missing');
  const names = new Set();
  for (const output of outputs) {
    assert.ok(
      output &&
        typeof output === 'object' &&
        typeof output.name === 'string' &&
        output.name === output.name.split(/[\\/]/u).at(-1) &&
        allowed(output.name),
      'Invalid declared output',
    );
    assert.ok(!names.has(output.name), 'Duplicate declared output');
    assert.ok(
      Number.isSafeInteger(output.bytes) && output.bytes >= 0 && /^[a-f0-9]{64}$/u.test(output.sha256),
      'Invalid output integrity record',
    );
    names.add(output.name);
  }
  return names;
}

function verifyOutputs(directory, outputs, allowed, extra = []) {
  const names = allowedOutputs(outputs, allowed);
  assert.ok(names.size > 0, 'No declared outputs');
  for (const output of outputs) {
    const bytes = readPageFile(join(directory, output.name), undefined, 'Output is not a regular file');
    assert.equal(bytes.length, output.bytes, 'Output size mismatch');
    assert.equal(sha256(bytes), output.sha256, 'Output digest mismatch');
  }
  const actual = readdirSync(directory).sort();
  const expected = [...names, 'manifest.json', ...extra].sort();
  assert.ok(JSON.stringify(actual) === JSON.stringify(expected), 'Undeclared output in SHA directory');
  return names;
}

function inspectPage(path, pagesByPath) {
  if (!pagesByPath.has(path)) pagesByPath.set(path, inspectHtml(readPageFile(path, 'utf8')));
  return pagesByPath.get(path);
}

function assertFragment(target, pagesByPath) {
  if (target.fragment) {
    assert.ok(inspectPage(target.path, pagesByPath).anchors.has(target.fragment), 'Internal HTML fragment target is missing');
  }
}

export function generate(siteDir, sourceSha, originValue) {
  const site = resolve(siteDir),
    origin = canonicalOrigin(originValue);
  assert.ok(SHA.test(sourceSha), 'Expected exact 40-character source SHA');
  assert.ok(awaitGitHead() === sourceSha, 'Source SHA does not match the exact checked-out commit');
  assert.ok(existsSync(join(site, 'manifest.json')), 'Audit branch manifest is required');
  const auditIndex = join(site, 'audit', 'index.html');
  assert.ok(existsSync(auditIndex), 'Audit exporter must write /audit/index.html before portal generation');
  const audit = JSON.parse(readFileSync(join(site, 'manifest.json'), 'utf8'));
  generateSnapshotPages(site, audit);
  generateManualActions(site);
  const manifest = makeRoutes(site, sourceSha, origin, audit);
  assert.equal(manifest.routes.find(x => x.route === '/audit/').generationStatus, 'ready');
  for (const item of manifest.routes) {
    if (item.generationStatus === 'ready') continue;
    const output = page(site, item.route);
    mkdirSync(resolve(output, '..'), { recursive: true });
    writeFileSync(output, renderUnavailable(item, sourceSha));
  }
  writeFileSync(join(site, 'index.html'), renderPortal(manifest, audit));
  writeFileSync(
    join(site, 'sitemap.json'),
    json(manifest.routes.map(({ route, label, description, category }) => ({ route, label, description, category }))),
  );
  writeFileSync(join(site, 'site-manifest.json'), json(manifest));
  return manifest;
}

function awaitGitHead() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function shaDirectories(site, kind, expectedShas) {
  const root = join(site, kind),
    expected = [...expectedShas].sort();
  if (!existsSync(root)) {
    assert.equal(expected.length, 0, 'Expected SHA directories are missing');
    return;
  }
  assert.ok(lstatSync(root).isDirectory() && !lstatSync(root).isSymbolicLink(), 'Invalid SHA artifact directory');
  assert.ok(JSON.stringify(readdirSync(root).sort()) === JSON.stringify(expected), 'Undeclared SHA artifact directory');
}

function verifyAuditArtifacts(site, audit) {
  assert.ok(Array.isArray(audit.branches) && audit.snapshots && typeof audit.snapshots === 'object', 'Invalid audit manifest');
  const branchShas = new Set();
  for (const branch of audit.branches) {
    assert.ok(branch && typeof branch.branch === 'string' && SHA.test(branch.sha), 'Invalid branch record');
    branchShas.add(branch.sha);
  }
  const snapshotShas = Object.keys(audit.snapshots).sort();
  assert.deepEqual(snapshotShas, [...branchShas].sort(), 'Snapshot registry does not match observed branches');
  const readySnapshots = [];
  for (const sha of snapshotShas) {
    const item = audit.snapshots[sha];
    assert.ok(['ready', 'partial', 'blocked'].includes(item.status), 'Invalid snapshot status');
    const directory = join(site, 'snapshots', sha);
    if (item.status === 'blocked') {
      assert.ok(!existsSync(directory), 'Blocked snapshot has published files');
      continue;
    }
    readySnapshots.push(sha);
    const nestedPath = join(directory, 'manifest.json'),
      nested = JSON.parse(readFileSync(nestedPath, 'utf8'));
    assert.ok(nested.sourceSha === sha && nested.status === item.status, 'Snapshot metadata disagrees with site registry');
    assert.ok(
      item.fileCount === nested.files?.length && item.excludedCount === nested.excluded?.length,
      'Snapshot coverage counts disagree',
    );
    assert.ok(sha256(JSON.stringify(item.outputs)) === sha256(JSON.stringify(nested.outputs)), 'Snapshot output registries disagree');
    const names = verifyOutputs(directory, nested.outputs, name => SNAPSHOT_OUTPUT.test(name), ['index.html']);
    assert.ok(names.has('repomix.json'), 'Snapshot full export is missing');
    const full = JSON.parse(readFileSync(join(directory, 'repomix.json'), 'utf8'));
    assert.ok(full.audit?.sourceSha === sha && full.audit?.status === nested.status, 'Full source export identity disagrees');
    assert.ok(Object.keys(full.files ?? {}).length === nested.files.length, 'Full source export coverage disagrees');
    const main = audit.branches.some(branch => branch.branch === 'main' && branch.sha === sha);
    assert.equal(names.has('docs.md'), main, 'Main docs export scope disagrees');
    if (main) {
      const docs = nested.outputs.find(output => output.name === 'docs.md');
      assert.equal(docs.scope, 'docs/');
      verifyDocsMarkdown(readFileSync(join(directory, 'docs.md')), sha, docs.files);
    }
  }
  shaDirectories(site, 'snapshots', readySnapshots);

  const reviews = audit.reviews ?? {};
  assert.ok(reviews && typeof reviews === 'object' && !Array.isArray(reviews), 'Invalid review registry');
  const readyReviews = [];
  for (const [sha, review] of Object.entries(reviews).sort(([a], [b]) => a.localeCompare(b))) {
    assert.ok(SHA.test(sha) && branchShas.has(sha), 'Review references an unobserved source');
    assert.ok(['ready', 'partial', 'blocked', 'no-diff'].includes(review.status), 'Invalid review status');
    const directory = join(site, 'reviews', sha);
    if (!['ready', 'partial'].includes(review.status)) {
      assert.ok(!existsSync(directory), 'Unavailable review has published files');
      continue;
    }
    readyReviews.push(sha);
    const nested = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
    assert.ok(nested.sourceSha === sha && nested.status === review.status, 'Review metadata disagrees with site registry');
    assert.ok(nested.published === review.published && nested.omitted === review.omitted, 'Review coverage counts disagree');
    verifyOutputs(directory, nested.outputs, name => REVIEW_OUTPUTS.has(name));
  }
  shaDirectories(site, 'reviews', readyReviews);
  return { readySnapshots, readyReviews };
}

function validateRegistry(site, manifest, audit, origin, pagesByPath) {
  const base = ['/', ...PRIMARY_ROUTES.filter(route => route !== primaryRoute('api') || existsSync(page(site, route)))];
  const snapshotRoutes = Object.keys(audit.snapshots)
    .filter(sha => audit.snapshots[sha].status !== 'blocked')
    .sort()
    .map(sha => `/snapshots/${sha}/`);
  const reviewRoutes = Object.entries(audit.reviews ?? {})
    .filter(([, review]) => ['ready', 'partial'].includes(review.status))
    .map(([sha]) => sha)
    .sort()
    .map(sha => `/reviews/${sha}/`);
  const expected = [...base, ...snapshotRoutes, ...reviewRoutes];
  assert.ok(Array.isArray(manifest.routes), 'Site route registry is missing');
  assert.ok(
    JSON.stringify(manifest.routes.map(item => item.route)) === JSON.stringify(expected),
    'Site route registry does not match generated pages',
  );
  assert.ok(new Set(manifest.routes.map(item => item.route)).size === manifest.routes.length, 'Duplicate site route');
  assert.ok(
    manifest.routes.every(item => item.siteOrigin === undefined || item.siteOrigin === origin),
    'Route origin mismatch',
  );
  const sitemapPath = join(site, 'sitemap.json'),
    sitemap = JSON.parse(readFileSync(sitemapPath, 'utf8'));
  const projection = manifest.routes.map(({ route, label, description, category }) => ({ route, label, description, category }));
  assert.ok(sha256(JSON.stringify(sitemap)) === sha256(JSON.stringify(projection)), 'Sitemap does not match site registry');
  const sourceSha = manifest.sourceSha;
  for (const item of manifest.routes) {
    assert.ok(
      typeof item.label === 'string' && typeof item.description === 'string' && typeof item.category === 'string',
      'Invalid route metadata',
    );
    assert.ok(['ready', 'unavailable'].includes(item.generationStatus), 'Invalid route generation status');
    const sourceIsIndependent = ['/ci/', '/audit/', '/security/'].includes(item.route);
    if (sourceIsIndependent) assert.ok(item.sourceSha === undefined, 'Live or aggregate route was assigned a misleading source SHA');
    else assert.ok(typeof item.sourceSha === 'string' && SHA.test(item.sourceSha), 'Invalid route source SHA');
    const target = page(site, item.route);
    assert.ok(existsSync(target), 'Registered route is missing');
    if (item.generationStatus === 'unavailable') {
      const html = readFileSync(target, 'utf8');
      assert.ok(html.includes('unavailable') && html.includes(sourceSha), 'Unavailable route has no generated fallback page');
      assert.ok(item.externalDocumentationUrl, 'Unavailable route has no source fallback');
    }
    assert.ok(Array.isArray(item.internalLinks), 'Route internal-link inventory missing');
    const isShaPage = item.route.startsWith('/snapshots/') || item.route.startsWith('/reviews/');
    if (!isShaPage && !sourceIsIndependent) assert.ok(item.sourceSha === sourceSha, 'Static route source SHA differs from Pages build');
    if (item.externalDocumentationUrl) {
      let url;
      try {
        url = new URL(item.externalDocumentationUrl);
      } catch {
        throw new Error('Invalid GitHub source fallback');
      }
      assert.ok(
        url.protocol === 'https:' && url.hostname === 'github.com' && url.pathname.startsWith('/yohn-jp/codexia'),
        'Invalid GitHub source fallback',
      );
    }
    for (const link of item.internalLinks) {
      const local = localTarget(site, target, link, origin);
      assert.ok(local && existsSync(local.path), 'Registered internal link is missing');
      assertFragment(local, pagesByPath);
    }
  }
  const requirements = manifest.routes.find(item => item.route === '/requirements/html/');
  if (requirements.generationStatus === 'ready') verifySpecifications(site, sourceSha);
  const traceability = manifest.routes.find(item => item.route === '/requirements/traceability/');
  if (traceability.generationStatus === 'ready') {
    const trace = JSON.parse(
      readPageFile(join(site, 'requirements', 'traceability', 'traceability.json'), 'utf8', 'Requirements traceability JSON is missing'),
    );
    assert.equal(trace.schemaVersion, 1, 'Requirements traceability schema version mismatch');
    assert.equal(trace.sourceSha, sourceSha, 'Requirements traceability source mismatch');
    assert.ok(
      Array.isArray(trace.requirements) && Array.isArray(trace.obligations) && Array.isArray(trace.reverseTrace),
      'Requirements traceability projection is incomplete',
    );
    const requirementsManifest = verifySpecifications(site, sourceSha);
    const expectedQualification = {
      status: 'PENDING_PAGES_PUBLISH',
      sourceSha,
      publisher: '.github/workflows/repository-audit.yml',
      strictDocStaticStaging: 'PASSED',
      strictDocBrowserAcceptance: 'PASSED',
      publicUrlConfirmation: 'PENDING',
      publisherExecution: trace.execution,
      detail: 'Staging checks passed; this exact source SHA still requires public Pages URL confirmation.',
    };
    assert.deepEqual(trace.pagesQualification, expectedQualification, 'Traceability TRC-07 qualification is missing, stale, or foreign');
    assert.deepEqual(
      requirementsManifest.pagesQualification,
      expectedQualification,
      'Requirements manifest TRC-07 qualification differs from public trace JSON',
    );
    assert.ok(
      trace.verificationReceipt &&
        trace.verificationReceipt.sourceSha === sourceSha &&
        ['OBSERVED', 'NOT_AVAILABLE'].includes(trace.verificationReceipt.status),
      'Verify artifact receipt is missing or source-mismatched',
    );
    assert.deepEqual(
      requirementsManifest.verificationReceipt,
      trace.verificationReceipt,
      'Verify artifact receipt differs between trace JSON and requirements manifest',
    );
    assert.equal(trace.verifyObservation?.sourceSha, sourceSha, 'Verify observation source mismatch');
    assert.deepEqual(
      requirementsManifest.verifyObservation,
      trace.verifyObservation,
      'Verify observation differs between trace JSON and requirements manifest',
    );
    assert.deepEqual(
      requirementsManifest.qualificationGates,
      trace.qualificationGates,
      'Qualification gate projection differs between trace JSON and requirements manifest',
    );
    assert.deepEqual(
      Object.keys(trace.qualificationGates ?? {}).sort(),
      ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7'],
      'Qualification gates G0-G7 are incomplete',
    );
  }
  const apiRoute = manifest.routes.find(item => item.route === '/api/');
  if (apiRoute) {
    assert.equal(apiRoute.generationStatus, 'ready', 'API reference generation must be complete before publication');
    assert.equal(apiRoute.sourceSha, sourceSha, 'API reference route source SHA differs from Pages build');
    const apiManifest = verifyScalar(site, sourceSha);
    assert.deepEqual(manifest.scalar, apiManifest, 'Top-level Scalar provenance differs from API artifact manifest');
  } else assert.equal(manifest.scalar, undefined, 'Scalar provenance exists without a registered route');
  const architecture = manifest.routes.find(item => item.route === '/architecture/');
  if (architecture.generationStatus === 'ready') {
    const atlas = JSON.parse(readPageFile(join(site, 'architecture', 'manifest.json'), 'utf8'));
    assert.ok(atlas.sourceSha === sourceSha, 'Architecture source SHA differs from Pages build');
    const expectedLikec4 = likec4Provenance(site, sourceSha);
    if (expectedLikec4) {
      assert.ok(manifest.likec4, 'LikeC4 publication provenance missing');
      const { generatedAt: ignored, ...expected } = expectedLikec4;
      const { generatedAt, ...recorded } = manifest.likec4;
      assert.ok(!Number.isNaN(Date.parse(generatedAt)), 'LikeC4 generation time invalid');
      assert.deepEqual(recorded, expected, 'LikeC4 publication digest or provenance mismatch');
    } else assert.equal(manifest.likec4, undefined, 'LikeC4 provenance has no published view');
    assert.ok(Array.isArray(atlas.diagrams) && atlas.diagrams.length > 0, 'Architecture diagram manifest is empty');
    const images = [];
    const diagramIds = [];
    for (const diagram of atlas.diagrams) {
      assert.ok(diagram && typeof diagram.id === 'string' && /^[a-z]+-\d+$/u.test(diagram.id), 'Invalid Architecture diagram identity');
      assert.ok(!diagramIds.includes(diagram.id), 'Duplicate Architecture diagram identity');
      diagramIds.push(diagram.id);
      assert.ok(['likec4', 'mermaid'].includes(diagram.renderer), 'Invalid Architecture diagram renderer');
      if (diagram.renderer === 'likec4') {
        assert.equal(diagram.image, undefined, 'Native LikeC4 view must not point to an SVG');
        continue;
      }
      assert.ok(
        typeof diagram.image === 'string' && /^svg\/[a-z]+-\d+\.svg$/u.test(diagram.image) && diagram.image === `svg/${diagram.id}.svg`,
        'Invalid Architecture SVG path',
      );
      assert.ok(!images.includes(diagram.image), 'Duplicate Architecture SVG path');
      images.push(diagram.image);
      const svg = readPageFile(
        join(site, 'architecture', diagram.image),
        'utf8',
        'Architecture SVG asset is missing or not a regular file',
      );
      assert.ok(/<svg(?:\s|>)/u.test(svg.slice(0, 2048)) && /<\/svg>/u.test(svg.slice(-2048)), 'Invalid Architecture SVG asset');
    }
    const architectureEntries = readdirSync(join(site, 'architecture')).sort();
    assert.deepEqual(
      architectureEntries,
      ['atlas.css', 'atlas.js', 'index.html', 'likec4', 'manifest.json', 'svg'],
      'Unexpected Architecture build output',
    );
    assert.deepEqual(
      readdirSync(join(site, 'architecture', 'likec4')).sort(),
      [LIKEC4_PUBLIC_BUNDLE, LIKEC4_PUBLIC_LICENSE].map(name => name.split('/').at(-1)).sort(),
      'Unexpected LikeC4 build output',
    );
    assert.ok(
      JSON.stringify(readdirSync(join(site, 'architecture', 'svg')).sort()) === JSON.stringify(images.map(image => image.slice(4)).sort()),
      'Architecture SVG directory differs from manifest',
    );
  }
  const securityRoute = manifest.routes.find(item => item.route === '/security/');
  assert.ok(
    securityRoute.generationStatus === 'ready' &&
      securityRoute.sourceSha === undefined &&
      securityRoute.dataKind === 'browser-authenticated',
    'Security export must not claim a source snapshot',
  );
  const securityDir = join(site, 'security');
  assert.deepEqual(
    readdirSync(securityDir).sort(),
    ['api.mjs', 'app.mjs', 'index.html', 'security.css'],
    'Unexpected Security export artifact',
  );
  const securityHtml = readPageFile(join(securityDir, 'index.html'), 'utf8');
  assert.ok(
    securityHtml.includes('Content-Security-Policy') && securityHtml.includes('connect-src https://api.github.com'),
    'Security export CSP is required',
  );
  const auditRoute = manifest.routes.find(item => item.route === '/audit/');
  assert.ok(
    auditRoute.generationStatus === 'ready' && auditRoute.sourceSha === undefined && auditRoute.observedAt === audit.observedAt,
    'Source Audit route does not preserve branch observation provenance',
  );
  for (const sha of snapshotRoutes.map(route => route.split('/')[2])) {
    const item = manifest.routes.find(route => route.route === `/snapshots/${sha}/`);
    assert.ok(
      item.sourceSha === sha && item.coverageStatus === audit.snapshots[sha].status && item.dataKind === 'branch-head-snapshot',
      'Snapshot route metadata disagrees with its SHA manifest',
    );
  }
  for (const sha of reviewRoutes.map(route => route.split('/')[2])) {
    const item = manifest.routes.find(route => route.route === `/reviews/${sha}/`);
    assert.ok(
      item.sourceSha === sha && item.coverageStatus === audit.reviews[sha].status && item.dataKind === 'branch-head-snapshot',
      'Review route metadata disagrees with its SHA manifest',
    );
  }
}

function verifyScalar(site, sourceSha) {
  const directory = join(site, 'api'),
    manifestPath = join(directory, 'manifest.json');
  const manifest = JSON.parse(readPageFile(manifestPath, 'utf8', 'Scalar artifact manifest is missing'));
  assert.equal(manifest.schemaVersion, 1, 'Unexpected Scalar artifact manifest version');
  assert.equal(manifest.sourceSha, sourceSha, 'Scalar artifact source SHA mismatch');
  assert.equal(manifest.publication, 'public-static-contract', 'Scalar artifact publication classification mismatch');
  assert.deepEqual(
    manifest.targetState,
    { contract: 'generated-target', runtime: 'partial-generated-route-registration', verification: 'not-asserted-by-this-page' },
    'Scalar target/runtime/verification state must remain explicit',
  );
  assert.equal(manifest.input?.path, 'packages/http-contract/openapi/codexia.openapi.yaml', 'Scalar input path mismatch');
  const source = readApprovedOpenapi(process.cwd(), sourceSha);
  const routes = execFileSync('git', ['show', `${sourceSha}:packages/http-contract/test/fixtures/admitted-routes.json`]);
  const contractPackageBytes = execFileSync('git', ['show', `${sourceSha}:packages/http-contract/package.json`]);
  const pnpmLock = execFileSync('git', ['show', `${sourceSha}:pnpm-lock.yaml`]);
  const lock = execFileSync('git', ['show', `${sourceSha}:scripts/pages-api/pnpm-lock.yaml`]);
  const admitted = JSON.parse(routes.toString('utf8'));
  const routeStates = Object.fromEntries([
    ...admitted.current.map(value => [
      `${value.slice(0, value.indexOf(' ')).toLowerCase()} ${value.slice(value.indexOf(' ') + 1)}`,
      'current',
    ]),
    ...admitted.target.map(value => [
      `${value.slice(0, value.indexOf(' ')).toLowerCase()} ${value.slice(value.indexOf(' ') + 1)}`,
      'target',
    ]),
  ]);
  assert.equal(
    manifest.routeInventory?.path,
    'packages/http-contract/test/fixtures/admitted-routes.json',
    'Scalar admitted-route source path mismatch',
  );
  assert.equal(manifest.routeInventory?.sha256, sha256(routes), 'Scalar admitted-route source digest mismatch');
  assert.equal(manifest.routeInventory?.currentCount, admitted.current.length, 'Scalar current route count mismatch');
  assert.equal(manifest.routeInventory?.targetCount, admitted.target.length, 'Scalar target route count mismatch');
  assert.deepEqual(
    manifest.routeInventory?.operationStates,
    Object.fromEntries(Object.entries(routeStates).sort(([a], [b]) => a.localeCompare(b))),
    'Scalar per-operation route states differ from the admitted inventory',
  );
  assert.equal(manifest.typeSpec?.packagePath, 'packages/http-contract/package.json', 'TypeSpec package path mismatch');
  assert.equal(manifest.typeSpec?.packageSha256, sha256(contractPackageBytes), 'TypeSpec package digest mismatch');
  assert.equal(manifest.typeSpec?.lockPath, 'pnpm-lock.yaml', 'TypeSpec lock path mismatch');
  assert.equal(manifest.typeSpec?.lockSha256, sha256(pnpmLock), 'TypeSpec lock digest mismatch');
  const contractPackage = JSON.parse(contractPackageBytes.toString('utf8'));
  const expectedTypeSpecVersions = Object.fromEntries(
    ['@typespec/compiler', '@typespec/http', '@typespec/openapi', '@typespec/openapi3'].map(name => [
      name,
      contractPackage.devDependencies?.[name],
    ]),
  );
  assert.deepEqual(manifest.typeSpec?.versions, expectedTypeSpecVersions, 'Scalar TypeSpec versions differ from the source package');
  for (const [name, version] of Object.entries(expectedTypeSpecVersions))
    assert.ok(pnpmLock.toString('utf8').includes(`'${name}@${version}'`), `TypeSpec lock is missing ${name}@${version}`);
  const lockData = YAML.parse(lock.toString('utf8'));
  const scalarVersion = JSON.parse(execFileSync('git', ['show', `${sourceSha}:scripts/pages-api/package.json`])).devDependencies[
    '@scalar/api-reference'
  ];
  const scalarPackage = lockData.packages?.[`@scalar/api-reference@${scalarVersion}`];
  assert.equal(
    lockData.importers?.['.']?.devDependencies?.['@scalar/api-reference']?.specifier,
    scalarVersion,
    'Scalar pnpm importer version mismatch',
  );
  assert.ok(scalarPackage?.resolution?.integrity, 'Scalar pnpm package is not integrity pinned');
  assert.equal(manifest.generator?.name, '@scalar/api-reference', 'Scalar generator identity mismatch');
  assert.equal(manifest.generator?.version, scalarVersion, 'Scalar generator version mismatch');
  assert.equal(manifest.generator?.integrity, scalarPackage.resolution.integrity, 'Scalar package integrity mismatch');
  assert.equal(manifest.generator?.lockPath, 'scripts/pages-api/pnpm-lock.yaml', 'Scalar lock path mismatch');
  assert.equal(manifest.generator?.lockSha256, sha256(lock), 'Scalar lock digest mismatch');
  assert.equal(manifest.input?.sha256, sha256(source), 'Scalar source contract digest mismatch');
  assert.ok(
    manifest.buildTool?.name === 'esbuild' &&
      manifest.buildTool?.version ===
        (lockData.importers?.['.']?.devDependencies?.esbuild?.version === '0.28.2' && lockData.packages?.['esbuild@0.28.2']
          ? '0.28.2'
          : undefined),
    'Scalar bundler does not match lockfile',
  );
  assert.ok(!Number.isNaN(Date.parse(manifest.generatedAt)), 'Scalar generation timestamp is invalid');
  assert.deepEqual(
    readdirSync(directory).sort(),
    ['THIRD_PARTY_NOTICES.txt', 'codexia.openapi.yaml', 'index.html', 'manifest.json', 'scalar-reference.css', 'scalar-reference.js'],
    'Unexpected Scalar artifact output',
  );
  const names = verifyOutputs(directory, manifest.outputs, name =>
    ['THIRD_PARTY_NOTICES.txt', 'codexia.openapi.yaml', 'index.html', 'scalar-reference.css', 'scalar-reference.js'].includes(name),
  );
  assert.deepEqual(
    [...names].sort(),
    ['THIRD_PARTY_NOTICES.txt', 'codexia.openapi.yaml', 'index.html', 'scalar-reference.css', 'scalar-reference.js'],
    'Scalar output registry mismatch',
  );
  assert.match(
    readPageFile(join(directory, 'THIRD_PARTY_NOTICES.txt'), 'utf8'),
    /Copyright Scalar[\s\S]*MIT License/u,
    'Scalar license notice is missing',
  );
  assert.match(
    readPageFile(join(directory, 'scalar-reference.js'), 'utf8'),
    /@license\s+MIT/u,
    'Upstream bundled legal comments are missing',
  );
  const yaml = readPageFile(join(directory, 'codexia.openapi.yaml'), 'utf8');
  assert.ok(yaml.includes('openapi: 3.1.0'), 'Scalar output is not OpenAPI 3.1');
  assert.equal(manifest.input?.outputSha256, sha256(Buffer.from(yaml)), 'Scalar sanitized OpenAPI output digest mismatch');
  assert.doesNotMatch(yaml, /^\s*servers:\s*$/mu, 'Scalar output contains a root/path/operation server declaration');
  assert.doesNotMatch(yaml, /^\s*\$ref:\s*https?:/mu, 'Scalar output contains an external schema reference');
  assert.ok(
    (yaml.match(/^\s*x-codexia-pages-status:/gmu) ?? []).length === admitted.current.length + admitted.target.length,
    'Per-operation status annotations are incomplete',
  );
  const html = readPageFile(join(directory, 'index.html'), 'utf8');
  assert.ok(html.includes("connect-src 'self'"), 'Scalar CSP must prohibit external fetches');
  assert.ok(
    html.includes('TypeSpecから生成したOpenAPI 3.1契約') &&
      html.includes('現行と認定された操作は生成済みのルート・スキーマ一覧に基づいてFastifyに登録'),
    'Scalar page must distinguish contract from implementation',
  );
  assert.ok(
    html.includes('認証情報の例を除外') && html.includes('APIサーバーへのリクエスト送信・認証値入力はできません'),
    'Scalar publication boundary notice missing',
  );
  assert.ok(html.includes('認証方式の定義') && html.includes('ApiKeyAuth'), 'Read-only authentication scheme details missing');
  return manifest;
}

export function finalize(siteDir, originValue) {
  const site = resolve(siteDir),
    origin = canonicalOrigin(originValue);
  const top = JSON.parse(readFileSync(join(site, 'manifest.json'), 'utf8'));
  const registry = JSON.parse(readFileSync(join(site, 'site-manifest.json'), 'utf8'));
  assert.ok(registry.siteOrigin === origin, 'Site registry origin mismatch');
  const allowedShas = Object.entries(top.reviews ?? {})
    .filter(([, review]) => ['ready', 'partial'].includes(review.status))
    .map(([sha]) => sha);
  for (const sha of allowedShas) {
    assert.ok(SHA.test(sha), 'Invalid review source identifier');
    const reviewsRoot = join(site, 'reviews');
    const folder = join(reviewsRoot, sha),
      manifestPath = join(folder, 'manifest.json');
    assert.ok(lstatSync(reviewsRoot).isDirectory(), 'Review root is not a regular directory');
    assert.ok(lstatSync(folder).isDirectory(), 'Review SHA directory is not a regular directory');
    const detail = JSON.parse(readPageFile(manifestPath, 'utf8', 'Review manifest is not a regular file'));
    assert.ok(detail.sourceSha === sha && detail.status === top.reviews[sha].status, 'Review manifest identity mismatch');
    const names = allowedOutputs(detail.outputs, name => REVIEW_OUTPUTS.has(name));
    assert.ok(names.has('index.html'), 'Review index output is not declared');
    const bytes = readPageFile(join(folder, 'index.html'), undefined, 'Review index is not a regular file');
    const record = detail.outputs.find(output => output.name === 'index.html');
    record.bytes = bytes.length;
    record.sha256 = sha256(bytes);
    const staging = mkdtempSync(join(folder, '.review-manifest-'));
    try {
      const temporary = join(staging, 'manifest.json');
      writeFileSync(temporary, json(detail), { flag: 'wx' });
      renameSync(temporary, manifestPath);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  return { finalizedReviews: allowedShas.length };
}

export function verify(siteDir, originValue) {
  const site = resolve(siteDir),
    origin = canonicalOrigin(originValue);
  assert.ok(existsSync(site) && lstatSync(site).isDirectory(), 'Pages artifact directory required');
  const files = inventory(site);
  inspectSecrets(files);
  const manifestPath = join(site, 'site-manifest.json');
  assert.ok(existsSync(manifestPath), 'Site manifest missing');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.ok(
    manifest.siteOrigin === origin && typeof manifest.sourceSha === 'string' && SHA.test(manifest.sourceSha),
    'Invalid site manifest identity',
  );
  const audit = JSON.parse(readFileSync(join(site, 'manifest.json'), 'utf8'));
  verifyAuditArtifacts(site, audit);
  const pagesByPath = new Map();
  validateRegistry(site, manifest, audit, origin, pagesByPath);
  for (const { absolute, rel } of files) {
    if (!/\.html?$/iu.test(rel)) continue;
    for (const href of inspectPage(absolute, pagesByPath).references) {
      const target = localTarget(site, absolute, href, origin);
      if (target) {
        assert.ok(existsSync(target.path), `Broken internal link in generated HTML: ${rel} ${href}`);
        assertFragment(target, pagesByPath);
      }
    }
  }
  return { files: files.length, routes: manifest.routes.length, sourceSha: manifest.sourceSha };
}

if (process.argv[1] && resolve(process.argv[1]) === self) {
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command === 'generate' && args.length === 3) console.log(JSON.stringify(generate(args[0], args[1], args[2])));
    else if (command === 'finalize' && args.length === 2) console.log(JSON.stringify(finalize(args[0], args[1])));
    else if (command === 'verify' && args.length === 2) console.log(JSON.stringify(verify(args[0], args[1])));
    else
      throw new Error('Usage: node scripts/audit/portal.mjs generate SITE SOURCE_SHA ORIGIN | finalize SITE ORIGIN | verify SITE ORIGIN');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
