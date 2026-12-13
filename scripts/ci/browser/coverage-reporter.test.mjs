import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const playwright = require.resolve('@playwright/test');
const cli = require.resolve('@playwright/test/cli');
const reporter = fileURLToPath(new URL('./coverage-reporter.mjs', import.meta.url));

function runPlaywright(t, sources) {
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-browser-coverage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const outputFile = path.join(directory, 'coverage.json');
  writeFileSync(
    path.join(directory, 'playwright.config.cjs'),
    'module.exports = ' +
      JSON.stringify({
        testDir: directory,
        workers: 1,
        reporter: [[reporter, { outputFile }]],
      }),
  );
  writeFileSync(
    path.join(directory, 'browser.spec.cjs'),
    [`const { test } = require(${JSON.stringify(playwright)});`, ...sources].join('\n'),
  );
  const result = spawnSync(process.execPath, [cli, 'test'], { cwd: directory, encoding: 'utf8' });
  assert.ifError(result.error);
  const report = JSON.parse(readFileSync(outputFile, 'utf8'));
  return { result, report };
}

test('a Playwright shard with only skipped cases exits unsuccessfully', t => {
  const { result, report } = runPlaywright(t, ['test.skip("outside this profile", () => {});']);
  assert.equal(report.executed, 0);
  assert.equal(report.skipped, 1);
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(report.outcome, 'FAIL');
});

test('a passing shard can retain an inapplicable case without counting it as passed', t => {
  const { result, report } = runPlaywright(t, ['test("active case", () => {});', 'test.skip("outside this profile", () => {});']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(report.outcome, 'PASS');
  assert.equal(report.passed, 1);
  assert.equal(report.skipped, 1);
});

test('failed phases identify the first violated boundary without serializing error contents', t => {
  const { result, report } = runPlaywright(t, [
    'test("phase failure", async () => {',
    '  await test.step("E2E phase: fixture-readiness", async () => {});',
    '  await test.step("E2E phase: product-invariant", async () => {',
    '    await test.step("E2E phase: manuscript-replace", async () => { throw new Error("private fixture text"); });',
    '  });',
    '});',
  ]);
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(report.outcome, 'FAIL');
  const [entry] = report.tests;
  assert.match(entry.testId, /^[a-f0-9]{64}$/u);
  assert.equal(entry.attempts[0].failure.phase, 'E2E phase: manuscript-replace');
  assert.match(entry.attempts[0].failure.signature, /^[a-f0-9]{64}$/u);
  assert.ok(entry.attempts[0].phases.some(phase => phase.title === 'E2E phase: fixture-readiness'));
  assert.ok(!JSON.stringify(report).includes('private fixture text'));
});

test('failure diagnostics do not infer a product defect from an unnamed failure', t => {
  const { result, report } = runPlaywright(t, ['test("unclassified failure", () => { throw new Error("private fixture text"); });']);
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(report.outcome, 'FAIL');
  assert.equal(report.tests[0].attempts[0].failure.phase, 'unclassified');
});

test('a subsequent teardown failure does not relabel an earlier unnamed test failure', t => {
  const { result, report } = runPlaywright(t, [
    'test.afterEach(() => { throw new Error("teardown failure"); });',
    'test("earlier failure", async () => {',
    '  await test.step("unnamed operation", async () => { throw new Error("body failure"); });',
    '});',
  ]);
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(report.tests[0].attempts[0].failure.phase, 'unclassified');
});
