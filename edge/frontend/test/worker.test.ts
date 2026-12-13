import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
test('the static shell CSP forbids inline scripts', () => {
  const policies = [...read('../static/_headers').matchAll(/^\s*Content-Security-Policy:\s*([^\n]+)/gimu)];
  assert.ok(policies.length > 0, 'the shell must declare a Content-Security-Policy');
  const scriptDirectives = new Set(['script-src', 'script-src-elem', 'script-src-attr']);
  for (const [, policy] of policies) {
    const directives = policy.split(';').map(directive => directive.trim().split(/\s+/u));
    assert.ok(
      directives.some(([name]) => name.toLowerCase() === 'script-src'),
      'the shell CSP must restrict script sources',
    );
    for (const [name, ...sources] of directives) {
      if (scriptDirectives.has(name.toLowerCase()))
        assert.ok(!sources.some(source => source.toLowerCase() === "'unsafe-inline'"), `${name} must forbid inline scripts`);
    }
  }
});
