import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { isSeq, parseDocument, stringify } = createRequire(new URL('../../../packages/core/package.json', import.meta.url))('yaml');

// GitHub evaluates paths before checkout. Replace just the native filter so workflow jobs and permissions stay untouched.
export function synchronizeReleasePaths(workflow, scope, component) {
  const document = parseDocument(workflow);
  if (document.errors.length) throw document.errors[0];
  const paths = document.getIn(['on', 'pull_request', 'paths']);
  assert.ok(isSeq(paths) && !paths.flow, 'Expected a block sequence at on.pull_request.paths');
  const [start, end] = paths.range;
  const indent = workflow.slice(workflow.lastIndexOf('\n', start) + 1, start);
  assert.match(indent, /^ +$/u);

  const inputs = scope[component];
  const extra = component === 'backend' ? scope.backendPullRequestOnly : [];
  assert.ok(Array.isArray(inputs) && inputs.length > 0 && Array.isArray(extra), 'Invalid release path scope');
  const patterns = [...inputs, ...extra];
  assert.ok(
    patterns.every(pattern => typeof pattern === 'string' && pattern && !/[\r\n]/u.test(pattern)),
    'Invalid release path',
  );
  const list = stringify(patterns, { singleQuote: true, lineWidth: 0 })
    .trimEnd()
    .replaceAll('\n', '\n' + indent);
  return workflow.slice(0, start) + list + '\n' + workflow.slice(end);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (!['--write', '--check'].includes(command) || process.argv.length !== 3) {
    throw new Error('Usage: node scripts/ci/impact/sync-release-paths.mjs (--write|--check)');
  }
  const scope = JSON.parse(readFileSync(new URL('../../../deploy/release-impact-paths.json', import.meta.url), 'utf8'));
  for (const component of ['frontend', 'backend']) {
    const file = new URL(`../../../.github/workflows/${component}-release.yml`, import.meta.url);
    const workflow = readFileSync(file, 'utf8');
    const generated = synchronizeReleasePaths(workflow, scope, component);
    if (workflow === generated) continue;
    if (command === '--check') throw new Error(`${component} release paths drifted; run --write`);
    writeFileSync(file, generated);
  }
}
