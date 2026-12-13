#!/usr/bin/env node
// Bundle the static dashboard. Its browser client reads public Actions data directly.
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILES, VERIFICATION_GROUPS } from '../impact/contract.mjs';
import { validateVerifyGraph } from './analysis.mjs';

export { collectInventoryPage, collectRevision, identity, selectRuns } from './collection.mjs';

const SOURCE = fileURLToPath(new URL('./site/', import.meta.url));

const { parse } = createRequire(new URL('../evidence/package.json', import.meta.url))('yaml');

function parseWorkflowGraph(source) {
  const jobs = parse(source)?.jobs;
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) throw new Error('Unrecognized Verify dependency graph');
  return Object.entries(jobs).map(([id, job]) => ({
    id,
    template: job?.name,
    needs: typeof job?.needs === 'string' ? [job.needs] : (job?.needs ?? []),
  }));
}

export function projectVerifyGraph(verifySource, profileSource) {
  const graph = parseWorkflowGraph(verifySource);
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
  return validateVerifyGraph(graph);
}

async function main() {
  const directory = process.argv[2];
  if (!directory || process.argv.length > 4 || (process.argv[3] && process.argv[3] !== '--preview')) {
    throw new Error('Usage: collect.mjs AUDIT_SITE [--preview]');
  }
  const [verify, profile] = await Promise.all(
    ['verify.yml', 'verify-profile.yml'].map(file => readFile(new URL('../../../.github/workflows/' + file, import.meta.url), 'utf8')),
  );
  const graph = projectVerifyGraph(verify, profile);
  const root = resolve(directory);
  const dest = join(root, 'ci');
  await mkdir(dest, { recursive: true });
  await cp(SOURCE, dest, { recursive: true });
  const dashboardModules = join(dest, 'dashboard');
  await mkdir(dashboardModules, { recursive: true });
  await cp(fileURLToPath(new URL('./collection.mjs', import.meta.url)), join(dashboardModules, 'collection.mjs'));
  await writeFile(join(dest, 'workflow-graph.json'), JSON.stringify(graph) + '\n');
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
