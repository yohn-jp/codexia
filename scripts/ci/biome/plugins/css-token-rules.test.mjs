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
const plugins = [
  path.join(pluginDir, 'no-raw-color-values.grit'),
  path.join(pluginDir, 'no-raw-color-functions.grit'),
  path.join(pluginDir, 'no-raw-named-colors.grit'),
  path.join(pluginDir, 'no-raw-css-var-keys.grit'),
  path.join(pluginDir, 'no-untyped-theme-css-vars.grit'),
  path.join(pluginDir, 'no-untyped-theme-css-template-vars.grit'),
];

function lint(source) {
  const dir = mkdtempSync(path.join(tmpdir(), 'biome-css-token-rules-'));
  writeFileSync(path.join(dir, 'biome.json'), JSON.stringify({ linter: { enabled: true, rules: { preset: 'none' } }, plugins }));
  const file = path.join(dir, 'sample.css.ts');
  writeFileSync(file, source);
  return spawnSync(biome, ['lint', '--config-path', dir, '--colors=off', '--max-diagnostics=none', file], { encoding: 'utf8' });
}

test('typed semantic and runtime CSS variables are allowed', { skip: !available }, () => {
  const result = lint(`
import { themeVars } from './theme.css';
import { createVar, fallbackVar, style } from '@vanilla-extract/css';
const editorFontSize = createVar();
const readerMaxWidth = createVar();
const kciSpace = createVar();
const readingPageWidth = createVar();
const authoringControlHeight = createVar();
const runtimeSpacing = createVar();
export const example = style({
  color: themeVars.ink,
  background: themeVars.paper,
  boxShadow: themeVars.shadowFloat,
  fontSize: fallbackVar(editorFontSize, '16px'),
  maxInlineSize: fallbackVar(readerMaxWidth, '960px'),
  gap: fallbackVar(kciSpace, '0.55rem'),
  width: fallbackVar(readingPageWidth, '100%'),
  minBlockSize: fallbackVar(authoringControlHeight, '2.75rem'),
  background: \`color-mix(in srgb, \${themeVars.paper} 20%, transparent)\`,
  color: 'currentColor',
  backgroundColor: 'transparent',
  backgroundImage: 'url("/assets/red-paper.png")',
  borderColor: 'CanvasText',
  outlineColor: 'inherit',
  vars: { [runtimeSpacing]: '0.5rem' },
});
`);

  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /plugin|error/iu);
});

test('raw color literals and untyped semantic CSS vars fail lint', { skip: !available }, () => {
  const result = lint(`
import { style } from '@vanilla-extract/css';
export const example = style({
  color: '#fff',
  background: 'rgb(1 2 3 / 20%)',
  border: '1px solid #abc',
  boxShadow: '0 2px 4px hsl(20 30% 40%)',
  fill: 'oklch(60% 0.2 30)',
  outline: '1px solid color(display-p3 0.2 0.4 0.6)',
  color: 'rebeccapurple',
  backgroundColor: \`color-mix(in srgb, \${themeVars.ink} 50%, white)\`,
  outlineColor: 'var(--focus-ring)',
  textDecorationColor: 'var(--accent)',
  borderColor: 'calc(var(--reader-font-size) + var(--ink))',
  accentColor: 'var(--reader-custom-value)',
  caretColor: 'var( --ink)',
  textShadow: \`var(--ink)\`,
  vars: { '--accent': '#fff' },
});
`);

  assert.notEqual(result.status, 0, 'Biome must exit nonzero for forbidden CSS token use');
  const output = `${result.stdout}${result.stderr}`;
  assert.match(output, /raw hex values belong in the theme token definition/iu);
  assert.match(output, /raw color functions belong in the theme token definition/iu);
  assert.match(output, /CSS named color/iu);
  assert.match(output, /literal var\(--\.\.\.\) CSS references are not allowed/iu);
  assert.match(output, /Use a createVar value as a `vars` key/iu);
  assert.match(output, /sample\.css\.ts:\d+:\d+ plugin/gu);
});

test('logical color longhands reject raw tokens, including uppercase color functions', { skip: !available }, () => {
  const cases = [
    [`borderBlockColor: 'rgb(1 2 3)'`, /raw color functions belong in the theme token definition/iu],
    [`borderTopColor: 'RGB(1 2 3)'`, /raw color functions belong in the theme token definition/iu],
    [`borderInlineEndColor: '#abc'`, /raw hex values belong in the theme token definition/iu],
    [`borderRightColor: '#def'`, /raw hex values belong in the theme token definition/iu],
    [`borderBottomColor: 'purple'`, /CSS named color/iu],
    [`columnRuleColor: 'blue'`, /CSS named color/iu],
    [`background: 'url("/assets/paper.png"), RGB(1 2 3)'`, /raw color functions belong in the theme token definition/iu],
    [`backgroundImage: 'linear-gradient(red, var(--paper))'`, /CSS named color/iu],
    [`backgroundImage: 'linear-gradient(#abc, var(--paper))'`, /raw hex values belong in the theme token definition/iu],
    [`backgroundImage: 'linear-gradient(RGB(1 2 3), var(--paper))'`, /raw color functions belong in the theme token definition/iu],
  ];
  for (const [declaration, diagnostic] of cases) {
    const result = lint(`import { style } from '@vanilla-extract/css';\nstyle({ ${declaration} });\n`);
    const output = `${result.stdout}${result.stderr}`;
    assert.notEqual(result.status, 0, `${declaration} must fail lint`);
    assert.match(output, diagnostic, declaration);
    assert.match(output, /sample\.css\.ts:\d+:\d+ plugin/u, declaration);
  }
});
