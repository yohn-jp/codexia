import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { CONFORMANCE_TASKS, ROOT_INTEGRATION_WORKSPACES, TEST_TYPECHECK_WORKSPACES, TYPECHECK_TARGETS, WORKSPACES } from './contract.mjs';

const requireEvidence = createRequire(new URL('../evidence/package.json', import.meta.url));
const sections = ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies'];

export function workspaceOwner(file, workspaces = WORKSPACES) {
  return workspaces.find(workspace => file.startsWith(`${workspace.path}/`));
}

// The same manifest graph is used for workspace preparation, impact and
// task fingerprints. Missing/unknown workspace declarations are never an
// empty dependency graph.
export function createWorkspaceGraph(manifests, workspaces = WORKSPACES) {
  const byId = new Map(workspaces.map(workspace => [workspace.id, workspace]));
  const byName = new Map();
  assert.equal(byId.size, workspaces.length, 'Duplicate workspace ID');
  for (const workspace of workspaces) {
    const manifest = manifests.get(workspace.id);
    assert.ok(
      typeof manifest?.name === 'string' && manifest.name.length && !byName.has(manifest.name),
      'Missing or duplicate workspace name: ' + workspace.path,
    );
    byName.set(manifest.name, workspace.id);
  }
  const { DepGraph } = requireEvidence('dependency-graph');
  const { getDependencyVersionFromPackageJson } = requireEvidence('@nx/devkit');
  const graph = new DepGraph();
  for (const id of byId.keys()) graph.addNode(id);
  for (const id of byId.keys()) {
    const manifest = manifests.get(id);
    // Nx must read the supplied snapshot. Local edges cannot depend on a checkout's catalog.
    for (const section of sections) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        if (version.startsWith('workspace:') && !byName.has(name)) throw new Error('Unresolved workspace dependency: ' + name);
        if (byName.has(name)) assert.ok(version && !version.startsWith('catalog:'), 'Invalid workspace version: ' + name);
      }
    }
    for (const [name, target] of byName) {
      if (getDependencyVersionFromPackageJson(name, process.cwd(), manifest, sections)) graph.addDependency(id, target);
    }
  }
  function dependenciesOf(id) {
    assert.ok(graph.hasNode(id), 'Unknown workspace: ' + id);
    return graph.directDependenciesOf(id);
  }
  const resolved = new Map();
  function buildDependencies(ids) {
    return [
      ...new Set(
        ids.flatMap(id => {
          if (!resolved.has(id)) resolved.set(id, graph.dependenciesOf(id));
          return resolved.get(id);
        }),
      ),
    ];
  }
  function closure(ids) {
    return [...new Set([...ids, ...buildDependencies(ids)])].sort();
  }
  // One task-to-workspace mapping owns both dependency preparation and
  // the declared part of impact / proof input closure. Non-workspace and
  // implicit inputs are deliberately retained by the caller.
  function taskRoots(task) {
    if (task === 'coverage') return { roots: [], buildRoots: [] };
    if (task === 'unit-root') return { roots: ROOT_INTEGRATION_WORKSPACES, buildRoots: ROOT_INTEGRATION_WORKSPACES };
    if (task === 'db-contract' || Object.hasOwn(CONFORMANCE_TASKS, task) || task === 'safety') {
      return { roots: ['api'], buildRoots: ['api'] };
    }
    if (task.startsWith('unit-') && byId.has(task.slice(5))) return { roots: [task.slice(5)], buildRoots: [] };
    const target = TYPECHECK_TARGETS.find(item => task === 'typecheck-' + item.id);
    if (target) return { roots: target.workspaces, buildRoots: [] };
    const scope = task.startsWith('test-types-') ? task.slice(11) : null;
    const checked = TEST_TYPECHECK_WORKSPACES.get(scope);
    if (checked) {
      const buildRoots = scope === 'app-e2e' ? ['api'] : [];
      return { roots: [...checked, ...buildRoots], buildRoots };
    }
    return null;
  }
  function taskWorkspaceClosure(task) {
    const input = taskRoots(task);
    return input ? closure(input.roots) : null;
  }
  function taskPrerequisites(task) {
    const input = taskRoots(task);
    if (!input) throw new Error('Unknown workspace preparation task: ' + task);
    return [...new Set([...buildDependencies(input.roots), ...input.buildRoots])];
  }
  function affectedTasks(changed, tasks) {
    return tasks.filter(task => taskWorkspaceClosure(task)?.some(id => changed.has(id)));
  }
  function affectedTypechecks(changed) {
    return affectedTasks(
      changed,
      TYPECHECK_TARGETS.map(target => 'typecheck-' + target.id),
    );
  }
  const owner = file => workspaceOwner(file, workspaces)?.id;
  return { dependenciesOf, buildDependencies, closure, owner, taskWorkspaceClosure, taskPrerequisites, affectedTasks, affectedTypechecks };
}
