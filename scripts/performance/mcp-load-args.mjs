import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

export function parseMcpLoadArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      revisions: { type: 'string', default: '10000' },
      concurrency: { type: 'string', default: '0,1,4,8,16,32' },
      trials: { type: 'string', default: '3' },
      saves: { type: 'string', default: '20' },
      cycles: { type: 'string', default: '3' },
      'save-interval-ms': { type: 'string', default: '200' },
    },
  });
  if (positionals.length !== 2)
    throw new Error(
      'Usage: mcp-load.mjs <dataset> <output-dir> [--revisions N] [--concurrency 0,1,4] [--trials N] [--saves N] [--cycles N] [--save-interval-ms N]',
    );
  const count = (name, value, minimum) => {
    const number = Number(value);
    if (!Number.isInteger(number) || number < minimum) throw new Error(`--${name} must be an integer of at least ${minimum}`);
    return number;
  };
  return {
    dataset: positionals[0],
    output: resolve(positionals[1]),
    revisions: count('revisions', values.revisions, 0),
    concurrency: values.concurrency.split(',').map(value => count('concurrency', value, 0)),
    trials: count('trials', values.trials, 1),
    saves: count('saves', values.saves, 1),
    cycles: count('cycles', values.cycles, 1),
    saveIntervalMs: count('save-interval-ms', values['save-interval-ms'], 0),
  };
}

/** Latency percentiles cover successful attempts only; failures are counted beside them, never averaged in. */
export function summarizeAttempts(attempts, distribution) {
  const groups = new Map();
  for (const attempt of attempts) {
    const key = JSON.stringify([attempt.concurrency, attempt.operation, attempt.phase]);
    groups.set(key, [...(groups.get(key) ?? []), attempt]);
  }
  return [...groups].map(([key, rows]) => {
    const [concurrency, operation, phase] = JSON.parse(key);
    const failed = rows.filter(row => row.error !== undefined);
    const errors = {};
    for (const row of failed) errors[row.error] = (errors[row.error] ?? 0) + 1;
    return {
      concurrency,
      operation,
      phase,
      attempts: rows.length,
      failures: failed.length,
      failureRate: failed.length / rows.length,
      errors,
      ms: distribution(rows.filter(row => row.error === undefined).map(row => row.ms)),
    };
  });
}
