#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverWorkspacePaths, trackedHttpOutputs } from '../evidence/coverage-inputs.mjs';
import {
  BROWSER_SHARDS,
  CI_OWNED_TESTS,
  MANUAL_ONLY_TESTS,
  TEST_TYPECHECK_SCOPES,
  TYPECHECK_TARGETS,
  UNIT_TARGETS,
  WORKSPACES,
} from '../impact/contract.mjs';
import { createWorkspaceGraph } from '../impact/workspace-graph.mjs';
import { runDependencyBuilds } from './parallel.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const generatedDirectoryNames = new Set(['.git', '.next', '.turbo', 'build', 'coverage', 'dist', 'node_modules', 'out', 'target']);
const workspaceById = new Map(WORKSPACES.map(workspace => [workspace.id, workspace]));
const rootManifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const packageManifests = new Map();

for (const workspace of WORKSPACES) {
  const manifestPath = path.join(root, workspace.path, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  packageManifests.set(workspace.id, manifest);
}
const { dependenciesOf, taskPrerequisites } = createWorkspaceGraph(packageManifests);

function fail(message) {
  throw new Error(message);
}

function run(command, args, cwd = root) {
  console.log(`$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (result.signal) throw new Error(`${command} was terminated by ${result.signal}`);
    throw new Error(`${command} exited with status ${result.status}`);
  }
}

function runWorkspaceScript(targets, script) {
  for (const id of targets) {
    const manifest = packageManifests.get(id);
    if (!manifest.scripts?.[script]) fail(`Workspace ${manifest.name} has no ${script} script`);
  }
  if (targets.length === 0) return;
  // pnpm schedules only the selected closure, respecting workspace dependency edges.
  run('pnpm', [
    '--recursive',
    '--sort',
    '--workspace-concurrency=2',
    ...targets.flatMap(id => ['--filter', packageManifests.get(id).name]),
    'run',
    script,
  ]);
}

function getUnitTarget(targetId) {
  const target = UNIT_TARGETS.find(({ id }) => id === targetId);
  if (!target) fail(`Unknown unit target ${targetId}; expected one of ${UNIT_TARGETS.map(({ id }) => id).join(', ')}`);
  return target;
}

function getTypecheckTarget(targetId) {
  const target = TYPECHECK_TARGETS.find(({ id }) => id === targetId);
  if (!target) fail(`Unknown production typecheck target ${targetId}; expected one of ${TYPECHECK_TARGETS.map(({ id }) => id).join(', ')}`);
  return target;
}

async function runUnit(targetId) {
  const target = getUnitTarget(targetId);
  if (target.path === '.') {
    if (target.id !== 'root' || !rootManifest.scripts?.['test:scripts'])
      fail('Root unit target requires package.json scripts.test:scripts');
    if (!rootManifest.scripts.test?.includes('pnpm run test:scripts')) fail('Root pnpm test must include the scripts test target');
    console.log('Unit target root: using package.json script test:scripts');
    run('pnpm', ['run', 'test:scripts']);
    return;
  }
  const workspace = WORKSPACES.find(({ id, path: workspacePath }) => id === target.id && workspacePath === target.path);
  if (!workspace) fail(`Unit target ${targetId} does not match a canonical workspace path`);
  const manifest = packageManifests.get(workspace.id);
  if (!manifest.scripts?.test) fail(`Workspace unit target ${targetId} has no package.json test script`);
  run('pnpm', ['--filter', manifest.name, 'run', 'test']);
}

function typecheckWorkspaceIds(targetId) {
  const target = getTypecheckTarget(targetId);
  const ids = target.workspaces;
  const invalid = ids.filter(id => !workspaceById.has(id));
  if (invalid.length) fail(`Production typecheck target ${targetId} has unknown workspaces: ${invalid.join(', ')}`);
  return ids;
}

async function runTypecheck(targetId) {
  const ids = typecheckWorkspaceIds(targetId);
  for (const id of ids) {
    const manifest = packageManifests.get(id);
    if (manifest.scripts?.typecheck) run('pnpm', ['--filter', manifest.name, 'run', 'typecheck']);
    else if (manifest.scripts?.build) run('pnpm', ['--filter', manifest.name, 'run', 'build']);
    else fail(`Workspace ${manifest.name} has neither typecheck nor build script`);
  }
}

function testTypecheckWorkspaceIds(scope) {
  if (!TEST_TYPECHECK_SCOPES.includes(scope))
    fail(`Unknown test typecheck scope ${scope}; expected one of ${TEST_TYPECHECK_SCOPES.join(', ')}`);
  return scope === 'app-e2e'
    ? ['app', 'api']
    : WORKSPACES.filter(({ path: workspacePath }) =>
        scope === 'packages' ? workspacePath.startsWith('packages/') : workspacePath.startsWith('modules/'),
      ).map(({ id }) => id);
}

function runTestTypecheck(scope, { prepare = false } = {}) {
  if (scope !== undefined) testTypecheckWorkspaceIds(scope);
  if (prepare) {
    const scopes = scope === undefined ? TEST_TYPECHECK_SCOPES : [scope];
    const targets = new Set(scopes.flatMap(id => prerequisiteIds(`test-types-${id}`)));
    runWorkspaceScript([...targets], 'build');
  }
  run(process.execPath, ['scripts/ci/execution/typecheck-tests.mjs', ...(scope === undefined ? [] : [scope])]);
}

function buildWorkspace() {
  // Build the same 15 pre-profile packages as build:workspace, not profiles or the UI.
  const targets = WORKSPACES.filter(({ id }) => id !== 'app' && id !== 'api').map(({ id }) => id);
  runWorkspaceScript(targets, 'build');
  return targets;
}

function typecheckWorkspace() {
  const built = new Set(buildWorkspace());
  const remaining = WORKSPACES.filter(({ id }) => {
    const { scripts } = packageManifests.get(id);
    // Only a successful plain tsc invocation covers the same project checked with --noEmit.
    const checkedByBuild =
      built.has(id) &&
      scripts.build === 'tsc -p tsconfig.json' &&
      scripts.typecheck === 'tsc -p tsconfig.json --noEmit' &&
      !scripts.postbuild &&
      !scripts.pretypecheck &&
      !scripts.posttypecheck;
    return !checkedByBuild;
  });
  runWorkspaceScript(
    remaining.map(({ id }) => id),
    'typecheck',
  );
}

function prerequisiteIds(task) {
  if ((task === 'safety' || task === 'test-types-app-e2e') && rootManifest.devDependencies?.['@codexia/api'] !== 'workspace:*')
    fail('API workspace dependency is required');
  return taskPrerequisites(task);
}

async function prepareSelectedGroup(filename) {
  const tasks = JSON.parse(process.env.CODEXIA_CI_GROUP_TASKS ?? 'null');
  if (!Array.isArray(tasks) || !tasks.length || new Set(tasks).size !== tasks.length) fail('Invalid group task selection');
  const requirements = new Map(tasks.map(task => [task, prerequisiteIds(task)]));
  const targets = [...new Set([...requirements.values()].flat())];
  const build = async id => {
    const manifest = packageManifests.get(id);
    if (!manifest.scripts?.build) fail('Missing dependency build for ' + id);
    await new Promise((resolve, reject) => {
      console.log('$ pnpm --filter ' + manifest.name + ' run build');
      const child = spawn('pnpm', ['--filter', manifest.name, 'run', 'build'], { cwd: root, stdio: 'inherit', env: process.env });
      child.once('error', reject);
      child.once('close', (code, signal) =>
        code === 0 && !signal ? resolve() : reject(new Error('Build failed: ' + id + ' (' + (signal ?? code) + ')')),
      );
    });
  };
  const limit = Number(process.env.CODEXIA_CI_CONCURRENCY ?? '2');
  const builds = await runDependencyBuilds(targets, dependenciesOf, build, limit);
  // These checks now materialize HTTP sources in the shared checkout before tsc.
  const httpWriters = new Set(['typecheck-app', 'typecheck-core-api', 'safety', 'test-types-app-e2e', 'test-types-packages']);
  const report = tasks.map(task => {
    const missing = requirements.get(task).filter(id => builds.get(id)?.status !== 'passed');
    const exclusive =
      httpWriters.has(task) ||
      (task.startsWith('typecheck-') && typecheckWorkspaceIds(task.slice(10)).some(id => !packageManifests.get(id).scripts?.typecheck));
    return { task, exclusive, ...(missing.length ? { error: 'Failed workspace prerequisites: ' + missing.join(', ') } : {}) };
  });
  await writeFile(filename, JSON.stringify(report));
}

async function listFiles(directory, { excludeGenerated = true } = {}) {
  const files = [];
  async function visit(current) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory() && (!excludeGenerated || !generatedDirectoryNames.has(entry.name))) await visit(absolute);
      else if (entry.isFile()) files.push(absolute);
    }
  }
  await visit(directory);
  return files;
}

function normalizePath(value) {
  return value.split(path.sep).join('/').replace(/^\.\//u, '');
}

function testFilePattern(pattern, relativePath) {
  return path.posix.matchesGlob(relativePath, pattern);
}

function sourcePatternFromRunnerPattern(pattern) {
  const normalized = normalizePath(pattern);
  if (!normalized.startsWith('dist/')) return normalized;
  return normalized.replace(/^dist\//u, 'src/').replace(/\.js$/u, '.ts');
}

function runnerPatterns(script, label, scripts = {}, seen = new Set()) {
  const patterns = [];
  for (const segment of script.split(/\s*&&\s*/u)) {
    const nested = /^pnpm run ([\w:.-]+)$/u.exec(segment.trim())?.[1];
    if (nested && scripts[nested] && !seen.has(nested)) {
      seen.add(nested);
      patterns.push(...runnerPatterns(scripts[nested], `${label} (${nested})`, scripts, seen));
    }
    if (!segment.includes('--test')) continue;
    const tokens = segment
      .slice(segment.indexOf('--test') + '--test'.length)
      .trim()
      .split(/\s+/u)
      .filter(Boolean);
    patterns.push(...tokens.map(token => token.replace(/^['"]|['"]$/gu, '')).filter(token => !token.startsWith('--')));
  }
  return patterns.map(sourcePatternFromRunnerPattern);
}

// Every test or acceptance source, wherever it lives: `*.test.*`, `*.spec.*`, `*.acceptance.*` and `*-acceptance.*`.
function isTestSource(filename) {
  return /(?:\.(?:test|spec|acceptance)|-acceptance)\.(?:mjs|cjs|js|mts|cts|ts|tsx|jsx)$/u.test(path.basename(filename));
}

function assertUnique(values, label) {
  const duplicate = values.find((value, index) => values.indexOf(value) !== index);
  if (duplicate) fail(`${label} contains duplicate ${duplicate}`);
}

async function checkTestSourceCoverage() {
  const targetPatterns = [];
  for (const target of UNIT_TARGETS) {
    const manifest = target.path === '.' ? rootManifest : packageManifests.get(target.id);
    const entry = target.path === '.' ? 'test:scripts' : 'test';
    const script = manifest.scripts?.[entry];
    if (!script) fail(`Unit target ${target.id} has no package.json ${entry} script`);
    const label = `Unit target ${target.id}`;
    const patterns = runnerPatterns(script, label, manifest.scripts);
    if (patterns.length === 0) fail(`${label} has no explicit test file pattern`);
    targetPatterns.push({ target, patterns: patterns.map(pattern => path.posix.join(target.path, pattern)) });
  }
  const sources = (await listFiles(root))
    .map(filename => normalizePath(path.relative(root, filename)))
    .filter(isTestSource)
    .sort();
  const counts = { total: sources.length, unit: 0, browser: 0, ciOwned: 0, manual: 0 };
  const browserFiles = new Set(BROWSER_SHARDS.map(({ file }) => `tests/e2e/${file}`));
  const unclassified = new Map();
  const unitOwners = file =>
    targetPatterns.filter(({ patterns }) => patterns.some(pattern => testFilePattern(pattern, file))).map(({ target }) => target.id);
  for (const [file, owner] of Object.entries(CI_OWNED_TESTS)) {
    if (!sources.includes(file)) fail(`CI_OWNED_TESTS lists ${file}, which is not a test source`);
    const text = await readFile(path.join(root, owner), 'utf8').catch(() => fail(`CI owner ${owner} of ${file} does not exist`));
    // A file named only in a workflow trigger or a comment is not execution evidence.
    const executableSource = owner.endsWith('.yml') ? (text.split(/^jobs:\s*$/mu)[1] ?? '') : text;
    const invocationLines = executableSource
      .split(/\r?\n/u)
      .filter(line => !/^\s*(?:#|\/\/)/u.test(line) && /\b(?:node|execFileSync|runProcess|execPath|run:)\b/u.test(line));
    if (!invocationLines.some(line => line.includes(file) || line.includes(path.posix.basename(file)))) {
      fail(`CI owner ${owner} does not invoke ${file}`);
    }
    if (Object.hasOwn(MANUAL_ONLY_TESTS, file)) fail(`${file} is listed as both CI-owned and manual-only`);
  }
  for (const [file, { reason }] of Object.entries(MANUAL_ONLY_TESTS)) {
    if (!sources.includes(file)) fail(`MANUAL_ONLY_TESTS lists ${file}, which is not a test source`);
    if (!reason) fail(`${file} is manual-only without a reason`);
  }
  for (const file of sources) {
    const owners = unitOwners(file);
    if (owners.length > 1) fail(`${file} is selected by multiple unit targets: ${owners.join(', ')}`);
    const executed = owners.length > 0;
    const classes = [
      executed && 'unit-target',
      browserFiles.has(file) && 'browser-shard',
      Object.hasOwn(CI_OWNED_TESTS, file) && 'ci-owned',
      Object.hasOwn(MANUAL_ONLY_TESTS, file) && 'manual-only',
    ].filter(Boolean);
    if (classes.length > 1) fail(`${file} is classified more than once (${classes.join(', ')}); a manual-only file must not be executed`);
    if (classes.length === 0) {
      const owner = [...UNIT_TARGETS]
        .sort((a, b) => b.path.length - a.path.length)
        .find(({ path: targetPath }) => targetPath === '.' || file.startsWith(`${targetPath}/`));
      const label = `Unit target ${owner.id}`;
      unclassified.set(label, [...(unclassified.get(label) ?? []), file]);
    } else if (executed) counts.unit += 1;
    else if (classes[0] === 'browser-shard') counts.browser += 1;
    else if (classes[0] === 'ci-owned') counts.ciOwned += 1;
    else counts.manual += 1;
  }
  const messages = [...unclassified].map(
    ([label, files]) =>
      `${label} does not execute these test files: ${files.join(', ')} (run them from the target script, or classify them in CI_OWNED_TESTS or MANUAL_ONLY_TESTS)`,
  );
  if (messages.length) fail(messages.join('; '));
  for (const { target, patterns } of targetPatterns) {
    if (!sources.some(file => patterns.some(pattern => testFilePattern(pattern, file)))) fail(`Unit target ${target.id} has no test files`);
  }
  return counts;
}

async function checkCoverage() {
  const committed = trackedHttpOutputs(root);
  if (committed.length) fail('HTTP contract build outputs must be untracked: ' + committed.join(', '));
  const actualWorkspacePaths = await discoverWorkspacePaths(root);
  const declaredPaths = WORKSPACES.map(({ path: workspacePath }) => workspacePath);
  const missingTargets = actualWorkspacePaths.filter(workspacePath => !declaredPaths.includes(workspacePath));
  const unknownTargets = declaredPaths.filter(workspacePath => !actualWorkspacePaths.includes(workspacePath));
  assertUnique(declaredPaths, 'WORKSPACES');
  if (missingTargets.length || unknownTargets.length) {
    fail(`Workspace manifest coverage mismatch: unregistered=[${missingTargets.join(', ')}], missing=[${unknownTargets.join(', ')}]`);
  }

  const unitIds = UNIT_TARGETS.map(({ id }) => id);
  const unitPaths = UNIT_TARGETS.map(({ path: workspacePath }) => workspacePath);
  assertUnique(unitIds, 'UNIT_TARGETS ids');
  assertUnique(unitPaths, 'UNIT_TARGETS paths');
  if (unitPaths.length !== declaredPaths.length + 1 || !unitPaths.includes('.'))
    fail('UNIT_TARGETS must cover every workspace exactly once and include the root scripts target');
  for (const workspace of WORKSPACES) {
    const target = UNIT_TARGETS.find(({ id, path: workspacePath }) => id === workspace.id && workspacePath === workspace.path);
    if (!target) fail(`UNIT_TARGETS has no path-matched target for ${workspace.id} (${workspace.path})`);
    const manifest = packageManifests.get(workspace.id);
    if (!manifest.scripts?.test) fail(`Workspace ${workspace.id} lacks package.json scripts.test`);
  }
  const rootTarget = UNIT_TARGETS.find(({ id, path: workspacePath }) => id === 'root' && workspacePath === '.');
  if (!rootTarget || !rootManifest.scripts?.['test:scripts'] || !rootManifest.scripts.test?.includes('pnpm run test:scripts')) {
    fail('The root unit target must use package.json scripts.test:scripts and remain part of pnpm test');
  }

  const typecheckedIds = TYPECHECK_TARGETS.flatMap(({ workspaces }) => workspaces);
  assertUnique(
    TYPECHECK_TARGETS.map(({ id }) => id),
    'TYPECHECK_TARGETS ids',
  );
  assertUnique(typecheckedIds, 'TYPECHECK_TARGETS workspace membership');
  const missingTypechecks = WORKSPACES.map(({ id }) => id).filter(id => !typecheckedIds.includes(id));
  const unknownTypechecks = typecheckedIds.filter(id => !workspaceById.has(id));
  if (missingTypechecks.length || unknownTypechecks.length) {
    fail(`Production typecheck coverage mismatch: missing=[${missingTypechecks.join(', ')}], unknown=[${unknownTypechecks.join(', ')}]`);
  }
  assertUnique(TEST_TYPECHECK_SCOPES, 'TEST_TYPECHECK_SCOPES');
  if (JSON.stringify([...TEST_TYPECHECK_SCOPES].sort()) !== JSON.stringify(['app-e2e', 'modules', 'packages'])) {
    fail(`Unexpected test typecheck scopes: ${TEST_TYPECHECK_SCOPES.join(', ')}`);
  }

  const testFiles = await checkTestSourceCoverage();

  console.log(
    `Coverage PASS: ${WORKSPACES.length} workspaces, ${UNIT_TARGETS.length} unit targets, ${TYPECHECK_TARGETS.length} production typecheck groups, ${TEST_TYPECHECK_SCOPES.length} test typecheck scopes, ${testFiles.total} test/acceptance sources classified (${testFiles.unit} unit-target runs, ${testFiles.browser} browser shards, ${testFiles.ciOwned} other CI owners, ${testFiles.manual} manual-only).`,
  );
}

const [command, targetId, scopeOrTarget, ...extra] = process.argv.slice(2);
const usage =
  'Usage: node scripts/ci/execution/workspace.mjs <build-workspace|prepare selected-group <report>|unit <target>|typecheck [target]|test-types <scope>|test-types --prepare [scope]|coverage>';
if (extra.length || !command) fail(usage);
if (command === 'build-workspace' && !targetId) buildWorkspace();
else if (command === 'prepare' && targetId === 'selected-group' && scopeOrTarget) await prepareSelectedGroup(scopeOrTarget);
else if (command === 'unit' && targetId && !scopeOrTarget) await runUnit(targetId);
else if (command === 'typecheck' && !targetId) typecheckWorkspace();
else if (command === 'typecheck' && targetId && !scopeOrTarget) await runTypecheck(targetId);
else if (command === 'test-types' && targetId === '--prepare') runTestTypecheck(scopeOrTarget, { prepare: true });
else if (command === 'test-types' && targetId && !scopeOrTarget) runTestTypecheck(targetId);
else if (command === 'coverage' && !targetId && !scopeOrTarget) await checkCoverage();
else fail(usage);
