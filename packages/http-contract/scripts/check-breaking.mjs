import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { readApprovedOpenapi } from './approved-openapi.mjs';
import { resolveBaseCommit, selectBaseReference } from './base-reference.mjs';
import { assertBreakingComparison, assertCandidateEpoch, assertComparisonEpoch } from './breaking-policy.mjs';
import { resolveOasdiffBinary } from './oasdiff.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(packageRoot, '../..');
process.chdir(repositoryRoot);
const packageContractPath = 'packages/http-contract/openapi/codexia.openapi.yaml';
const candidatePath = path.join(packageRoot, 'openapi', 'codexia.openapi.yaml');
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'codexia-oasdiff-base-'));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repositoryRoot, encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  return result;
}

function git(args, options = {}) {
  return run('git', args, options);
}

try {
  const candidate = parse(readFileSync(candidatePath, 'utf8'));
  assertCandidateEpoch(candidate);
  const reference = selectBaseReference();
  const baseSha = resolveBaseCommit(reference, git);
  const baseFile = path.join(tempRoot, 'base.openapi.yaml');
  const baseText = readApprovedOpenapi(repositoryRoot, baseSha).toString('utf8');
  writeFileSync(baseFile, baseText);
  const base = parse(baseText);
  const epoch = assertComparisonEpoch({ baseSpec: base, candidateSpec: candidate });
  const epochAdvanced = epoch > base['x-codexia-api-epoch'];

  const binary = await resolveOasdiffBinary();
  const comparison = run(binary, [
    'breaking',
    baseFile,
    candidatePath,
    '--format',
    'json',
    '--flatten-allof',
    '--allow-external-refs=false',
    '--fail-on',
    'ERR',
  ]);
  process.stdout.write(comparison.stdout ?? '');
  process.stderr.write(comparison.stderr ?? '');
  const errors = assertBreakingComparison({ stdout: comparison.stdout ?? '', status: comparison.status, epochAdvanced });
  console.log(
    epochAdvanced
      ? `API epoch advanced ${base['x-codexia-api-epoch']} -> ${epoch}; oasdiff reported ${errors.length} incompatible change(s) against ${baseSha}.`
      : `oasdiff found no breaking changes at API epoch ${epoch}, comparing approved ${packageContractPath} from ${baseSha}.`,
  );
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
