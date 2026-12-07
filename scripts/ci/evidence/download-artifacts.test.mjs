import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertTraceArtifact, downloadArtifact, extractArtifactFiles, extractJsonEntry, readArtifactFiles, readBrowserArtifact, selectedArtifacts, validateZipEntryPath } from './download-artifacts.mjs';

const identity = { runId: '123', sourceSha: 'a'.repeat(40) };
const bytes = Buffer.from('archive');
const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const artifact = { id: 10, name: 'ci-evidence-browser-full-ui-v1', workflow_run: { id: 123, head_sha: identity.sourceSha }, expired: false, digest, size_in_bytes: bytes.length };
const inventory = { identity, artifacts: [artifact, { ...artifact, id: 20 }] };

test('selected exact artifact ID is retained even when a same-name older artifact has a higher ID', () => {
  assert.deepEqual(selectedArtifacts(inventory, [10], identity, 'evidence'), [artifact]);
  for (const ids of [[10, 20], [10, 10], [99], [], [-1]]) assert.throws(() => selectedArtifacts(inventory, ids, identity, 'evidence'));
  for (const change of [{ expired: true }, { digest: 'bad' }, { name: '../report' }, { size_in_bytes: 20000000 }, { workflow_run: { id: 456, head_sha: identity.sourceSha } }]) {
    assert.throws(() => selectedArtifacts({ identity, artifacts: [{ ...artifact, ...change }] }, [10], identity, 'evidence'));
  }
});

/** Matches the contract message on the first line; `assert.equal` appends its own value diff after it. */
const rejectsWith = message => error => error.message.split('\n')[0] === message;

test('selected artifacts are rejected with a reason for every single mismatched inventory, selection or artifact field', () => {
  const pick = (artifacts, ids = [10], kind = 'evidence', inv = { identity, artifacts }) => () => selectedArtifacts(inv, ids, identity, kind);
  const planArtifact = { ...artifact, id: 11, name: 'ci-plan' };
  assert.deepEqual(pick([planArtifact], [11], 'plan')(), [planArtifact]);
  const cases = [
    ['kind', pick([artifact], [10], 'other'), 'Invalid artifact kind'],
    ['inventory run', pick([artifact], [10], 'evidence', { identity: { ...identity, runId: '124' }, artifacts: [artifact] }), 'Inventory run mismatch'],
    ['inventory source', pick([artifact], [10], 'evidence', { identity: { ...identity, sourceSha: 'b'.repeat(40) }, artifacts: [artifact] }), 'Inventory source mismatch'],
    ['inventory artifacts', pick(undefined, [10], 'evidence', { identity, artifacts: {} }), 'Invalid artifact inventory'],
    ['no ids', pick([artifact], []), 'Invalid selected artifact IDs'],
    ['non-positive id', pick([artifact], [-1]), 'Invalid selected artifact IDs'],
    ['duplicate id', pick([artifact, { ...artifact, id: 20 }], [10, 10]), 'Duplicate selected artifact ID'],
    ['two plan artifacts', pick([planArtifact, { ...planArtifact, id: 12 }], [11, 12], 'plan'), 'Expected one plan artifact'],
    ['missing artifact', pick([artifact], [99]), 'Missing or duplicate selected artifact'],
    ['duplicate artifact', pick([artifact, artifact], [10]), 'Missing or duplicate selected artifact'],
    ['artifact run', pick([{ ...artifact, workflow_run: { id: 456, head_sha: identity.sourceSha } }]), 'Artifact run mismatch'],
    ['artifact source', pick([{ ...artifact, workflow_run: { id: 123, head_sha: 'b'.repeat(40) } }]), 'Artifact source mismatch'],
    ['artifact expired', pick([{ ...artifact, expired: true }]), 'Artifact expired'],
    ['artifact name', pick([{ ...artifact, name: '../report' }]), 'Invalid artifact name'],
    ['plan artifact name', pick([{ ...planArtifact, name: 'ci-evidence-types' }], [11], 'plan'), 'Invalid artifact name'],
    ['same name twice', pick([artifact, { ...artifact, id: 20 }], [10, 20]), 'Duplicate selected artifact name'],
    ['artifact digest', pick([{ ...artifact, digest: 'bad' }]), 'Artifact digest missing or invalid'],
    ['artifact size zero', pick([{ ...artifact, size_in_bytes: 0 }]), 'Invalid artifact size'],
    ['artifact size too large', pick([{ ...artifact, size_in_bytes: 20_000_000 }]), 'Invalid artifact size'],
  ];
  for (const [label, run, message] of cases) assert.throws(run, rejectsWith(message), label);
});

test('artifact download rejects every single malformed input, redirect, timeout, size and digest', async () => {
  const redirect = new Response(null, { status: 302, headers: { location: 'https://storage.example/archive' } });
  const storage = body => async url => String(url).startsWith('https://api.github.com/') ? redirect.clone() : body();
  const download = (changes = {}, { repository = 'yohn-jp/codexia', token = 'token', request = storage(() => new Response(bytes)), limits } = {}) =>
    () => downloadArtifact({ ...artifact, ...changes }, repository, token, request, limits);
  assert.deepEqual(await download()(), bytes);
  const cases = [
    ['repository', download({}, { repository: 'not a repository' }), /^The input did not match the regular expression/],
    ['token', download({}, { token: '' }), /^Read token required$/],
    ['artifact id', download({ id: 0 }), /^The expression evaluated to a falsy value/],
    ['artifact digest', download({ digest: 'bad' }), /^The input did not match the regular expression/],
    ['artifact size', download({ size_in_bytes: 0 }), /^The expression evaluated to a falsy value/],
    ['archive limit', download({}, { limits: { maxArchive: 3 } }), /^The expression evaluated to a falsy value/],
    ['redirect status', download({}, { request: async () => new Response(null, { status: 200 }) }), /^Artifact 10 redirect unavailable/],
    ['redirect credentials', download({}, { request: async () => new Response(null, { status: 302, headers: { location: 'https://user:pass@storage.example/archive' } }) }),
      /^Invalid artifact download redirect/],
    ['download timeout', download({}, { limits: { downloadTimeoutMs: 0 } }), /^Invalid artifact download timeout/],
    ['download timeout too long', download({}, { limits: { downloadTimeoutMs: 300_001 } }), /^Invalid artifact download timeout/],
    ['download failed', download({}, { request: storage(() => new Response(null, { status: 500 })) }), /^Artifact 10 download failed/],
    ['declared size exceeded', download({}, { request: storage(() => new Response(Buffer.concat([bytes, bytes]))) }), /^Artifact exceeds declared size/],
    ['size mismatch', download({}, { request: storage(() => new Response(Buffer.from('arc'))) }), /^Artifact size mismatch/],
    ['digest mismatch', download({}, { request: storage(() => new Response(Buffer.from('archivE'))) }), /^Artifact digest mismatch/],
  ];
  for (const [label, run, pattern] of cases) await assert.rejects(run(), error => pattern.test(error.message), label);
});

test('Octokit artifact download validates bytes and isolates the GitHub read token', async () => {
  const requests = [];
  const request = async (url, options) => {
    requests.push({ url, options });
    return requests.length === 1 ? new Response(null, { status: 302, headers: { location: 'https://storage.example/temporary?signature=secret' } }) : new Response(bytes);
  };
  assert.deepEqual(await downloadArtifact(artifact, 'yohn-jp/codexia', 'test-token', request), bytes);
  assert.equal(String(requests[0].url), 'https://api.github.com/repos/yohn-jp/codexia/actions/artifacts/10/zip');
  assert.equal(new Headers(requests[0].options.headers).get('authorization'), 'token test-token');
  assert.equal(requests[0].options.redirect, 'manual');
  assert.equal(requests[1].options.headers, undefined);
  assert.equal(requests[1].options.redirect, 'error');
});

test('download rejects missing artifacts, invalid redirects, size and digest mismatches', async () => {
  await assert.rejects(downloadArtifact(artifact, 'yohn-jp/codexia', 'token', async () => new Response(null, { status: 404 })), error => error.status === 404);
  await assert.rejects(downloadArtifact(artifact, 'yohn-jp/codexia', 'token', async () => new Response(null, { status: 302, headers: { location: 'http://storage.example/archive' } })), /Invalid artifact download redirect/);
  for (const bad of [Buffer.from('different'), Buffer.from('archivE'), Buffer.from('short')]) {
    let call = 0;
    await assert.rejects(downloadArtifact(artifact, 'yohn-jp/codexia', 'token', async () => ++call === 1 ? new Response(null, { status: 302, headers: { location: 'https://storage.example/archive' } }) : new Response(bad)), /size|digest/);
  }
});

test('certification materializes only the selected plan and reports for one or many groups', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'codexia-exact-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { downloadSelectedArtifacts } = await import('./download-artifacts.mjs');

  const archives = new Map();
  async function fixture(id, name, filename, data, entries = {}) {
    const directory = path.join(root, String(id));
    await mkdir(directory);
    await writeFile(path.join(directory, filename), JSON.stringify(data));
    await writeFile(path.join(directory, 'diagnostic.txt'), 'available in the original artifact only');
    for (const [entry, payload] of Object.entries(entries)) {
      const target = path.join(directory, entry);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, JSON.stringify(payload));
    }
    execFileSync('zip', ['-q', 'fixture.zip', filename, 'diagnostic.txt', ...Object.keys(entries)], { cwd: directory });
    const archive = await readFile(path.join(directory, 'fixture.zip'));
    archives.set(id, archive);
    return { ...artifact, id, name, size_in_bytes: archive.length, digest: `sha256:${createHash('sha256').update(archive).digest('hex')}` };
  }

  const selectedPlan = await fixture(1, 'ci-plan', 'ci-plan.json', { sha: identity.sourceSha });
  const selectedReport = await fixture(2, artifact.name, 'report.json', { group: 'browser-full-ui-v1', workflowAttempt: 2 });
  const olderReport = await fixture(9, artifact.name, 'report.json', { group: 'browser-full-ui-v1', workflowAttempt: 1 });
  const retainedReport = await fixture(3, 'ci-evidence-unit-core', 'report.json', { group: 'unit-core', workflowAttempt: 1 });
  const traceGroup = { group: 'types-trace', sha: identity.sourceSha, workflowRunId: 123, workflowAttempt: 2, workflowJob: 'types' };
  const trace = {
    source: { sourceSha: identity.sourceSha, worktreeClean: true },
    execution: { status: 'IN_PROGRESS', repository: 'yohn-jp/codexia', sourceSha: identity.sourceSha, runId: '123',
      runAttempt: 2, job: 'types', task: 'requirements-trace', runUrl: 'https://github.com/yohn-jp/codexia/actions/runs/123' },
    requiredCaseIds: ['TEST-TRC-01-001'], caseExecutions: [{ testId: 'TEST-TRC-01-001', result: 'PASSED' }],
    obligationTrace: { rows: [] },
  };
  const tracePath = 'requirements-trace/strictdoc/trace-report.json';
  const selectedTrace = await fixture(4, 'ci-evidence-types-trace', 'report.json', traceGroup, { [tracePath]: trace });
  const missingTrace = await fixture(5, 'ci-evidence-types-trace', 'report.json', traceGroup);
  const browserGroup = { group: 'browser-full-ui-v1', results: [{ task: 'browser-full-ui-v1', status: 'passed' }] };
  const browserCoverage = { profile: 'full', shard: 'ui-v1' };
  await fixture(6, artifact.name, 'report.json', browserGroup, { 'browser-full-ui-v1/browser-coverage.json': browserCoverage });
  await fixture(7, artifact.name, 'report.json', browserGroup);
  assert.deepEqual(await readBrowserArtifact(archives.get(6), browserGroup.group), { group: browserGroup, reports: [browserCoverage] });
  await assert.rejects(extractJsonEntry(archives.get(6), 'browser-full-ui-v1/browser-coverage.json'), /Invalid evidence filename/);
  await assert.rejects(readBrowserArtifact(archives.get(7), browserGroup.group), /missing required json entry/iu);
  await assert.rejects(readBrowserArtifact(archives.get(6), 'browser-full-writing'), /browser evidence group mismatch/iu);
  const requestedIds = [];
  let pending = 0;
  let peak = 0;
  const options = {
    inventory: { identity, artifacts: [selectedPlan, selectedReport, olderReport, retainedReport, selectedTrace, missingTrace] },
    identity, repository: 'yohn-jp/codexia', token: 'fixture-token',
    async request(url) {
      const { hostname, pathname } = new URL(String(url));
      if (hostname === 'api.github.com') {
        const id = Number(pathname.split('/').at(-2));
        requestedIds.push(id);
        pending++;
        peak = Math.max(peak, pending);
        await new Promise(resolve => setImmediate(resolve));
        pending--;
        return new Response(null, { status: 302, headers: { location: `https://storage.example/${id}` } });
      }
      return new Response(archives.get(Number(pathname.slice(1))));
    },
  };

  const planDirectory = path.join(root, 'plan');
  await downloadSelectedArtifacts({ ...options, ids: [1], kind: 'plan', directory: planDirectory });
  assert.deepEqual(await readdir(planDirectory), ['ci-plan.json']);
  assert.deepEqual(JSON.parse(await readFile(path.join(planDirectory, 'ci-plan.json'), 'utf8')), { sha: identity.sourceSha });

  for (const ids of [[2], [2, 3]]) {
    const directory = path.join(root, `evidence-${ids.length}`);
    await downloadSelectedArtifacts({ ...options, ids, kind: 'evidence', directory });
    const groups = ids.length === 1 ? ['browser-full-ui-v1'] : ['browser-full-ui-v1', 'unit-core'];
    assert.deepEqual((await readdir(directory)).sort(), groups.map(group => `ci-evidence-${group}`));
    for (const group of groups) {
      const groupDirectory = path.join(directory, `ci-evidence-${group}`);
      assert.deepEqual(await readdir(groupDirectory), ['report.json']);
      assert.deepEqual(JSON.parse(await readFile(path.join(groupDirectory, 'report.json'), 'utf8')),
        { group, workflowAttempt: group === 'unit-core' ? 1 : 2 });
    }
  }
  const traceDirectory = path.join(root, 'evidence-trace');
  await downloadSelectedArtifacts({ ...options, ids: [2, 3, 4], kind: 'evidence', directory: traceDirectory });
  assert.equal(peak, 2, 'Selected archives overlap within the two-download bound');
  assert.deepEqual(await readdir(path.join(traceDirectory, selectedTrace.name)), ['report.json']);
  const partial = path.join(root, 'invalid-batch');
  await assert.rejects(downloadSelectedArtifacts({ ...options, ids: [5, 2, 3], kind: 'evidence', directory: partial }),
    /Missing required JSON entry/);
  assert.deepEqual(await readdir(partial), [selectedReport.name], 'Only the valid sibling finished before rejection');
  assert.deepEqual(requestedIds, [1, 2, 2, 3, 2, 3, 4, 5, 2], 'The next batch was not started');
  await assert.rejects(downloadSelectedArtifacts({ ...options, ids: [2], kind: 'evidence', directory: partial }),
    { code: 'EEXIST' }, 'A second writer cannot overwrite existing evidence');
});

test('trace proof rejects stale, foreign or skipped nested evidence in the selected artifact', () => {
  const repository = 'yohn-jp/codexia';
  const group = { group: 'types-trace', sha: identity.sourceSha, workflowRunId: 123, workflowAttempt: 2, workflowJob: 'types' };
  const execution = { status: 'IN_PROGRESS', repository, sourceSha: identity.sourceSha, runId: '123',
    runAttempt: 2, job: 'types', task: 'requirements-trace', runUrl: 'https://github.com/yohn-jp/codexia/actions/runs/123' };
  const testId = 'TEST-TRC-01-001';
  const run = { testId, repository, sourceSha: identity.sourceSha, runId: '123', attempt: 2,
    job: 'types', task: 'requirements-trace', url: execution.runUrl, result: 'PASS' };
  const report = { source: { sourceSha: identity.sourceSha, worktreeClean: true }, execution,
    requiredCaseIds: [testId], caseExecutions: [{ testId, result: 'PASSED' }],
    obligationTrace: { rows: [{ testIds: [testId], exactRuns: [run] }] } };
  assert.doesNotThrow(() => assertTraceArtifact(report, group, identity, repository));
  for (const altered of [
    { ...report, execution: { ...execution, repository: 'foreign/repo' } },
    { ...report, execution: { ...execution, runAttempt: 1 } },
    { ...report, source: { ...report.source, sourceSha: 'b'.repeat(40) } },
    { ...report, caseExecutions: [{ testId, result: 'SKIPPED' }] },
    { ...report, obligationTrace: { rows: [{ testIds: [testId], exactRuns: [{ ...run, attempt: 1 }] }] } },
    { ...report, obligationTrace: { rows: [{ testIds: [testId], exactRuns: [] }] } },
  ]) assert.throws(() => assertTraceArtifact(altered, group, identity, repository));
});

test('trace proof is rejected with a reason for every single stale, foreign, skipped or unmapped field', () => {
  const repository = 'yohn-jp/codexia';
  const group = { group: 'types-trace', sha: identity.sourceSha, workflowRunId: 123, workflowAttempt: 2, workflowJob: 'types' };
  const execution = { status: 'IN_PROGRESS', repository, sourceSha: identity.sourceSha, runId: '123',
    runAttempt: 2, job: 'types', task: 'requirements-trace', runUrl: 'https://github.com/yohn-jp/codexia/actions/runs/123' };
  const testId = 'TEST-TRC-01-001';
  const run = { testId, repository, sourceSha: identity.sourceSha, runId: '123', attempt: 2,
    job: 'types', task: 'requirements-trace', url: execution.runUrl, result: 'PASS' };
  const report = { source: { sourceSha: identity.sourceSha, worktreeClean: true }, execution,
    requiredCaseIds: [testId], caseExecutions: [{ testId, result: 'PASSED' }],
    obligationTrace: { rows: [{ testIds: [testId], exactRuns: [run] }] } };
  const check = (trace, producer = group) => () => assertTraceArtifact(trace, producer, identity, repository);
  const withRows = rows => ({ ...report, obligationTrace: { rows } });
  assert.doesNotThrow(check(report));
  const cases = [
    ['producer group', check(report, { ...group, group: 'types' }), 'Trace evidence producer group mismatch'],
    ['producer source', check(report, { ...group, sha: 'b'.repeat(40) }), 'Trace evidence group source mismatch'],
    ['producer run', check(report, { ...group, workflowRunId: 124 }), 'Trace evidence group run mismatch'],
    ['producer attempt', check(report, { ...group, workflowAttempt: 0 }), 'Invalid trace evidence attempt'],
    ['producer job', check(report, { ...group, workflowJob: 'unit' }), 'Trace evidence producer job mismatch'],
    ['report source', check({ ...report, source: { ...report.source, sourceSha: 'b'.repeat(40) } }), 'Trace report source mismatch'],
    ['dirty checkout', check({ ...report, source: { ...report.source, worktreeClean: false } }), 'Trace report must come from a clean checkout'],
    ['execution identity', check({ ...report, execution: { ...execution, runAttempt: 1 } }), 'Trace report execution identity mismatch'],
    ['case executions', check({ ...report, caseExecutions: undefined }), 'Trace report lacks case execution evidence'],
    ['required cases', check({ ...report, requiredCaseIds: [] }), 'Trace report lacks case execution evidence'],
    ['duplicate case', check({ ...report, caseExecutions: [{ testId, result: 'PASSED' }, { testId, result: 'PASSED' }] }), 'Trace report contains duplicate TEST IDs'],
    ['skipped case', check({ ...report, caseExecutions: [{ testId, result: 'SKIPPED' }] }), `Required trace case did not pass: ${testId}`],
    ['obligation rows', check({ ...report, obligationTrace: {} }), 'Trace report lacks obligation mappings'],
    ['verified obligation', check(withRows([{ status: 'VERIFIED', testIds: [testId], exactRuns: [run] }])), 'Trace execution cannot certify a product obligation'],
    ['unknown case', check(withRows([{ testIds: ['TEST-TRC-01-404'], exactRuns: [] }])), 'Obligation refers to an unknown case execution'],
    ['exact run set', check(withRows([{ testIds: [testId], exactRuns: [] }])), 'Obligation exact-run cases do not match observed passes'],
    ['exact run reference', check(withRows([{ testIds: [testId], exactRuns: [{ ...run, attempt: 1 }] }])), 'Obligation exact-run reference mismatch'],
  ];
  for (const [label, run, message] of cases) assert.throws(run, rejectsWith(message), label);
});

test('browser evidence is rejected for an unknown group and for a coverage entry that belongs to another task', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'codexia-browser-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const group = { group: 'browser-full-ui-v1', results: [{ task: 'browser-full-ui-v1', status: 'passed' }] };
  const entry = 'browser-full-ui-v1/browser-coverage.json';
  const archive = async (name, coverage) => {
    const directory = path.join(root, name);
    await mkdir(path.join(directory, 'browser-full-ui-v1'), { recursive: true });
    await writeFile(path.join(directory, 'report.json'), JSON.stringify(group));
    await writeFile(path.join(directory, entry), JSON.stringify(coverage));
    execFileSync('zip', ['-q', 'fixture.zip', 'report.json', entry], { cwd: directory });
    return readFile(path.join(directory, 'fixture.zip'));
  };
  const matching = await archive('matching', { profile: 'full', shard: 'ui-v1' });
  assert.deepEqual((await readBrowserArtifact(matching, group.group)).reports, [{ profile: 'full', shard: 'ui-v1' }]);
  await assert.rejects(readBrowserArtifact(matching, 'unit-core'), rejectsWith('Invalid browser evidence group'));
  await assert.rejects(readBrowserArtifact(matching, 'browser-not-a-group'), rejectsWith('Invalid browser evidence group'));
  const foreign = await archive('foreign', { profile: 'full', shard: 'writing' });
  await assert.rejects(readBrowserArtifact(foreign, group.group), rejectsWith('Browser coverage task does not match its artifact entry'));
});

test('the evidence downloader entry point refuses to run without its exact run, source, paths and artifact IDs', () => {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'download-artifacts.mjs');
  const complete = { GITHUB_RUN_ID: '123', CODEXIA_EXPECTED_SHA: 'a'.repeat(40), CODEXIA_CI_INVENTORY_PATH: '/nonexistent/inventory.json',
    CODEXIA_CI_ARTIFACT_DIR: '/nonexistent/output', CODEXIA_CI_ARTIFACT_IDS: '10,11' };
  const run = changes => {
    const result = spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH, ...complete, ...changes }, encoding: 'utf8' });
    return { status: result.status, stderr: result.stderr };
  };
  // The complete environment gets past every guard and fails only when it reads the missing inventory.
  const reached = run({});
  assert.notEqual(reached.status, 0);
  assert.match(reached.stderr, /ENOENT/u);
  for (const [changes, message] of [
    [{ GITHUB_RUN_ID: 'abc' }, /The input did not match the regular expression/u],
    [{ CODEXIA_EXPECTED_SHA: 'abc' }, /The input did not match the regular expression/u],
    [{ CODEXIA_CI_INVENTORY_PATH: '' }, /Inventory and output directory required/u],
    [{ CODEXIA_CI_ARTIFACT_DIR: '' }, /Inventory and output directory required/u],
    [{ CODEXIA_CI_ARTIFACT_IDS: '10,,11' }, /Selected artifact IDs required/u],
  ]) {
    const refused = run(changes);
    assert.notEqual(refused.status, 0, JSON.stringify(changes));
    assert.match(refused.stderr, message, JSON.stringify(changes));
    assert.doesNotMatch(refused.stderr, /ENOENT/u, JSON.stringify(changes));
  }
});

test('frontend ZIP extraction refuses an archive without files and a destination that is a symbolic link', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'codexia-extract-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'only-directory/empty'), { recursive: true });
  execFileSync('zip', ['-q', '-r', 'directories.zip', 'empty'], { cwd: path.join(root, 'only-directory') });
  const directoriesOnly = await readFile(path.join(root, 'only-directory/directories.zip'));
  await assert.rejects(extractArtifactFiles(directoriesOnly, path.join(root, 'out-directories')), rejectsWith('ZIP archive contains no files'));
  await mkdir(path.join(root, 'with-file'));
  await writeFile(path.join(root, 'with-file/index.html'), '<!doctype html>');
  execFileSync('zip', ['-q', 'files.zip', 'index.html'], { cwd: path.join(root, 'with-file') });
  const withFile = await readFile(path.join(root, 'with-file/files.zip'));
  await mkdir(path.join(root, 'real-empty'));
  await symlink(path.join(root, 'real-empty'), path.join(root, 'linked'));
  await assert.rejects(extractArtifactFiles(withFile, path.join(root, 'linked')), rejectsWith('ZIP extraction destination must be a real directory'));
  assert.deepEqual(await readdir(path.join(root, 'real-empty')), []);
  await extractArtifactFiles(withFile, path.join(root, 'out'));
  assert.equal(await readFile(path.join(root, 'out/index.html'), 'utf8'), '<!doctype html>');
});

test('extracts only one requested JSON entry and rejects missing or malformed JSON', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'codexia-ci-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'report.json'), '{"group":"browser-full-ui-v1"}');
  await writeFile(path.join(dir, 'extra.txt'), 'not evidence');
  execFileSync('zip', ['-q', 'artifact.zip', 'report.json', 'extra.txt'], { cwd: dir });
  const zip = await readFile(path.join(dir, 'artifact.zip'));
  assert.equal((await extractJsonEntry(zip, 'report.json')).toString(), '{"group":"browser-full-ui-v1"}');
  for (const [offset, diagnostic] of [[6, /Multi-disk/], [8, /entry count/]]) {
    const broken = Buffer.from(zip);
    broken.writeUInt16LE(1, broken.length - 22 + offset);
    await assert.rejects(extractJsonEntry(broken, 'report.json'), diagnostic);
  }
  await assert.rejects(extractJsonEntry(zip, 'ci-plan.json'), /Missing required JSON entry/);
  await writeFile(path.join(dir, 'report.json'), 'not JSON');
  execFileSync('zip', ['-q', 'invalid.zip', 'report.json'], { cwd: dir });
  await assert.rejects(extractJsonEntry(await readFile(path.join(dir, 'invalid.zip')), 'report.json'), SyntaxError);
});

test('profile ZIP extracts stored and deflated JSON and rejects truncated archives', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'codexia-profile-zip-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const data = JSON.stringify({files:Array.from({length:100},(_,i)=>'profile output '+i)});
  await writeFile(path.join(dir,'profile-build.json'),data);
  await writeFile(path.join(dir,'extra.txt'),'not profile data');
  for(const method of ['-0','-9']){
    execFileSync('zip',['-q',method,'profile'+method+'.zip','profile-build.json','extra.txt'],{cwd:dir});
    const bytes=await readFile(path.join(dir,'profile'+method+'.zip'));
    assert.equal((await extractJsonEntry(bytes,'profile-build.json')).toString(),data);
    const broken=Buffer.from(bytes);
    broken.writeUInt32LE(0xffffffff,broken.length-22+16);
    await assert.rejects(extractJsonEntry(broken, 'profile-build.json'), /directory|entry|ZIP/i);
    await assert.rejects(extractJsonEntry(bytes.subarray(0,bytes.length-8), 'profile-build.json'), /directory|ZIP/i);
  }
});

test('verified frontend ZIP extraction writes only safe regular files into an empty destination',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'codexia-frontend-zip-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(path.join(dir,'desktop','assets'),{recursive:true});
  await writeFile(path.join(dir,'desktop','update-identity.json'),'{}');
  await writeFile(path.join(dir,'desktop','assets','app.js'),'export {};');
  execFileSync('zip',['-q','-r','frontend.zip','desktop'],{cwd:dir});
  const archive=await readFile(path.join(dir,'frontend.zip'));
  const snapshot = await readArtifactFiles(archive);
  assert.deepEqual(snapshot, new Map([
    ['desktop/update-identity.json', Buffer.from('{}')],
    ['desktop/assets/app.js', Buffer.from('export {};')],
  ]));
  const destination=path.join(dir,'out');
  const written=await extractArtifactFiles(archive,destination);
  assert.deepEqual(written.sort(),['desktop/assets/app.js','desktop/update-identity.json']);
  assert.equal(await readFile(path.join(destination,'desktop','assets','app.js'),'utf8'),'export {};');
  await assert.rejects(extractArtifactFiles(archive,destination),/must be empty/);
  for(const name of ['../outside.txt','/etc/passwd','C:/outside.txt','desktop\\..\\outside.txt','desktop//empty.txt']){
    assert.throws(()=>validateZipEntryPath(name),/Unsafe ZIP entry path/);
  }
});

test('frontend ZIP extraction rejects symbolic links',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'codexia-frontend-link-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(path.join(dir,'target.js'),'export {};');
  await symlink('target.js',path.join(dir,'linked.js'));
  execFileSync('zip',['-q','-y','frontend.zip','linked.js'],{cwd:dir});
  const archive=await readFile(path.join(dir,'frontend.zip'));
  await assert.rejects(extractArtifactFiles(archive,path.join(dir,'out')),/symlinks and special files/);
  await assert.rejects(readArtifactFiles(archive),/symlinks and special files/);
});

test('JSON and frontend artifact extraction reject files with an incorrect CRC', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-zip-crc-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const content = '{"value":"original"}';
  await writeFile(path.join(directory, 'profile-build.json'), content);
  execFileSync('zip', ['-q', '-0', 'fixture.zip', 'profile-build.json'], { cwd: directory });
  const archive = await readFile(path.join(directory, 'fixture.zip'));
  const offset = archive.indexOf(content);
  assert.ok(offset > 0);
  archive.write('changed!', offset + content.indexOf('original'));
  await assert.rejects(extractJsonEntry(archive, 'profile-build.json'), /CRC|signature/i);
  await assert.rejects(readArtifactFiles(archive), /CRC|signature/i);
  const destination = path.join(directory, 'out');
  await assert.rejects(extractArtifactFiles(archive, destination), /CRC|signature/i);
  assert.deepEqual(await readdir(destination), []);
});

test('JSON extraction rejects an incorrect CRC on an unmaterialized diagnostic entry', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-zip-diagnostic-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'report.json'), '{}');
  await writeFile(path.join(directory, 'diagnostic.txt'), 'diagnostic payload');
  execFileSync('zip', ['-q', '-0', 'fixture.zip', 'report.json', 'diagnostic.txt'], { cwd: directory });
  const archive = await readFile(path.join(directory, 'fixture.zip'));
  const offset = archive.indexOf('diagnostic payload');
  assert.ok(offset > 0);
  archive[offset] ^= 1;
  await assert.rejects(extractJsonEntry(archive, 'report.json'), /CRC|signature/i);
});

test('evidence JSON retains the report when accompanying trace diagnostics exceed the compressed archive limit', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-zip-trace-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'report.json'), '{"trace":true}');
  await writeFile(path.join(directory, 'trace.html'), Buffer.alloc(19 * 1024 * 1024, 'a'));
  execFileSync('zip', ['-q', 'fixture.zip', 'report.json', 'trace.html'], { cwd: directory });
  const archive = await readFile(path.join(directory, 'fixture.zip'));
  assert.equal((await extractJsonEntry(archive, 'report.json')).toString(), '{"trace":true}');
});

test('frontend ZIP extraction rejects case and Unicode path collisions', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-zip-collisions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [index, names] of [['Entry.js', 'entry.js'], ['café.js', 'cafe\u0301.js']].entries()) {
    for (const name of names) await writeFile(path.join(directory, name), 'export {};');
    const filename = `archive-${index}.zip`;
    execFileSync('zip', ['-q', filename, ...names], { cwd: directory });
    const archive = await readFile(path.join(directory, filename));
    await assert.rejects(extractArtifactFiles(archive, path.join(directory, `out-${index}`)), /collision|duplicate/i);
  }
});

test('frontend ZIP extraction bounds both compressed and expanded archive size', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-zip-limits-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const content = 'a'.repeat(1024);
  for (const name of ['one.txt', 'two.txt']) await writeFile(path.join(directory, name), content);
  execFileSync('zip', ['-q', '-9', 'fixture.zip', 'one.txt', 'two.txt'], { cwd: directory });
  const archive = await readFile(path.join(directory, 'fixture.zip'));
  const destination = path.join(directory, 'out');
  await assert.rejects(extractArtifactFiles(archive, destination, { maxArchive: archive.length - 1 }), /archive|limit/i);
  await assert.rejects(extractArtifactFiles(archive, destination, { maxUncompressed: 2047 }), /size|limit/i);
  assert.deepEqual((await extractArtifactFiles(archive, path.join(directory, 'valid'), { maxUncompressed: 2048 })).sort(), ['one.txt', 'two.txt']);

  // An inflated entry must still observe the output limit when it declares less.
  const undersized = Buffer.from(archive);
  const centralRecord = undersized.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(centralRecord > 0);
  const localRecord = undersized.readUInt32LE(centralRecord + 42);
  undersized.writeUInt32LE(1023, centralRecord + 24);
  undersized.writeUInt32LE(1023, localRecord + 22);
  await assert.rejects(extractArtifactFiles(undersized, path.join(directory, 'undersized'), { maxUncompressed: 2047 }), /size|limit/i);
});

test('artifact ZIP extraction rejects encrypted entries', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-zip-encryption-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'report.json'), '{}');
  execFileSync('zip', ['-q', '-P', 'fixture-password', 'fixture.zip', 'report.json'], { cwd: directory });
  const archive = await readFile(path.join(directory, 'fixture.zip'));
  await assert.rejects(extractJsonEntry(archive, 'report.json'), /encrypt|encoding|password/i);
  await assert.rejects(extractArtifactFiles(archive, path.join(directory, 'out')), /encrypt|encoding|password/i);
});

test('ZIP readers reject disagreement between local and central file metadata', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-zip-header-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'report.json'), '{}');
  execFileSync('zip', ['-q', '-0', 'fixture.zip', 'report.json'], { cwd: directory });
  const archive = await readFile(path.join(directory, 'fixture.zip'));
  const localFilename = archive.indexOf('report.json');
  assert.ok(localFilename > 0 && archive.lastIndexOf('report.json') > localFilename);
  archive.write('rePort.json', localFilename);
  await assert.rejects(extractJsonEntry(archive, 'report.json'), /local|ambiguous/i);
  await assert.rejects(extractArtifactFiles(archive, path.join(directory, 'out')), /local|ambiguous/i);
});

test('ZIP readers reject overlapping file ranges before extraction', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-zip-overlap-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'report.json'), '{}');
  await writeFile(path.join(directory, 'diagnostic.txt'), 'fixture');
  execFileSync('zip', ['-q', '-0', 'fixture.zip', 'report.json', 'diagnostic.txt'], { cwd: directory });
  const archive = await readFile(path.join(directory, 'fixture.zip'));
  const centralRecord = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(centralRecord > 0);
  const localRecord = archive.readUInt32LE(centralRecord + 42);
  const overlappingSize = '{}'.length + 1;
  archive.writeUInt32LE(overlappingSize, localRecord + 18);
  archive.writeUInt32LE(overlappingSize, localRecord + 22);
  archive.writeUInt32LE(overlappingSize, centralRecord + 20);
  archive.writeUInt32LE(overlappingSize, centralRecord + 24);
  await assert.rejects(extractJsonEntry(archive, 'report.json'), /overlap/i);
  const destination = path.join(directory, 'out');
  await assert.rejects(extractArtifactFiles(archive, destination), /overlap/i);
  await assert.rejects(readdir(destination), { code: 'ENOENT' });
});

test('streamed artifact ZIP entries with data descriptors retain their content', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-zip-descriptor-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const content = '{"streamed":true}';
  await writeFile(path.join(directory, 'report.json'), content);
  const archive = execFileSync('zip', ['-q', '-0', '-', 'report.json'], { cwd: directory });
  assert.equal(archive.readUInt16LE(6) & 8, 8);
  assert.equal((await extractJsonEntry(archive, 'report.json')).toString(), content);
});

test('frontend artifact extraction rejects ZIP64 even for a small archive', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-zip64-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source.txt');
  await writeFile(source, 'fixture');
  const input = await open(source);
  t.after(() => input.close());
  const archive = execFileSync('zip', ['-q', '-', '-'], { cwd: directory, stdio: [input.fd, 'pipe', 'pipe'] });
  await assert.rejects(extractArtifactFiles(archive, path.join(directory, 'out')), /ZIP64/i);
});

test('artifact extraction rejects a parent path in an unmaterialized entry', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-zip-parent-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'xx'));
  await writeFile(path.join(directory, 'report.json'), '{}');
  await writeFile(path.join(directory, 'xx', 'fixture.txt'), 'fixture');
  execFileSync('zip', ['-q', 'fixture.zip', 'report.json', 'xx/fixture.txt'], { cwd: directory });
  const archive = await readFile(path.join(directory, 'fixture.zip'));
  const originalName = 'xx/fixture.txt';
  const localName = archive.indexOf(originalName);
  const centralName = archive.lastIndexOf(originalName);
  assert.ok(localName > 0 && centralName > localName);
  archive.write('../fixture.txt', localName);
  archive.write('../fixture.txt', centralName);
  await assert.rejects(extractJsonEntry(archive, 'report.json'), /unsafe|filename|path/i);
  await assert.rejects(extractArtifactFiles(archive, path.join(directory, 'out')), /unsafe|filename|path/i);
  await assert.rejects(readFile(path.join(directory, 'fixture.txt')), { code: 'ENOENT' });
});
