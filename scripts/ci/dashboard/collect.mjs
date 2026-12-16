#!/usr/bin/env node
// Bundle the static dashboard. Its browser client reads public Actions data directly.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILES, VERIFICATION_GROUPS } from '../impact/contract.mjs';
import { VERIFY_WORKFLOW_FILES, validateVerifyGraph } from './analysis.mjs';

export { collectInventoryPage, collectRevision, identity, selectRuns } from './collection.mjs';

const SOURCE = fileURLToPath(new URL('./site/', import.meta.url));

const { parse } = createRequire(new URL('../evidence/package.json', import.meta.url))('yaml');

function parseWorkflowGraph(source) {
  const jobs = parse(source)?.jobs;
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) throw new Error('Unrecognized Verify dependency graph');
  return Object.entries(jobs).map(([id, job]) => ({
    id,
    uses: job?.uses,
    template: job?.name,
    needs: typeof job?.needs === 'string' ? [job.needs] : (job?.needs ?? []),
  }));
}

export function projectVerifyGraph(verifySource, profileSource, modelSource) {
  return projectGraph(parseWorkflowGraph(verifySource), profileSource, modelSource);
}

function projectGraph(graph, profileSource, modelSource) {
  if (profileSource !== undefined) {
    const nested = parseWorkflowGraph(profileSource);
    const build = nested.find(job => job.id === 'build');
    const browser = nested.find(job => job.id === 'browser');
    if (!build?.template || !browser?.template || !browser.needs.includes('build')) {
      throw new Error('Unrecognized Verify profile dependency graph');
    }
    const callers = PROFILES.map(profile => ({
      id: `profile_${profile}`,
      template: `profile-${profile}`,
    }));
    if (callers.some(caller => !graph.some(job => job.id === caller.id && job.template === caller.template))) {
      throw new Error('Verify profile callers are unavailable');
    }
    for (const caller of callers) {
      const profile = caller.id.slice('profile_'.length);
      const callerNeeds = graph.find(job => job.id === caller.id).needs;
      const nestedName = value => value.replace(/\$\{\{\s*inputs\.profile\s*\}\}/gu, profile);
      const prefix = `profile-${profile} / `;
      graph.push({ id: `${caller.id}_build`, family: caller.id, template: prefix + nestedName(build.template), needs: [...callerNeeds] });
      graph.push({
        id: `${caller.id}_browser`,
        family: caller.id,
        template: prefix + nestedName(browser.template),
        needs: [`${caller.id}_build`],
      });
      graph.push({ id: `${caller.id}_legacy_build`, family: caller.id, template: `build-${profile}`, needs: ['plan'] });
      for (const group of Object.keys(VERIFICATION_GROUPS).filter(name => name.startsWith(`browser-${profile}-`))) {
        graph.push({ id: `${caller.id}_legacy_${group}`, family: caller.id, template: group, needs: ['plan'] });
      }
    }
    for (let index = graph.length - 1; index >= 0; index--) {
      if (callers.some(caller => graph[index].id === caller.id)) graph.splice(index, 1);
    }
  }
  const model = graph.find(job => job.id === 'full_model_oci');
  if (model?.uses) {
    const [child, ...others] = parseWorkflowGraph(modelSource);
    if (model.uses !== './.github/workflows/full-model-oci-acceptance.yml' || !child?.template || others.length || child.needs.length) {
      throw new Error('Unrecognized Full-model OCI dependency graph');
    }
    model.template += ` / ${child.template}`;
  }
  return validateVerifyGraph(graph.map(({ uses, ...job }) => job));
}

export async function readVerifyGraph(readWorkflow) {
  const [verify, ...reusable] = VERIFY_WORKFLOW_FILES;
  const graph = parseWorkflowGraph(await readWorkflow(verify));
  for (const [id, file] of [
    ['profile_core', reusable[0]],
    ['profile_full', reusable[0]],
    ['full_model_oci', reusable[1]],
  ]) {
    const caller = graph.find(job => job.id === id && job.uses);
    if (caller && caller.uses !== `./.github/workflows/${file}`) throw new Error('Unexpected reusable workflow source');
  }
  const [profile, model] = await Promise.all(
    reusable.map(file => (graph.some(job => job.uses === `./.github/workflows/${file}`) ? readWorkflow(file) : undefined)),
  );
  return projectGraph(graph, profile, model);
}

async function main() {
  const directory = process.argv[2];
  if (!directory || process.argv.length > 4 || (process.argv[3] && process.argv[3] !== '--preview')) {
    throw new Error('Usage: collect.mjs AUDIT_SITE [--preview]');
  }
  const git = { cwd: fileURLToPath(new URL('../../../', import.meta.url)), encoding: 'utf8' };
  const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], git).trim();
  const workflowPaths = VERIFY_WORKFLOW_FILES.map(file => `${sourceSha}:.github/workflows/${file}`);
  const graph = await readVerifyGraph(file => execFileSync('git', ['show', `${sourceSha}:.github/workflows/${file}`], git));
  const blobs = execFileSync('git', ['rev-parse', ...workflowPaths], git)
    .trim()
    .split('\n');
  const workflowBlobs = Object.fromEntries(VERIFY_WORKFLOW_FILES.map((file, index) => [file, blobs[index]]));
  const root = resolve(directory);
  const dest = join(root, 'ci');
  await mkdir(dest, { recursive: true });
  await cp(SOURCE, dest, { recursive: true });
  const dashboardModules = join(dest, 'dashboard');
  await mkdir(dashboardModules, { recursive: true });
  await cp(fileURLToPath(new URL('./collection.mjs', import.meta.url)), join(dashboardModules, 'collection.mjs'));
  await writeFile(join(dest, 'workflow-graph.json'), `${JSON.stringify({ sourceSha, workflowBlobs, jobs: graph })}\n`);
  await cp(fileURLToPath(new URL('./analysis.mjs', import.meta.url)), join(dashboardModules, 'analysis.mjs'));
  await cp(fileURLToPath(new URL('./pr-cost.mjs', import.meta.url)), join(dashboardModules, 'pr-cost.mjs'));
  await cp(fileURLToPath(new URL('./performance-regression.mjs', import.meta.url)), join(dashboardModules, 'performance-regression.mjs'));
  await cp(fileURLToPath(new URL('./diagnostics.mjs', import.meta.url)), join(dashboardModules, 'diagnostics.mjs'));
  await cp(fileURLToPath(new URL('./timing.mjs', import.meta.url)), join(dashboardModules, 'timing.mjs'));
  const impact = join(dest, 'impact');
  await mkdir(impact, { recursive: true });
  await cp(fileURLToPath(new URL('../impact/contract.mjs', import.meta.url)), join(impact, 'contract.mjs'));
  const evidence = join(dest, 'evidence');
  await mkdir(evidence, { recursive: true });
  await cp(fileURLToPath(new URL('../evidence/job-name.mjs', import.meta.url)), join(evidence, 'job-name.mjs'));
  console.log('CI dashboard assets bundled; the browser reads public Actions metadata on demand.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
