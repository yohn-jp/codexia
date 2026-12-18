import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILES } from './contract.mjs';
import { readDependencyImpact } from './dependency-impact.mjs';
import { profileWorkspaces, readVerificationFiles } from './plan.mjs';

/** GitHub `paths` semantics: the last matching include/exclude expression decides. */
export function matchesPathFilter(patterns, file) {
  let included = false;
  for (const expression of patterns) {
    const exclude = expression.startsWith('!');
    if (path.matchesGlob(file, exclude ? expression.slice(1) : expression)) included = !exclude;
  }
  return included;
}

/**
 * Whether the disposable host lifecycle must run for a pull request that the workflow's native path filter admitted.
 * Dependency inputs proven by the exact lockfile comparison select it only through the packaged backend closure
 * (both build profiles) or the generated HTTP contract; every other changed path keeps the workflow's own filter.
 * @param {{ files: string[] | null, dependencyImpact: { explained: string[], workspaces: Record<string, string> } | null, paths: string[], packaged: Set<string> }} input
 */
export function lifecycleRequired({ files, dependencyImpact, paths, packaged }) {
  if (!Array.isArray(files) || !dependencyImpact) return true;
  const explained = new Set(dependencyImpact.explained);
  if (files.some(file => !explained.has(file) && matchesPathFilter(paths, file))) return true;
  return Object.entries(dependencyImpact.workspaces).some(
    ([id, kind]) => id === 'http-contract' || (kind === 'runtime' && packaged.has(id)),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const event = process.env.GITHUB_EVENT_NAME;
  let run = true;
  if (event === 'pull_request') {
    const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const base = payload.pull_request.base.sha;
    const files = readVerificationFiles({ event, base, sha });
    const { parse } = createRequire(new URL('../evidence/package.json', import.meta.url))('yaml');
    const workflow = parse(readFileSync(new URL('../../../.github/workflows/push-app-lifecycle.yml', import.meta.url), 'utf8'));
    run = lifecycleRequired({
      files,
      dependencyImpact: readDependencyImpact({ files, event, base, sha }),
      paths: workflow.on.pull_request.paths,
      packaged: new Set(PROFILES.flatMap(profile => [...profileWorkspaces(profile)])),
    });
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\n`);
  console.log(`Disposable app lifecycle: ${run ? 'SELECTED' : 'NOT_SELECTED'}`);
}
