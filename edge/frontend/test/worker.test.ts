import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
test('the static shell CSP forbids inline scripts', () => {
  const headers = read('../static/_headers');
  assert.doesNotMatch(headers, /script-src[^;]*unsafe-inline/u);
});
