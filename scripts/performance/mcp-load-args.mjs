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

/**
 * What else was running when a save started. `alone` has no MCP client at all; `after` is a save of a mixed trial
 * that started once every client had finished, so it never counts as measured under load.
 */
export function saveLoad(concurrency, activeWorkers) {
  if (concurrency === 0) return 'alone';
  return activeWorkers > 0 ? 'mixed' : 'after';
}

/** `first` is decided by the requests actually sent, so a skipped request never turns the later one into `reuse`. */
export function phaseRecorder() {
  const sent = new Set();
  return operation => {
    const phase = sent.has(operation) ? 'reuse' : 'first';
    sent.add(operation);
    return phase;
  };
}

/** Latency percentiles cover successful attempts only; each failure code keeps its own count and elapsed times. */
export function summarizeAttempts(attempts, distribution) {
  const groups = new Map();
  for (const attempt of attempts) {
    const key = JSON.stringify([attempt.concurrency, attempt.operation, attempt.load, attempt.phase]);
    groups.set(key, [...(groups.get(key) ?? []), attempt]);
  }
  const summary = [...groups].map(([key, rows]) => {
    const [concurrency, operation, load, phase] = JSON.parse(key);
    const failed = rows.filter(row => row.error !== undefined);
    const errors = {};
    for (const code of new Set(failed.map(row => row.error))) {
      const times = failed.filter(row => row.error === code).map(row => row.ms);
      errors[code] = { count: times.length, ms: distribution(times) };
    }
    return {
      concurrency,
      operation,
      load,
      phase,
      attempts: rows.length,
      failures: failed.length,
      failureRate: failed.length / rows.length,
      errors,
      ms: distribution(rows.filter(row => row.error === undefined).map(row => row.ms)),
    };
  });
  // A mixed condition whose saves all missed the load says so with an empty row instead of omitting it.
  const measured = new Set(summary.map(row => JSON.stringify([row.concurrency, row.operation, row.load, row.phase])));
  for (const concurrency of new Set(attempts.map(attempt => attempt.concurrency))) {
    if (concurrency === 0 || measured.has(JSON.stringify([concurrency, 'save', 'mixed', 'reuse']))) continue;
    summary.push({
      concurrency,
      operation: 'save',
      load: 'mixed',
      phase: 'reuse',
      attempts: 0,
      failures: 0,
      failureRate: null,
      errors: {},
      ms: distribution([]),
    });
  }
  return summary;
}
