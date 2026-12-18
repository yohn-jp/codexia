import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { WORKSPACES } from './contract.mjs';

const { parseAllDocuments, parseDocument } = createRequire(new URL('../evidence/package.json', import.meta.url))('yaml');

const RUNTIME_SECTIONS = ['dependencies', 'optionalDependencies'];
const DEVELOPMENT_SECTIONS = ['devDependencies'];
const MANIFEST_DEPENDENCY_SECTIONS = ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies'];
// Resolution results live in importers/snapshots/packages. Catalogs and overrides only explain how they were produced.
const LOCKFILE_RESOLUTION_KEYS = new Set(['importers', 'packages', 'snapshots', 'catalogs', 'overrides']);
const WORKSPACE_RESOLUTION_KEYS = new Set(['catalogs', 'overrides']);
export const LOCKFILE_PATH = 'pnpm-lock.yaml';
export const WORKSPACE_FILE_PATH = 'pnpm-workspace.yaml';

const digest = value =>
  createHash('sha256')
    .update(
      JSON.stringify(value, (_key, item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
          : item,
      ),
    )
    .digest('hex');

function readYamlDocuments(text) {
  const documents = parseAllDocuments(text, { strict: true, uniqueKeys: true });
  if (!documents.length) throw new Error('Empty pnpm lockfile');
  return documents.map(document => {
    if (document.errors.length || document.warnings.length) throw new Error('Unrecognized pnpm lockfile');
    return document.toJS({ maxAliasCount: 0 });
  });
}

// pnpm writes the toolchain (packageManagerDependencies) document first and the workspace resolution document last.
function readResolution(text) {
  const documents = readYamlDocuments(text);
  const index = documents.length - 1;
  const resolution = documents[index];
  if (!resolution || typeof resolution !== 'object' || !Object.hasOwn(resolution, 'importers') || !Object.hasOwn(resolution, 'snapshots')) {
    throw new Error('Unrecognized pnpm lockfile resolution document');
  }
  return { documents, index };
}

/** Transitive resolved closure digest of one importer section group. Unresolvable entries throw. */
function closureDigests(importer, sections, { packages, snapshots }) {
  const nodes = new Map();
  const visit = (name, version) => {
    if (typeof version !== 'string') throw new Error(`Unresolved lockfile version: ${name}`);
    if (version.startsWith('link:')) return;
    const key = Object.hasOwn(snapshots, `${name}@${version}`) ? `${name}@${version}` : version;
    if (!Object.hasOwn(snapshots, key)) throw new Error(`Unresolved lockfile snapshot: ${name}@${version}`);
    if (nodes.has(key)) return;
    const identity = key.split('(', 1)[0];
    if (!Object.hasOwn(packages, identity)) throw new Error(`Unresolved lockfile package: ${identity}`);
    const snapshot = snapshots[key] ?? {};
    nodes.set(key, digest({ snapshot, package: packages[identity] }));
    for (const section of RUNTIME_SECTIONS) {
      for (const [child, childVersion] of Object.entries(snapshot[section] ?? {})) visit(child, childVersion);
    }
  };
  const entries = {};
  for (const section of sections) {
    entries[section] = importer[section] ?? {};
    for (const [name, entry] of Object.entries(entries[section])) visit(name, entry?.version);
  }
  return digest({ entries, nodes: [...nodes].sort(([a], [b]) => (a < b ? -1 : 1)) });
}

function importerDigests(importer, resolution) {
  const rest = Object.fromEntries(
    Object.entries(importer).filter(([key]) => ![...RUNTIME_SECTIONS, ...DEVELOPMENT_SECTIONS].includes(key)),
  );
  return {
    runtime: digest({ rest, closure: closureDigests(importer, RUNTIME_SECTIONS, resolution) }),
    development: closureDigests(importer, DEVELOPMENT_SECTIONS, resolution),
  };
}

/** @returns {Map<string, 'runtime' | 'development'>} importer path to the kind of resolved dependency change */
function compareLockfiles(beforeText, afterText) {
  const before = readResolution(beforeText);
  const after = readResolution(afterText);
  if (before.index !== after.index || before.documents.length !== after.documents.length) throw new Error('pnpm lockfile layout changed');
  for (const [index, document] of after.documents.entries()) {
    if (index === after.index) continue;
    if (!isDeepStrictEqual(document, before.documents[index])) throw new Error('pnpm lockfile toolchain document changed');
  }
  const previous = before.documents[before.index];
  const next = after.documents[after.index];
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  for (const key of keys) {
    if (!LOCKFILE_RESOLUTION_KEYS.has(key) && !isDeepStrictEqual(previous[key], next[key]))
      throw new Error(`pnpm lockfile setting changed: ${key}`);
  }
  const changes = new Map();
  const paths = new Set([...Object.keys(previous.importers ?? {}), ...Object.keys(next.importers ?? {})]);
  for (const importerPath of paths) {
    const left = previous.importers?.[importerPath];
    const right = next.importers?.[importerPath];
    if (!left || !right) {
      changes.set(importerPath, 'runtime');
      continue;
    }
    const a = importerDigests(left, previous);
    const b = importerDigests(right, next);
    if (a.runtime !== b.runtime) changes.set(importerPath, 'runtime');
    else if (a.development !== b.development) changes.set(importerPath, 'development');
  }
  return changes;
}

const withoutKeys = (value, keys) => Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => !keys.includes(key)));

function manifestChangedOnlyInDependencies(beforeText, afterText) {
  if (beforeText === null || afterText === null) return null;
  const before = JSON.parse(beforeText);
  const after = JSON.parse(afterText);
  if (!isDeepStrictEqual(withoutKeys(before, MANIFEST_DEPENDENCY_SECTIONS), withoutKeys(after, MANIFEST_DEPENDENCY_SECTIONS))) return null;
  return !isDeepStrictEqual(
    MANIFEST_DEPENDENCY_SECTIONS.map(section => before[section]),
    MANIFEST_DEPENDENCY_SECTIONS.map(section => after[section]),
  );
}

function workspaceFileChange(beforeText, afterText) {
  const parse = text => {
    const document = parseDocument(text, { strict: true, uniqueKeys: true });
    if (document.errors.length || document.warnings.length) throw new Error('Unrecognized pnpm workspace file');
    return document.toJS({ maxAliasCount: 0 }) ?? {};
  };
  const before = parse(beforeText);
  const after = parse(afterText);
  const keys = [...WORKSPACE_RESOLUTION_KEYS];
  if (!isDeepStrictEqual(withoutKeys(before, keys), withoutKeys(after, keys))) throw new Error('pnpm workspace settings changed');
  return !isDeepStrictEqual(
    keys.map(key => before[key]),
    keys.map(key => after[key]),
  );
}

/**
 * Structurally compare dependency inputs of two exact revisions.
 * Returns the resolved-dependency impact per workspace, or null when any changed dependency input
 * cannot be proven to be a plain workspace dependency change (root toolchain, settings, unknown layout, parse failure).
 * Callers must then keep the conservative full plan.
 * @param {{ files: string[], read: (revision: 'before' | 'after', file: string) => string | null, workspaces?: typeof WORKSPACES }} input
 * @returns {{ explained: string[], workspaces: Record<string, 'runtime' | 'development'> } | null}
 */
export function compareDependencyInputs({ files, read, workspaces = WORKSPACES }) {
  try {
    const manifestPaths = new Map(workspaces.map(workspace => [`${workspace.path}/package.json`, workspace]));
    const explained = files.filter(file => file === LOCKFILE_PATH || file === WORKSPACE_FILE_PATH || manifestPaths.has(file)).sort();
    if (!explained.length) return null;
    const lockfileChanged = explained.includes(LOCKFILE_PATH);
    const impact = {};
    let manifestDependenciesChanged = false;
    for (const file of explained) {
      if (file === LOCKFILE_PATH) continue;
      if (file === WORKSPACE_FILE_PATH) {
        const before = read('before', file);
        const after = read('after', file);
        if (before === null || after === null) return null;
        if (workspaceFileChange(before, after)) manifestDependenciesChanged = true;
        continue;
      }
      const changed = manifestChangedOnlyInDependencies(read('before', file), read('after', file));
      if (changed === null) return null;
      manifestDependenciesChanged ||= changed;
    }
    // A dependency declaration without a lockfile change cannot be a frozen install; never narrow it.
    if (manifestDependenciesChanged && !lockfileChanged) return null;
    if (lockfileChanged) {
      const before = read('before', LOCKFILE_PATH);
      const after = read('after', LOCKFILE_PATH);
      if (before === null || after === null) return null;
      for (const [importerPath, kind] of compareLockfiles(before, after)) {
        const workspace = workspaces.find(item => item.path === importerPath);
        // The root importer, profiles, CI and deployment tooling are shared toolchain or unknown inputs.
        if (!workspace) return null;
        impact[workspace.id] = kind;
      }
    }
    return { explained, workspaces: Object.fromEntries(Object.entries(impact).sort(([a], [b]) => (a < b ? -1 : 1))) };
  } catch {
    return null;
  }
}

/** Read the exact merge-base and candidate dependency inputs from Git and compare them. */
export function readDependencyImpact({ files, event, base, sha, cwd }) {
  if (event !== 'pull_request' || !Array.isArray(files) || !/^[a-f0-9]{40}$/u.test(base ?? '') || !/^[a-f0-9]{40}$/u.test(sha ?? '')) {
    return null;
  }
  try {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...(cwd ? { cwd } : {}) });
    const previous = git('merge-base', '--all', base, sha).trim();
    if (!/^[a-f0-9]{40}$/u.test(previous)) return null;
    const revisions = { before: previous, after: sha };
    return compareDependencyInputs({
      files,
      read: (side, file) => {
        const listed = git('ls-tree', '-z', revisions[side], '--', file);
        return listed ? git('show', `${revisions[side]}:${file}`) : null;
      },
    });
  } catch {
    return null;
  }
}
