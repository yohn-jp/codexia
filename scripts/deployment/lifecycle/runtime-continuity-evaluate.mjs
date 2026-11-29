import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const policyFile = fileURLToPath(new URL('./runtime-continuity.rego', import.meta.url));
export const policySha256 = createHash('sha256').update(readFileSync(policyFile)).digest('hex');

// The Go-based OPA binary is the only policy evaluator. Node handles JSON I/O,
// exact-run evidence and reporting, without reimplementing any Rego decision.
export function evaluateRuntimeContinuity(input) {
  const started = performance.now();
  const result = spawnSync(process.env.OPA_BIN || 'opa', [
    'eval', '--strict-builtin-errors', '--format=json',
    '--data', policyFile, '--stdin-input',
    'data.codexia.deployment.continuity.decision',
  ], {
    input: JSON.stringify(input), encoding: 'utf8',
    timeout: 15000, maxBuffer: 1024 * 1024,
  });
  // Do not include raw stdout/stderr (host evidence may contain sensitive data).
  assert.equal(result.status, 0, 'Pinned OPA CLI evaluation failed or is unavailable');
  let value;
  try {
    const parsed = JSON.parse(result.stdout);
    value = parsed.result?.[0]?.expressions?.[0]?.value;
  } catch {
    throw new Error('OPA returned an invalid JSON decision');
  }
  assert.equal(typeof value?.allow, 'boolean', 'OPA decision is undefined or malformed');
  assert.equal(value.allow, true, 'OPA rejected the runtime continuity checkpoint');
  assert.ok(Array.isArray(value.dlvIds) && value.dlvIds.length > 0,
    'OPA accepted an undeclared or untraceable checkpoint');
  return {
    checkpoint: input.checkpoint,
    dlvIds: value.dlvIds,
    policySha256,
    evaluationMs: Number((performance.now() - started).toFixed(3)),
  };
}
