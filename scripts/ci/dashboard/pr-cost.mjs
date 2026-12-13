// Read-only PR-wide CI accounting: unknown job inventories are never zero-cost.
import { identity } from './collection.mjs';

const measured = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

export function summarizePrCost(number, inventory, revisions) {
  if (!Number.isSafeInteger(number) || number < 1 || !Array.isArray(inventory) || !Array.isArray(revisions))
    throw new Error('Invalid PR cost inputs');
  const runs = new Map();
  for (const run of inventory) {
    if (identity(run)?.number === number && Number.isSafeInteger(run.id) && run.id > 0) {
      runs.set(run.id, run);
    }
  }
  const observed = new Map();
  for (const revision of revisions) {
    if (revision?.number !== number || !Array.isArray(revision.runs)) continue;
    for (const run of revision.runs) if (runs.has(run.id)) observed.set(run.id, run);
  }
  const results = { success: 0, failure: 0, cancelled: 0, inProgress: 0, other: 0 };
  const heads = new Set();
  let measuredRuns = 0,
    measuredRunnerSeconds = 0,
    cancelledRunnerSeconds = 0;
  for (const run of runs.values()) {
    const sha = identity(run)?.sha;
    if (sha) heads.add(sha);
    if (run.conclusion === 'success') results.success++;
    else if (run.conclusion === 'failure') results.failure++;
    else if (run.conclusion === 'cancelled') results.cancelled++;
    else if (run.status === 'in_progress' || run.status === 'queued') results.inProgress++;
    else results.other++;
    const duration = measured(observed.get(run.id)?.timing?.observedRunnerSeconds);
    if (duration === null) continue;
    measuredRuns++;
    measuredRunnerSeconds += duration;
    if (run.conclusion === 'cancelled') cancelledRunnerSeconds += duration;
  }
  return {
    pr: number,
    headCount: heads.size,
    workflowCount: runs.size,
    results,
    observedWorkflowCount: measuredRuns,
    unobservedWorkflowCount: runs.size - measuredRuns,
    runnerSecondsObservedLowerBound: measuredRuns ? measuredRunnerSeconds : null,
    cancelledRunnerSecondsObservedLowerBound: measuredRuns ? cancelledRunnerSeconds : null,
    completeRunnerAccounting: measuredRuns === runs.size && runs.size > 0,
    note: 'Only observed job inventories contribute runner seconds. Missing and cancelled runs are not assumed to have zero cost; this is not billing or full merge-gate evidence.',
  };
}
