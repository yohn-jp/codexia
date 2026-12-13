#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { containsCredentialPattern } from './publication-policy.mjs';

export const REPOMIX_VERSION = '1.19.0';
const config = fileURLToPath(new URL('./repomix.config.json', import.meta.url));
const publicationPolicy = new URL('./publication-policy.mjs', import.meta.url);
const self = fileURLToPath(import.meta.url);
const shaPattern = /^[a-f0-9]{40}$/u;
const maxBlob = 8 * 1024 * 1024;
const maxInput = 64 * 1024 * 1024;
const maxSite = 900 * 1024 * 1024;
export const PART_COUNT = 9;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = data => JSON.stringify(data, null, 2) + '\n';
const git = (root, args, options = {}) => execFileSync('git', args, { cwd: root, maxBuffer: maxInput + 4 * 1024 * 1024, ...options });
const decode = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const policy = () =>
  hash(Buffer.concat([Buffer.from(REPOMIX_VERSION), readFileSync(self), readFileSync(config), readFileSync(publicationPolicy)]));

export function exclusion(path, mode, size) {
  const parts = path.split('/');
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Git paths containing control characters are deliberately refused.
  if (parts.some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git') || /[\x00-\x1f\x7f\\]/u.test(path)) return 'unsafe-path';
  if (!['100644', '100755'].includes(mode)) return 'non-regular-git-object';
  if (
    parts.some(p =>
      [
        'node_modules',
        'dist',
        'build',
        'coverage',
        '.turbo',
        '.pnpm-store',
        'test-results',
        'playwright-report',
        'artifacts',
        'results',
        'data',
        'host-history',
        '.arcadia',
      ].includes(p),
    )
  )
    return 'generated-or-private-data';
  if (parts[0] === 'evidence') return 'historical-evidence';
  // Exclude vendored agent guidance, but retain AGENTS.md, the lock and license.
  if (parts[0] === '.agents' && parts[1] === 'skills' && parts.length > 2) return 'vendored-agent-skill';
  const name = basename(path);
  if (
    /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|id_rsa|id_ed25519|credentials(?:\..*)?|secrets?(?:\..*)?)$/iu.test(name) &&
    name !== '.env.example'
  )
    return 'sensitive-filename';
  if (/\.(?:pem|key|p12|pfx|sqlite(?:-wal|-shm)?|db|log|tsbuildinfo)$/iu.test(name)) return 'sensitive-or-generated-file';
  if (
    /^(?:\.repomixignore|\.repopackignore)$/iu.test(name) ||
    (parts.length === 1 && /^(?:repomix|repopack)\.config(?:\..*)?$/iu.test(name))
  )
    return 'branch-controlled-packer-config';
  if (size > maxBlob) return 'oversized-blob';
  return null;
}

function inventory(root, sha, stage) {
  assert.match(sha, shaPattern);
  const records = decode(git(root, ['ls-tree', '-r', '-l', '-z', '--full-tree', sha]))
    .split('\0')
    .filter(Boolean);
  const included = [],
    excluded = [];
  let total = 0;
  for (const row of records) {
    const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40}) +(\d+|-)\t([\s\S]+)$/u.exec(row);
    assert.ok(match, 'Invalid Git tree entry');
    const [, mode, , oid, rawSize, path] = match;
    const size = rawSize === '-' ? 0 : Number(rawSize);
    const reason = exclusion(path, mode, size);
    if (reason) {
      excluded.push({ path, reason });
      continue;
    }
    assert.ok(Number.isSafeInteger(size) && size >= 0, 'Invalid blob size');
    const bytes = git(root, ['cat-file', 'blob', oid], { maxBuffer: maxBlob + 1024 });
    assert.equal(bytes.length, size);
    let content;
    try {
      content = decode(bytes);
    } catch {
      excluded.push({ path, reason: 'non-utf8' });
      continue;
    }
    if (content.includes('\0')) {
      excluded.push({ path, reason: 'binary' });
      continue;
    }
    if (containsCredentialPattern(content)) {
      excluded.push({ path, reason: 'credential-pattern' });
      continue;
    }
    total += size;
    assert.ok(total <= maxInput, 'Snapshot exceeds input budget');
    const target = join(stage, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { flag: 'wx' });
    included.push({ path, bytes: size, sha256: hash(bytes) });
  }
  assert.ok(included.length, 'No source files selected');
  return { included, excluded };
}

export function reviewScope(path) {
  const [root, child] = path.split('/');
  if (root === 'docs' || ['AGENTS.md', 'README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'LICENSE'].includes(root)) return '01-architecture';
  if (root === 'app') return '02-frontend';
  if (root === 'packages') {
    if (child === 'api') return '04-api';
    if (['persistence-postgres', 'persistence-contracts', 'migration'].includes(child)) return '05-persistence';
    return '03-core-contracts';
  }
  if (root === 'modules') return ['story', 'assistant', 'speaker'].includes(child) ? '06-authoring-modules' : '07-platform-modules';
  if (['buildkit', 'deploy', 'edge', 'profiles', '.github', 'Dockerfile', 'Dockerfile.backend'].includes(root))
    return '08-infrastructure-ci';
  return '09-verification-tooling';
}

/** Each responsibility group is one complete, independently readable JSON file. */
export function splitFiles(files, sha) {
  const groups = new Map();
  for (const path of Object.keys(files).sort(order)) {
    assert.equal(typeof files[path], 'string');
    const scope = reviewScope(path);
    if (!groups.has(scope)) groups.set(scope, []);
    groups.get(scope).push({ path, offset: 0, content: files[path] });
  }
  return [...groups]
    .sort(([a], [b]) => order(a, b))
    .map(([scope, entries]) => ({ scope, content: json({ schemaVersion: 1, sourceSha: sha, scope, entries }) }));
}

export function validatePack(pack, inventory) {
  assert.ok(pack && typeof pack.files === 'object' && pack.files && !Array.isArray(pack.files), 'Unexpected Repomix JSON format');
  const expected = new Map(inventory.included.map(file => [file.path, file]));
  const included = [];
  for (const path of Object.keys(pack.files).sort(order)) {
    const file = expected.get(path);
    assert.ok(file && typeof pack.files[path] === 'string', 'Unexpected packed path');
    included.push(file);
    expected.delete(path);
  }
  // Repomix may exclude a secret or another unsupported file. Never reconstruct
  // omitted content from Git or silently describe the export as complete.
  const excluded = [
    ...inventory.excluded,
    ...[...expected.keys()].map(path => ({ path, reason: 'repomix-omitted (security or packer filtering)' })),
  ].sort((a, b) => order(a.path, b.path));
  assert.ok(included.length, 'Repomix returned no source files');
  return { included, excluded, partial: expected.size > 0 || excluded.some(file => file.reason === 'credential-pattern') };
}

// Lossless Markdown projection from the exact Git tree, independent of Repomix.
function docsHeader(sha, files) {
  return (
    '# Codexia design documents\n\nSource SHA: ' +
    sha +
    '\nFiles: ' +
    files.length +
    '\nSource bytes: ' +
    files.reduce((sum, file) => sum + file.bytes, 0) +
    '\n\n## File index\n\n' +
    files.map(file => '- ' + file.path + '\n').join('') +
    '\n'
  );
}

function docsFence(content) {
  let length = 3;
  for (const match of content.matchAll(/~+/gu)) length = Math.max(length, match[0].length + 1);
  return '~'.repeat(length);
}

export function verifyDocsMarkdown(data, sha, files) {
  assert.match(sha, shaPattern);
  assert.ok(Array.isArray(files) && files.length, 'Missing docs inventory');
  let offset = 0,
    previous = '';
  function consume(text) {
    const expected = Buffer.from(text);
    assert.ok(data.subarray(offset, offset + expected.length).equals(expected), 'Invalid docs Markdown framing');
    offset += expected.length;
  }
  consume(docsHeader(sha, files));
  for (const file of files) {
    assert.ok(file.path.startsWith('docs/') && order(previous, file.path) < 0, 'Invalid docs inventory path');
    assert.equal(exclusion(file.path, '100644', file.bytes), null);
    assert.ok(Number.isSafeInteger(file.bytes) && file.bytes >= 0 && /^[a-f0-9]{64}$/u.test(file.sha256));
    previous = file.path;
    consume('## ' + file.path + '\n\n');
    const end = data.indexOf(10, offset);
    assert.ok(end >= offset, 'Missing docs fence');
    const fence = decode(data.subarray(offset, end));
    assert.match(fence, /^~{3,}$/u);
    consume(fence + '\n');
    const raw = data.subarray(offset, offset + file.bytes);
    assert.equal(raw.length, file.bytes);
    assert.equal(hash(raw), file.sha256, 'Docs source digest mismatch');
    const content = decode(raw);
    assert.ok(!content.includes('\0') && !containsCredentialPattern(content), 'Unsafe docs content');
    assert.equal(fence, docsFence(content));
    offset += file.bytes;
    consume('\n' + fence + '\n\n');
  }
  assert.equal(offset, data.length, 'Unexpected docs Markdown content');
}

export function exportDocsMarkdown(root, sha) {
  assert.match(sha, shaPattern);
  const rows = decode(git(root, ['ls-tree', '-r', '-l', '-z', '--full-tree', sha, '--', 'docs/']))
    .split('\0')
    .filter(Boolean);
  assert.ok(rows.length, 'No tracked docs files');
  const files = [],
    sections = [];
  let total = 0;
  for (const row of rows.sort((a, b) => order(a.slice(a.indexOf('\t') + 1), b.slice(b.indexOf('\t') + 1)))) {
    const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40}) +(\d+|-)\t([\s\S]+)$/u.exec(row);
    assert.ok(match, 'Invalid docs Git tree entry');
    const [, mode, , oid, rawSize, path] = match;
    const size = Number(rawSize);
    assert.ok(
      path.startsWith('docs/') && Number.isSafeInteger(size) && size >= 0 && !exclusion(path, mode, size),
      'Unsafe or unsupported docs Git object',
    );
    const raw = git(root, ['cat-file', 'blob', oid], { maxBuffer: maxBlob + 1024 });
    assert.equal(raw.length, size);
    const content = decode(raw);
    assert.ok(!content.includes('\0') && !containsCredentialPattern(content), 'Unsafe docs content');
    total += size;
    assert.ok(total <= maxInput, 'Docs input budget exceeded');
    const fence = docsFence(content);
    files.push({ path, bytes: size, sha256: hash(raw) });
    sections.push(Buffer.from('## ' + path + '\n\n' + fence + '\n'), raw, Buffer.from('\n' + fence + '\n\n'));
  }
  const data = Buffer.concat([Buffer.from(docsHeader(sha, files)), ...sections]);
  verifyDocsMarkdown(data, sha, files);
  return { data, files };
}

function snapshot(root, sha, dest, executable, policyHash) {
  const temp = mkdtempSync(join(tmpdir(), 'codexia-audit-'));
  try {
    const stage = join(temp, 'source');
    mkdirSync(stage);
    const selected = inventory(root, sha, stage);
    const output = join(temp, 'packed.json');
    const result = spawnSync(
      executable,
      [
        stage,
        '--config',
        config,
        '--style',
        'json',
        '--output',
        output,
        '--no-gitignore',
        '--no-dot-ignore',
        '--no-default-patterns',
        '--quiet',
      ],
      {
        cwd: temp,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        timeout: 5 * 60_000,
        // Do not print packer diagnostics: they could contain source/secret values.
      },
    );
    if (result.error || result.status !== 0 || !existsSync(output)) throw new Error('Repomix failed');
    const pack = JSON.parse(readFileSync(output, 'utf8'));
    const selection = validatePack(pack, selected);
    const full = json({
      ...pack,
      audit: { sourceSha: sha, policySha256: policyHash, repomixVersion: REPOMIX_VERSION, status: selection.partial ? 'partial' : 'ready' },
    });
    mkdirSync(dest, { recursive: true });
    const outputs = [];
    function emit(name, text, scope) {
      const bytes = Buffer.from(text);
      writeFileSync(join(dest, name), bytes, { flag: 'wx' });
      outputs.push({ name, bytes: bytes.length, sha256: hash(bytes), ...(scope ? { scope } : {}) });
    }
    emit('repomix.json', full);
    const parts = splitFiles(pack.files, sha);
    for (const [index, part] of parts.entries()) {
      emit('part-' + String(index + 1).padStart(4, '0') + '.json', part.content, part.scope);
    }
    const manifest = {
      schemaVersion: 1,
      sourceSha: sha,
      policySha256: policyHash,
      repomixVersion: REPOMIX_VERSION,
      status: selection.partial ? 'partial' : 'ready',
      files: selection.included,
      excluded: selection.excluded,
      outputs,
    };
    writeFileSync(join(dest, 'manifest.json'), json(manifest), { flag: 'wx' });
    return manifest;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function cachedSnapshot(dir, sha, policyHash) {
  if (!existsSync(dir)) return null;
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.sourceSha, sha);
    assert.equal(manifest.policySha256, policyHash);
    assert.equal(manifest.repomixVersion, REPOMIX_VERSION);
    assert.ok(['ready', 'partial'].includes(manifest.status));
    assert.ok(
      Array.isArray(manifest.files) && manifest.files.length && Array.isArray(manifest.excluded) && Array.isArray(manifest.outputs),
    );
    const names = new Set(['manifest.json']);
    for (const item of manifest.outputs) {
      assert.match(item.name, /^(?:repomix\.json|part-\d{4,}\.json)$/u);
      assert.ok(!names.has(item.name));
      names.add(item.name);
      const bytes = readFileSync(join(dir, item.name));
      assert.equal(bytes.length, item.bytes);
      assert.equal(hash(bytes), item.sha256);
    }
    assert.ok(names.has('repomix.json') && names.size >= 3);
    assert.deepEqual(readdirSync(dir).sort(order), [...names].sort(order));
    const full = JSON.parse(readFileSync(join(dir, 'repomix.json'), 'utf8'));
    assert.equal(full.audit.sourceSha, sha);
    assert.equal(full.audit.policySha256, policyHash);
    assert.deepEqual(Object.keys(full.files).sort(order), manifest.files.map(file => file.path).sort(order));
    return manifest;
  } catch {
    return null;
  }
}

const escapeHtml = value =>
  String(value).replace(/[&<>"']/gu, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
function sizeLabel(bytes) {
  return bytes >= 1_000_000 ? (bytes / 1_000_000).toFixed(2) + ' MB' : Math.ceil(bytes / 1000) + ' KB';
}
function downloadLink(base, name, filename, label, className = '') {
  return (
    '<a class="' +
    escapeHtml(className) +
    '" href="' +
    escapeHtml(base + name) +
    '" download="' +
    escapeHtml(filename) +
    '">' +
    escapeHtml(label) +
    '</a>'
  );
}
export function renderIndex(manifest, { base = '' } = {}) {
  const anchored = new Set();
  const statusBadge = status =>
    '<span class="cx-pages-badge" data-state="' +
    escapeHtml(['ready', 'partial', 'blocked', 'no-diff'].includes(status) ? status : 'unavailable') +
    '">' +
    escapeHtml(status) +
    '</span>';
  const branches = manifest.branches
    .map(branch => {
      const snap = manifest.snapshots[branch.sha];
      const snapshotBase = base + 'snapshots/' + branch.sha + '/';
      const prefix = 'codexia-' + branch.sha + '-';
      const branchId = anchored.has(branch.sha) ? '' : ' id="sha-' + escapeHtml(branch.sha) + '"';
      anchored.add(branch.sha);
      let snapshotActions = '<p class="cx-pages-footnote">No source snapshot is published for this branch.</p>';
      let partLinks = '';
      if (snap.status !== 'blocked') {
        const full = snap.outputs.find(x => x.name === 'repomix.json');
        assert.ok(full, 'Missing full export');
        const parts = snap.outputs.filter(x => x.name.startsWith('part-'));
        snapshotActions =
          '<div class="cx-pages-actions"><a class="cx-pages-action" href="' +
          escapeHtml(snapshotBase) +
          '">Snapshot details</a>' +
          downloadLink(
            snapshotBase,
            full.name,
            prefix + full.name,
            'Download full JSON · ' + sizeLabel(full.bytes),
            'cx-pages-action cx-pages-action--primary',
          ) +
          downloadLink(snapshotBase, 'manifest.json', prefix + 'manifest.json', 'Download manifest', 'cx-pages-action') +
          '<a class="cx-pages-action" href="' +
          escapeHtml(snapshotBase + 'repomix.json') +
          '">View JSON</a></div>';
        if (parts.length) {
          partLinks =
            '<details class="cx-pages-disclosure"><summary>Download snapshot parts (' +
            parts.length +
            ')</summary><div class="cx-pages-disclosure-content"><p class="cx-pages-footnote">Each part contains complete files grouped by responsibility.</p><ul class="cx-pages-output-list">' +
            parts
              .map(
                item =>
                  '<li>' +
                  downloadLink(
                    snapshotBase,
                    item.name,
                    prefix + item.name,
                    item.scope.slice(3).replaceAll('-', ' ') + ' · ' + sizeLabel(item.bytes),
                    'cx-pages-action',
                  ) +
                  '</li>',
              )
              .join('') +
            '</ul></div></details>';
        }
      }
      const review = manifest.reviews?.[branch.sha];
      let reviewContent = '<p class="cx-pages-footnote">No separate review packet is available for this branch.</p>';
      if (review && (review.status === 'ready' || review.status === 'partial')) {
        const reviewState = statusBadge(review.status);
        reviewContent =
          '<div class="cx-pages-card-meta">' +
          reviewState +
          '<span>' +
          review.published +
          ' source files included' +
          (review.omitted ? ' · ' + review.omitted + ' omitted' : '') +
          '</span></div>' +
          '<div class="cx-pages-actions">' +
          downloadLink(
            base + 'reviews/' + branch.sha + '/',
            'gemini-review.md',
            'codexia-' + branch.sha + '-review.md',
            'Gemini review · 1 Markdown (' + review.published + ' source files)' + (review.status === 'partial' ? ' · partial' : ''),
            'cx-pages-action cx-pages-action--primary',
          ) +
          '<a class="cx-pages-action" href="' +
          escapeHtml(base + 'reviews/' + branch.sha + '/index.html') +
          '">Review coverage</a></div>';
      } else if (review?.status === 'blocked') {
        reviewContent = '<p class="cx-pages-footnote">OCR review inputs unavailable for this branch.</p>';
      } else if (review?.status === 'no-diff') {
        reviewContent = '<p class="cx-pages-footnote">This is the base branch; no review comparison is generated.</p>';
      }
      const snapshotState = statusBadge(snap.status);
      const branchTitle =
        '<span class="cx-pages-branch-main"><strong>' +
        escapeHtml(branch.branch) +
        '</strong>' +
        snapshotState +
        '<span class="cx-pages-branch-count">' +
        (snap.fileCount ?? '—') +
        ' files</span></span><code class="cx-pages-code">' +
        escapeHtml(branch.sha) +
        '</code>';
      return (
        '<li><details class="cx-pages-branch"' +
        branchId +
        '><summary class="cx-pages-branch-summary">' +
        branchTitle +
        '</summary>' +
        '<div class="cx-pages-branch-content"><section class="cx-pages-branch-section"><h2>Source snapshot</h2>' +
        snapshotActions +
        partLinks +
        '</section>' +
        '<section class="cx-pages-branch-section"><h2>Review materials</h2>' +
        reviewContent +
        '<p class="cx-pages-footnote">Review input only; this is not an AI review result.</p></section></div></details></li>'
      );
    })
    .join('\n');
  const empty = manifest.branches.length
    ? ''
    : '<div class="cx-pages-empty"><h2>No branch snapshots</h2><p>No remote branch snapshots were recorded in this generation.</p></div>';
  const mainBranch = manifest.branches.find(branch => branch.branch === 'main');
  const mainSnapshot = mainBranch && manifest.snapshots[mainBranch.sha];
  const mainDocs = mainSnapshot?.outputs?.find(item => item.name === 'docs.md');
  const mainDocsAction = mainDocs
    ? downloadLink(
        base + 'snapshots/' + mainBranch.sha + '/',
        mainDocs.name,
        'codexia-' + mainBranch.sha + '-docs.md',
        'Download main docs Markdown · ' + sizeLabel(mainDocs.bytes),
        'cx-pages-action cx-pages-action--primary',
      )
    : '';
  const mainAction =
    mainBranch && mainSnapshot?.status !== 'blocked'
      ? '<div class="cx-pages-actions"><a class="cx-pages-action" href="' +
        escapeHtml(base + 'snapshots/' + mainBranch.sha + '/') +
        '">Open main snapshot</a>' +
        mainDocsAction +
        '</div>'
      : '';
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Codexia source audit</title></head><body><main><div class="cx-pages-container cx-pages-main"><header class="cx-pages-hero"><h1>Source Audit</h1><p class="cx-pages-lede">Branch source snapshots and selected review materials.</p><details class="cx-pages-disclosure"><summary>How to read these exports</summary><div class="cx-pages-disclosure-content"><p>This is source review material, not release certification. Historical evidence and vendored agent skills are excluded; manifests list excluded files. Partial exports omit additional files, and blocked snapshots have no downloadable source. Branches may advance between refreshes.</p></div></details><div class="cx-pages-meta"><span class="cx-pages-meta-label">Observed</span><time datetime="' +
    escapeHtml(manifest.observedAt) +
    '">' +
    escapeHtml(manifest.observedAt) +
    '</time><span class="cx-pages-meta-label">Repomix</span><span>' +
    REPOMIX_VERSION +
    '</span></div><div class="cx-pages-actions">' +
    downloadLink(base, 'manifest.json', 'codexia-branches.json', 'Download branch index', 'cx-pages-action cx-pages-action--primary') +
    '</div></header><section aria-label="Observed branches"><h2>Observed branches</h2>' +
    mainAction +
    empty +
    (manifest.branches.length ? '<ul class="cx-pages-branch-list">' + branches + '</ul>' : '') +
    '</section></div></main></body></html>'
  );
}

export function buildPortal({ root, site, cache, executable, heads, observedAt = new Date().toISOString() }) {
  assert.ok(!existsSync(site), 'Site output must not exist');
  const policyHash = policy();
  const manifest = {
    schemaVersion: 1,
    observedAt,
    repomixVersion: REPOMIX_VERSION,
    policySha256: policyHash,
    branches: heads,
    snapshots: {},
  };
  mkdirSync(site, { recursive: true });
  mkdirSync(cache, { recursive: true });
  let bytes = 0;
  for (const sha of [...new Set(heads.map(head => head.sha))].sort(order)) {
    assert.match(sha, shaPattern);
    const cached = join(cache, sha);
    const dest = join(site, 'snapshots', sha);
    let result = cachedSnapshot(cached, sha, policyHash);
    try {
      if (!result) {
        rmSync(cached, { recursive: true, force: true });
        result = snapshot(root, sha, cached, executable, policyHash);
      }
      bytes += result.outputs.reduce((total, item) => total + item.bytes, 0) + statSync(join(cached, 'manifest.json')).size;
      assert.ok(bytes <= maxSite, 'Pages size budget exceeded');
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(cached, dest, { recursive: true, errorOnExist: true, force: false });
      // Read main docs from the observed Git commit, never from Repomix.
      if (heads.some(head => head.branch === 'main' && head.sha === sha)) {
        const { data, files } = exportDocsMarkdown(root, sha);
        bytes += data.length;
        assert.ok(bytes <= maxSite, 'Pages size budget exceeded');
        writeFileSync(join(dest, 'docs.md'), data, { flag: 'wx' });
        result = {
          ...result,
          outputs: [...result.outputs, { name: 'docs.md', bytes: data.length, sha256: hash(data), scope: 'docs/', files }],
        };
        writeFileSync(join(dest, 'manifest.json'), json(result));
      }
      manifest.snapshots[sha] = {
        status: result.status,
        fileCount: result.files.length,
        excludedCount: result.excluded.length,
        outputs: result.outputs,
      };
    } catch (error) {
      rmSync(dest, { recursive: true, force: true });
      rmSync(cached, { recursive: true, force: true });
      if (error.message === 'Pages size budget exceeded') throw error;
      manifest.snapshots[sha] = { status: 'blocked', reason: 'snapshot export or security verification failed' };
    }
  }
  // Cache is an optimization only; deleted HEADs are never copied into the site.
  for (const name of readdirSync(cache))
    if (shaPattern.test(name) && !manifest.snapshots[name]) rmSync(join(cache, name), { recursive: true, force: true });
  writeFileSync(join(site, 'manifest.json'), json(manifest));
  mkdirSync(join(site, 'audit'), { recursive: true });
  writeFileSync(join(site, 'audit', 'index.html'), renderIndex(manifest, { base: '../' }));
  writeFileSync(join(site, '.nojekyll'), '');
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === self) {
  const [site, cache, executable] = process.argv.slice(2);
  assert.ok(site && cache && executable && process.argv.length === 5, 'Usage: node scripts/audit/export.mjs SITE CACHE REPOMIX_BIN');
  assert.equal(execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim(), REPOMIX_VERSION);
  const root = resolve('.');
  // Pages publishes only the exact checked-out main commit.
  const sha = decode(git(root, ['rev-parse', 'HEAD'])).trim();
  assert.match(sha, shaPattern, 'Invalid main source SHA');
  const heads = [{ branch: 'main', sha }];
  const observedAt = new Date().toISOString();
  const result = buildPortal({ root, site: resolve(site), cache: resolve(cache), executable: resolve(executable), heads, observedAt });
  console.log(
    'Audited ' +
      heads.length +
      ' branches; ' +
      Object.keys(result.snapshots).length +
      ' distinct HEADs; ' +
      Object.values(result.snapshots).filter(x => x.status === 'blocked').length +
      ' blocked.',
  );
}
