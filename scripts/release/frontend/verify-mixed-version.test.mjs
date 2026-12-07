import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertDisposableDatabase, assertIsolatedEnvironment, assertMixedVersionPair } from './verify-mixed-version.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const priorSha = 'a'.repeat(40), currentSha = 'b'.repeat(40);
const identity = { format: 'codexia-frontend-identity/v1', version: '0.1.1',
  sourceSha: priorSha, profile: 'full', apiEpoch: 1 };
const pair = { priorSha, currentSha, profile: 'full', apiEpoch: 1 };

test('mixed-version acceptance binds the distinct prior source and same profile/API epoch', () => {
  assert.doesNotThrow(() => assertMixedVersionPair(identity, pair));
  assert.throws(() => assertMixedVersionPair(identity, { ...pair, currentSha: priorSha }), /distinct sources/);
  assert.throws(() => assertMixedVersionPair({ ...identity, sourceSha: currentSha }, pair), /source mismatch/);
  assert.throws(() => assertMixedVersionPair({ ...identity, profile: 'core' }, pair), /profile mismatch/);
  assert.throws(() => assertMixedVersionPair({ ...identity, apiEpoch: 2 }, pair), /epoch mismatch/);
  assert.throws(() => assertMixedVersionPair({ ...identity, format: 'unknown' }, pair));
});

test('mixed-version acceptance only admits explicitly named disposable loopback databases', () => {
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    assert.doesNotThrow(() => assertDisposableDatabase('postgres://user:pass@' + host + ':5432/codexia_e2e_compat_test'));
  }
  for (const url of [undefined, 'postgres://example.com/codexia_e2e_compat_test',
    'postgres://localhost/codexia', 'https://localhost/codexia_e2e_compat_test',
    'postgres://127.0.0.1/codexia_e2e_compat_test?host=remote.example.com',
    'postgres://127.0.0.1/codexia_e2e_compat_test?%68ost=remote.example.com',
    'postgres://127.0.0.1/codexia_e2e_compat_test?port=6432',
    'postgres://localhost/codexia_e2e_compat_test#fragment']) {
    assert.throws(() => assertDisposableDatabase(url));
  }
});

test('mixed-version verification rejects external composition and release identity overrides', () => {
  assert.doesNotThrow(() => assertIsolatedEnvironment({}));
  for (const name of ['CODEXIA_BROWSER_MODULE_PROFILE_PATH',
    'CODEXIA_STANDALONE_IDENTITY', 'CODEXIA_E2E_BASE_URL',
    'CODEXIA_E2E_COMPAT_FRONTEND_DIR', 'CODEXIA_E2E_COMPAT_FRONTEND_SOURCE']) {
    assert.throws(() => assertIsolatedEnvironment({ [name]: 'override' }), new RegExp(name));
  }
});

const firstLine = error => String(error.message).split('\n')[0];
const rejectsWith = (call, expected, label) => assert.throws(call, error => {
  assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error));
  return true;
}, label);

test('the prior/candidate pair rejects every malformed or inconsistent field by reason', () => {
  const prior = 'a'.repeat(40), current = 'b'.repeat(40);
  const frontend = { format: 'codexia-frontend-identity/v1', version: '0.1.2', sourceSha: prior, profile: 'full', apiEpoch: 2 };
  const expected = { priorSha: prior, currentSha: current, profile: 'full', apiEpoch: 2 };
  assert.doesNotThrow(() => assertMixedVersionPair(frontend, expected), 'control');
  const cases = [
    [{ ...frontend, format: 'x' }, expected, /Frontend identity format is invalid/u],
    [frontend, { ...expected, priorSha: 'z'.repeat(40) }, /did not match|regular expression/u],
    [frontend, { ...expected, currentSha: 'B'.repeat(40) }, /did not match|regular expression/u],
    [frontend, { ...expected, currentSha: prior }, /requires distinct sources/u],
    [frontend, { ...expected, profile: 'standard' }, /Unknown profile/u],
    [frontend, { ...expected, apiEpoch: 0 }, /Invalid candidate API epoch/u],
    [frontend, { ...expected, apiEpoch: 1.5 }, /Invalid candidate API epoch/u],
    [{ ...frontend, sourceSha: 'c'.repeat(40) }, expected, /Prior frontend source mismatch/u],
    [{ ...frontend, profile: 'core' }, expected, /Prior frontend profile mismatch/u],
    [{ ...frontend, apiEpoch: 3 }, expected, /Prior frontend API epoch mismatch/u],
  ];
  for (const [identity, options, message] of cases) rejectsWith(() => assertMixedVersionPair(identity, options), message, JSON.stringify(options));
  rejectsWith(() => assertMixedVersionPair(frontend, { ...expected, priorSha: undefined }), /./u, 'missing prior SHA');
});

test('the mixed-version command refuses an unsafe prior worktree, database or environment before installing anything', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-mixed-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = path.join(directory, 'prior');
  mkdirSync(path.join(repository, 'nested'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repository });
  const script = fileURLToPath(new URL('./verify-mixed-version.mjs', import.meta.url));
  const root = path.resolve(path.dirname(script), '../../..');
  const database = 'postgres://127.0.0.1:5432/codexia_e2e_compat_probe';
  const run = (args, environment = {}) => spawnSync(process.execPath, [script, ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...environment }, encoding: 'utf8', timeout: 60_000,
  });
  const usage = /Usage: node scripts\/release\/frontend\/verify-mixed-version\.mjs/u;
  for (const args of [[], ['relative', 'full'], [repository], [repository, 'standard'], [repository, 'full', 'extra']]) {
    const result = run(args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.match(result.stderr, usage, JSON.stringify(args));
  }
  const same = run([root, 'full'], { CODEXIA_E2E_DATABASE_URL: database });
  assert.match(same.stderr, /Use a separate prior source worktree/u);
  const nested = run([path.join(repository, 'nested'), 'full'], { CODEXIA_E2E_DATABASE_URL: database });
  assert.match(nested.stderr, /Use the prior repository root/u);
  const noDatabase = run([repository, 'full']);
  assert.match(noDatabase.stderr, /Set CODEXIA_E2E_DATABASE_URL to a disposable loopback database/u);
  const remote = run([repository, 'full'], { CODEXIA_E2E_DATABASE_URL: 'postgres://db.example.com/codexia_e2e_compat_probe' });
  assert.match(remote.stderr, /Use a disposable loopback codexia_e2e_compat_\* database/u);
  const external = run([repository, 'full'], { CODEXIA_E2E_DATABASE_URL: database, CODEXIA_E2E_BASE_URL: 'http://127.0.0.1:1' });
  assert.match(external.stderr, /Unset CODEXIA_E2E_BASE_URL for isolated mixed-version verification/u);
  for (const result of [same, nested, noDatabase, remote, external]) assert.equal(result.status, 1);
  // Control: with every precondition satisfied, the fresh prior repository (no commits) is the first refusal.
  const control = run([repository, 'full'], { CODEXIA_E2E_DATABASE_URL: database });
  assert.doesNotMatch(control.stderr, /Usage:|separate prior|prior repository root|CODEXIA_E2E_DATABASE_URL|Unset CODEXIA/u);
  assert.equal(control.status, 1);
});
