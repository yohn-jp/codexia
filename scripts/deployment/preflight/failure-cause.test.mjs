import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyPreflightFailure } from './failure-cause.mjs';

test('a stopped operation keeps only a fixed cause class and never the error text', () => {
  const secret = 'https://example.invalid/token=SECRET-VALUE';
  const cases = [
    [new Error('Stale or future deployment observation'), 'stale-observation'],
    [Object.assign(new assert.AssertionError({ message: secret }), {}), 'invalid-evidence'],
    [new Error('Invalid deployment evidence binding ' + secret), 'invalid-evidence'],
    [new SyntaxError(secret), 'unreadable-evidence'],
    [Object.assign(new Error(secret), { code: 'ENOENT' }), 'evidence-file'],
    [Object.assign(new Error(secret), { code: 'ECONNRESET' }), 'unexpected'],
    [new Error(secret), 'unexpected'],
    [secret, 'unexpected'],
    [undefined, 'unexpected'],
  ];
  for (const [error, expected] of cases) {
    const cause = classifyPreflightFailure(error);
    assert.equal(cause, expected);
    assert.ok(!cause.includes('SECRET'));
  }
});

test('the plan entrypoint stops with a stage, a cause, route R0 and a non-zero exit, and prints no input value', async () => {
  const { execFile } = await import('node:child_process');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { promisify } = await import('node:util');
  const temp = await mkdtemp(join(tmpdir(), 'codexia-preflight-failure-'));
  const secret = 'SECRET-TOKEN-VALUE';
  try {
    const entry = new URL('./run.mjs', import.meta.url).pathname;
    const env = {
      PATH: process.env.PATH,
      RUNNER_TEMP: temp,
      GITHUB_REPOSITORY: 'yohn-jp/codexia',
      GITHUB_REPOSITORY_ID: '1450072993',
      GITHUB_REPOSITORY_OWNER_ID: '405',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_SHA: 'a'.repeat(40),
      GITHUB_RUN_ID: '1',
      GITHUB_RUN_ATTEMPT: '1',
      CODEXIA_DEPLOYMENT_CONFIG_MODE: 'repository',
      CODEXIA_DEPLOYMENT_CONFIG_IDENTITY: 'b'.repeat(64),
      CODEXIA_PREFLIGHT_REQUEST: secret,
    };
    // No GitHub read access: the protected source check stops the very first stage.
    const failure = await promisify(execFile)(process.execPath, [entry, 'plan'], { env }).then(
      () => null,
      error => error,
    );
    assert.ok(failure && failure.code === 1, 'the entrypoint exits non-zero');
    const document = JSON.parse(await readFile(join(temp, 'codexia-lifecycle-preflight.json'), 'utf8'));
    assert.equal(document.format, 'codexia-lifecycle-preflight-failure/v1');
    assert.equal(document.route, 'R0');
    assert.equal(document.reason, 'request');
    assert.equal(document.cause, 'invalid-evidence');
    assert.match(failure.stderr, /^Lifecycle operation stopped at request \(invalid-evidence\)\n$/u);
    for (const text of [failure.stdout, failure.stderr, JSON.stringify(document)]) assert.ok(!text.includes(secret));
    // A binding failure before the stage loop is classified by the outer entry and still prints only the class.
    const outer = await promisify(execFile)(process.execPath, [entry, 'plan'], {
      env: { ...env, GITHUB_REF: `refs/heads/${secret}` },
    }).then(
      () => null,
      error => error,
    );
    assert.ok(outer && outer.code === 1);
    assert.match(outer.stderr, /^Protected lifecycle operation failed \(invalid-evidence\)\n$/u);
    assert.ok(!outer.stderr.includes(secret) && !outer.stdout.includes(secret));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
