import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stageCertificationReceipt } from './stage-receipt.mjs';

test('certification receipt excludes large diagnostics and retains required trace evidence', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codexia-receipt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'trace');
  const trace = path.join(source, 'requirements-trace', 'strictdoc');
  await mkdir(path.join(trace, 'html'), { recursive: true });
  await writeFile(path.join(trace, 'html', 'large.html'), Buffer.alloc(17 * 1024 * 1024, 65));
  await writeFile(path.join(trace, 'trace-report.json'), '{"caseExecutions":[]}');
  const report = { group: 'types-trace', results: [{ task: 'requirements-trace', status: 'passed' }] };
  await writeFile(path.join(source, 'report.json'), JSON.stringify(report));
  const receipt = await stageCertificationReceipt(source, report);
  assert.deepEqual((await readdir(receipt, { recursive: true })).map(String).sort(), [
    'report.json', 'requirements-trace', 'requirements-trace/strictdoc', 'requirements-trace/strictdoc/trace-report.json',
  ].sort());
  assert.equal(await readFile(path.join(receipt, 'requirements-trace/strictdoc/trace-report.json'), 'utf8'), '{"caseExecutions":[]}');
});

test('browser coverage must be present for every passed browser task', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codexia-receipt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'browser');
  await mkdir(source);
  const report = { group: 'browser-core-writing', results: [{ task: 'browser-core-core', status: 'passed' }] };
  await writeFile(path.join(source, 'report.json'), JSON.stringify(report));
  await assert.rejects(stageCertificationReceipt(source, report), /ENOENT/);
});

/** Matches the contract message on the first line; `assert.equal` appends its own value diff after it. */
const rejectsWith = message => error => error.message.split('\n')[0] === message;

test('certification receipt staging refuses an unknown group, a foreign task, an unsafe source or an existing destination', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codexia-receipt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'trace');
  const traceFile = path.join(source, 'requirements-trace', 'strictdoc', 'trace-report.json');
  await mkdir(path.dirname(traceFile), { recursive: true });
  await writeFile(traceFile, '{}');
  await writeFile(path.join(source, 'report.json'), '{}');
  const trace = { group: 'types-trace', results: [{ task: 'requirements-trace', status: 'passed' }] };
  await assert.rejects(stageCertificationReceipt(source, { group: 'not-a-group', results: [] }), rejectsWith('Invalid receipt group'));
  await assert.rejects(stageCertificationReceipt(source, { group: 'types-trace', results: {} }), rejectsWith('Invalid receipt group'));
  await assert.rejects(stageCertificationReceipt(source, { group: 'types-trace', results: [{ task: 'unit-contracts', status: 'passed' }] }),
    rejectsWith('Foreign receipt task'));
  await assert.rejects(stageCertificationReceipt(source, { group: 'types-trace', results: [trace.results[0], trace.results[0]] }),
    rejectsWith('Duplicate receipt path'));
  // A failed task contributes no receipt file, even when its report path is absent.
  const failed = await stageCertificationReceipt(source, { group: 'types-trace', results: [{ task: 'requirements-trace', status: 'failed' }] });
  assert.deepEqual((await readdir(failed)).sort(), ['report.json']);
  await assert.rejects(stageCertificationReceipt(source, trace), error => error.code === 'EEXIST');
  const linked = path.join(root, 'linked');
  await mkdir(path.join(linked, 'requirements-trace', 'strictdoc'), { recursive: true });
  await writeFile(path.join(linked, 'report.json'), '{}');
  await symlink(traceFile, path.join(linked, 'requirements-trace', 'strictdoc', 'trace-report.json'));
  await assert.rejects(stageCertificationReceipt(linked, trace),
    rejectsWith('Missing or unsafe certification receipt: requirements-trace/strictdoc/trace-report.json'));
});
