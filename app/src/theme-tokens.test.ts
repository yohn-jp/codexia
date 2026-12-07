import assert from 'node:assert/strict';
import test from 'node:test';
import { themeTokens } from './theme-tokens';

// Adopted accents are a product contract (app/DESIGN.md, docs/design/VISUAL-SYSTEM.sdoc); the type only fixes key shape, not values.
test('the accepted theme accents remain mapped to their semantic tokens', () => {
  assert.equal(themeTokens.light.accent, '#70452f');
  assert.equal(themeTokens.dark.accent, '#7daf9f');
  assert.equal(themeTokens.paper.accent, '#3d3429');
});
