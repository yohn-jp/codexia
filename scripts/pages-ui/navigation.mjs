#!/usr/bin/env node
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const SHA = /^[a-f0-9]{40}$/i;
export const apiReferencePage = Object.freeze({
  id: 'api',
  title: 'API仕様',
  section: 'API',
  mode: '現行・計画中のAPI契約',
  source: 'TypeSpecから生成したOpenAPI 3.1',
});

const CORE_PAGES = [
  { id: 'overview', title: '開発ポータル', section: '概要', mode: 'サイトマップ', source: 'Pages公開成果物' },
  { id: 'audit', title: 'ソース監査', section: 'ソース監査', mode: 'ブランチの記録時点', source: '監査用スナップショット' },
  { id: 'ci', title: 'CI観測', section: 'CI観測', mode: '公開APIから観測', source: 'GitHub Actions公開API' },
  {
    id: 'actions',
    title: '手動実行ワークフロー',
    section: '手動実行',
    mode: '実行可能なワークフロー一覧',
    source: 'GitHubワークフロー定義',
  },
  apiReferencePage,
  {
    id: 'security',
    title: 'コードスキャン',
    section: 'セキュリティ',
    mode: '端末内認証・必要時取得',
    source: 'GitHub Code scanning API（端末内認証）',
  },
  {
    id: 'architecture',
    title: '設計アトラス',
    section: '設計',
    mode: 'ビルド時点',
    source: 'LikeC4モデルと設計正本',
  },
  {
    id: 'requirements',
    title: '実装トレーサビリティ',
    section: '要求・追跡',
    mode: 'ソースSHAに固定した状態',
    source: 'StrictDocとソース一覧',
  },
];

export const primaryNavigationGroups = [
  {
    label: '設計・仕様',
    items: [
      ['architecture', '設計図', 'architecture/'],
      ['specifications', '設計書一覧', 'requirements/html/'],
      ['requirements', '要求・追跡', 'requirements/traceability/'],
      ['api', 'API仕様', 'api/'],
    ],
  },
  {
    label: '検証・監査',
    items: [
      ['ci', 'CI観測', 'ci/'],
      ['actions', '手動実行', 'actions/'],
      ['security', 'セキュリティ', 'security/'],
      ['audit', 'ソース監査', 'audit/'],
    ],
  },
];
const NAV_GROUPS = [
  { items: [['overview', '概要', '']] },
  ...primaryNavigationGroups,
  { items: [['docs', '設計正本（GitHub）', 'https://github.com/yohn-jp/codexia/tree/main/docs']] },
];
const NAV_TARGETS = new Map(NAV_GROUPS.flatMap(({ items }) => items.map(([id, , target]) => [id, target])));

export function primaryRoute(id) {
  const target = NAV_TARGETS.get(id);
  if (target === undefined || target.startsWith('https://')) throw new TypeError(`No local portal route for ${id}`);
  return `/${target}`;
}

const EXTERNAL_LINK_ICON =
  '<svg class="cx-pages-external-icon" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>';

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  );
}

function pathFromPage(pagePath, target) {
  const directory = dirname(pagePath);
  const depth = directory === '.' ? 0 : directory.split(sep).length;
  const prefix = depth === 0 ? './' : '../'.repeat(depth);
  return prefix + target;
}

function breadcrumbsFor(_pagePath, page) {
  if (page.id === 'overview') return [];
  if (page.id === 'snapshot' || page.id === 'review') {
    const type = page.id === 'snapshot' ? 'スナップショット' : 'レビュー資料';
    return [
      { label: '概要', href: '' },
      { label: 'ソース監査', href: 'audit/' },
      { label: type, href: `audit/` },
      { label: page.id === 'snapshot' ? 'スナップショット詳細' : 'レビュー資料詳細', current: true },
    ];
  }
  return [
    { label: '概要', href: '' },
    { label: page.section, current: true },
  ];
}

function renderShell(pagePath, page, skipTarget) {
  const renderItem = ([id, label, target]) => {
    const current = page.id === id || ((page.id === 'snapshot' || page.id === 'review') && id === 'audit');
    const external = target.startsWith('https://');
    const href =
      id === 'docs' && page.sha && !['snapshot', 'review'].includes(page.id)
        ? `https://github.com/yohn-jp/codexia/tree/${page.sha}/docs`
        : external
          ? target
          : pathFromPage(pagePath, target);
    return `<li><a href="${escapeHtml(href)}"${current ? ' aria-current="page"' : ''}>${escapeHtml(label)}${external ? EXTERNAL_LINK_ICON : ''}</a></li>`;
  };
  const nav = NAV_GROUPS.map(({ label, items }) =>
    label
      ? `<li class="cx-pages-nav-group" role="group" aria-label="${escapeHtml(label)}"><span class="cx-pages-nav-label" aria-hidden="true">${escapeHtml(label)}</span><ul>${items.map(renderItem).join('')}</ul></li>`
      : items.map(renderItem).join(''),
  ).join('');
  const crumbs = breadcrumbsFor(pagePath, page)
    .map(item =>
      item.current
        ? `<li aria-current="page"><span>${escapeHtml(item.label)}</span></li>`
        : `<li><a href="${escapeHtml(pathFromPage(pagePath, item.href))}">${escapeHtml(item.label)}</a></li>`,
    )
    .join('');
  const breadcrumb =
    page.id === 'snapshot' || page.id === 'review'
      ? `<nav class="cx-pages-breadcrumbs" aria-label="パンくず"><ol>${crumbs}</ol></nav>\n`
      : '';
  return (
    '<a class="cx-pages-skip" href="#' +
    escapeHtml(skipTarget) +
    '">本文へ移動</a>\n' +
    '<header class="cx-pages-header">\n' +
    '  <a class="cx-pages-brand" href="' +
    escapeHtml(pathFromPage(pagePath, '')) +
    '" aria-label="Codexia 開発ポータル">Codexia <span>開発ポータル</span></a>\n' +
    '  <button class="cx-pages-menu-button" type="button" aria-expanded="true" aria-controls="cx-pages-navigation">メニュー</button>\n' +
    '  <nav class="cx-pages-navigation" id="cx-pages-navigation" aria-label="サイト内"><ul>' +
    nav +
    '</ul></nav>\n' +
    breadcrumb +
    '</header>'
  );
}

function renderProvenance(page) {
  const provenanceSha = page.id === 'snapshot' || page.id === 'review' ? '' : page.sha;
  return (
    '<footer class="cx-pages-provenance" aria-label="ページ情報"><span class="cx-pages-page-title">' +
    escapeHtml(page.title) +
    '</span><span class="cx-pages-source">' +
    escapeHtml(page.source) +
    '</span><span class="cx-pages-mode">' +
    escapeHtml(page.mode) +
    (provenanceSha ? ` · <code class="cx-pages-code">${escapeHtml(provenanceSha)}</code>` : '') +
    '</span></footer>\n'
  );
}

function addPageClass(attributes) {
  const match = attributes.match(/\bclass\s*=\s*(["'])(.*?)\1/i);
  const classes = match ? match[2].split(/\s+/u).filter(Boolean) : [];
  if (!classes.includes('cx-pages-page')) classes.push('cx-pages-page');
  if (match) return attributes.replace(match[0], `class="${escapeHtml(classes.join(' '))}"`);
  return `${attributes} class="cx-pages-page"`;
}

export function decoratePage(html, { pagePath, page, nativeLayout = false }) {
  if (typeof html !== 'string' || !pagePath || !page) throw new TypeError('decoratePage requires HTML, pagePath, and page metadata');
  if (html.includes('class="cx-pages-header"')) return html;
  if (
    !/<html\b/i.test(html) ||
    !/<head\b[^>]*>/i.test(html) ||
    !/<\/head\s*>/i.test(html) ||
    !/<body\b[^>]*>/i.test(html) ||
    !/<\/body\s*>/i.test(html)
  ) {
    throw new Error(`Expected a standalone HTML document with explicit head and body elements: ${pagePath}`);
  }
  const cssPath = escapeHtml(pathFromPage(pagePath, 'pages-ui/navigation.css'));
  const jsPath = escapeHtml(pathFromPage(pagePath, 'pages-ui/navigation.js'));
  const withStyles = html.replace(/<\/head\s*>/i, `<link rel="stylesheet" href="${cssPath}">\n</head>`);
  const mainOpening = withStyles.match(/<main\b[^>]*>/i)?.[0];
  let accessibleHtml = withStyles;
  let skipTarget = 'main';
  if (mainOpening) {
    const existingId = mainOpening.match(/\bid\s*=\s*(["'])(.*?)\1/i)?.[2];
    if (existingId) skipTarget = existingId;
    const focusable = /\btabindex\s*=/i.test(mainOpening);
    if (!existingId || !focusable) {
      const replacement = mainOpening.replace(/>$/, `${existingId ? '' : ' id="main"'}${focusable ? '' : ' tabindex="-1"'}>`);
      accessibleHtml = accessibleHtml.replace(mainOpening, replacement);
    }
  } else {
    skipTarget = 'cx-pages-content';
  }
  const withHeader = accessibleHtml.replace(/<body([^>]*)>/i, (_opening, attributes) => {
    const bodyId = attributes.match(/\bid\s*=\s*(["'])(.*?)\1/i)?.[2];
    const bodyFocusable = /\btabindex\s*=/i.test(attributes);
    const bodyAttributes = mainOpening
      ? attributes
      : `${attributes}${bodyId ? '' : ' id="cx-pages-content"'}${bodyFocusable ? '' : ' tabindex="-1"'}`;
    if (!mainOpening && bodyId) skipTarget = bodyId;
    return `<body${nativeLayout ? bodyAttributes : addPageClass(bodyAttributes)}>\n${renderShell(pagePath, page, skipTarget)}`;
  });
  if (withHeader === withStyles) throw new Error(`No <body> element found in ${pagePath}`);
  return withHeader.replace(
    /<\/body\s*>/i,
    `${nativeLayout ? '' : renderProvenance(page)}<script src="${jsPath}" defer></script>\n</body>`,
  );
}

async function readSourceSha(siteRoot, _pagePath, page) {
  if (page.sha) return page.sha;
  const manifestPath = {
    api: 'api/manifest.json',
    architecture: 'architecture/manifest.json',
  }[page.id];
  if (manifestPath) {
    try {
      const data = JSON.parse(await readFile(join(siteRoot, manifestPath), 'utf8'));
      const value = data.sourceSha ?? data.sourceSHA ?? data.commitSha;
      if (typeof value === 'string' && SHA.test(value)) return value;
    } catch {
      /* A missing or malformed optional manifest remains unknown. */
    }
  }
  return undefined;
}

async function findShaPages(siteRoot) {
  const pages = [];
  for (const [directory, id, title, label] of [
    ['snapshots', 'snapshot', 'ソーススナップショット', 'スナップショット'],
    ['reviews', 'review', 'レビュー入力資料', 'レビュー資料'],
  ]) {
    let entries;
    try {
      entries = await readdir(join(siteRoot, directory), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !SHA.test(entry.name)) continue;
      const pagePath = `${directory}/${entry.name}/index.html`;
      try {
        const html = await readFile(join(siteRoot, pagePath), 'utf8');
        if (/<html\b/i.test(html) && /<body\b/i.test(html))
          pages.push([
            pagePath,
            {
              id,
              title,
              section: label,
              mode: id === 'snapshot' ? 'スナップショット成果物' : 'レビュー入力資料',
              source: label,
              sha: entry.name,
            },
          ]);
      } catch {
        /* Only existing generated HTML is a target. */
      }
    }
  }
  return pages;
}

export async function decoratePages(siteRoot) {
  const root = resolve(siteRoot);
  await mkdir(join(root, 'pages-ui'), { recursive: true });
  await Promise.all(['navigation.css', 'navigation.js'].map(file => copyFile(join(scriptDir, file), join(root, 'pages-ui', file))));
  const targets = [...CORE_PAGES.map(page => [`${NAV_TARGETS.get(page.id)}index.html`, page]), ...(await findShaPages(root))];
  const changed = [];
  for (const [pagePath, initialPage] of targets) {
    const absolutePath = join(root, pagePath);
    let html;
    try {
      html = await readFile(absolutePath, 'utf8');
    } catch {
      continue;
    }
    if (!/<html\b/i.test(html) || !/<body\b/i.test(html)) continue;
    const page = { ...initialPage, sha: await readSourceSha(root, pagePath, initialPage) };
    const decorated = decoratePage(html, { pagePath, page });
    if (decorated !== html) {
      await writeFile(absolutePath, decorated);
      changed.push(pagePath);
    }
  }
  return changed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const siteRoot = process.argv[2];
  if (!siteRoot) {
    process.stderr.write('Usage: node scripts/pages-ui/navigation.mjs SITE\n');
    process.exitCode = 2;
  } else {
    decoratePages(siteRoot)
      .then(changed => {
        process.stdout.write(
          `Integrated shared Pages navigation into ${changed.length} page(s): ${changed.join(', ') || '(none found)'}\n`,
        );
      })
      .catch(error => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
      });
  }
}
