import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PROFILES, WORKSPACES } from './contract.mjs';

const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const knownImporters = [
  '.',
  ...WORKSPACES.map(workspace => workspace.path),
  ...PROFILES.map(profile => 'profiles/' + profile),
  'scripts/ci/evidence',
].sort();
const ownerPaths = new Set(WORKSPACES.map(workspace => workspace.path));
const shaPattern = /^[a-f0-9]{40}$/u;
const registryKey = /^(?:@[^/@()]+\/[^/@()]+|[^/@()]+)@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u;
const npmName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/u;
const exactVersion = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u;
const catalogSpecifier = /^[~^]?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u;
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
  for (let i = start === -1 ? key.length : start; i < key.length; ) {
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
    assert.ok(
      Object.keys(entry).every(key => sections.includes(key)),
      'Unsupported importer metadata',
    );
    const nodes = new Map();
    const local = new Set();
    function visit(key) {
      if (nodes.has(key)) return;
      const { base, peers } = snapshotIdentity(key);
      assert.ok(Object.hasOwn(packages, base) && Object.hasOwn(snapshots, key), 'Missing resolved snapshot: ' + key);
      const metadata = mapping(packages[base]);
      const snapshot = mapping(snapshots[key]);
      assert.ok(
        Object.keys(snapshot).every(field =>
          ['dependencies', 'optionalDependencies', 'transitivePeerDependencies', 'optional'].includes(field),
        ),
        'Unsupported snapshot metadata',
      );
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

function assertWorkspacePinChanges(before, after, configuration) {
  if (same(before.settings, after.settings) && (!configuration || same(configuration.before, configuration.after))) return;
  assert.ok(configuration, 'Shared lockfile settings changed');
  const pins = input => {
    const { overrides = {}, catalogs = {}, ...settings } = mapping(input);
    return { overrides: mapping(overrides), catalogs: mapping(catalogs), settings };
  };
  const old = pins(before.settings);
  const next = pins(after.settings);
  const oldConfig = pins(configuration.before);
  const nextConfig = pins(configuration.after);
  assert.ok(same(old.settings, next.settings) && same(oldConfig.settings, nextConfig.settings), 'Shared lockfile settings changed');
  assert.deepEqual(old.overrides, oldConfig.overrides);
  assert.deepEqual(next.overrides, nextConfig.overrides);
  assert.deepEqual(sortedKeys(old.overrides), sortedKeys(next.overrides), 'Override topology changed');

  function overrideUsed(projection, selector, version) {
    const parts = selector.split('>');
    assert.ok(parts.length <= 2 && parts.every(name => npmName.test(name)), 'Unsupported override selector');
    assert.match(version, exactVersion);
    const child = parts.at(-1);
    const matches = entry =>
      sections.some(section => {
        const ref = entry[section]?.[child];
        return (typeof ref === 'string' ? ref : ref?.version)?.split('(')[0] === version;
      });
    if (parts.length === 1 && Object.values(projection.importers).some(matches)) return true;
    return Object.entries(projection.snapshots).some(
      ([key, snapshot]) => (parts.length === 1 || snapshotIdentity(key).base.startsWith(parts[0] + '@')) && matches(snapshot),
    );
  }
  for (const selector of changedKeys(old.overrides, next.overrides)) {
    assert.ok(
      overrideUsed(before, selector, old.overrides[selector]) && overrideUsed(after, selector, next.overrides[selector]),
      'Override has no provable resolved edge: ' + selector,
    );
  }

  function catalogSpecs(catalogs) {
    return Object.fromEntries(
      Object.entries(catalogs).map(([group, entries]) => [
        group,
        Object.fromEntries(
          Object.entries(mapping(entries)).map(([name, entry]) => {
            assert.match(name, npmName);
            assert.deepEqual(sortedKeys(entry), ['specifier', 'version']);
            assert.match(entry.specifier, catalogSpecifier);
            assert.match(entry.version, exactVersion);
            return [name, entry.specifier];
          }),
        ),
      ]),
    );
  }
  assert.deepEqual(catalogSpecs(old.catalogs), oldConfig.catalogs);
  assert.deepEqual(catalogSpecs(next.catalogs), nextConfig.catalogs);
  assert.deepEqual(sortedKeys(old.catalogs), sortedKeys(next.catalogs), 'Catalog topology changed');
  for (const group of sortedKeys(old.catalogs)) {
    const oldEntries = old.catalogs[group];
    const nextEntries = next.catalogs[group];
    assert.deepEqual(sortedKeys(oldEntries), sortedKeys(nextEntries), 'Catalog topology changed');
    for (const name of changedKeys(oldEntries, nextEntries)) {
      for (const [projection, entries] of [
        [before, oldEntries],
        [after, nextEntries],
      ]) {
        const refs = Object.values(projection.importers).flatMap(entry =>
          sections.map(section => entry[section]?.[name]).filter(ref => ref?.specifier === 'catalog:' + group),
        );
        assert.ok(refs.length && refs.every(ref => ref.version.split('(')[0] === entries[name].version), 'Unproven catalog resolution');
      }
    }
  }
}

// The lockfile itself is the resolution authority. Compare all importers, not
// the package names in a Renovate title or the changed manifest paths.
export function compareDependencyDocuments(beforeDocuments, afterDocuments, configuration) {
  const before = projectLockfile(beforeDocuments);
  const after = projectLockfile(afterDocuments);
  assert.ok(same(before.manager, after.manager), 'Shared package manager changed');
  assertWorkspacePinChanges(before, after, configuration);
  assert.ok(same(before.links, after.links), 'Workspace dependency graph changed');
  for (const [field, used] of [
    ['packages', 'usedPackages'],
    ['snapshots', 'usedSnapshots'],
  ]) {
    for (const key of changedKeys(before[field], after[field])) {
      assert.ok(
        (!Object.hasOwn(before[field], key) || before[used].has(key)) && (!Object.hasOwn(after[field], key) || after[used].has(key)),
        'Unattributed lockfile change: ' + key,
      );
    }
  }
  const owners = knownImporters.filter(owner => !same(before.projections.get(owner), after.projections.get(owner)));
  return { owners, before, after };
}

const isWorkspaceManifest = file => typeof file === 'string' && file.endsWith('/package.json') && ownerPaths.has(file.slice(0, -13));

export function dependencyFilesEligible(files) {
  return (
    Array.isArray(files) &&
    files.includes('pnpm-lock.yaml') &&
    files.every(file => file === 'pnpm-lock.yaml' || file === 'pnpm-workspace.yaml' || isWorkspaceManifest(file))
  );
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
  if (
    event !== 'pull_request' ||
    !dependencyFilesEligible(files) ||
    !value ||
    !same(sortedKeys(value), ['owners', 'scope']) ||
    !Array.isArray(value.owners) ||
    !value.owners.length ||
    !same(value.owners, [...new Set(value.owners)].sort())
  )
    return false;
  if (!files.filter(isWorkspaceManifest).every(file => value.owners.includes(file.slice(0, -13)))) return false;
  if (value.scope === 'app') return same(value.owners, ['app']);
  if (value.scope === 'http-contract') return same(value.owners, ['packages/http-contract']);
  return value.scope === 'full' && value.owners.every(owner => ownerPaths.has(owner) && owner.startsWith('modules/'));
}

export function readDependencyImpact({ files, event, base, sha, cwd }) {
  if (event !== 'pull_request' || !shaPattern.test(base ?? '') || !shaPattern.test(sha ?? '') || !dependencyFilesEligible(files))
    return undefined;
  try {
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30_000 });
    const previous = git('merge-base', '--all', base, sha).trim();
    assert.match(previous, shaPattern, 'Ambiguous or missing merge base');
    const read = (revision, file) => {
      assert.match(git('ls-tree', revision, '--', file), /^100644 blob [a-f0-9]{40}\t/u);
      return git('show', revision + ':' + file);
    };
    const { parseAllDocuments } = createRequire(new URL('../evidence/package.json', import.meta.url))('yaml');
    const yaml = (revision, file) =>
      parseAllDocuments(read(revision, file), { strict: true, uniqueKeys: true }).map(document => {
        assert.ok(!document.errors.length && !document.warnings.length, 'Invalid dependency YAML');
        return document.toJS({ maxAliasCount: 0 });
      });
    const config = revision => {
      const documents = yaml(revision, 'pnpm-workspace.yaml');
      assert.equal(documents.length, 1);
      return documents[0];
    };
    const { owners, before, after } = compareDependencyDocuments(yaml(previous, 'pnpm-lock.yaml'), yaml(sha, 'pnpm-lock.yaml'), {
      before: config(previous),
      after: config(sha),
    });
    for (const file of files.filter(isWorkspaceManifest)) {
      const owner = file.slice(0, -13);
      assertVersionOnlyManifest(
        JSON.parse(read(previous, file)),
        JSON.parse(read(sha, file)),
        before.importers[owner],
        after.importers[owner],
      );
    }
    const affected = roots => {
      const closure = linkClosure(after.links, roots);
      return owners.some(owner => closure.has(owner));
    };
    const backend = PROFILES.filter(profile => affected(['profiles/' + profile]));
    let scope;
    if (same(owners, ['app']) && !backend.length) scope = 'app';
    else if (same(owners, ['packages/http-contract'])) scope = 'http-contract';
    else if (same(backend, ['full']) && !affected(['app'])) scope = 'full';
    const result = { scope, owners };
    return isDependencyImpact(result, files, event) ? result : undefined;
  } catch {
    // Unsupported resolution, missing objects, malformed input or shared changes
    // are never proof that a workload can be omitted.
    return undefined;
  }
}

export function assertExactDependencyImpact(plan, inputs) {
  if (
    plan.dependencyImpact !== undefined &&
    (plan.event !== inputs.event ||
      plan.base !== inputs.base ||
      plan.sha !== inputs.sha ||
      !same(plan.dependencyImpact, readDependencyImpact({ ...inputs, files: plan.files })))
  ) {
    throw new Error('Dependency impact does not match the exact source');
  }
}
