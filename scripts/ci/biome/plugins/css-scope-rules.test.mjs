import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const biome = process.env.BIOME_BIN ?? 'biome';
const available = spawnSync(biome, ['--version'], { encoding: 'utf8' }).status === 0;
const pluginDir = path.dirname(fileURLToPath(import.meta.url));

function lint(source, plugin) {
  const dir = mkdtempSync(path.join(tmpdir(), 'biome-css-scope-rules-'));
  const pluginPath = path.join(pluginDir, plugin);
  writeFileSync(
    path.join(dir, 'biome.json'),
    JSON.stringify({ linter: { enabled: true, rules: { preset: 'none' } }, plugins: [pluginPath] }),
  );
  const file = path.join(dir, 'sample.css.ts');
  writeFileSync(file, source);
  return spawnSync(biome, ['lint', '--config-path', dir, '--colors=off', file], { encoding: 'utf8' });
}

test('important is allowed only within @media print or reduced-motion rules', { skip: !available }, () => {
  const allowed = lint(
    `
style({ '@media': { print: { display: 'block !important' } } });
style({ '@media': { '(max-width: 40rem)': { display: 'grid' }, print: { display: 'block !important' } } });
style({ '@media': { '(prefers-reduced-motion: reduce)': { transition: 'none !important' }, '(max-width: 40rem)': { display: 'grid' } } });
`,
    'no-important-outside-media.grit',
  );
  assert.equal(allowed.status, 0, `${allowed.stdout}${allowed.stderr}`);

  const forbidden = lint(
    `
style({ print: { color: 'red !important' } });
style({ '(prefers-reduced-motion: reduce)': { transition: 'none !important' } });
style({ '@media': { screen: { color: 'red !important' } } });
style({ '@media': { print: { display: 'none' }, screen: { color: 'red !important' } } });
style({ '@media': { '(prefers-reduced-motion: reduce)': { transition: 'none' }, screen: { color: 'red !important' } } });
const css = \`color: red !important\`;
`,
    'no-important-outside-media.grit',
  );
  assert.notEqual(forbidden.status, 0, 'Biome must exit nonzero for !important outside a permitted media scope');
  assert.equal((`${forbidden.stdout}${forbidden.stderr}`.match(/plugin ━/gu) ?? []).length, 6);
});

test('namespace globalStyle calls are reported while local styles pass', { skip: !available }, () => {
  const allowed = lint(
    `
import * as css from '@vanilla-extract/css';
css.style({ color: 'inherit' });
`,
    'no-global-style-in-components.grit',
  );
  assert.equal(allowed.status, 0, `${allowed.stdout}${allowed.stderr}`);

  const forbidden = lint(
    `
import * as css from '@vanilla-extract/css';
css.globalStyle('body', { color: 'red' });
`,
    'no-global-style-in-components.grit',
  );
  assert.notEqual(forbidden.status, 0, 'Biome must exit nonzero for namespace globalStyle calls');
  assert.match(`${forbidden.stdout}${forbidden.stderr}`, /globalStyle is reserved/iu);

  const aliased = lint(
    `import { style, globalStyle as global, createVar } from '@vanilla-extract/css';\nglobal('body', { color: 'red' });`,
    'no-global-style-in-components.grit',
  );
  assert.notEqual(aliased.status, 0, 'Biome must reject an aliased globalStyle import');
  assert.match(`${aliased.stdout}${aliased.stderr}`, /globalStyle is reserved/iu);

  const direct = lint(
    `import { globalStyle } from '@vanilla-extract/css';\nglobalStyle('body', { color: 'red' });`,
    'no-global-style-in-components.grit',
  );
  assert.notEqual(direct.status, 0, 'Biome must reject a direct globalStyle call');
  assert.match(`${direct.stdout}${direct.stderr}`, /globalStyle is reserved/iu);
});
