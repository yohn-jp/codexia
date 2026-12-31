#!/usr/bin/env node
// An exact-source, read-only Biome quality task. Lint SARIF is not a formatter/security report.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const plan = JSON.parse(readFileSync(process.env.CODEXIA_CI_PLAN_PATH ?? 'ci-plan.json', 'utf8'));
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
assert.equal(sha, plan.sha, 'Biome source does not match certified plan');
assert.ok(plan.tasks.includes('biome-ci'), 'Biome was not selected by the canonical plan');
// A rewritten main can leave the push base unreachable; Biome then compares with the first parent of HEAD.
const baseReachable = (/** @type {string | null | undefined} */ candidate) =>
  /^[a-f0-9]{40}$/u.test(candidate ?? '') &&
  spawnSync('git', ['cat-file', '-e', `${candidate}^{commit}`], { stdio: 'ignore' }).status === 0;
const base = baseReachable(plan.base) ? plan.base : execFileSync('git', ['rev-parse', 'HEAD^'], { encoding: 'utf8' }).trim();
assert.match(base, /^[a-f0-9]{40}$/u, 'Biome requires an exact comparison base');
assert.notEqual(base, sha, 'Biome base cannot equal HEAD');
const output = process.env.CODEXIA_CI_REPORT_DIR;
assert.ok(path.isAbsolute(output ?? ''), 'Biome output directory must be absolute');
mkdirSync(output, { recursive: true });
const sarifPath = path.join(output, 'biome-lint.sarif');
const biome = 'biome';
// biome.json owns the source inventory; changed-file checks cannot drift from it.
const scope = ['--changed', `--since=${base}`, '--no-errors-on-unmatched'];
function execute(args) {
  const result = spawnSync(biome, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`Biome interrupted: ${result.signal}`);
  return result.status;
}
const lintStatus = execute(['lint', ...scope, '--reporter=sarif', `--reporter-file=${sarifPath}`]);
assert.ok(existsSync(sarifPath), 'Lint-only SARIF was not created');
const sarif = JSON.parse(readFileSync(sarifPath, 'utf8'));
assert.equal(sarif.version, '2.1.0', 'Unexpected SARIF version');
assert.ok(Array.isArray(sarif.runs) && sarif.runs.length > 0, 'Missing SARIF tool runs');
for (const run of sarif.runs) {
  assert.equal(run.tool?.driver?.name, 'Biome');
  for (const result of run.results ?? []) {
    assert.ok(
      /^lint\//u.test(result.ruleId ?? '') || result.ruleId === 'plugin',
      'Only lint or configured GritQL diagnostics may enter Code Scanning',
    );
  }
}
const ciStatus = execute(['ci', ...scope, '--max-diagnostics=none']);
assert.equal(ciStatus, 0, 'Biome CI detected a format, lint or import issue');
assert.equal(lintStatus, 0, 'Biome lint failed even though the combined check passed');

// A policy-only PR can have no changed source files. Check configured errors
// across their complete scopes, preserving each rule and plugin override.
const policyInputs = execFileSync(
  'git',
  [
    'diff',
    '--name-only',
    base,
    sha,
    '--',
    'biome.json',
    'biome.jsonc',
    '.gitignore',
    ':(glob)**/.gitignore',
    ':(glob)**/biome.json',
    ':(glob)**/biome.jsonc',
    'scripts/ci/biome',
  ],
  { encoding: 'utf8' },
).trim();
if (policyInputs) {
  console.log('Full-scope Biome lint for the complete configured source inventory');
  const policyStatus = execute(['lint', '.', '--diagnostic-level=error', '--max-diagnostics=none']);
  assert.equal(policyStatus, 0, 'Full-scope Biome configured error enforcement failed');
}

// The Biome Verify job is the authoritative environment for the pinned CLI.
// Run GritQL allow/reject fixtures here so its passing state cannot be skipped.
const gritFixtures = spawnSync(
  process.execPath,
  [
    '--test',
    'scripts/ci/biome/plugins/css-scope-rules.test.mjs',
    'scripts/ci/biome/plugins/css-token-rules.test.mjs',
    'scripts/ci/biome/plugins/no-render-ref-write.test.mjs',
    'scripts/ci/biome/policy-scope.test.mjs',
  ],
  {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  },
);
if (gritFixtures.error) throw gritFixtures.error;
if (gritFixtures.signal) throw new Error(`Biome GritQL fixtures interrupted: ${gritFixtures.signal}`);
process.stdout.write(gritFixtures.stdout);
assert.equal(gritFixtures.status, 0, 'Biome GritQL allow/reject fixtures failed');
// node --test exits 0 when every case is skipped, e.g. when the pinned CLI is not on PATH. A skipped or empty
// run proves nothing about the GritQL rules, so only executed, passing cases count here.
const summaryCount = (/** @type {string} */ name) => Number(new RegExp(`^ℹ ${name} (\\d+)$`, 'mu').exec(gritFixtures.stdout)?.[1]);
assert.ok(
  summaryCount('tests') > 0 && summaryCount('pass') === summaryCount('tests') && summaryCount('skipped') === 0,
  'Biome GritQL allow/reject fixtures must all execute and pass; skipped or missing cases are not success',
);
