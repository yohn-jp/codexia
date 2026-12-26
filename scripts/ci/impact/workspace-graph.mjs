import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  CONFORMANCE_TASKS,
  PREBUILT_UNITS,
  ROOT_INTEGRATION_WORKSPACES,
  TEST_TYPECHECK_WORKSPACES,
  TYPECHECK_TARGETS,
  WORKSPACES,
} from './contract.mjs';

const requireEvidence = createRequire(new URL('../evidence/package.json', import.meta.url));
const sections = ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies'];

export function workspaceOwner(file, workspaces = WORKSPACES) {
  return workspaces.find(workspace => file.startsWith(`${workspace.path}/`));
}

// The same manifest graph is used for workspace preparation, impact and
// task fingerprints. Missing/unknown workspace declarations are never an
// empty dependency graph.
export function createWorkspaceGraph(manifests, workspaces = WORKSPACES) {
  const { DepGraph } = requireEvidence('dependency-graph');
  const graph = new DepGraph();
  const byName = new Map();
  for (const workspace of workspaces) {
    assert.ok(!graph.hasNode(workspace.id), 'Duplicate workspace ID');
    graph.addNode(workspace.id);
    const manifest = manifests.get(workspace.id);
    assert.ok(
      typeof manifest?.name === 'string' && manifest.name.length && !byName.has(manifest.name),
      `Missing or duplicate workspace name: ${workspace.path}`,
    );
    byName.set(manifest.name, workspace.id);
  }
  for (const { id } of workspaces) {
    const manifest = manifests.get(id);
    for (const section of sections) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        const target = byName.get(name);
        if (target !== undefined) {
          assert.ok(version && !version.startsWith('catalog:'), `Invalid workspace version: ${name}`);
          graph.addDependency(id, target);
        } else if (version.startsWith('workspace:')) {
          throw new Error(`Unresolved workspace dependency: ${name}`);
        }
      }
    }
  }
  function dependenciesOf(id) {
    assert.ok(graph.hasNode(id), `Unknown workspace: ${id}`);
    return graph.directDependenciesOf(id);
  }
  function buildDependencies(ids) {
    return [...new Set(ids.flatMap(id => graph.dependenciesOf(id)))];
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
    if (task.startsWith('unit-') && graph.hasNode(task.slice(5))) {
      const id = task.slice(5);
      return { roots: [id], buildRoots: PREBUILT_UNITS.has(id) ? [id] : [] };
    }
    const target = TYPECHECK_TARGETS.find(item => task === `typecheck-${item.id}`);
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
    if (!input) throw new Error(`Unknown workspace preparation task: ${task}`);
    return [...new Set([...buildDependencies(input.roots), ...input.buildRoots])];
  }
  function affectedTasks(changed, tasks) {
    return tasks.filter(task => taskWorkspaceClosure(task)?.some(id => changed.has(id)));
  }
  function affectedTypechecks(changed) {
    return affectedTasks(
      changed,
      TYPECHECK_TARGETS.map(target => `typecheck-${target.id}`),
    );
  }
  const owner = file => workspaceOwner(file, workspaces)?.id;
  return { dependenciesOf, buildDependencies, closure, owner, taskWorkspaceClosure, taskPrerequisites, affectedTasks, affectedTypechecks };
}
