import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PROFILES, WORKSPACES } from './contract.mjs';

const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const knownImporters = ['.', ...WORKSPACES.map(workspace => workspace.path), ...PROFILES.map(profile => 'profiles/' + profile), 'scripts/ci/evidence'].sort();
const ownerPaths = new Set(WORKSPACES.map(workspace => workspace.path));
const shaPattern = /^[a-f0-9]{40}$/u;
const registryKey = /^(?:@[^/@()]+\/[^/@()]+|[^/@()]+)@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u;
const mapping = value => {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), 'Expected lockfile mapping');
  return value;
};
const sortedKeys = value => Object.keys(mapping(value)).sort();
const same = isDeepStrictEqual;

function snapshotIdentity(key) {
  const start = key.indexOf('(');
  const base = start === -1 ? key : key.slice(0, start);
  assert.match(base, registryKey);
  const peers = [];
  for (let i = start === -1 ? key.length : start; i < key.length;) {
    assert.equal(key[i], '(');
    let depth = 1;
    const begin = ++i;
    while (i < key.length && depth) {
      if (key[i] === '(') depth++;
      if (key[i] === ')') depth--;
      i++;
    }
    assert.equal(depth, 0, 'Unrecognized pnpm peer context');
    peers.push(key.slice(begin, i - 1));
  }
  return { base, peers };
}

function projectLockfile(documents) {
  assert.equal(documents.length, 2, 'Expected pnpm 12 package-manager and workspace documents');
  const [manager, workspace] = documents.map(mapping);
  assert.equal(manager.lockfileVersion, '9.0');
  assert.equal(workspace.lockfileVersion, '9.0');
  const { importers, packages, snapshots, ...settings } = workspace;
  assert.deepEqual(sortedKeys(importers), knownImporters, 'Unknown or missing workspace importer');
  mapping(packages);
  mapping(snapshots);
  const projections = new Map();
  const links = new Map();
  const usedPackages = new Set();
  const usedSnapshots = new Set();
  for (const importer of knownImporters) {
    const entry = mapping(importers[importer]);
    assert.ok(Object.keys(entry).every(key => sections.includes(key)), 'Unsupported importer metadata');
    const nodes = new Map();
    const local = new Set();
    function visit(key) {
      if (nodes.has(key)) return;
      const { base, peers } = snapshotIdentity(key);
      assert.ok(Object.hasOwn(packages, base) && Object.hasOwn(snapshots, key), 'Missing resolved snapshot: ' + key);
      const metadata = mapping(packages[base]);
      const snapshot = mapping(snapshots[key]);
      assert.ok(Object.keys(snapshot).every(field => ['dependencies', 'optionalDependencies', 'transitivePeerDependencies', 'optional'].includes(field)), 'Unsupported snapshot metadata');
      nodes.set(key, { metadata, snapshot });
      usedPackages.add(base);
      usedSnapshots.add(key);
      for (const peer of peers) visit(peer);
      for (const section of ['dependencies', 'optionalDependencies']) {
        for (const [name, version] of Object.entries(mapping(snapshot[section] ?? {}))) visit(resolvedKey(name, version));
      }
    }
    function resolvedKey(name, version) {
      assert.equal(typeof version, 'string');
      const direct = name + '@' + version;
      if (Object.hasOwn(snapshots, direct)) return direct;
      // pnpm aliases can carry the resolved package identity rather than a version.
      const alias = version.startsWith('npm:') ? version.slice(4) : version;
      assert.ok(Object.hasOwn(snapshots, alias), 'Unsupported dependency resolution: ' + name);
      return alias;
    }
    for (const section of sections) {
      for (const [name, value] of Object.entries(mapping(entry[section] ?? {}))) {
        assert.ok(same(sortedKeys(value), ['specifier', 'version']), 'Unsupported importer dependency');
        assert.equal(typeof value.specifier, 'string');
        assert.equal(typeof value.version, 'string');
        if (value.version.startsWith('link:')) {
          const target = path.posix.normalize(path.posix.join(importer, value.version.slice(5)));
          assert.ok(knownImporters.includes(target) && target !== '.', 'Unrecognized workspace link');
          local.add(target);
        } else visit(resolvedKey(name, value.version));
      }
    }
    projections.set(importer, { entry, nodes });
    links.set(importer, local);
  }
  return { manager, settings, importers, packages, snapshots, projections, links, usedPackages, usedSnapshots };
}

function changedKeys(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => !same(before[key], after[key]));
}

function linkClosure(links, roots) {
  const seen = new Set();
  function visit(owner) {
    if (seen.has(owner)) return;
    assert.ok(links.has(owner));
    seen.add(owner);
    for (const dependency of links.get(owner)) visit(dependency);
  }
  for (const root of roots) visit(root);
  return seen;
}

// The lockfile itself is the resolution authority. Compare all importers, not
// the package names in a Renovate title or the changed manifest paths.
export function compareDependencyDocuments(beforeDocuments, afterDocuments) {
  const before = projectLockfile(beforeDocuments);
  const after = projectLockfile(afterDocuments);
  assert.ok(same(before.manager, after.manager) && same(before.settings, after.settings), 'Shared lockfile settings changed');
  assert.ok(same(before.links, after.links), 'Workspace dependency graph changed');
  for (const [field, used] of [['packages', 'usedPackages'], ['snapshots', 'usedSnapshots']]) {
    for (const key of changedKeys(before[field], after[field])) {
      assert.ok((!Object.hasOwn(before[field], key) || before[used].has(key)) &&
        (!Object.hasOwn(after[field], key) || after[used].has(key)), 'Unattributed lockfile change: ' + key);
    }
  }
  const owners = knownImporters.filter(owner => !same(before.projections.get(owner), after.projections.get(owner)));
  return { owners, before, after };
}

export function dependencyFilesEligible(files) {
  return Array.isArray(files) && files.includes('pnpm-lock.yaml') &&
    files.every(file => file === 'pnpm-lock.yaml' ||
      (typeof file === 'string' && file.endsWith('/package.json') && ownerPaths.has(file.slice(0, -13))));
}

function assertVersionOnlyManifest(before, after, beforeEntry, afterEntry) {
  const nonDependencies = manifest => Object.fromEntries(Object.entries(manifest).filter(([key]) => !sections.includes(key)));
  assert.ok(same(nonDependencies(before), nonDependencies(after)), 'Non-dependency manifest input changed');
  for (const section of sections) {
    const old = mapping(before[section] ?? {});
    const next = mapping(after[section] ?? {});
    assert.deepEqual(sortedKeys(old), sortedKeys(next), 'Dependency declaration topology changed');
    for (const name of changedKeys(old, next)) {
      assert.equal(typeof old[name], 'string');
      assert.equal(typeof next[name], 'string');
      assert.equal(beforeEntry[section]?.[name]?.specifier, old[name]);
      assert.equal(afterEntry[section]?.[name]?.specifier, next[name]);
    }
  }
}

export function isDependencyImpact(value, files, event) {
  if (event !== 'pull_request' || !dependencyFilesEligible(files) || !value ||
      !same(sortedKeys(value), ['owners', 'scope']) || !Array.isArray(value.owners) ||
      !value.owners.length || !same(value.owners, [...new Set(value.owners)].sort())) return false;
  if (!files.filter(file => file !== 'pnpm-lock.yaml').every(file => value.owners.includes(file.slice(0, -13)))) return false;
  return value.scope === 'app' ? same(value.owners, ['app']) :
    value.scope === 'full' && value.owners.every(owner => ownerPaths.has(owner) && owner.startsWith('modules/'));
}

export function readDependencyImpact({ files, event, base, sha, cwd }) {
  if (event !== 'pull_request' || !shaPattern.test(base ?? '') || !shaPattern.test(sha ?? '') || !dependencyFilesEligible(files)) return undefined;
  try {
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30_000 });
    const previous = git('merge-base', '--all', base, sha).trim();
    assert.match(previous, shaPattern, 'Ambiguous or missing merge base');
    const read = (revision, file) => {
      assert.match(git('ls-tree', revision, '--', file), /^100644 blob [a-f0-9]{40}\t/u);
      return git('show', revision + ':' + file);
    };
    const { parseAllDocuments } = createRequire(new URL('../evidence/package.json', import.meta.url))('yaml');
    const lock = revision => parseAllDocuments(read(revision, 'pnpm-lock.yaml'), { strict: true, uniqueKeys: true })
      .map(document => {
        assert.ok(!document.errors.length && !document.warnings.length, 'Invalid lockfile YAML');
        return document.toJS({ maxAliasCount: 0 });
      });
    const { owners, before, after } = compareDependencyDocuments(lock(previous), lock(sha));
    for (const file of files.filter(file => file !== 'pnpm-lock.yaml')) {
      const owner = file.slice(0, -13);
      assertVersionOnlyManifest(JSON.parse(read(previous, file)), JSON.parse(read(sha, file)), before.importers[owner], after.importers[owner]);
    }
    const affected = roots => {
      const closure = linkClosure(after.links, roots);
      return owners.some(owner => closure.has(owner));
    };
    const backend = PROFILES.filter(profile => affected(['profiles/' + profile]));
    const scope = same(owners, ['app']) && !backend.length ? 'app' :
      same(backend, ['full']) && !affected(['app']) ? 'full' : undefined;
    const result = { scope, owners };
    return isDependencyImpact(result, files, event) ? result : undefined;
  } catch {
    // Unsupported resolution, missing objects, malformed input or shared changes
    // are never proof that a workload can be omitted.
    return undefined;
  }
}

export function assertExactDependencyImpact(plan, inputs) {
  if (plan.dependencyImpact !== undefined &&
      (plan.event !== inputs.event || plan.base !== inputs.base || plan.sha !== inputs.sha ||
       !same(plan.dependencyImpact, readDependencyImpact({ ...inputs, files: plan.files })))) {
    throw new Error('Dependency impact does not match the exact source');
  }
}
