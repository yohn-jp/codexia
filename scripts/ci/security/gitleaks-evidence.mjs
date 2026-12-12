import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const workflowPath = '.github/workflows/security-scans.yml';
const jobName = 'Gitleaks (Git history)';
const sarifName = 'gitleaks.sarif';
const receiptName = 'report.json';
const shaPattern = /^[0-9a-f]{40}$/u;
// The reviewed TOML uses built-in rules and local allowlists only. If the
// configuration changes, review imports and other effective inputs before
// admitting that configuration to evidence reuse. Scanning uses the live file.
const reviewedRules = '9032118552ddca60c7fb1cd7f353732ca252598608da537e3ac58ac00b81024b';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function scanIdentity(env, event, git, file, absent) {
  const repositoryId = Number(env.GITHUB_REPOSITORY_ID);
  const runId = Number(env.GITHUB_RUN_ID);
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  assert.ok([repositoryId, runId, attempt].every(value => Number.isSafeInteger(value) && value > 0));
  assert.equal(event.repository?.id, repositoryId);
  assert.equal(env.GITHUB_WORKFLOW_REF, env.GITHUB_REPOSITORY + '/' + workflowPath + '@' + env.GITHUB_REF);
  assert.equal(env.GITHUB_WORKFLOW_SHA, env.GITHUB_SHA);
  const source = git('rev-parse', 'HEAD');
  assert.match(source, shaPattern);
  assert.equal(source, env.GITHUB_SHA);
  assert.equal(git('rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/replace/'), '');
  for (const name of ['info/grafts', 'info/attributes', 'objects/info/alternates', 'objects/info/http-alternates']) {
    assert.ok(absent(git('rev-parse', '--git-path', name)), 'Nonstandard Git metadata');
  }
  assert.equal(git('status', '--porcelain', '--untracked-files=normal'), '');
  const checkoutKeys = /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates)|gc\.auto|remote\.origin\.(?:url|fetch)|branch\.main\.(?:remote|merge))$/u;
  const localKeys = git('config', '--local', '--no-includes', '--name-only', '--list').split('\n');
  assert.ok(localKeys.every(key => checkoutKeys.test(key)), 'Unreviewed Git config');

  let apiSource = source;
  let scope = 'HEAD';
  let pr = null;
  let headBranch = 'main';
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    const { number, head, base } = event.pull_request;
    assert.ok(Number.isSafeInteger(number) && number > 0);
    assert.equal(env.GITHUB_REF, 'refs/pull/' + number + '/merge');
    assert.equal(head.repo.id, repositoryId);
    assert.equal(base.repo.id, repositoryId);
    assert.equal(base.ref, 'main');
    assert.match(base.sha, shaPattern);
    assert.match(head.sha, shaPattern);
    assert.equal(git('rev-list', '--parents', '-n', '1', source), [source, base.sha, head.sha].join(' '));
    apiSource = head.sha;
    scope = base.sha + '..' + head.sha;
    pr = { number, base: base.sha };
    headBranch = head.ref;
  } else {
    assert.equal(env.GITHUB_EVENT_NAME, 'push');
    assert.equal(env.GITHUB_REF, 'refs/heads/main');
    assert.equal(event.ref, env.GITHUB_REF);
    assert.equal(event.after, source);
    assert.equal(event.forced, false);
    assert.equal(event.deleted, false);
  }

  assert.equal(env.GITLEAKS_LOG_OPTS, '--diff-merges=first-parent ' + scope);
  // The commits and every referenced object must be available. Git's object
  // identity binds their contents and ancestry, including excluded PR ancestry.
  git('rev-list', '--objects', '--missing=error', source, apiSource);
  assert.match(env.GITLEAKS_IMAGE, /^ghcr\.io\/gitleaks\/gitleaks:v[\w.]+@sha256:[0-9a-f]{64}$/u);
  assert.equal(env.RUNNER_OS, 'Linux');
  assert.equal(env.RUNNER_ARCH, 'X64');

  const rules = hash(file('.gitleaks.toml'));
  assert.equal(rules, reviewedRules, 'Gitleaks rule imports require review');
  const ignore = absent('.gitleaksignore') ? null : hash(file('.gitleaksignore'));
  const inputs = {
    source, tree: git('rev-parse', 'HEAD^{tree}'), ref: env.GITHUB_REF, apiSource, scope, pr, headBranch,
    event: env.GITHUB_EVENT_NAME, workflow: hash(file(workflowPath)),
    runner: [env.RUNNER_OS, env.RUNNER_ARCH], image: env.GITLEAKS_IMAGE, rules, ignore,
    gitConfig: hash(file(git('rev-parse', '--git-path', 'config'))),
  };
  return { repository: env.GITHUB_REPOSITORY, repositoryId, runId, attempt, inputs };
}

function assertSuccessfulStep(job, name) {
  const steps = job.steps?.filter(step => step.name === name);
  assert.equal(steps?.length, 1);
  assert.equal(steps[0].status, 'completed');
  assert.equal(steps[0].conclusion, 'success');
}

export function scanProducer(identity, run, jobs) {
  const { repository, repositoryId, runId, attempt, inputs } = identity;
  assert.equal(run.id, runId);
  assert.equal(run.path, workflowPath);
  assert.equal(run.event, inputs.event);
  assert.equal(run.repository?.id, repositoryId);
  assert.equal(run.repository?.full_name, repository);
  assert.equal(run.head_repository?.id, repositoryId);
  assert.equal(run.head_sha, inputs.apiSource);
  assert.equal(run.head_branch, inputs.headBranch);
  assert.equal(run.run_attempt, attempt);
  if (inputs.pr) {
    const matches = run.pull_requests?.filter(pr => pr.number === inputs.pr.number);
    assert.equal(matches?.length, 1);
    const [pr] = matches;
    assert.equal(pr.base.repo.id, repositoryId);
    assert.equal(pr.base.ref, 'main');
    assert.equal(pr.base.sha, inputs.pr.base);
    assert.equal(pr.head.repo.id, repositoryId);
    assert.equal(pr.head.sha, inputs.apiSource);
    assert.equal(pr.head.ref, inputs.headBranch);
  }

  const candidates = jobs.filter(job => job.name === jobName);
  assert.equal(candidates.length, 1);
  const [job] = candidates;
  assert.equal(job.run_attempt, attempt - 1);
  assert.equal(job.head_branch, inputs.headBranch);
  assertSuccessfulStep(job, 'Scan Git history');
  assertSuccessfulStep(job, 'Upload Gitleaks SARIF');
  assertSuccessfulStep(job, 'Publish Gitleaks evidence');
  return job;
}

export function validateScanArtifact(identity, files) {
  assert.equal(files.size, 2);
  const receipt = JSON.parse(files.get(receiptName));
  const sarif = files.get(sarifName);
  assert.deepEqual(receipt, { ...identity, attempt: identity.attempt - 1, sarifSha256: hash(sarif) });
  const report = JSON.parse(sarif);
  assert.equal(report.version, '2.1.0');
  assert.ok(Array.isArray(report.runs) && report.runs.length === 1);
  assert.match(report.runs[0].tool.driver.name, /^gitleaks$/iu);
  return sarif;
}

function log(message) {
  console.log(message);
  writeFileSync(process.env.GITHUB_STEP_SUMMARY, message + '\n', { flag: 'a' });
}

const evidenceDir = () => join(process.env.RUNNER_TEMP, 'gitleaks-evidence');
const inputsPath = () => join(process.env.RUNNER_TEMP, 'gitleaks-inputs.json');

async function restore(identity) {
  const { createGitHubProofClient } = await import('../evidence/proof-client.mjs');
  const { selectLatestJobArtifact } = await import('../evidence/artifact-selection.mjs');
  const { downloadArtifact } = await import('../evidence/download-artifacts.mjs');
  const { withArtifactZip } = await import('../evidence/artifact-zip.mjs');
  const { repository, repositoryId, runId, attempt, inputs } = identity;
  const token = process.env.GH_TOKEN;
  const client = createGitHubProofClient({ repository, repositoryId, token });
  const runPath = 'actions/runs/' + runId;
  const producerAttempt = attempt - 1;
  const [run, jobs, artifacts] = await Promise.all([
    client.get(runPath),
    client.paginate(runPath + '/attempts/' + producerAttempt + '/jobs', {}, 'jobs'),
    client.paginate(runPath + '/artifacts', {}, 'artifacts'),
  ]);
  const producer = scanProducer(identity, run, jobs);
  const artifact = selectLatestJobArtifact('gitleaks-evidence-' + producerAttempt, jobName, artifacts, [producer],
    { runId, sourceSha: inputs.apiSource });
  const archive = await downloadArtifact(artifact, repository, token);
  const files = await withArtifactZip(archive, { maxArchive: 16 * 1024 * 1024, maxUncompressed: 32 * 1024 * 1024, maxEntries: 2 },
    async (entries, readEntry) => {
      const result = new Map();
      for (const { entry, pathname, isDirectory } of entries) {
        assert.ok(!isDirectory && [receiptName, sarifName].includes(pathname));
        const chunks = [];
        await readEntry(entry, pathname === receiptName ? 4096 : 32 * 1024 * 1024, chunk => chunks.push(chunk));
        result.set(pathname, Buffer.concat(chunks));
      }
      return result;
    });
  const sarif = validateScanArtifact(identity, files);
  writeFileSync(join(evidenceDir(), sarifName), sarif, { flag: 'wx' });
  log('Gitleaks reused verified SARIF from attempt ' + producerAttempt + ', job ' + producer.id + ', artifact ' + artifact.id +
    ' (' + artifact.size_in_bytes + ' archive bytes).');
  writeFileSync(process.env.GITHUB_OUTPUT, 'restored=true\n', { flag: 'a' });
}

function readIdentity() {
  const env = process.env;
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15_000 }).trim();
  function file(name) {
    const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      assert.ok(fstatSync(fd).isFile(), 'Expected a local regular file');
      return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  return scanIdentity(env, event, git, file, name => !lstatSync(name, { throwIfNoEntry: false }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  try {
    if (mode === 'prepare') {
      writeFileSync(inputsPath(), JSON.stringify(readIdentity()), { flag: 'wx' });
      writeFileSync(process.env.GITHUB_OUTPUT, 'eligible=true\n', { flag: 'a' });
    } else {
      const identity = JSON.parse(readFileSync(inputsPath(), 'utf8'));
      if (mode === 'restore') {
        await restore(identity);
      } else {
        assert.equal(mode, 'record');
        const sarif = readFileSync(join(evidenceDir(), sarifName));
        writeFileSync(join(evidenceDir(), receiptName), JSON.stringify({ ...identity, sarifSha256: hash(sarif) }), { flag: 'wx' });
      }
    }
  } catch {
    console.log('Gitleaks evidence unavailable during ' + mode + '.');
    process.exitCode = 1;
  }
}
