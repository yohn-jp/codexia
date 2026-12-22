import assert from 'node:assert/strict';
import { componentReleaseAffected } from './impact.mjs';

// Pure source-history selection: no GitHub access. Only a net change to the same component supersedes a source.
export function selectReleaseSource(component, source, main, git, published) {
  assert.match(source, /^[a-f0-9]{40}$/u);
  assert.match(main, /^[a-f0-9]{40}$/u);
  const history = git('rev-list', '--first-parent', main).trim().split('\n');
  assert.ok(history.includes(source), 'Verified source is outside the first-parent history of main');
  const changed = (revision, base) => {
    const output =
      base === undefined
        ? git(
            'diff-tree',
            '--root',
            '--diff-merges=first-parent',
            '--no-commit-id',
            '--name-only',
            '--no-renames',
            '-r',
            '-z',
            revision,
            '--',
          )
        : git('diff', '--name-only', '--no-renames', '-z', base, revision, '--');
    const files = output.split('\0').filter(Boolean);
    return files.length > 0 && componentReleaseAffected(component, files);
  };
  // Compare with the last publication, not the previous push: a release that never ran or failed stays pending.
  // Without a publication nothing proves the component unaffected.
  if (published !== null && !changed(source, published)) return { affected: false };
  // A change and revert in a later push can leave both component trees equivalent.
  if (source !== main && changed(main, source)) return { affected: false, successor: main };
  return { affected: true };
}
