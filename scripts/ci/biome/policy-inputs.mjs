import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// The Biome configuration owns the source inventory. Positive patterns are
// conservative candidates; Biome itself resolves exclusions at execution.
/** @type {string[] | undefined} */
let biomeCandidateGlobs;
/** @param {string} file */
export const matchesBiomeSource = file => {
  biomeCandidateGlobs ??= /** @type {string[]} */ (
    JSON.parse(readFileSync(new URL('../../../biome.json', import.meta.url), 'utf8')).files.includes
  ).filter(pattern => !pattern.startsWith('!'));
  return biomeCandidateGlobs.some(pattern => path.matchesGlob(file, pattern));
};

/** @param {string} file */
export function isBiomePolicyInput(file) {
  if (file.endsWith('/.gitignore')) {
    // A nested ignore only affects its subtree. Read the exact checked-out tree
    // instead of maintaining a second inventory of source directories.
    try {
      const tracked = execFileSync('git', ['--literal-pathspecs', 'ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', path.dirname(file)], {
        cwd: new URL('../../../', import.meta.url),
        encoding: 'utf8',
      });
      return tracked.split('\0').filter(Boolean).some(matchesBiomeSource);
    } catch {
      return true; // Without an inventory, retain the verification obligation.
    }
  }
  return file === '.gitignore' || /(?:^|\/)biome\.jsonc?$/u.test(file) || file.startsWith('scripts/ci/biome/');
}
