import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Runs the real entrypoint against stub toolchains; no Swift compiler is needed.
function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'codexia ios-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content, mode = 0o600) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content, { mode });
  };
  for (const file of [
    'packages/http-contract/src/main.tsp',
    'packages/http-contract/scripts/generate-openapi.mjs',
    'packages/http-contract/package.json',
    'packages/http-contract/tspconfig.yaml',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'node_modules/.pnpm/lock.yaml',
    'ios/CodexiaTransport/Package.swift',
    'ios/CodexiaTransport/Package.resolved',
    'ios/CodexiaTransport/normalize-openapi.py',
    'ios/CodexiaTransport/check-operation-manifest.py',
    'ios/CodexiaTransport/openapi-generator-config.yaml',
    'ios/CodexiaAppCore/Sources/CodexiaAppCore/Scope.swift',
  ])
    write(file, '');
  write(
    'ios/CodexiaTransport/generate.sh',
    'echo generate >>trace; mkdir -p ios/CodexiaTransport/Sources/CodexiaAPI/Generated; echo api >ios/CodexiaTransport/Sources/CodexiaAPI/Generated/Client.swift\n',
  );
  const stub = (name, body) => write(`bin/${name}`, `#!/bin/bash\n${body}\n`, 0o700);
  stub('swift', 'echo "swift $*" >>trace; [[ "$*" != *"$FAIL_PACKAGE "* ]] || exit 7');
  stub('swiftc', String.raw`[[ "$1" == --version ]] && exit 0; printf "%s\n" "$@" >>trace; exit "${'$'}{PARSE_STATUS:-0}"`);
  stub('pnpm', 'echo pnpm');
  stub('python3', 'echo python');
  write(
    'scripts/shared/python-env.sh',
    String.raw`echo "python-env $4" >>trace; mkdir -p "$3/bin"; printf '#!/bin/bash\necho python\n' | tee "$3/bin/python" >"$3/bin/python3"; chmod +x "$3/bin/python" "$3/bin/python3"`,
  );
  mkdirSync(path.join(root, 'scripts/ios'), { recursive: true });
  copyFileSync(new URL('dev-linux.sh', import.meta.url), path.join(root, 'scripts/ios/dev-linux.sh'));
  const run = (command, env = {}) => {
    write('trace', '');
    const result = spawnSync('bash', [path.join(root, 'scripts/ios/dev-linux.sh'), command], {
      encoding: 'utf8',
      env: { PATH: `${path.join(root, 'bin')}:${process.env.PATH}`, FAIL_PACKAGE: 'none', ...env },
    });
    return { ...result, trace: readFileSync(path.join(root, 'trace'), 'utf8').split('\n').filter(Boolean) };
  };
  return { root, write, run };
}

test('check propagates syntax errors and rejects UI imports in AppCore', t => {
  const { write, run } = fixture(t);
  const passed = run('check');
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /No type checking/u);
  assert.equal(run('check', { PARSE_STATUS: '3' }).status, 3);
  write('ios/CodexiaAppCore/Sources/CodexiaAppCore/Scope.swift', '@preconcurrency public import SwiftUI\n');
  const rejected = run('check');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Scope\.swift:1:/u);
});

test('test reuses generated API only while inputs and outputs are unchanged', t => {
  const { root, write, run } = fixture(t);
  const generated = result => {
    assert.equal(result.status, 0, result.stderr);
    return result.trace.includes('generate');
  };
  const first = run('test');
  assert.ok(generated(first));
  assert.equal(first.trace[0], 'python-env PyYAML==6.0.3');
  assert.deepEqual(
    first.trace.slice(2).map(line => line.split(' ')[3]),
    ['ios/CodexiaTransport', 'ios/CodexiaEditor', 'ios/CodexiaAppCore'],
  );
  assert.ok(!generated(run('test')));
  write('packages/http-contract/src/main.tsp', 'changed');
  assert.ok(generated(run('test')));
  rmSync(path.join(root, 'ios/CodexiaTransport/Sources/CodexiaAPI/Generated'), { recursive: true });
  assert.ok(generated(run('test')));
  write('ios/CodexiaTransport/Sources/CodexiaAPI/Generated/Client.swift', 'edited');
  assert.ok(generated(run('test')));
  rmSync(path.join(root, 'node_modules'), { recursive: true });
  assert.ok(generated(run('test')), 'an undeterminable digest regenerates');
});

test('test stops with the failing package exit code and fixture cannot pass without its script', t => {
  const { write, run } = fixture(t);
  const failed = run('test', { FAIL_PACKAGE: 'ios/CodexiaEditor' });
  assert.equal(failed.status, 7);
  assert.ok(!failed.trace.some(line => line.includes('CodexiaAppCore')));
  const missing = run('fixture');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /did not run/u);
  write('scripts/ios/test-fixture.sh', 'exit 9\n');
  assert.equal(run('fixture').status, 9);
});
