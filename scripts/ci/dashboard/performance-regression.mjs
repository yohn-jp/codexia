// Advisory historical contrast: public Actions metadata cannot prove equal task plans.
// Do not use this diagnosis to block a PR, skip verification or authorize a release.
const stamp = value => {
  const n = Date.parse(value ?? '');
  return Number.isFinite(n) ? n : null;
};
const measured = n => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null);

function completedVerify(pr) {
  if (!pr?.complete || pr.sampleTruncated || !Array.isArray(pr.runs)) return null;
  const run = pr.runs.find(item => item.id === pr.verifyId);
  if (
    !run ||
    run.status !== 'completed' ||
    run.conclusion !== 'success' ||
    run.attempt !== 1 ||
    !run.chain?.verified ||
    measured(run.timing?.certificationSeconds) === null
  )
    return null;
  return run;
}

function fingerprint(run) {
  if (!Array.isArray(run.jobs) || !run.jobs.length) return null;
  const selected = run.jobs.filter(job => job.conclusion !== 'skipped');
  if (!selected.length || selected.some(job => !Array.isArray(job.runnerLabels) || job.runnerLabels.length === 0)) return null;
  return selected
    .map(job => {
      const cache = (job.steps ?? [])
        .map(step => step.name)
        .filter(name => /^(?:Dependency cache hit|SwiftPM compilation cache hit)=(?:true|false)$/u.test(name))
        .sort()
        .join(',');
      return [job.name, [...job.runnerLabels].sort().join(','), cache].join('|');
    })
    .sort()
    .join('\n');
}

export function compareObservedPerformance(selected, history, { minimum = 3 } = {}) {
  if (!Array.isArray(history) || !Number.isSafeInteger(minimum) || minimum < 3) throw new Error('Invalid comparison parameters');
  const unavailable = (status, detail, candidateCount = 0) => ({
    status,
    detail,
    candidateCount,
    benchmarkSeconds: null,
    selectedSeconds: null,
    changePercent: null,
    strictlyComparable: false,
  });
  const target = completedVerify(selected);
  const signature = target && fingerprint(target);
  const when = target && stamp(target.createdAt);
  if (!signature || when === null)
    return unavailable('NOT_COMPARABLE', 'Requires a successful first-attempt Verify, complete job and runner-label inventory');
  const peers = history
    .filter(pr => !(pr.number === selected.number && pr.sha === selected.sha))
    .map(pr => completedVerify(pr))
    .filter(run => run && stamp(run.createdAt) !== null && stamp(run.createdAt) < when && fingerprint(run) === signature)
    .sort((a, b) => stamp(b.createdAt) - stamp(a.createdAt))
    .slice(0, 12);
  if (peers.length < minimum)
    return unavailable(
      'INSUFFICIENT_HISTORY',
      'Fewer than three earlier successful runs share the observed job set, runner labels and reported cache states',
      peers.length,
    );
  const sorted = peers.map(run => run.timing.certificationSeconds).sort((a, b) => a - b);
  const median = sorted[Math.floor((sorted.length - 1) / 2)];
  const current = target.timing.certificationSeconds;
  const delta = current - median;
  return {
    status: delta >= 30 && current >= median * 1.25 ? 'SLOWDOWN_CANDIDATE' : 'NO_STRONG_SLOWDOWN',
    candidateCount: peers.length,
    benchmarkSeconds: median,
    selectedSeconds: current,
    changePercent: median > 0 ? Math.round((delta / median) * 1000) / 10 : null,
    strictlyComparable: false,
    detail:
      'Observed candidate cohort only. Matching job/runner/cache labels do not prove equal task inputs, toolchain, source, image or hosted VM load. Never a causal regression or CI gate.',
  };
}
