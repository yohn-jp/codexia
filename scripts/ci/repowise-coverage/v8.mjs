import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function inRuntimeSourceScope(relative) {
  if (!/^(?:packages\/[^/]+\/src|modules\/[^/]+\/src|scripts)\//u.test(relative)) return false;
  if (!/\.(?:js|cjs|mjs|jsx|ts|tsx)$/u.test(relative) || /\.d\.ts$/u.test(relative)) return false;
  if (/\.(?:test|spec)\.(?:js|cjs|mjs|jsx|ts|tsx)$/u.test(relative)) return false;
  if (/(?:^|\/)(?:node_modules|dist|build|coverage)(?:\/|$)/u.test(relative)) return false;
  return !relative.startsWith('scripts/ci/repowise-coverage/');
}

function inGeneratedRuntimeScope(relative) {
  return inRuntimeSourceScope(relative) || /^(?:packages\/[^/]+|modules\/[^/]+)\/dist\//u.test(relative);
}

function workspaceRelative(workspace, absolute) {
  const relative = path.relative(workspace, absolute).split(path.sep).join('/');
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) return null;
  return relative;
}

// c8 reconstructs the executed generated source from these lengths on a clean collector.
const MAX_GENERATED_SOURCE_LENGTH = 16 * 1024 * 1024;

function remapSourceMap(entry, mapPath, sourceWorkspace, checkoutWorkspace) {
  if (
    !entry ||
    typeof entry !== 'object' ||
    !entry.data ||
    typeof entry.data !== 'object' ||
    entry.data.version !== 3 ||
    !Array.isArray(entry.data.sources) ||
    entry.data.sources.some(source => typeof source !== 'string')
  )
    return null;
  const lineLengths = entry.lineLengths;
  if (
    !Array.isArray(lineLengths) ||
    !lineLengths.length ||
    lineLengths.length > MAX_GENERATED_SOURCE_LENGTH ||
    lineLengths.some(length => !Number.isSafeInteger(length) || length < 0) ||
    lineLengths.reduce((total, length) => total + length + 1, 0) > MAX_GENERATED_SOURCE_LENGTH
  )
    return null;
  const generatedRelative = workspaceRelative(sourceWorkspace, mapPath);
  if (!generatedRelative || !inGeneratedRuntimeScope(generatedRelative)) return null;
  const checkoutMapPath = path.join(checkoutWorkspace, ...generatedRelative.split('/'));
  let sourceRoot = path.dirname(mapPath);
  if (entry.data.sourceRoot) {
    const declared = entry.data.sourceRoot;
    try {
      sourceRoot = declared.startsWith('file:')
        ? fileURLToPath(declared)
        : path.isAbsolute(declared)
          ? declared
          : path.resolve(sourceRoot, declared);
    } catch {
      return null;
    }
  }
  const sourceRootRelative = workspaceRelative(sourceWorkspace, sourceRoot);
  if (!sourceRootRelative) return null;
  const checkoutSourceRoot = path.join(checkoutWorkspace, ...sourceRootRelative.split('/'));
  const sources = [];
  for (const source of entry.data.sources) {
    let absolute;
    try {
      absolute = source.startsWith('file:') ? fileURLToPath(source) : path.isAbsolute(source) ? source : path.resolve(sourceRoot, source);
    } catch {
      return null;
    }
    const relative = workspaceRelative(sourceWorkspace, absolute);
    if (!relative || !inRuntimeSourceScope(relative)) return null;
    const checkoutSource = path.join(checkoutWorkspace, ...relative.split('/'));
    sources.push(path.relative(checkoutSourceRoot, checkoutSource).split(path.sep).join('/'));
  }
  const data = {
    ...entry.data,
    sourceRoot: path.relative(path.dirname(checkoutMapPath), checkoutSourceRoot).split(path.sep).join('/'),
    sources,
  };
  delete data.sourcesContent;
  if (!data.sourceRoot) delete data.sourceRoot;
  return { data, lineLengths };
}

/** Keep source and source-mappable dist records only, rewrite their workspace URLs,
 * and remove embedded source text from maps before passing the data to c8. */
export function remapRuntimeUrls(value, sourceWorkspace, checkoutWorkspace) {
  assert.ok(value && typeof value === 'object' && Array.isArray(value.result), 'V8 coverage JSON schema is invalid');
  const sourceMaps = {};
  const safeOriginalMaps = new Map();
  const originalMaps = value['source-map-cache'] && typeof value['source-map-cache'] === 'object' ? value['source-map-cache'] : {};
  for (const [url, entry] of Object.entries(originalMaps)) {
    let mapPath;
    try {
      mapPath = fileURLToPath(url);
    } catch {
      continue;
    }
    const safeEntry = remapSourceMap(entry, mapPath, sourceWorkspace, checkoutWorkspace);
    if (safeEntry) {
      safeOriginalMaps.set(url, { mapPath, safeEntry });
    }
  }
  const kept = [];
  for (const script of value.result) {
    if (!script || typeof script.url !== 'string' || !Array.isArray(script.functions)) continue;
    let source;
    try {
      source = fileURLToPath(script.url);
    } catch {
      continue;
    }
    const relative = workspaceRelative(sourceWorkspace, source);
    if (!relative || !inGeneratedRuntimeScope(relative)) continue;
    const mapped = safeOriginalMaps.get(script.url);
    if (!mapped && (!inRuntimeSourceScope(relative) || Object.hasOwn(originalMaps, script.url))) continue;
    if (mapped) {
      const mapRelative = workspaceRelative(sourceWorkspace, mapped.mapPath);
      const targetMapPath = path.join(checkoutWorkspace, ...mapRelative.split('/'));
      sourceMaps[pathToFileURL(targetMapPath).href] = mapped.safeEntry;
    }
    script.url = pathToFileURL(path.join(checkoutWorkspace, ...relative.split('/'))).href;
    kept.push(script);
  }
  value.result = kept;
  value['source-map-cache'] = sourceMaps;
  return kept.length;
}
