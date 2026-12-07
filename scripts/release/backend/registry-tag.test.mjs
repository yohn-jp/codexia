import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertBackendRegistryTag } from './registry-tag.mjs';

const sourceSha = 'a'.repeat(40);
const context = { sourceSha, repository: 'yohn-jp/codexia', ref: 'refs/heads/main' };

test('accepts only Core and Full registry tags bound to the verified source SHA', () => {
  assert.doesNotThrow(() => assertBackendRegistryTag({ ...context, tag: `sha-${sourceSha}` }));
  assert.doesNotThrow(() => assertBackendRegistryTag({ ...context, tag: `sha-${sourceSha}-full` }));
});

test('does not bind publication tag checks to workflow_run execution SHA', () => {
  const executionSha = 'b'.repeat(40);
  assert.notEqual(executionSha, sourceSha);
  assert.throws(() => assertBackendRegistryTag({ ...context, tag: `sha-${executionSha}` }), /exact verified source SHA/u);
  assert.throws(() => assertBackendRegistryTag({ ...context, tag: `sha-${executionSha}-full` }), /exact verified source SHA/u);
});

test('retains exact source, repository and main ref guards', () => {
  assert.throws(() => assertBackendRegistryTag({ ...context, sourceSha: 'invalid', tag: `sha-${sourceSha}` }), /source SHA is invalid/u);
  assert.throws(() => assertBackendRegistryTag({ ...context, repository: 'attacker/repo', tag: `sha-${sourceSha}` }), /repository/u);
  assert.throws(() => assertBackendRegistryTag({ ...context, ref: 'refs/heads/feature', tag: `sha-${sourceSha}` }), /ref/u);
});

test('the registry lookup command requires the Actions identity and token before any network request', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const script = fileURLToPath(new URL('./registry-tag.mjs', import.meta.url));
  const environment = { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_REPOSITORY: 'yohn-jp/codexia', GITHUB_REPOSITORY_ID: '100',
    GITHUB_REPOSITORY_OWNER_ID: '50', GITHUB_REF: 'refs/heads/main', CODEXIA_SOURCE_SHA: sourceSha };
  const run = change => spawnSync(process.execPath, [script, `sha-${sourceSha}`], {
    env: { ...environment, ...change }, encoding: 'utf8', timeout: 30_000,
  });
  for (const change of [{ GH_TOKEN: 'token' }, { GITHUB_ACTOR: 'actor' }, {}]) {
    const result = run(change);
    assert.notEqual(result.status, 0, JSON.stringify(Object.keys(change)));
    assert.match(result.stderr, /The expression evaluated to a falsy value/u, JSON.stringify(Object.keys(change)));
  }
  const wrongRef = run({ GITHUB_REF: 'refs/heads/feature', GITHUB_ACTOR: 'actor', GH_TOKEN: 'token' });
  assert.match(wrongRef.stderr, /GitHub ref mismatch/u);
});
