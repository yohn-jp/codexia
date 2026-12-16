// Read-only CI observability. Neither a verification gate nor release authority.

import { normalizeVerificationJobName } from '../evidence/job-name.mjs';
import { seconds, summarizeCiTiming } from './timing.mjs';

const stamp = input => {
  const n = Date.parse(input ?? '');
  return Number.isFinite(n) ? n : null;
};
const value = input => String(input ?? '').slice(0, 180);
const elapsed = (a, b) => seconds(a, b);
const currentAttempt = (run, job) =>
  (job.run_attempt === undefined || Number(job.run_attempt) === Number(run.run_attempt)) &&
  (Number(run.run_attempt) <= 1 || stamp(job.started_at) >= stamp(run.run_started_at));
const current = (run, job) => job.conclusion !== 'skipped' && currentAttempt(run, job);
const observedRunner = job =>
  !['queued', 'waiting', 'pending', 'requested'].includes(job.status) &&
  (!Object.hasOwn(job, 'runner_id') || (Number.isSafeInteger(job.runner_id) && job.runner_id > 0));

export const VERIFY_WORKFLOW_FILES = ['verify.yml', 'verify-profile.yml', 'full-model-oci-acceptance.yml'];

export function verifyWorkflowRevision(run) {
  if (typeof run.path !== 'string' || run.path.split('@')[0] !== '.github/workflows/verify.yml') return null;
  const local = VERIFY_WORKFLOW_FILES.slice(1).map(file => `yohn-jp/codexia/.github/workflows/${file}`);
  const refs = (Array.isArray(run.referenced_workflows) ? run.referenced_workflows : [])
    .filter(workflow => typeof workflow?.path === 'string' && local.includes(workflow.path.split('@')[0]))
    .map(workflow => workflow.sha);
  const valid = sha => typeof sha === 'string' && /^[a-f0-9]{40}$/u.test(sha);
  if (refs.length && (!refs.every(valid) || new Set(refs).size !== 1)) return null;
  if (run.event === 'pull_request') return refs[0] ?? null;
  if (!['push', 'merge_group', 'workflow_dispatch'].includes(run.event) || !valid(run.head_sha)) return null;
  return !refs.length || refs[0] === run.head_sha ? run.head_sha : null;
}

export function validateVerifyGraph(graph) {
  if (
    !Array.isArray(graph) ||
    graph.some(
      job => !job || typeof job.id !== 'string' || typeof job.template !== 'string' || !job.template || !Array.isArray(job.needs),
    ) ||
    !graph.some(job => job.id === 'plan') ||
    !graph.some(job => job.id === 'certification') ||
    graph.some(job => job.needs.some(id => typeof id !== 'string' || !graph.some(parent => parent.id === id || parent.family === id)))
  ) {
    throw new Error('Unrecognized Verify dependency graph');
  }
  return graph;
}

export function nameMatches(template, name) {
  const wrappedTemplate = /^profile-(?:core|full) \/ /u.test(template);
  const canonicalTemplate = normalizeVerificationJobName(template);
  const canonicalName = normalizeVerificationJobName(name);
  if (canonicalTemplate !== null && !template.includes('${{')) return name === template;
  if (/^profile-(?:core|full) \/ /u.test(name) && canonicalName === null) return false;
  if (/^profile-(?:core|full) \/ /u.test(name) && !wrappedTemplate) return false;
  const parts = template.split(/\$\{\{[^}]*\}\}/u);
  const quote = part => part.replace(/[|\\{}()[\]^$+*?.]/gu, '\\$&');
  return new RegExp(`^${parts.map(quote).join('.+')}$`, 'u').test(name);
}

export function blockingChain(run, jobs, workflowGraph, { includeStartedCertification = false } = {}) {
  try {
    const graph = validateVerifyGraph(workflowGraph);
    const nodes = jobs
      .filter(
        job =>
          current(run, job) &&
          observedRunner(job) &&
          (stamp(job.completed_at) !== null ||
            (includeStartedCertification &&
              job.name === 'certification' &&
              job.status === 'in_progress' &&
              stamp(job.started_at) !== null)),
      )
      .map(job => {
        const matched = graph.filter(spec => nameMatches(spec.template, job.name));
        return { job, spec: matched.length === 1 ? matched[0] : null };
      });
    const mapped = nodes.filter(node => node.spec);
    const finish = mapped.find(
      node =>
        node.spec.id === 'certification' &&
        (node.job.conclusion === 'success' || (includeStartedCertification && node.job.status === 'in_progress')) &&
        stamp(node.job.started_at) !== null,
    );

    if (!finish) {
      return { names: [], verified: false, reason: '認定結果または依存関係とジョブの対応を確認できません' };
    }
    const model = graph.find(spec => spec.id === 'full_model_oci' && spec.template.includes(' / '));
    if (model && finish.spec.needs.includes(model.id)) {
      const label = model.template.split(' / ')[0];
      const attempts = jobs.filter(job => job.name === model.template || job.name === label);
      const [outcome] = attempts;
      const skipped =
        outcome?.conclusion === 'skipped' &&
        Number(outcome.run_attempt ?? 1) === Number(run.run_attempt) &&
        (stamp(outcome.started_at) === null || currentAttempt(run, outcome));
      const completed =
        outcome?.name === model.template &&
        mapped.some(node => node.job === outcome && node.spec === model) &&
        outcome.conclusion === 'success' &&
        stamp(outcome.completed_at) <= stamp(finish.job.started_at);
      if (attempts.length !== 1 || (!skipped && !completed)) {
        return { names: [], verified: false, reason: 'Full-model OCI の実行結果を依存関係に照合できません' };
      }
    }
    const names = [],
      seen = new Set();
    let at = finish;
    while (at) {
      if (seen.has(at.job.id)) return { names: [], verified: false, reason: '依存関係が循環しています' };
      seen.add(at.job.id);
      names.unshift(at.job.name);
      if (!at.spec.needs.length) break;
      const parents = mapped.filter(
        p =>
          (at.spec.needs.includes(p.spec.id) || at.spec.needs.includes(p.spec.family)) &&
          stamp(at.job.started_at) !== null &&
          stamp(p.job.completed_at) <= stamp(at.job.started_at),
      );
      if (!parents.length) return { names: [], verified: false, reason: '前のジョブの終了時刻が不明です' };
      parents.sort((a, b) => stamp(b.job.completed_at) - stamp(a.job.completed_at));
      at = parents[0];
    }
    return {
      names,
      verified: true,
      ...(finish.job.status === 'in_progress' ? { provisional: true } : {}),
      reason: '終了が最も遅い前提ジョブを順にたどった結果です。短縮可能な時間は推定していません',
      certificationSeconds: elapsed(run.run_attempt > 1 ? run.run_started_at : run.created_at, finish.job.completed_at),
    };
  } catch (error) {
    return { names: [], verified: false, reason: error instanceof Error ? error.message : '依存関係を取得できません' };
  }
}

// Attribute the observed certification tail, not a counterfactual speedup.
export function diagnoseVerifyBottleneck(run, jobs, chain, workflowGraph) {
  const unavailable = reason => ({ available: false, reason });
  if (
    run.name !== 'Verify Codexia' ||
    run.status !== 'completed' ||
    run.conclusion !== 'success' ||
    Number(run.run_attempt) !== 1 ||
    !chain?.verified
  ) {
    return unavailable('初回のVerifyが成功し、依存関係を確認できた場合に表示します');
  }
  const certification = jobs.find(job => current(run, job) && job.name === 'certification' && job.conclusion === 'success');
  const leafName = chain.names.at(-2);
  const leaf = jobs.find(job => current(run, job) && job.name === leafName && job.conclusion === 'success');
  if (
    !certification ||
    !leaf ||
    stamp(certification.started_at) === null ||
    stamp(certification.completed_at) === null ||
    stamp(leaf.completed_at) === null ||
    stamp(leaf.started_at) === null
  )
    return unavailable('認定時刻または末端ジョブの時刻を確認できません');

  // Use the same projected DAG, including a selected Full-model OCI child.
  const needs = workflowGraph.find(job => job.id === 'certification').needs;
  const eligible = workflowGraph.filter(job => needs.includes(job.id) || needs.includes(job.family));
  const candidates = jobs
    .filter(
      job =>
        current(run, job) &&
        observedRunner(job) &&
        job.name !== 'certification' &&
        eligible.some(spec => nameMatches(spec.template, job.name)) &&
        job.conclusion === 'success' &&
        stamp(job.completed_at) !== null &&
        stamp(job.completed_at) <= stamp(certification.started_at),
    )
    .sort((a, b) => stamp(b.completed_at) - stamp(a.completed_at));
  if (!candidates.length || candidates[0].name !== leaf.name) {
    return unavailable('最後の必須ジョブと観測した依存関係が一致しません');
  }
  const runnerUp = candidates.find(job => job.id !== leaf.id);
  const validation = (leaf.steps ?? []).find(step => step.name === 'Run selected validations' && step.started_at && step.completed_at);
  const container = (leaf.steps ?? []).find(step => step.name === 'Initialize containers' && step.started_at && step.completed_at);
  return {
    available: true,
    leafName: leaf.name,
    leafSeconds: elapsed(leaf.started_at, leaf.completed_at),
    leafQueueSeconds: elapsed(leaf.created_at, leaf.started_at),
    beforeValidationSeconds: validation ? elapsed(leaf.started_at, validation.started_at) : null,
    validationSeconds: validation ? elapsed(validation.started_at, validation.completed_at) : null,
    afterValidationSeconds: validation ? elapsed(validation.completed_at, leaf.completed_at) : null,
    containerSeconds: container ? elapsed(container.started_at, container.completed_at) : null,
    certificationTailSeconds: elapsed(leaf.completed_at, certification.completed_at),
    runnerUpName: runnerUp?.name ?? null,
    runnerUpGapSeconds: runnerUp ? elapsed(runnerUp.completed_at, leaf.completed_at) : null,
    nearFinish: candidates
      .filter(job => elapsed(job.completed_at, leaf.completed_at) <= 15)
      .slice(0, 8)
      .map(job => ({
        name: job.name,
        behindSeconds: elapsed(job.completed_at, leaf.completed_at),
      })),
  };
}

function phase(name) {
  if (/Set up job|Initialize containers|checkout|setup-node/iu.test(name)) return 'Setup';
  if (/cache|pnpm|Install frozen|Install workspace|Prepare exact/iu.test(name)) return 'Dependencies';
  if (/upload-artifact|download-artifact|Restore exact/iu.test(name)) return 'Artifacts';
  if (/build|profile|pack|image/iu.test(name)) return 'Build';
  if (/test|validat|typecheck|lint|certif|Run selected/iu.test(name)) return 'Validation';
  return 'Other';
}

export function observeRun(run, jobs, workflowGraph) {
  const relevant = jobs.filter(job => current(run, job));
  const visibleJobs = jobs.filter(job => currentAttempt(run, job));
  const chain = run.name === 'Verify Codexia' ? blockingChain(run, jobs, workflowGraph) : null;
  const timing = summarizeCiTiming(run, jobs, chain);
  const path = new Set(chain?.names ?? []);
  const observedJobs = visibleJobs.map(job => ({
    id: job.id,
    name: value(job.name),
    status: job.status,
    conclusion: job.conclusion,
    createdAt: job.created_at ?? null,
    startedAt: job.started_at ?? null,
    completedAt: job.completed_at ?? null,
    queueSeconds: elapsed(job.created_at, job.started_at),
    durationSeconds: elapsed(job.started_at, job.completed_at),
    runner: value(job.runner_name || job.runner_group_name || 'Not reported'),
    runnerLabels: Array.isArray(job.labels)
      ? job.labels
          .filter(item => typeof item === 'string')
          .slice(0, 12)
          .map(value)
      : [],
    critical: path.has(job.name),
    url: job.html_url,
    steps: (job.steps ?? []).map(step => ({
      number: Number.isSafeInteger(step.number) ? step.number : null,
      name: value(step.name),
      phase: phase(step.name),
      startedAt: step.started_at ?? null,
      completedAt: step.completed_at ?? null,
      durationSeconds: elapsed(step.started_at, step.completed_at),
      conclusion: step.conclusion,
    })),
  }));
  return {
    id: run.id,
    workflowId: run.workflow_id ?? null,
    event: run.event ?? null,
    name: value(run.name),
    sha: run.head_sha,
    attempt: run.run_attempt,
    conclusion: run.conclusion,
    status: run.status,
    url: run.html_url,
    createdAt: run.created_at,
    startedAt: run.run_started_at,
    completedAt:
      run.status === 'completed'
        ? (relevant
            .map(job => job.completed_at)
            .filter(Boolean)
            .sort()
            .at(-1) ?? run.updated_at)
        : null,
    timing: {
      wallClockSeconds: timing.wallClockSeconds,
      runnerSeconds: timing.runnerSeconds,
      observedRunnerSeconds: timing.observedRunnerSeconds,
      executedJobCount: timing.executedJobCount,
      cancelledBeforeRunnerJobCount: timing.cancelledBeforeRunnerJobCount,
      cancelledAfterRunnerJobCount: timing.cancelledAfterRunnerJobCount,
      queueSeconds: timing.queueSeconds,
      certificationSeconds: timing.certificationElapsedSeconds,
      carriedJobCount: timing.carriedJobCount,
      skippedJobCount: timing.skippedJobCount,
      comparable: run.status === 'completed' && run.run_attempt === 1 && timing.carriedJobCount === 0,
    },
    chain,
    bottleneck: run.name === 'Verify Codexia' ? diagnoseVerifyBottleneck(run, jobs, chain, workflowGraph) : null,
    jobs: observedJobs,
  };
}

export function summarizePR(number, sha, runs, { sampleTruncated = false } = {}) {
  const ordered = [...runs].sort((a, b) => stamp(a.createdAt) - stamp(b.createdAt));
  const starts = ordered.map(r => stamp(r.createdAt)).filter(v => v !== null);
  const ends = ordered.map(r => stamp(r.completedAt)).filter(v => v !== null);
  const verify = ordered.find(r => r.name === 'Verify Codexia') ?? null;
  const complete = ordered.length > 0 && verify !== null && !sampleTruncated && ordered.every(r => r.status === 'completed');
  const elapsedSeconds =
    complete && starts.length === ordered.length && ends.length === ordered.length
      ? (Math.max(...ends) - Math.min(...starts)) / 1000
      : null;
  return {
    number,
    sha,
    createdAt: ordered.at(0)?.createdAt ?? null,
    complete,
    sampleTruncated,
    elapsedSeconds,
    runnerSeconds:
      complete && ordered.every(r => r.timing.runnerSeconds !== null) ? ordered.reduce((sum, r) => sum + r.timing.runnerSeconds, 0) : null,
    verifyId: verify?.id ?? null,
    runs: ordered,
  };
}

export function comparableHistory(items) {
  return items.filter(
    item =>
      item.complete === true &&
      item.sampleTruncated !== true &&
      item.verifyId !== null &&
      item.verifyId !== undefined &&
      item.elapsedSeconds !== null &&
      Array.isArray(item.runs) &&
      item.runs.length > 0 &&
      item.runs.every(run => run.timing.comparable),
  );
}
