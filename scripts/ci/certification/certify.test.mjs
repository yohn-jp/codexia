import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CERTIFICATION_DEPENDENCIES } from '../impact/contract.mjs';
import { createVerificationPlan } from '../impact/plan.mjs';

// certify.mjs is a top-level CI script. Every gate before its first network call is an
// offline contract: each refusal must come from its own guard, and the control case must
// reach the next stage (Actions repository identity) instead of failing earlier.
const script = fileURLToPath(new URL('./certify.mjs', import.meta.url));
const root = fileURLToPath(new URL('../../../', import.meta.url));
const head = execFileSync('git', ['-c', 'safe.directory=' + root.replace(/\/$/u, ''), 'rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const REACHED_IDENTITY = /Missing Actions repository or owner ID/u;

test('certification refuses malformed environment, DAG outcomes and plan before any network call', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-certify-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const planFile = async (name, plan) => { const file = path.join(directory, name); await writeFile(file, JSON.stringify(plan)); return file; };
  const plan = createVerificationPlan({ files: null, event: 'push', sha: head });
  const good = await planFile('good.json', plan);
  const outcomes = Object.fromEntries(CERTIFICATION_DEPENDENCIES.map(name => [name,
    { result: name === 'plan' || (name === 'full_model_oci' && plan.full_model_oci) ? 'success' : 'skipped' }]));
  const env = (over = {}) => ({ PATH: process.env.PATH, GITHUB_REPOSITORY: 'yohn-jp/codexia', GITHUB_RUN_ID: '30', CODEXIA_EXPECTED_SHA: head,
    GH_TOKEN: 'token', CODEXIA_REQUIRED_RESULTS: JSON.stringify(outcomes), CODEXIA_CI_PLAN_PATH: good, ...over });
  const run = over => spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8', timeout: 30000, env: env(over) });
  const control = run();
  assert.notEqual(control.status, 0);
  assert.match(control.stderr, REACHED_IDENTITY);

  const stale = await planFile('stale.json', createVerificationPlan({ files: null, event: 'push', sha: 'c'.repeat(40) }));
  const cases = [
    ['repository', { GITHUB_REPOSITORY: 'not a repository' }, /did not match the regular expression/u],
    ['repository missing', { GITHUB_REPOSITORY: '' }, /did not match the regular expression/u],
    ['run id', { GITHUB_RUN_ID: 'x' }, /did not match the regular expression/u],
    ['expected sha', { CODEXIA_EXPECTED_SHA: 'zz' }, /did not match the regular expression/u],
    ['token', { GH_TOKEN: '' }, /Read token is required/u],
    ['checkout differs', { CODEXIA_EXPECTED_SHA: 'c'.repeat(40), CODEXIA_CI_PLAN_PATH: stale }, /Expected values to be strictly equal/u],
    ['outcomes missing', { CODEXIA_REQUIRED_RESULTS: 'null' }, /All required DAG groups must be present/u],
    ['outcome extra', { CODEXIA_REQUIRED_RESULTS: JSON.stringify({ ...outcomes, extra: { result: 'success' } }) }, /All required DAG groups must be present/u],
    ['outcome missing group', { CODEXIA_REQUIRED_RESULTS: JSON.stringify(Object.fromEntries(Object.entries(outcomes).slice(1))) }, /All required DAG groups must be present/u],
    ['plan failed', { CODEXIA_REQUIRED_RESULTS: JSON.stringify({ ...outcomes, plan: { result: 'failure' } }) }, /Impact planning did not succeed/u],
    ['group failed', { CODEXIA_REQUIRED_RESULTS: JSON.stringify({ ...outcomes, biome: { result: 'failure' } }) }, /A required DAG group failed, was cancelled or unexecuted/u],
    ['group cancelled', { CODEXIA_REQUIRED_RESULTS: JSON.stringify({ ...outcomes, unit: { result: 'cancelled' } }) }, /A required DAG group failed, was cancelled or unexecuted/u],
    ['plan for another source', { CODEXIA_CI_PLAN_PATH: stale }, /Expected values to be strictly equal/u],
    ['plan missing', { CODEXIA_CI_PLAN_PATH: path.join(directory, 'missing.json') }, /ENOENT/u],
    ['full model result', { CODEXIA_REQUIRED_RESULTS: JSON.stringify({ ...outcomes, full_model_oci: { result: plan.full_model_oci ? 'skipped' : 'success' } }) }, /Full-model OCI (selected|not-selected) result must be/u],
  ];
  for (const [label, over, expected] of cases) {
    const result = run(over);
    assert.notEqual(result.status, 0, label);
    assert.match(result.stderr, expected, label);
    assert.doesNotMatch(result.stderr, REACHED_IDENTITY, label);
  }
});
