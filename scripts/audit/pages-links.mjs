import assert from 'node:assert/strict';
import { closeSync, existsSync, constants as fsConstants, fstatSync, openSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { inspectHtml } from '../shared/html-document.mjs';

export const PAGES_ORIGIN = 'https://yohn-jp.github.io/codexia';

export function readPageFile(path, encoding, message = 'Expected a regular Pages file') {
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

export function localTarget(site, htmlPath, href, origin) {
  if (!href || /^(?:mailto:|tel:|data:|javascript:)/iu.test(href)) return null;
  const pageRel = relative(site, htmlPath).split(sep).join('/');
  let targetUrl;
  try {
    targetUrl = new URL(href, `${origin}/${pageRel}`);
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

function inspectPage(path, pagesByPath) {
  if (!pagesByPath.has(path)) pagesByPath.set(path, inspectHtml(readPageFile(path, 'utf8')));
  return pagesByPath.get(path);
}

export function assertFragment(target, pagesByPath, detail = '') {
  if (target.fragment) {
    assert.ok(inspectPage(target.path, pagesByPath).anchors.has(target.fragment), `Internal HTML fragment target is missing${detail}`);
  }
}

// Every same-origin href/src of each HTML file must resolve inside the site, including its fragment.
export function assertInternalLinks(site, files, origin, pagesByPath = new Map()) {
  for (const { absolute, rel } of files) {
    if (!/\.html?$/iu.test(rel)) continue;
    for (const href of inspectPage(absolute, pagesByPath).references) {
      const target = localTarget(site, absolute, href, origin);
      if (!target) continue;
      assert.ok(existsSync(target.path), `Broken internal link in generated HTML: ${rel} ${href}`);
      assertFragment(target, pagesByPath, `: ${rel} ${href}`);
    }
  }
}
