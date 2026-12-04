import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Exercise the real setup entrypoint with a local distribution/registry fixture, not a real network.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'codexia-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home with spaces');
  const bin = join(root, 'bin');
  const dist = join(root, 'dist');
  for (const dir of [join(repo, 'scripts/dev'), join(repo, '.github/workflows'), home, bin, dist]) mkdirSync(dir, { recursive: true });
  const write = (path, content, mode = 0o600) => writeFileSync(path, content, { mode });
  const pin = (version) => write(join(repo, '.github/workflows/verify.yml'), `jobs:\n  check:\n    steps:\n      - with:\n          node-version: '${version}'\n`);
  pin('24.1.2');
  write(join(repo, 'package.json'), '{"packageManager":"pnpm@12.1.2"}\n');
  write(join(repo, 'pnpm-lock.yaml'), 'lockfile fixture\n');
  const script = join(repo, 'scripts/dev/setup.sh');
  copyFileSync(new URL('setup.sh', import.meta.url), script);
  copyFileSync(new URL('exec.sh', import.meta.url), join(repo, 'scripts/dev/exec.sh'));
  const trace = join(root, 'trace');
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, FIXTURE_DIST: dist, FIXTURE_TRACE: trace, FIXTURE_NODE: process.execPath };
  delete env.CLAUDE_ENV_FILE;
  write(join(bin, 'node'), '#!/bin/bash\nif [[ $1 == --version ]]; then echo v22.0.0; else exec "$FIXTURE_NODE" "$@"; fi\n', 0o755);
  write(join(bin, 'curl'), '#!/bin/bash\nset -eu\nwhile [[ $# -gt 0 ]]; do\n case "$1" in https://*) url="$1";; -o) shift; out="$1";; esac\n shift\ndone\nprintf "download %s\\n" "${url##*/}" >> "$FIXTURE_TRACE"\ncp "$FIXTURE_DIST/${url##*/}" "$out"\n', 0o755);
  function distribution(version) {
    const machine = { x64: 'x64', arm64: 'arm64' }[process.arch];
    assert.ok(machine);
    const name = `node-v${version}-linux-${machine}`;
    const target = join(dist, name, 'bin');
    mkdirSync(target, { recursive: true });
    write(join(target, 'node'), `#!/bin/bash\nif [[ $1 == --version ]]; then echo v${version}; else exec "$FIXTURE_NODE" "$@"; fi\n`, 0o755);
    write(join(target, 'corepack'), `#!/bin/bash\nset -eu\n[[ $1 == enable && $2 == --install-directory && $4 == pnpm ]]\ncat > "$3/pnpm" <<'SH'\n#!/bin/bash\nset -eu\nif [[ $1 == --version ]]; then node -p 'require("./package.json").packageManager.split("@")[1]'; exit; fi\nprintf 'install %s\\n' "$*" >> "$FIXTURE_TRACE"\n[[ "${'${FIXTURE_INSTALL_FAIL:-}'}" != 1 ]]\nSH\nchmod +x "$3/pnpm"\n`, 0o755);
    execFileSync('tar', ['-cJf', `${name}.tar.xz`, name], { cwd: dist });
    write(join(dist, 'SHASUMS256.txt'), execFileSync('sha256sum', [`${name}.tar.xz`], { cwd: dist }));
  }
  distribution('24.1.2');
  // Simulate the upstream OSS artifact; replace only the pinned manifest digest in the fixture copy.
  const target = { x64: 'x86_64-unknown-linux-musl', arm64: 'aarch64-unknown-linux-gnu' }[process.arch];
  assert.ok(target);
  const archive = `rtk-oss-${target}.tar.gz`;
  write(join(dist, 'rtk'), '#!/bin/bash\nif [[ $1 == --version ]]; then echo "rtk 1.3.0"; else echo "$RTK_TELEMETRY"; fi\n', 0o755);
  execFileSync('tar', ['-czf', archive, 'rtk'], { cwd: dist });
  write(join(dist, 'checksums.txt'), execFileSync('sha256sum', [archive], { cwd: dist }));
  const digest = execFileSync('sha256sum', ['checksums.txt'], { cwd: dist, encoding: 'utf8' }).split(' ')[0];
  const source = readFileSync(script, 'utf8');
  assert.match(source, /^rtk_checksums_sha256=[a-f0-9]{64}$/m);
  write(script, source.replace(/^rtk_checksums_sha256=[a-f0-9]{64}$/m, `rtk_checksums_sha256=${digest}`));
  const run = (extra = {}, args = []) => spawnSync('bash', [script, ...args], { cwd: root, env: { ...env, ...extra }, encoding: 'utf8' });
  const base = join(home, '.local/share/codexia-dev');
  return { repo, home, base, env, run, pin, distribution, dist, trace, write, archive };
}

const successful = (result) => assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

test('cold Node 22 setup, warm cache, lock refresh and new-shell environment', { skip: process.platform !== 'linux' }, (t) => {
  const f = fixture(t);
  const hook = join(f.home, 'hook-env');
  const rc = join(f.home, '.bashrc');
  f.write(rc, 'return 0\n');
  const options = { CLAUDE_ENV_FILE: hook };
  successful(f.run(options, ['--persist-shell']));
  // A fresh cloud tool subprocess may inherit a stale Node/pnpm PATH; the entry explicitly activates the pin.
  const verified = spawnSync('bash', [join(f.repo, 'scripts/dev/exec.sh'), 'pnpm', '--version'], {
    cwd: f.repo, env: { ...f.env, ...options }, encoding: 'utf8',
  });
  successful(verified);
  assert.equal(verified.stdout, '12.1.2\\n');
  const first = readFileSync(f.trace, 'utf8');
  assert.equal(first.match(/^download /gm)?.length, 4);
  assert.match(first, /download rtk-oss-/);
  assert.match(first, /install --frozen-lockfile --prefer-offline --prod=false/);
  assert.equal(readFileSync(join(f.repo, 'pnpm-lock.yaml'), 'utf8'), 'lockfile fixture\n');
  const shell = spawnSync('bash', ['-c', 'source "$HOME/.bashrc"; source "$CLAUDE_ENV_FILE"; node --version; pnpm --version; rtk --version; rtk gain'], { cwd: f.repo, env: { ...f.env, ...options }, encoding: 'utf8' });
  successful(shell);
  assert.equal(shell.stdout, 'v24.1.2\n12.1.2\nrtk 1.3.0\noff\n');
  successful(f.run(options, ['--persist-shell']));
  assert.equal(readFileSync(f.trace, 'utf8').match(/^download /gm)?.length, 4);
  assert.equal(readFileSync(rc, 'utf8').match(/# Codexia cloud development environment/g)?.length, 1);
  assert.equal(readFileSync(hook, 'utf8').trim().split('\n').length, 1);
  f.write(join(f.repo, 'pnpm-lock.yaml'), 'new lockfile\n');
  successful(f.run());
  assert.equal(readFileSync(f.trace, 'utf8').match(/^install /gm)?.length, 3);
  f.pin('24.2.3');
  f.distribution('24.2.3');
  successful(f.run());
  assert.match(readFileSync(join(f.base, 'env.sh'), 'utf8'), /node-v24\.2\.3/);
});

test('bad checksum and failed dependency install never publish a ready environment', { skip: process.platform !== 'linux' }, (t) => {
  const f = fixture(t);
  const checksum = join(f.dist, 'SHASUMS256.txt');
  const good = readFileSync(checksum, 'utf8');
  f.write(checksum, good.replace(/^[a-f0-9]{64}/, '0'.repeat(64)));
  const corrupt = f.run();
  assert.notEqual(corrupt.status, 0);
  assert.equal(existsSync(join(f.base, 'env.sh')), false);
  f.write(checksum, good);
  const failure = f.run({ FIXTURE_INSTALL_FAIL: '1' });
  assert.notEqual(failure.status, 0);
  assert.match(failure.stderr, /SETUP_DEPENDENCIES/);
  assert.equal(existsSync(join(f.base, 'env.sh')), false);
  assert.doesNotMatch(failure.stdout, /CODEXIA_DEV_READY/);
  successful(f.run());
});

test('unavailable or corrupt RTK does not block the core setup or publish RTK on PATH', { skip: process.platform !== 'linux' }, (t) => {
  const f = fixture(t);
  const checksums = join(f.dist, 'checksums.txt');
  const good = readFileSync(checksums);
  f.write(checksums, 'invalid manifest\n');
  let result = f.run();
  successful(result);
  assert.match(result.stderr, /SETUP_RTK_UNAVAILABLE/);
  assert.match(result.stdout, /RTK=unavailable/);
  assert.doesNotMatch(readFileSync(join(f.base, 'env.sh'), 'utf8'), /rtk-oss-/);
  f.write(checksums, good);
  const archive = join(f.dist, f.archive);
  const goodArchive = readFileSync(archive);
  f.write(archive, 'invalid archive');
  result = f.run();
  successful(result);
  assert.match(result.stdout, /RTK=unavailable/);
  assert.doesNotMatch(readFileSync(join(f.base, 'env.sh'), 'utf8'), /rtk-oss-/);
  f.write(archive, goodArchive);
  result = f.run();
  successful(result);
  assert.match(result.stdout, /RTK=1\.3\.0/);
});

test('cloud command entry rejects a missing prepared environment rather than falling back to host pnpm', { skip: process.platform !== 'linux' }, (t) => {
  const f = fixture(t);
  const result = spawnSync('bash', [join(f.repo, 'scripts/dev/exec.sh'), 'pnpm', '--version'], {
    cwd: f.repo, env: f.env, encoding: 'utf8',
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /CODEXIA_DEV_NOT_READY/u);
});
