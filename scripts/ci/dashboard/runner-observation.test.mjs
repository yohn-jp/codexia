import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectRunnerObservation } from './runner-observation.mjs';

test('runner observation records bounded metrics without dumping environment or inventing unavailable data', () => {
  const report = collectRunnerObservation('before', {
    env: { CODEXIA_EXPECTED_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '42', CODEXIA_CI_BROWSER_GROUP: 'core-reference',
      SECRET_TOKEN: 'never-export-this' },
    now: () => new Date('2026-11-25T00:00:00Z'),
    read: file => {
      if (file.endsWith('cpu.max')) return '200000 100000\n';
      if (file.endsWith('cpu.stat')) return 'x'.repeat(4097);
      throw new Error('Unavailable');
    },
  });
  assert.equal(report.group, 'core-reference');
  assert.equal(report.cgroup.cpuMax, '200000 100000');
  assert.equal(report.cgroup.cpuStat, null);
  assert.equal(report.cgroup.memoryMax, null);
  assert.equal(report.imageVersion, null);
  assert.equal(report.observedAt, '2026-11-25T00:00:00.000Z');
  assert.ok(!JSON.stringify(report).includes('never-export-this'));
  assert.throws(() => collectRunnerObservation('unknown'), /Invalid runner observation phase/);
});

test('dashboard command-line tools refuse malformed arguments for their own reason', async t => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtemp, rm, readdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-dashboard-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tool = name => new URL('./' + name, import.meta.url).pathname;
  const run = (name, args, env = {}) => spawnSync(process.execPath, [tool(name), ...args], { encoding: 'utf8', timeout: 20000,
    env: { PATH: process.env.PATH, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', ...env } });
  const refused = (name, args, expected, env) => {
    const result = run(name, args, env);
    assert.notEqual(result.status, 0, name + ' ' + args.join(' '));
    assert.match(result.stderr, expected, name + ' ' + args.join(' '));
  };
  refused('runner-observation.mjs', ['before'], /Usage: runner-observation\.mjs before\|after output-directory/u);
  refused('runner-observation.mjs', [], /Usage: runner-observation\.mjs before\|after output-directory/u);
  refused('runner-observation.mjs', ['before', directory, 'extra'], /Usage: runner-observation\.mjs before\|after output-directory/u);
  refused('collect.mjs', [], /Usage: collect\.mjs AUDIT_SITE \[--preview\]/u);
  refused('collect.mjs', [directory, '--other'], /Usage: collect\.mjs AUDIT_SITE \[--preview\]/u);
  refused('collect.mjs', [directory, '--preview', 'extra'], /Usage: collect\.mjs AUDIT_SITE \[--preview\]/u);
  const usage = /Usage: measure\.mjs \[--run <id>\] \[--attempt <number>\]/u;
  refused('measure.mjs', ['--unknown', '1'], usage);
  refused('measure.mjs', ['--run'], usage);
  refused('measure.mjs', ['--run', '1', '--run', '2'], usage);
  const base = { GITHUB_REPOSITORY: 'yohn-jp/codexia', GITHUB_RUN_ID: '1', GH_TOKEN: 'token' };
  refused('measure.mjs', ['--attempt', 'x'], /Attempt must be a positive integer/u, base);
  refused('measure.mjs', ['--attempt', '0'], /Attempt must be a positive integer/u, base);
  refused('measure.mjs', [], /Repository, run and read token required/u, { ...base, GITHUB_REPOSITORY: 'not a repo' });
  refused('measure.mjs', [], /Repository, run and read token required/u, { ...base, GITHUB_RUN_ID: 'x' });
  refused('measure.mjs', [], /Repository, run and read token required/u, { ...base, GH_TOKEN: '' });
  refused('measure.mjs', [], /Unexpected repository/u, { ...base, GITHUB_REPOSITORY: 'other/repository' });
  assert.deepEqual(await readdir(directory), []);
});
