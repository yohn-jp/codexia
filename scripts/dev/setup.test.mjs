import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  for (const dir of [join(repo, 'scripts/dev/hooks'), join(repo, '.github/workflows'), home, bin, dist])
    mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'fixture-branch'], { cwd: repo });
  const write = (path, content, mode = 0o600) => writeFileSync(path, content, { mode });
  const pin = version => write(join(repo, '.node-version'), `${version}\n`);
  pin('24.1.2');
  write(join(repo, 'package.json'), '{"packageManager":"pnpm@12.1.2"}\n');
  write(join(repo, 'pnpm-lock.yaml'), 'lockfile fixture\n');
  write(join(repo, '.npmrc'), 'registry=https://registry.fixture.invalid/\n');
  const script = join(repo, 'scripts/dev/setup.sh');
  copyFileSync(new URL('setup.sh', import.meta.url), script);
  copyFileSync(new URL('exec.sh', import.meta.url), join(repo, 'scripts/dev/exec.sh'));
  copyFileSync(new URL('hooks/pre-commit', import.meta.url), join(repo, 'scripts/dev/hooks/pre-commit'));
  // The existing toolchain fixture must not start real cloud services.
  write(
    join(repo, 'scripts/dev/prepare-validation.sh'),
    '#!/bin/bash\n[[ -d "$CODEXIA_CLOUD_STATE_DIR" && ! -L "$CODEXIA_CLOUD_STATE_DIR" && $(stat -c %a "$CODEXIA_CLOUD_STATE_DIR") == 700 ]] || exit 78\nprintf "validation-setup\\n" >> "$FIXTURE_TRACE"\n',
  );
  const trace = join(root, 'trace');
  const env = {
    ...process.env,
    CODEXIA_GIT_NAME: 'fixture-user',
    CODEXIA_GIT_EMAIL: '12345+fixture-user@users.noreply.github.com',
    GIT_AUTHOR_NAME: 'fixture-user',
    GIT_AUTHOR_EMAIL: '12345+fixture-user@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'fixture-user',
    GIT_COMMITTER_EMAIL: '12345+fixture-user@users.noreply.github.com',
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    FIXTURE_DIST: dist,
    FIXTURE_TRACE: trace,
    FIXTURE_NODE: process.execPath,
    GITHUB_ACTIONS: '',
  };
  delete env.CLAUDE_ENV_FILE;
  write(join(bin, 'node'), '#!/bin/bash\nif [[ $1 == --version ]]; then echo v22.0.0; else exec "$FIXTURE_NODE" "$@"; fi\n', 0o755);
  write(
    join(bin, 'curl'),
    `#!/bin/bash\nset -eu\nwhile [[ $# -gt 0 ]]; do\n case "$1" in https://*) url="$1";; -o) shift; out="$1";; esac\n shift\ndone\nprintf "download %s\\n" "\${url##*/}" >> "$FIXTURE_TRACE"\ncp "$FIXTURE_DIST/\${url##*/}" "$out"\n`,
    0o755,
  );
  function distribution(version) {
    const machine = { x64: 'x64', arm64: 'arm64' }[process.arch];
    assert.ok(machine);
    const name = `node-v${version}-linux-${machine}`;
    const target = join(dist, name, 'bin');
    mkdirSync(target, { recursive: true });
    write(
      join(target, 'node'),
      `#!/bin/bash\nif [[ $1 == --version ]]; then echo v${version}; else exec "$FIXTURE_NODE" "$@"; fi\n`,
      0o755,
    );
    write(
      join(target, 'npm'),
      `#!/bin/bash\nset -eu\nif [[ $1 == --userconfig && $3 == config && $4 == get && $5 == registry ]]; then sed -n 's/^registry=//p' "$2"; exit; fi\n[[ $NPM_CONFIG_REGISTRY == https://registry.fixture.invalid/ && $PNPM_CONFIG_REGISTRY == https://registry.fixture.invalid/ ]]\n[[ $1 == install && $2 == --global && $3 == --prefix && $7 == pnpm@* ]]\nmkdir -p "$4/bin"\ncat > "$4/bin/pnpm" <<'SH'\n#!/bin/bash\nset -eu\nif [[ $1 == --version ]]; then node -p 'require("./package.json").packageManager.split("@")[1]'; exit; fi\n[[ $NPM_CONFIG_REGISTRY == https://registry.fixture.invalid/ && $PNPM_CONFIG_REGISTRY == https://registry.fixture.invalid/ ]]\nprintf 'install %s\\n' "$*" >> "$FIXTURE_TRACE"\n[[ "\${FIXTURE_INSTALL_FAIL:-}" != 1 ]]\nSH\nchmod +x "$4/bin/pnpm"\n`,
      0o755,
    );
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
  const gitleaksAsset = `gitleaks_8.30.1_linux_${process.arch === 'x64' ? 'x64' : 'arm64'}.tar.gz`;
  mkdirSync(join(dist, 'gitleaks-fixture'));
  write(
    join(dist, 'gitleaks-fixture/gitleaks'),
    `#!/bin/bash\nif [[ $1 == version ]]; then echo 8.30.1; else printf "gitleaks %s\\n" "$*" >> "$FIXTURE_TRACE"; [[ "\${FIXTURE_GITLEAKS_FAIL:-}" != 1 ]]; fi\n`,
    0o755,
  );
  execFileSync('tar', ['-czf', gitleaksAsset, '-C', 'gitleaks-fixture', 'gitleaks'], { cwd: dist });
  const gitleaksDigest = execFileSync('sha256sum', [gitleaksAsset], { cwd: dist, encoding: 'utf8' }).split(' ')[0];
  const source = readFileSync(script, 'utf8');
  assert.match(source, /^rtk_checksums_sha256=[a-f0-9]{64}$/m);
  write(
    script,
    source
      .replace(/^rtk_checksums_sha256=[a-f0-9]{64}$/m, `rtk_checksums_sha256=${digest}`)
      .replace(/^(\s*gitleaks_archive_sha256=)[a-f0-9]{64}$/gm, `$1${gitleaksDigest}`),
  );
  const run = (extra = {}, args = []) => spawnSync('bash', [script, ...args], { cwd: root, env: { ...env, ...extra }, encoding: 'utf8' });
  const base = join(home, '.local/share/codexia-dev');
  return { repo, home, base, env, run, pin, distribution, dist, trace, write, archive };
}

const successful = result => assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

test('cold Node 22 setup, warm cache, lock refresh and new-shell environment', { skip: process.platform !== 'linux' }, t => {
  const f = fixture(t);
  const hook = join(f.home, 'hook-env');
  const rc = join(f.home, '.bashrc');
  f.write(rc, 'return 0\n');
  const options = { CLAUDE_ENV_FILE: hook };
  successful(f.run(options, ['--persist-shell']));
  assert.equal(execFileSync('git', ['config', '--local', 'user.name'], { cwd: f.repo, encoding: 'utf8' }).trim(), 'fixture-user');
  assert.equal(
    execFileSync('git', ['config', '--local', 'user.email'], { cwd: f.repo, encoding: 'utf8' }).trim(),
    '12345+fixture-user@users.noreply.github.com',
  );
  assert.equal(execFileSync('git', ['config', '--local', 'user.useConfigOnly'], { cwd: f.repo, encoding: 'utf8' }).trim(), 'true');
  assert.equal(execFileSync('git', ['config', '--local', 'core.hooksPath'], { cwd: f.repo, encoding: 'utf8' }).trim(), 'scripts/dev/hooks');
  const preCommit = join(f.repo, 'scripts/dev/hooks/pre-commit');
  successful(spawnSync('bash', [preCommit], { cwd: f.repo, env: f.env, encoding: 'utf8' }));
  const beforeMain = readFileSync(f.trace, 'utf8');
  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: f.repo });
  const mainCommit = spawnSync('bash', [preCommit], { cwd: f.repo, env: f.env, encoding: 'utf8' });
  assert.equal(mainCommit.status, 1);
  assert.match(mainCommit.stderr, /CODEXIA_GIT_BRANCH/u);
  assert.equal(readFileSync(f.trace, 'utf8'), beforeMain);
  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/fixture-branch'], { cwd: f.repo });
  const invalidIdentity = spawnSync('bash', [preCommit], {
    cwd: f.repo,
    env: { ...f.env, GIT_AUTHOR_NAME: 'Unexpected name' },
    encoding: 'utf8',
  });
  assert.notEqual(invalidIdentity.status, 0);
  assert.match(invalidIdentity.stderr, /CODEXIA_GIT_IDENTITY/);
  const scannerFailure = spawnSync('bash', [preCommit], {
    cwd: f.repo,
    env: { ...f.env, FIXTURE_GITLEAKS_FAIL: '1' },
    encoding: 'utf8',
  });
  assert.notEqual(scannerFailure.status, 0);
  // A fresh cloud tool subprocess may inherit a stale Node/pnpm PATH; the entry explicitly activates the pin.
  const verified = spawnSync('bash', [join(f.repo, 'scripts/dev/exec.sh'), 'pnpm', '--version'], {
    cwd: f.repo,
    env: { ...f.env, ...options },
    encoding: 'utf8',
  });
  successful(verified);
  assert.equal(verified.stdout, '12.1.2\n');
  const first = readFileSync(f.trace, 'utf8');
  assert.equal(first.match(/^download /gm)?.length, 5);
  assert.match(first, /download rtk-oss-/);
  assert.match(first, /download gitleaks_8\.30\.1_linux_/);
  assert.match(first, /install --frozen-lockfile --prefer-offline --prod=false/);
  assert.match(first, /^validation-setup$/m);
  assert.equal(readFileSync(join(f.repo, 'pnpm-lock.yaml'), 'utf8'), 'lockfile fixture\n');
  const shell = spawnSync(
    'bash',
    ['-c', 'source "$HOME/.bashrc"; source "$CLAUDE_ENV_FILE"; node --version; pnpm --version; rtk --version; rtk gain'],
    { cwd: f.repo, env: { ...f.env, ...options }, encoding: 'utf8' },
  );
  successful(shell);
  assert.equal(shell.stdout, 'v24.1.2\n12.1.2\nrtk 1.3.0\noff\n');
  successful(f.run(options, ['--persist-shell']));
  assert.equal(readFileSync(f.trace, 'utf8').match(/^download /gm)?.length, 5);
  assert.equal(readFileSync(rc, 'utf8').match(/# Codexia cloud development environment/g)?.length, 1);
  assert.equal(readFileSync(hook, 'utf8').trim().split('\n').length, 1);
  f.write(join(f.repo, 'pnpm-lock.yaml'), 'new lockfile\n');
  successful(f.run());
  assert.equal(readFileSync(f.trace, 'utf8').match(/^install /gm)?.length, 3);
  f.pin('24.2.3');
  f.distribution('24.2.3');
  successful(f.run());
  assert.match(readFileSync(join(f.base, 'env.sh'), 'utf8'), /node-v24\.2\.3/);

  const state = join(f.base, 'state');
  const held = join(f.base, 'held-state');
  const outside = join(f.home, 'other-state');
  mkdirSync(outside);
  f.write(join(state, 'test-postgres', 'runtime.env'), 'keep\n');
  renameSync(state, held);
  symlinkSync(outside, state);
  const validationRuns = readFileSync(f.trace, 'utf8').match(/^validation-setup$/gm)?.length;
  successful(f.run(options, ['--persist-shell']));
  assert.equal(readFileSync(f.trace, 'utf8').match(/^validation-setup$/gm)?.length, validationRuns);
  assert.equal(existsSync(join(outside, 'test-postgres')), false);
  assert.equal(readFileSync(join(held, 'test-postgres', 'runtime.env'), 'utf8'), 'keep\n');
});

test('bad checksum and failed dependency install never publish a ready environment', { skip: process.platform !== 'linux' }, t => {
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

test('unavailable or corrupt RTK does not block the core setup or publish RTK on PATH', { skip: process.platform !== 'linux' }, t => {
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

test('cloud command entry rejects a missing prepared environment rather than falling back to host pnpm', {
  skip: process.platform !== 'linux',
}, t => {
  const f = fixture(t);
  const result = spawnSync('bash', [join(f.repo, 'scripts/dev/exec.sh'), 'pnpm', '--version'], {
    cwd: f.repo,
    env: f.env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /CODEXIA_DEV_NOT_READY/u);
});

test('explicit latest-main advances only the clean main checkout and runs the fetched setup', { skip: process.platform !== 'linux' }, t => {
  const f = fixture(t);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: f.env, encoding: 'utf8' }).trim();
  git(f.repo, 'branch', '-m', 'main');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'initial');
  const initial = git(f.repo, 'rev-parse', 'HEAD');
  const remote = join(f.repo, '..', 'remote.git');
  const producer = join(f.repo, '..', 'producer');
  git(f.repo, 'clone', '-q', '--bare', f.repo, remote);
  git(f.repo, 'remote', 'add', 'origin', remote);
  git(f.repo, 'clone', '-q', remote, producer);
  const nextSetup = join(producer, 'scripts/dev/setup.sh');
  f.write(nextSetup, `${readFileSync(nextSetup, 'utf8')}\nprintf newest > "$HOME/latest-setup"\n`);
  f.write(join(producer, 'pnpm-lock.yaml'), 'latest lockfile\n');
  git(producer, 'add', '.');
  git(producer, 'commit', '-qm', 'advance remote');
  git(producer, 'push', '-q', 'origin', 'main');
  const latest = git(producer, 'rev-parse', 'HEAD');

  const refuses = () => {
    const before = git(f.repo, 'rev-parse', 'HEAD');
    const status = git(f.repo, 'status', '--porcelain=v1', '--untracked-files=all');
    assert.notEqual(f.run({}, ['--latest-main']).status, 0);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), before);
    assert.equal(git(f.repo, 'status', '--porcelain=v1', '--untracked-files=all'), status);
    assert.equal(existsSync(join(f.base, 'env.sh')), false);
  };
  const lockfile = join(f.repo, 'pnpm-lock.yaml');
  f.write(lockfile, 'local edit\n');
  refuses();
  assert.equal(readFileSync(lockfile, 'utf8'), 'local edit\n');
  git(f.repo, 'restore', 'pnpm-lock.yaml');
  const untracked = join(f.repo, 'untracked');
  f.write(untracked, 'keep\n');
  refuses();
  assert.equal(readFileSync(untracked, 'utf8'), 'keep\n');
  rmSync(untracked);
  git(f.repo, 'switch', '-qc', 'other');
  refuses();
  git(f.repo, 'switch', '-q', 'main');
  git(f.repo, 'switch', '-q', '--detach', initial);
  refuses();
  git(f.repo, 'switch', '-q', 'main');

  f.write(lockfile, 'divergent lockfile\n');
  git(f.repo, 'add', 'pnpm-lock.yaml');
  git(f.repo, 'commit', '-qm', 'diverge');
  refuses();
  assert.equal(readFileSync(lockfile, 'utf8'), 'divergent lockfile\n');
  git(f.repo, 'switch', '-q', '--detach', latest);
  git(f.repo, 'branch', '-f', 'main', latest);
  git(f.repo, 'switch', '-q', 'main');
  f.write(lockfile, 'unpublished lockfile\n');
  git(f.repo, 'add', 'pnpm-lock.yaml');
  git(f.repo, 'commit', '-qm', 'local ahead');
  refuses();
  assert.equal(readFileSync(lockfile, 'utf8'), 'unpublished lockfile\n');
  git(f.repo, 'switch', '-q', '--detach', initial);
  git(f.repo, 'branch', '-f', 'main', initial);
  git(f.repo, 'switch', '-q', 'main');
  git(f.repo, 'remote', 'set-url', 'origin', join(f.repo, '..', 'missing.git'));
  refuses();
  git(f.repo, 'remote', 'set-url', 'origin', remote);

  successful(f.run({}, ['--latest-main', '--persist-shell']));
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), latest);
  assert.equal(readFileSync(lockfile, 'utf8'), 'latest lockfile\n');
  assert.equal(readFileSync(join(f.home, 'latest-setup'), 'utf8'), 'newest');
  assert.equal(git(f.repo, 'status', '--porcelain=v1', '--untracked-files=all'), '');
});
