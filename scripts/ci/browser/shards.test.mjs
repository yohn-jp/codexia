import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBrowserTestArguments, resolveBrowserShard, resolveBrowserTestCli, summarizeBrowserCoverage } from './shards.mjs';

test('unknown profiles and shards are rejected before a runner starts', () => {
  assert.throws(() => resolveBrowserShard('preview', 'core'), /Unknown browser profile/u);
  assert.throws(() => resolveBrowserShard('core', 'empty'), /Unknown browser shard/u);
  assert.throws(() => resolveBrowserShard('core', 'webkit'), /Unknown browser shard/u);
});

test('Playwright confines discovery to the selected shard and retains Desktop and shared UI cases', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-browser-discovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = {
    ...process.env,
    CODEXIA_E2E_STATE_DIR: directory,
    CODEXIA_E2E_TEST_FILE: '',
    CODEXIA_E2E_EXTERNAL_DATABASE: '',
    CODEXIA_E2E_DATABASE_URL: 'postgres://127.0.0.1/unused',
  };
  delete env.CODEXIA_E2E_BASE_URL;
  delete env.CODEXIA_BASE_URL;
  const discover = (shard, { selectedFile = '', selection = [] } = {}) => {
    const result = spawnSync(
      process.execPath,
      [resolveBrowserTestCli(), ...buildBrowserTestArguments(shard), ...selection, '--list', '--reporter=json'],
      {
        cwd: new URL('../../../', import.meta.url),
        encoding: 'utf8',
        env: { ...env, CODEXIA_E2E_TEST_FILE: selectedFile },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout).suites;
  };
  const collect = suite => [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(collect)];
  function assertShard(suites, file) {
    assert.deepEqual(
      suites.map(suite => suite.file),
      [file],
    );
    const specs = suites.flatMap(collect);
    const discovered = specs.flatMap(spec => spec.tests);
    assert.ok(discovered.length > 0, `${file} must enumerate Playwright cases`);
    assert.deepEqual(new Set(discovered.map(item => item.projectName)), new Set(['chromium']));
    return specs;
  }
  // The Core case proves CLI filtering without a testMatch override. The Full
  // case uses the actual shard's testMatch and also supplies the UI inventory.
  assertShard(discover(resolveBrowserShard('core', 'job-inbox')), 'job-inbox.acceptance.spec.ts');
  const full = resolveBrowserShard('full', 'ui-v1');
  const selectedFile = 'ui-v1.acceptance.spec.ts';
  const chromium = assertShard(discover(full, { selectedFile }), selectedFile);
  const desktop = assertShard(discover(full, { selectedFile, selection: ['--grep', '@author-desktop'] }), selectedFile);
  assert.ok(desktop.length > 0, 'The reviewed Desktop cases must remain in Chromium');
  const identity = spec => JSON.stringify([spec.line, spec.title]);
  const desktopIds = new Set(desktop.map(identity));
  assert.ok(desktopIds.size < chromium.length, 'Desktop selection must not absorb the entire UI suite');
  assert.ok(desktop.every(spec => chromium.some(all => identity(all) === identity(spec))));
  assert.ok(
    desktop.some(spec => spec.title.includes('keyboard select-all replacement')),
    'Desktop input proof must remain in Chromium',
  );
  assert.ok(
    chromium.some(spec => spec.title.includes('Desktop reader')),
    'Desktop paged reading proof must remain',
  );
  assert.ok(
    chromium.some(spec => spec.title.includes('rejects retired Mobile routes')),
    'Retired route rejection proof must remain',
  );
});

test('browser coverage counts discovered, executed, skipped and failed cases', () => {
  assert.deepEqual(
    summarizeBrowserCoverage({
      expected: 6,
      outcomes: ['expected', 'expected', 'skipped', 'unexpected', 'flaky', 'notRun'],
    }),
    {
      expected: 6,
      executed: 4,
      passed: 2,
      skipped: 1,
      failed: 3,
      notRun: 1,
    },
  );
});

test('coverage rejects an empty shard and incomplete reporter output', () => {
  assert.throws(() => summarizeBrowserCoverage({ expected: 0, outcomes: [] }), /empty browser shard/u);
  assert.throws(() => summarizeBrowserCoverage({ expected: 2, outcomes: ['expected'] }), /did not report every discovered test/u);
});

test('coverage rejects statuses it does not understand', () => {
  assert.throws(() => summarizeBrowserCoverage({ expected: 1, outcomes: ['interrupted'] }), /Unknown Playwright outcome/u);
});
