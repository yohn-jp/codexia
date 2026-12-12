import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { scanIdentity, scanProducer, validateScanArtifact } from '../security/gitleaks-evidence.mjs';

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const { parse } = require('yaml');
const workflow = parse(readFileSync(new URL('../../../.github/workflows/security-scans.yml', import.meta.url), 'utf8'));
const gitleaks = workflow.jobs.gitleaks;
const scope = gitleaks.steps.find(step => step.id === 'history');
const scan = gitleaks.steps.find(step => step.name === 'Scan Git history');

test('Gitleaks scope and SARIF upload are bound to the same verified PR interval', () => {
  assert.ok(scope, 'Git scan scope is required');
  assert.equal(gitleaks.steps[0].with['fetch-depth'], 0);
  assert.equal(gitleaks.steps[0].with['persist-credentials'], false);
  assert.ok(gitleaks.steps.indexOf(scope) < gitleaks.steps.indexOf(scan), 'Range validation precedes scan');
  assert.match(scan.run, /--log-opts "\$\{\{ steps\.history\.outputs\.log_opts \}\}"/u);
  assert.match(scan.run, /--network none/u);
  assert.match(scan.run, /--report-format sarif/u);
  assert.ok(gitleaks.steps.some(step => step.with?.category === 'gitleaks-history'), 'Keep Code scanning category');
  // A PR scan takes only a few seconds; evidence setup/restoration costs more than rescanning it.
  assert.equal(gitleaks.steps.find(step => step.id === 'evidence')?.if, "github.event_name == 'push'");
  assert.deepEqual(Object.keys(workflow.on).toSorted(), ['merge_group', 'pull_request', 'push', 'schedule'].toSorted());
});

test('Gitleaks PR scope includes renamed and prior committed secret additions; main scans all history', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'codexia-gitleaks-scope-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    git('config', 'user.name', 'Codexia CI');
    git('config', 'user.email', 'ci@example.invalid');
    writeFileSync(path.join(root, 'README.md'), 'base\\n');
    git('add', '.');
    git('commit', '-qm', 'base source');
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'feature');
    writeFileSync(path.join(root, 'fixture.txt'), 'synthetic-scope-marker\\n');
    git('add', '.');
    git('commit', '-qm', 'add fixture');
    git('mv', 'fixture.txt', 'renamed-fixture.txt');
    git('commit', '-qm', 'rename fixture');
    git('checkout', '-qb', 'second-parent', base);
    writeFileSync(path.join(root, 'other.txt'), 'second parent\n');
    git('add', '.');
    git('commit', '-qm', 'side branch');
    git('checkout', '-q', 'feature');
    git('merge', '--no-commit', 'second-parent');
    writeFileSync(path.join(root, 'merge-result.txt'), 'synthetic-merge-result-marker\n');
    git('add', '.');
    git('commit', '-qm', 'record merge result');
    const head = git('rev-parse', 'HEAD');
    const invoke = (event, prBase, prHead, group = {}) => {
      const output = path.join(root, 'scope-output');
      writeFileSync(output, '');
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', scope.run], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_EVENT_NAME: event, PR_BASE_SHA: prBase,
          PR_HEAD_SHA: prHead, GITHUB_OUTPUT: output,
          MG_BASE_SHA: group.base ?? '', MG_HEAD_SHA: group.head ?? '', GITHUB_SHA: group.sha ?? '' },
      });
      return { result, line: readFileSync(output, 'utf8').trim() };
    };
    const pr = invoke('pull_request', base, head);
    assert.equal(pr.result.status, 0, pr.result.stderr);
    assert.ok(pr.line.endsWith(`${base}..${head}`));
    const prPatch = git('log', '-p', '-U0', ...pr.line.slice('log_opts='.length).split(' '));
    assert.match(prPatch, /synthetic-scope-marker/u);
    assert.match(prPatch, /synthetic-merge-result-marker/u);
    const main = invoke('push', '', '');
    assert.equal(main.result.status, 0, main.result.stderr);
    assert.ok(main.line.endsWith('HEAD'));
    const mainPatch = git('log', '-p', '-U0', ...main.line.slice('log_opts='.length).split(' '));
    assert.match(mainPatch, /synthetic-merge-result-marker/u);
    assert.deepEqual(invoke('schedule', '', '').line, main.line);
    assert.notEqual(invoke('pull_request', base, 'badsha').result.status, 0);
    assert.notEqual(invoke('pull_request', 'f'.repeat(40), head).result.status, 0);
    assert.notEqual(invoke('pull_request', base, base).result.status, 0);
    // Merge Queue: exact group interval at the checked-out group head.
    const queue = invoke('merge_group', '', '', { base, head, sha: head });
    assert.equal(queue.result.status, 0, queue.result.stderr);
    assert.ok(queue.line.endsWith(`${base}..${head}`));
    const queuePatch = git('log', '-p', '-U0', ...queue.line.slice('log_opts='.length).split(' '));
    assert.match(queuePatch, /synthetic-scope-marker/u);
    assert.match(queuePatch, /synthetic-merge-result-marker/u);
    for (const bad of [
      { base: '', head, sha: head }, { base, head: '', sha: head }, { base, head, sha: '' },
      { base, head, sha: base }, { base: 'f'.repeat(40), head, sha: head }, { base: head, head, sha: head },
      { base: 'badsha', head, sha: head },
    ]) assert.notEqual(invoke('merge_group', '', '', bad).result.status, 0, JSON.stringify(bad));
    // PR-only fields never satisfy a merge group.
    assert.notEqual(invoke('merge_group', base, head).result.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function evidenceFixture() {
  const source = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const apiSource = 'c'.repeat(40);
  const repository = 'owner/repo';
  const repositoryId = 500;
  const ref = 'refs/pull/12/merge';
  const workflowPath = '.github/workflows/security-scans.yml';
  const image = workflow.jobs.gitleaks.env.GITLEAKS_IMAGE;
  const env = {
    GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_ID: String(repositoryId), GITHUB_RUN_ID: '876',
    GITHUB_RUN_ATTEMPT: '2', GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: source, GITHUB_REF: ref,
    GITHUB_WORKFLOW_REF: repository + '/' + workflowPath + '@' + ref, GITHUB_WORKFLOW_SHA: source,
    GITLEAKS_IMAGE: image, GITLEAKS_LOG_OPTS: '--diff-merges=first-parent ' + base + '..' + apiSource,
    RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64',
  };
  const pullRequest = {
    number: 12, head: { sha: apiSource, ref: 'feature', repo: { id: repositoryId } },
    base: { sha: base, ref: 'main', repo: { id: repositoryId } },
  };
  const event = { repository: { id: repositoryId }, pull_request: pullRequest };
  const responses = new Map([
    ['rev-parse HEAD', source],
    ['rev-parse HEAD^{tree}', 'd'.repeat(40)],
    ['rev-parse --is-shallow-repository', 'false'],
    ['rev-list --parents -n 1 ' + source, [source, base, apiSource].join(' ')],
    ['rev-list --objects --missing=error ' + source + ' ' + apiSource, ''],
    ['rev-list --objects --missing=error ' + source + ' ' + source, ''],
    ['for-each-ref --format=%(refname) refs/replace/', ''],
    ['status --porcelain --untracked-files=normal', ''],
    ['config --local --no-includes --name-only --list', 'core.filemode\nremote.origin.url'],
  ]);
  const git = (...args) => {
    if (args[1] === '--git-path') return '.git/' + args[2];
    const key = args.join(' ');
    assert.ok(responses.has(key), 'Unrecognized Git operation: ' + key);
    return responses.get(key);
  };
  const contents = new Map([
    [workflowPath, Buffer.from('workflow')],
    ['.git/config', Buffer.from('git-config')],
    ['.gitleaks.toml', readFileSync(new URL('../../../.gitleaks.toml', import.meta.url))],
    ['.gitleaksignore', Buffer.from('rules ignore')],
  ]);
  return {
    env, event, responses, contents,
    identity: () => scanIdentity(env, event, git, name => {
      assert.ok(contents.has(name));
      return contents.get(name);
    }, name => !contents.has(name)),
    run: {
      id: 876, path: workflowPath, event: 'pull_request', repository: { id: repositoryId, full_name: repository },
      head_repository: { id: repositoryId }, head_sha: apiSource, head_branch: 'feature', run_attempt: 2,
      pull_requests: [structuredClone(pullRequest)],
    },
    job: {
      name: 'Gitleaks (Git history)', run_attempt: 1, head_branch: 'feature',
      steps: ['Scan Git history', 'Upload Gitleaks SARIF', 'Publish Gitleaks evidence']
        .map(name => ({ name, status: 'completed', conclusion: 'success' })),
    },
  };
}

test('Gitleaks exact-source evidence binds the complete event history and rejects unknown or altered Git inputs', () => {
  const good = evidenceFixture();
  assert.equal(good.identity().inputs.scope, good.env.GITLEAKS_LOG_OPTS.split(' ')[1]);
  for (const change of [
    ({ env }) => { env.GITHUB_EVENT_NAME = 'merge_group'; },
    ({ env }) => { env.GITHUB_EVENT_NAME = 'schedule'; },
    ({ env }) => { delete env.GITHUB_WORKFLOW_SHA; },
    ({ event }) => { event.pull_request.head.repo.id++; },
    ({ event }) => { event.pull_request.head.sha = '1'.repeat(40); },
    ({ event }) => { event.pull_request.base.sha = '2'.repeat(40); },
    ({ responses }) => { responses.set('rev-parse --is-shallow-repository', 'true'); },
    ({ responses }) => { responses.set('for-each-ref --format=%(refname) refs/replace/', 'refs/replace/unexpected'); },
    ({ responses }) => { responses.set('config --local --no-includes --name-only --list', 'include.path'); },
    ({ contents }) => { contents.set('.git/info/grafts', Buffer.from('unexpected')); },
    ({ contents }) => { contents.set('.gitleaks.toml', Buffer.from('[extend]\npath = "/reports/rules.toml"\n')); },
    ({ env }) => { env.GITLEAKS_LOG_OPTS = '--diff-merges=first-parent HEAD'; },
  ]) {
    const fixture = evidenceFixture();
    change(fixture);
    assert.throws(() => fixture.identity());
  }

  const { env, event, identity } = evidenceFixture();
  env.GITHUB_EVENT_NAME = 'push';
  env.GITHUB_REF = 'refs/heads/main';
  env.GITHUB_WORKFLOW_REF = env.GITHUB_WORKFLOW_REF.replace('refs/pull/12/merge', env.GITHUB_REF);
  env.GITLEAKS_LOG_OPTS = '--diff-merges=first-parent HEAD';
  Object.assign(event, { ref: env.GITHUB_REF, after: env.GITHUB_SHA, forced: false, deleted: false });
  assert.equal(identity().inputs.scope, 'HEAD');
  event.forced = true;
  assert.throws(() => identity());
});

test('Gitleaks evidence requires a real scan and SARIF delivery from the previous attempt', () => {
  const good = evidenceFixture();
  assert.equal(scanProducer(good.identity(), good.run, [good.job]), good.job);
  assert.throws(() => scanProducer(good.identity(), good.run, []));
  assert.throws(() => scanProducer(good.identity(), good.run, [good.job, good.job]));
  for (const change of [
    ({ run }) => { run.run_attempt++; },
    ({ run }) => { run.path = '.github/workflows/verify.yml'; },
    ({ run }) => { run.head_sha = '9'.repeat(40); },
    ({ run }) => { run.head_repository.id++; },
    ({ job }) => { job.run_attempt++; },
    ({ job }) => { job.steps[0].conclusion = 'skipped'; },
    ({ job }) => { job.steps[1].conclusion = 'failure'; },
    ({ job }) => { job.steps[2].conclusion = 'cancelled'; },
  ]) {
    const fixture = evidenceFixture();
    change(fixture);
    assert.throws(() => scanProducer(fixture.identity(), fixture.run, [fixture.job]));
  }
});

test('Gitleaks restore rejects a different scanner, changed rules or history, and missing or corrupted SARIF', () => {
  const fixture = evidenceFixture();
  const identity = fixture.identity();
  const sarif = Buffer.from(JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'gitleaks' } } }] }));
  const receipt = { ...identity, attempt: 1, sarifSha256: createHash('sha256').update(sarif).digest('hex') };
  const files = new Map([['report.json', Buffer.from(JSON.stringify(receipt))], ['gitleaks.sarif', sarif]]);
  assert.deepEqual(validateScanArtifact(identity, files), sarif);

  for (const inputs of [
    { ...identity.inputs, image: identity.inputs.image.replace(/.$/u, '0') },
    { ...identity.inputs, rules: 'new rule hash' },
    { ...identity.inputs, ignore: null },
    { ...identity.inputs, scope: identity.inputs.scope.replace(/.$/u, '0') },
    { ...identity.inputs, source: '5'.repeat(40) },
  ]) assert.throws(() => validateScanArtifact({ ...identity, inputs }, files));

  files.set('gitleaks.sarif', Buffer.from('{}'));
  assert.throws(() => validateScanArtifact(identity, files));
  files.delete('gitleaks.sarif');
  assert.throws(() => validateScanArtifact(identity, files));
});
