import { lstat, readFile, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { isRecord, POSTGRES_REVISION_ID, requestPath, sendJson } from './http-support.js';

// Static UI and public reader shell delivery. Runs only after the shared admission in server.ts has accepted the request.
export const PUBLIC_READER_MODULES = new Set(['story', 'diagnostics', 'nlp', 'semantic', 'speaker', 'assistant', 'publishing', 'mcp']);

export function isPublicReaderPath(pathname: string): boolean {
  const parts = pathname.split('/');
  if (
    parts.length !== 5 ||
    parts[0] !== '' ||
    parts[1] !== 'r' ||
    !POSTGRES_REVISION_ID.test(parts[3] ?? '') ||
    !/^[A-Za-z0-9._~-]{1,128}$/u.test(parts[4] ?? '')
  )
    return false;
  let moduleId: string;
  try {
    moduleId = decodeURIComponent(parts[2] ?? '');
  } catch {
    return false;
  }
  return PUBLIC_READER_MODULES.has(moduleId);
}

function manifestAssetFile(value: unknown, extension: '.js' | '.css'): value is string {
  if (typeof value !== 'string' || extname(value).toLowerCase() !== extension) return false;
  if (value === (extension === '.js' ? 'main.js' : 'styles.css')) return true;
  return /^assets\/[A-Za-z0-9._-]{1,180}$/u.test(value);
}

async function staticAliasTarget(
  staticDir: string,
  ui: string | undefined,
  kind: 'script' | 'stylesheet',
  fallback: string,
): Promise<string> {
  const uiRoot = resolve(staticDir, ...(ui ? [ui] : []));
  let manifestBytes: Buffer;
  try {
    manifestBytes = await readFile(resolve(uiRoot, '.vite', 'manifest.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return resolve(staticDir, fallback);
    throw error;
  }
  const manifest: unknown = JSON.parse(manifestBytes.toString('utf8'));
  if (!isRecord(manifest) || !isRecord(manifest['index.html'])) return resolve(staticDir, fallback);
  const entry = manifest['index.html'];
  let candidate: unknown;
  if (kind === 'script') {
    candidate = entry.file;
  } else {
    candidate = Array.isArray(entry.css) ? entry.css.find(file => manifestAssetFile(file, '.css')) : undefined;
    if (!candidate && isRecord(manifest['style.css'])) candidate = manifest['style.css'].file;
  }
  const extension = kind === 'script' ? '.js' : '.css';
  if (!manifestAssetFile(candidate, extension)) return resolve(staticDir, fallback);
  return resolve(uiRoot, candidate);
}

function isContentHashedAssetPath(pathname: string): boolean {
  return (
    /^\/(?:desktop\/)?assets\/[A-Za-z0-9._-]+-[A-Za-z0-9_-]{8}\.(?:js|css)$/u.test(pathname) ||
    /^\/oauth\/assets\/[A-Za-z0-9._-]+-[A-Za-z0-9_-]{8}\.(?:js|css|svg)$/u.test(pathname)
  );
}

export async function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  staticDir: string,
  styleNonce: string,
): Promise<boolean> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const path = requestPath(request);
  const publicReaderPath = isPublicReaderPath(path);
  const files: Record<string, { filename: string; contentType: string }> = {
    '/': { filename: 'index.html', contentType: 'text/html; charset=utf-8' },
    // The brand mark and tab icon of the launcher, Desktop and Console entries.
    '/favicon.svg': { filename: 'favicon.svg', contentType: 'image/svg+xml' },
    '/oauth/login': { filename: 'oauth/oauth-login.html', contentType: 'text/html; charset=utf-8' },
    '/oauth/consent': { filename: 'oauth/oauth-consent.html', contentType: 'text/html; charset=utf-8' },
    '/main.js': { filename: 'main.js', contentType: 'text/javascript; charset=utf-8' },
    '/api.js': { filename: 'api.js', contentType: 'text/javascript; charset=utf-8' },
    '/drafts.js': { filename: 'drafts.js', contentType: 'text/javascript; charset=utf-8' },
    '/styles.css': { filename: 'styles.css', contentType: 'text/css; charset=utf-8' },
  };
  const uiMatch = /^\/(desktop)(?:\/(.*))?$/u.exec(path);
  const ui = uiMatch?.[1];
  const uiPath = uiMatch?.[2] ?? '';
  const uiEntry =
    ui &&
    /^(?:(?:|library|writing|reading|inspection|review|tools|settings)\/?|help(?:\/(?!\.{1,2}(?:\/|$))[^/\\]+)?\/?|projects\/(?!\.{1,2}(?:\/|$))[^/\\]+(?:\/scenes\/(?!\.{1,2}(?:\/|$))[^/\\]+|\/drive-sync)?\/?)$/u.test(
      uiPath,
    );
  let file = files[path] ?? (publicReaderPath ? files['/'] : undefined);
  if (uiEntry) file = { filename: `${ui}/index.html`, contentType: 'text/html; charset=utf-8' };
  if (ui && /^(?:main\.js|styles\.css)$/u.test(uiPath)) {
    file = {
      filename: `${ui}/${uiPath}`,
      contentType: uiPath.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
    };
  }
  const oauthAssetRequest = !ui && path.startsWith('/oauth/assets/');
  const assetPrefix = ui ? `/${ui}/assets/` : oauthAssetRequest ? '/oauth/assets/' : '/assets/';
  const staticAssetsDirectory = resolve(staticDir, ...(ui ? [ui] : oauthAssetRequest ? ['oauth'] : []), 'assets');
  if (!file && path.startsWith(assetPrefix)) {
    const name = path.slice(assetPrefix.length);
    if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') return false;
    const extension = extname(name).toLowerCase();
    const contentTypes: Record<string, string> = {
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.avif': 'image/avif',
      '.gif': 'image/gif',
      '.woff': 'font/woff',
      '.woff2': 'font/woff2',
      '.ttf': 'font/ttf',
      '.otf': 'font/otf',
      '.ico': 'image/x-icon',
    };
    if (!contentTypes[extension] || !/^[A-Za-z0-9._-]{1,180}$/u.test(name)) return false;
    file = { filename: resolve(staticAssetsDirectory, name), contentType: contentTypes[extension] };
  }
  if (!file) return false;
  try {
    if (file.filename === 'main.js' || (ui && file.filename === `${ui}/main.js`)) {
      file = { ...file, filename: await staticAliasTarget(staticDir, ui, 'script', file.filename) };
    } else if (file.filename === 'styles.css' || (ui && file.filename === `${ui}/styles.css`)) {
      file = { ...file, filename: await staticAliasTarget(staticDir, ui, 'stylesheet', file.filename) };
    }
    const target = file.filename.startsWith(sep) ? file.filename : resolve(staticDir, file.filename);
    const root = await realpath(staticDir);
    const assetsDirectory =
      path.startsWith(assetPrefix) || target.startsWith(`${staticAssetsDirectory}${sep}`) ? staticAssetsDirectory : undefined;
    if (path.startsWith('/oauth/') && (await lstat(resolve(staticDir, 'oauth'))).isSymbolicLink()) {
      sendJson(response, 404, { error: 'Page not found', code: 'NOT_FOUND' });
      return true;
    }
    if (ui && (await lstat(resolve(staticDir, ui))).isSymbolicLink()) {
      sendJson(response, 404, { error: 'Page not found', code: 'NOT_FOUND' });
      return true;
    }
    if (assetsDirectory && (await lstat(assetsDirectory)).isSymbolicLink()) {
      sendJson(response, 404, { error: 'Page not found', code: 'NOT_FOUND' });
      return true;
    }
    const originalStat = await lstat(target);
    if (!originalStat.isFile() || originalStat.isSymbolicLink()) {
      sendJson(response, 404, { error: 'Page not found', code: 'NOT_FOUND' });
      return true;
    }
    const resolvedTarget = await realpath(target);
    if (resolvedTarget !== root && !resolvedTarget.startsWith(`${root}${sep}`)) {
      sendJson(response, 404, { error: 'Page not found', code: 'NOT_FOUND' });
      return true;
    }
    const original = await readFile(resolvedTarget);
    const content = file.contentType.startsWith('text/html')
      ? Buffer.from(original.toString('utf8').replaceAll('__CODEXIA_STYLE_NONCE__', styleNonce))
      : original;
    if (uiEntry) {
      const policy = response.getHeader('Content-Security-Policy');
      response.setHeader('Content-Security-Policy', `${policy}; img-src 'self' data:`);
    }
    if (publicReaderPath) {
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('X-Robots-Tag', 'noindex, nofollow');
    }
    response.writeHead(200, {
      'Content-Type': file.contentType,
      'Content-Length': content.length,
      'Cache-Control': isContentHashedAssetPath(path) ? 'public, max-age=31536000, immutable' : 'no-store',
    });
    response.end(request.method === 'HEAD' ? undefined : content);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((path.startsWith(assetPrefix) || path.startsWith('/oauth/assets/')) && (code === 'ENOENT' || code === 'ENOTDIR')) {
      sendJson(response, 404, { error: 'Page not found', code: 'NOT_FOUND' });
    } else {
      sendJson(response, 503, { error: 'Writing application is not built', code: 'APP_NOT_BUILT' });
    }
  }
  return true;
}
