import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const { parse } = require('yaml');
const handoff = parse(readFileSync(new URL('../../../.github/workflows/backend-deployment-handoff.yml', import.meta.url), 'utf8'));

test('the protected enablement step opts in only for the literal true and records a skipped deployment', t => {
  const step = handoff.jobs['deploy-production'].steps.find(step => step.id === 'deployment-gate');
  const directory = mkdtempSync(join(tmpdir(), 'codexia-deployment-gate-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const output = join(directory, 'output');
  const summary = join(directory, 'summary');
  for (const value of [undefined, '', 'false', 'TRUE', 'true ', 'true']) {
    writeFileSync(output, '');
    writeFileSync(summary, '');
    const env = { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary };
    if (value !== undefined) env.CODEXIA_PUSH_DEPLOYMENT_ENABLED = value;
    execFileSync('bash', ['-c', step.run], { cwd: directory, env });

    const permission = readFileSync(output, 'utf8');
    const report = readFileSync(summary, 'utf8');
    if (value === 'true') {
      assert.equal(permission, 'enabled=true\n');
      assert.equal(report, '');
    } else {
      assert.equal(permission, 'enabled=false\n', `setting ${JSON.stringify(value)} must not enable deployment`);
      assert.match(report, /deployment safely skipped/u);
    }
  }
});

test('manual first activation fails closed when publication or required approval is disabled', t => {
  const step = handoff.jobs['deploy-production'].steps.find(step => step.id === 'deployment-gate');
  const directory = mkdtempSync(join(tmpdir(), 'codexia-first-deployment-gate-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const output = join(directory, 'output');
  const env = {
    PATH: process.env.PATH,
    GITHUB_OUTPUT: output,
    CODEXIA_MANUAL_ACTIVATION: 'true',
    CODEXIA_INITIAL_INSTALL_APPROVED: 'true',
    CODEXIA_DATABASE_INITIALIZATION_APPROVED: 'true',
  };
  function runGate(overrides) {
    execFileSync('bash', ['-c', step.run], { cwd: directory, env: { ...env, ...overrides }, stdio: 'pipe' });
  }
  const rejectsWith = expected => error => {
    assert.match(String(error.stderr), expected);
    return true;
  };
  assert.throws(() => runGate({}), rejectsWith(/requires CODEXIA_PUSH_DEPLOYMENT_ENABLED=true/u));
  assert.throws(
    () => runGate({ CODEXIA_PUSH_DEPLOYMENT_ENABLED: 'true', CODEXIA_DATABASE_INITIALIZATION_APPROVED: '' }),
    rejectsWith(/requires first-install and database-use approvals/u),
  );
  runGate({ CODEXIA_PUSH_DEPLOYMENT_ENABLED: 'true' });
  assert.equal(readFileSync(output, 'utf8'), 'enabled=true\n');
});
