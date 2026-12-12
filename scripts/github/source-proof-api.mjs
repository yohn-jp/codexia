import { createGitHubOctokit } from './octokit.mjs';
import { paginateActionsInventory } from './paginate-actions.mjs';

// One read-only repository provenance API for frontend and OCI consumers.
// Only exact known endpoints are exposed; never accept arbitrary URLs.
export function createSourceProofApi(context, token, fetchImpl) {
  const { owner, repo } = context;
  const octokit = createGitHubOctokit({ ...context, token, fetchImpl });
  const request = async endpoint => {
    const commit = /^commits\/([a-f0-9]{40})$/u.exec(endpoint);
    const run = /^actions\/runs\/([1-9]\d*)$/u.exec(endpoint);
    const artifact = /^actions\/artifacts\/([1-9]\d*)$/u.exec(endpoint);
    const workflow = /^actions\/workflows\/(verify\.yml|frontend-release\.yml)$/u.exec(endpoint);
    if (commit) return (await octokit.rest.repos.getCommit({ owner, repo, ref: commit[1] })).data;
    if (run) return (await octokit.rest.actions.getWorkflowRun({ owner, repo, run_id: Number(run[1]) })).data;
    if (artifact) return (await octokit.rest.actions.getArtifact({ owner, repo, artifact_id: Number(artifact[1]) })).data;
    if (workflow) return (await octokit.rest.actions.getWorkflow({ owner, repo, workflow_id: workflow[1] })).data;
    throw new Error('Unapproved source proof endpoint');
  };
  request.paginate = (endpoint, parameters = {}, key) => {
    const workflowRuns = /^actions\/workflows\/(verify\.yml|frontend-release\.yml|[1-9]\d*)\/runs$/u.exec(endpoint);
    const jobs = /^actions\/runs\/([1-9]\d*)\/jobs$/u.exec(endpoint);
    const artifacts = /^actions\/runs\/([1-9]\d*)\/artifacts$/u.exec(endpoint);
    const attemptJobs = /^actions\/runs\/([1-9]\d*)\/attempts\/([1-9]\d*)\/jobs$/u.exec(endpoint);
    if (workflowRuns) return paginateActionsInventory(octokit, octokit.rest.actions.listWorkflowRuns,
      { owner, repo, workflow_id: workflowRuns[1], ...parameters }, key);
    if (jobs) return paginateActionsInventory(octokit, octokit.rest.actions.listJobsForWorkflowRun,
      { owner, repo, run_id: Number(jobs[1]), ...parameters }, key);
    if (artifacts) return paginateActionsInventory(octokit, octokit.rest.actions.listWorkflowRunArtifacts,
      { owner, repo, run_id: Number(artifacts[1]), ...parameters }, key);
    if (attemptJobs) return paginateActionsInventory(octokit, octokit.rest.actions.listJobsForWorkflowRunAttempt,
      { owner, repo, run_id: Number(attemptJobs[1]), attempt_number: Number(attemptJobs[2]), ...parameters }, key);
    throw new Error('Unapproved source proof pagination endpoint');
  };
  return request;
}

