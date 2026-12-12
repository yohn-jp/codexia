import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(here, '../../..');
const script = path.join(here, 'prepare-host.sh');
const pins = JSON.parse(fs.readFileSync(path.join(here, 'prestart-pins.json'), 'utf8'));
const rootPackage = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'));
const source = fs.readFileSync(script, 'utf8');

let scratch;
before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cxprep-')); });
after(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

/** Runs bash with the script's functions sourced (main is not invoked) and returns the exit status and output. */
const bash = body => spawnSync('bash', ['-c', `set -euo pipefail\nsource ${JSON.stringify(script)}\n${body}`], { encoding: 'utf8' });

describe('pinned pre-start inputs agree with the repository contracts', () => {
  test('Node is the engines.node major, from the official dist URL of the same version, with a SHA-256 pin', () => {
    const major = Number(/^>=(\d+)/u.exec(rootPackage.engines.node)[1]);
    assert.equal(Number(pins.node.version.split('.')[0]), major);
    assert.equal(pins.node.url, `https://nodejs.org/dist/v${pins.node.version}/node-v${pins.node.version}-linux-x64.tar.xz`);
    assert.match(pins.node.sha256, /^[0-9a-f]{64}$/u);
  });
  test('gh is a pinned GitHub release asset (attestation verification needs it) with a SHA-256 pin', () => {
    assert.equal(pins.gh.url, `https://github.com/cli/cli/releases/download/v${pins.gh.version}/gh_${pins.gh.version}_linux_amd64.tar.gz`);
    assert.match(pins.gh.sha256, /^[0-9a-f]{64}$/u);
  });
  test('pnpm comes from corepack at the exact packageManager version, filtered to the package the entry imports', () => {
    assert.equal(`pnpm@${pins.pnpm.version}`, rootPackage.packageManager);
    assert.match(source, /corepack "pnpm@\$2" --filter "\$3" --fail-if-no-match install --prod --frozen-lockfile --ignore-scripts/u);
    const evidence = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'scripts/ci/evidence/package.json'), 'utf8'));
    assert.equal(pins.frozenInstallFilter, evidence.name);
    assert.ok(evidence.dependencies['@zip.js/zip.js'], 'artifact-zip.mjs imports @zip.js/zip.js from this package');
  });
  test('Ansible is created by the shared checksum-pinned environment script from the same requirements file as CI', () => {
    assert.match(source, /scripts\/shared\/python-env\.sh" create python3 "\$ANSIBLE_ENV" -r "\$repo_root\/deploy\/ansible\/requirements\.txt"/u);
    const core = /^ansible-core==(\S+)$/mu.exec(fs.readFileSync(path.join(repositoryRoot, 'deploy/ansible/requirements.txt'), 'utf8'))[1];
    assert.match(source, new RegExp(`ansible-playbook \\[core ${core.replaceAll('.', '\\.')}\\]`, 'u'));
  });
  test('service account numeric identity is read from the product contract and HOME from passwd', () => {
    const contract = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'deploy/product-contract.json'), 'utf8'));
    assert.match(source, /product-contract\.json/u);
    assert.match(source, /SERVICE_HOME="\$home"/u);
    assert.doesNotMatch(source, /SERVICE_ID=1001|SERVICE_GID=1001|SERVICE_HOME=\/home\/codexia/u);
    assert.ok(contract.serviceUid > 0 && contract.serviceGid > 0);
    assert.match(source, /bootstrap-launcher\.sh/u);
  });
  test('the script is syntactically valid, executable and never touches SSH, firewall or existing units', () => {
    assert.equal(spawnSync('bash', ['-n', script]).status, 0);
    assert.ok((fs.statSync(script).mode & 0o111) !== 0);
    assert.doesNotMatch(source.replace(/^#.*$/gmu, ''), /sshd|authorized_keys|ufw|iptables|nft |systemctl (stop|disable|mask)|rm -rf \/(?!tmp)/u);
  });
});

describe('supply-chain verification before unpacking', () => {
  const archive = () => {
    const work = fs.mkdtempSync(path.join(scratch, 'a-'));
    fs.mkdirSync(path.join(work, 'tree/inner/bin'), { recursive: true });
    fs.writeFileSync(path.join(work, 'tree/inner/bin/tool'), '#!/bin/sh\n', { mode: 0o755 });
    const tarball = path.join(work, 'tool.tar.gz');
    assert.equal(spawnSync('tar', ['-czf', tarball, '-C', path.join(work, 'tree'), 'inner']).status, 0);
    return { work, tarball, sha: createHash('sha256').update(fs.readFileSync(tarball)).digest('hex') };
  };

  test('an archive with the pinned SHA-256 is unpacked into a fresh directory with the top directory stripped', () => {
    const { work, tarball, sha } = archive();
    const destination = path.join(work, 'out/tool-1');
    const result = bash(`install_pinned_archive tool ${JSON.stringify('file://' + tarball)} ${sha} ${JSON.stringify(destination)} 1`);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.statSync(path.join(destination, 'bin/tool')).isFile());
    assert.equal(fs.existsSync(`${destination}.partial`), false);
  });

  test('archive cleanup is scoped to the install and does not leak into the caller', () => {
    const { work, tarball, sha } = archive();
    const destination = path.join(work, 'out/tool-1');
    const result = bash(`
      install_toolchain_component() {
        install_pinned_archive tool ${JSON.stringify('file://' + tarball)} ${sha} ${JSON.stringify(destination)} 1
      }
      install_toolchain_component
      caller() { :; }
      caller
    `);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.statSync(path.join(destination, 'bin/tool')).isFile());
  });

  test('a tampered or mismatched archive stops (exit 2) before anything is unpacked', () => {
    const { work, tarball } = archive();
    const destination = path.join(work, 'out/tool-1');
    const result = bash(`install_pinned_archive tool ${JSON.stringify('file://' + tarball)} ${'0'.repeat(64)} ${JSON.stringify(destination)} 1`);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /SHA-256が固定値と一致しない/u);
    assert.equal(fs.existsSync(destination), false);
    assert.equal(fs.existsSync(`${destination}.partial`), false);
  });

  test('a stale fixed-name .partial is preserved (never deleted) and a failed unpack does not block the retry or leave staging behind', () => {
    const { work, tarball, sha } = archive();
    const destination = path.join(work, 'out/tool-1');
    fs.mkdirSync(`${destination}.partial`, { recursive: true });
    fs.writeFileSync(`${destination}.partial/operator-data`, 'keep');
    const corrupt = path.join(work, 'corrupt.tar.gz');
    fs.writeFileSync(corrupt, 'not a tar archive');
    const corruptSha = createHash('sha256').update(fs.readFileSync(corrupt)).digest('hex');
    const failed = bash(`install_pinned_archive tool ${JSON.stringify('file://' + corrupt)} ${corruptSha} ${JSON.stringify(destination)} 1`);
    assert.notEqual(failed.status, 0);
    assert.equal(fs.existsSync(destination), false);
    const preserved = fs.readdirSync(path.dirname(destination)).filter((entry) => entry.startsWith('tool-1.partial.preserved.'));
    assert.equal(preserved.length, 1);
    assert.equal(fs.readFileSync(path.join(path.dirname(destination), preserved[0], 'legacy', 'operator-data'), 'utf8'), 'keep');
    assert.deepEqual(fs.readdirSync(path.dirname(destination)).filter((entry) => entry !== preserved[0]), []);
    const retried = bash(`install_pinned_archive tool ${JSON.stringify('file://' + tarball)} ${sha} ${JSON.stringify(destination)} 1`);
    assert.equal(retried.status, 0, retried.stderr);
    assert.ok(fs.statSync(path.join(destination, 'bin/tool')).isFile());
    assert.deepEqual(fs.readdirSync(path.dirname(destination)).sort(), [preserved[0], 'tool-1'].sort());
  });

  test('SIGTERM during unpacking exits 143, publishes nothing, removes the staging directory, and the rerun succeeds', async () => {
    const { work, tarball, sha } = archive();
    const destination = path.join(work, 'out/tool-1');
    const started = path.join(work, 'tar-started');
    // The shadowed tar signals that staging exists and then blocks, so the signal arrives mid-unpack deterministically.
    const status = path.join(work, 'status');
    // The whole process group is signalled, as a terminal or service manager does; the caller records the function's own status.
    const child = spawn('bash', ['-c', `set -uo pipefail
source ${JSON.stringify(script)}
trap : TERM
tar() { : > ${JSON.stringify(started)}; sleep 30 & wait $!; }
install_pinned_archive tool ${JSON.stringify('file://' + tarball)} ${sha} ${JSON.stringify(destination)} 1 || echo $? > ${JSON.stringify(status)}`], { stdio: 'ignore', detached: true });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    for (let waited = 0; !fs.existsSync(started); waited += 20) {
      assert.ok(waited < 15_000, 'tar never started');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(fs.readdirSync(path.dirname(destination)).filter((entry) => entry.startsWith('tool-1.partial.')).length, 1, 'staging exists while unpacking');
    process.kill(-child.pid, 'SIGTERM');
    await exited;
    assert.equal(fs.readFileSync(status, 'utf8').trim(), '143');
    assert.equal(fs.existsSync(destination), false);
    assert.deepEqual(fs.readdirSync(path.dirname(destination)), []);
    const retried = bash(`install_pinned_archive tool ${JSON.stringify('file://' + tarball)} ${sha} ${JSON.stringify(destination)} 1`);
    assert.equal(retried.status, 0, retried.stderr);
    assert.ok(fs.statSync(path.join(destination, 'bin/tool')).isFile());
  });

  test('an unavailable download is a failure, never a partial install', () => {
    const destination = path.join(scratch, 'never/tool-1');
    const result = bash(`install_pinned_archive tool file:///nonexistent/archive.tar.gz ${'1'.repeat(64)} ${JSON.stringify(destination)} 1`);
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(destination), false);
  });

  test('an already installed versioned directory is left untouched (no re-download, no overwrite)', () => {
    const destination = fs.mkdtempSync(path.join(scratch, 'present-'));
    fs.writeFileSync(path.join(destination, 'marker'), 'x');
    const result = bash(`install_pinned_archive tool file:///nonexistent ${'1'.repeat(64)} ${JSON.stringify(destination)} 1`);
    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(path.join(destination, 'marker'), 'utf8'), 'x');
  });
});

describe('service account: created only when absent and approved, never adopted on a collision', () => {
  // Shell functions shadow the real account tools: the oracle is which mutating commands run, with which arguments.
  const account = ({ passwd = {}, group = {}, approve }) => {
    const entries = { 'passwd:1001': passwd.uid, 'passwd:codexia': passwd.name, 'group:1001': group.gid, 'group:codexia': group.name };
    const cases = Object.entries(entries).map(([key, value]) => `${key}) ${value ? `printf '%s\\n' ${JSON.stringify(value)}; return 0` : 'return 2'} ;;`).join('\n');
    return bash(`
      created=false
      getent() { case "$1:$2" in
        passwd:codexia) if [[ "$created" == true ]]; then printf '%s\\n' 'codexia:x:1001:1001:Codexia:/home/codexia:/bin/bash'; return 0; fi; ${passwd.name ? `printf '%s\\n' ${JSON.stringify(passwd.name)}; return 0` : 'return 2'} ;;
        ${cases}
      esac; }
      groupadd() { echo "groupadd $*"; }
      useradd() { if [[ "$1" == -D ]]; then echo HOME=/home; return; fi; echo "useradd $*"; created=true; }
      passwd() { echo "passwd $*" >&2; }
      chmod() { echo "chmod $*"; }
      ensure_service_account ${approve}
    `);
  };

  test('absent and not approved: stops and asks for the explicit flag, nothing created', () => {
    const result = account({ approve: 'false' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--create-service-account/u);
    assert.doesNotMatch(result.stdout, /groupadd|useradd/u);
  });

  test('absent and approved: creates the contract group and account (uid/gid 1001, /home/codexia, locked) in that order', () => {
    const result = account({ approve: 'true' });
    // /home/codexia does not exist on the test machine; if it does, the script refuses to overwrite it (checked below).
    if (fs.existsSync('/home/codexia')) { assert.equal(result.status, 2); return; }
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split('\n').filter(Boolean);
    assert.deepEqual(lines.slice(0, 2), ['groupadd --gid 1001 codexia',
      'useradd --uid 1001 --gid 1001 --home-dir /home/codexia --create-home --shell /bin/bash codexia']);
    assert.match(result.stderr, /passwd --lock codexia/u);
  });

  test('UID/GID or names held by another principal stop without changes; a different absolute HOME is derived', () => {
    for (const held of [
      { passwd: { uid: 'other:x:1001:1001::/home/other:/bin/sh' } },
      { group: { gid: 'othergrp:x:1001:' } },
      { group: { name: 'codexia:x:2000:' } },
      { passwd: { name: 'codexia:x:2000:2000::/home/codexia:/bin/bash' } },
    ]) {
      const result = account({ ...held, approve: 'true' });
      assert.equal(result.status, 2, JSON.stringify(held));
      assert.doesNotMatch(result.stdout, /groupadd|useradd|passwd --lock/u, JSON.stringify(held));
    }
    const alternateHome = account({ passwd: { name: 'codexia:x:1001:1001::/srv/elsewhere:/bin/bash' }, approve: 'false' });
    assert.equal(alternateHome.status, 0, alternateHome.stderr);
  });

  test('an existing account that matches the contract is kept unchanged', () => {
    const result = account({ passwd: { name: 'codexia:x:1001:1001:Codexia:/home/codexia:/bin/bash' }, approve: 'false' });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /groupadd|useradd/u);
  });
});

test('private operator checkout is handed off through a certified bundle, without service traversal of operator home', () => {
  const operator = path.join(scratch, 'operator private');
  const repository = path.join(operator, 'repo');
  const serviceHome = path.join(scratch, 'service home');
  const target = path.join(serviceHome, 'codexia');
  fs.mkdirSync(repository, { recursive: true });
  fs.mkdirSync(serviceHome, { recursive: true });
  fs.chmodSync(operator, 0o700);
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
  const git = (...args) => spawnSync('git', args, { cwd: repository, env: gitEnv, encoding: 'utf8' });
  assert.equal(git('init', '-q').status, 0);
  assert.equal(git('remote', 'add', 'origin', 'https://github.com/owner/codexia.git').status, 0);
  fs.writeFileSync(path.join(repository, 'source.txt'), 'certified source');
  assert.equal(git('add', 'source.txt').status, 0);
  assert.equal(git('commit', '-q', '-m', 'certified').status, 0);
  const head = git('rev-parse', 'HEAD').stdout.trim();
  assert.match(head, /^[a-f0-9]{40}$/u);
  const result = bash(`
    repo_root=${JSON.stringify(repository)}
    chown() { :; }
    sudo() {
      [[ "$1" == -u && "$2" == codexia && "$3" == -H ]] || return 1
      shift 3
      case " $* " in *"${JSON.stringify(repository).slice(1,-1)}"*) echo 'service accessed operator checkout' >&2; return 91;; esac
      command "$@"
    }
    clone_from_certified_bundle ${JSON.stringify(head)} ${JSON.stringify(target)}
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(target, 'source.txt'), 'utf8'), 'certified source');
  assert.equal(spawnSync('git', ['-C', target, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), head);
  assert.deepEqual(fs.readdirSync(serviceHome), ['codexia'], 'temporary source bundle is removed');
});

test('trusted checkout activation exchanges the complete old and new directories atomically', () => {
  const parent = path.join(scratch, 'atomic-checkout');
  const target = path.join(parent, 'codexia');
  const candidate = path.join(parent, 'candidate');
  const previous = path.join(parent, 'previous');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(candidate, { recursive: true });
  fs.writeFileSync(path.join(target, 'version'), 'old');
  fs.writeFileSync(path.join(candidate, 'version'), 'new');
  const result = bash(`SERVICE_ID=$(id -u) SERVICE_GID=$(id -g); activate_checkout ${JSON.stringify(candidate)} ${JSON.stringify(target)}`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(target, 'version'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(candidate, 'version'), 'utf8'), 'old');
});

test('trusted checkout update bundles only commits after the existing HEAD and preserves the GitHub origin', () => {
  const source = path.join(scratch, 'update-source');
  const home = path.join(scratch, 'update-home');
  const target = path.join(home, 'codexia');
  const candidate = path.join(home, 'candidate');
  const bundle = path.join(home, 'update.bundle');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
  const git = (...args) => spawnSync('git', args, { cwd: source, env: gitEnv, encoding: 'utf8' });
  assert.equal(git('init', '-q', '-b', 'main').status, 0);
  assert.equal(git('remote', 'add', 'origin', 'git@github.com:owner/codexia.git').status, 0);
  fs.writeFileSync(path.join(source, 'version'), 'old');
  assert.equal(git('add', '-A').status, 0);
  assert.equal(git('commit', '-q', '-m', 'old').status, 0);
  const oldHead = git('rev-parse', 'HEAD').stdout.trim();
  assert.equal(spawnSync('git', ['clone', '-q', source, target], { env: gitEnv }).status, 0);
  fs.writeFileSync(path.join(source, 'version'), 'new');
  assert.equal(git('commit', '-q', '-am', 'new').status, 0);
  const newHead = git('rev-parse', 'HEAD').stdout.trim();
  const result = bash(`
    SERVICE_HOME=${JSON.stringify(home)} SERVICE_ID=4501 repo_root=${JSON.stringify(source)}
    chown() { :; }
    sudo() { [[ "$1" == -u && "$2" == codexia && "$3" == -H ]] || return 1; shift 3; command "$@"; }
    update_from_certified_bundle ${JSON.stringify(target)} ${JSON.stringify(candidate)} ${JSON.stringify(newHead)} ${JSON.stringify(bundle)}
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(spawnSync('git', ['-C', candidate, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), newHead);
  assert.equal(spawnSync('git', ['-C', candidate, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).stdout.trim(), 'git@github.com:owner/codexia.git');
  assert.equal(fs.readFileSync(path.join(candidate, 'version'), 'utf8'), 'new');
  assert.equal(spawnSync('git', ['bundle', 'list-heads', bundle], { encoding: 'utf8' }).stdout.trim().startsWith(newHead), true);
  assert.notEqual(oldHead, newHead);

  assert.equal(spawnSync('git', ['-C', target, 'remote', 'set-url', 'origin', 'git@github.com:owner/codexia.git'], { encoding: 'utf8' }).status, 0);
  const failedUpdate = bash(`
    SERVICE_HOME=${JSON.stringify(home)} SERVICE_ID=$(id -u) SERVICE_GID=$(id -g) repo_root=${JSON.stringify(source)}
    sudo() { [[ "$1" == -u && "$2" == codexia && "$3" == -H ]] || return 1; shift 3; command "$@"; }
    install_frozen_dependencies() { return 1; }
    install_launcher() { return 99; }
    install_checkout_locked
  `);
  assert.equal(failedUpdate.status, 1);
  assert.equal(fs.readFileSync(path.join(target, 'version'), 'utf8'), 'old');
  assert.equal(spawnSync('git', ['-C', target, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), oldHead);
  assert.ok(fs.readdirSync(home).every(name => !name.startsWith('.codexia-source-update.')));

  assert.equal(git('checkout', '-q', '--detach', oldHead).status, 0);
  const olderCandidate = path.join(home, 'older-candidate');
  const olderBundle = path.join(home, 'older.bundle');
  const olderRelease = bash(`
    repo_root=${JSON.stringify(source)}
    sudo() { [[ "$1" == -u && "$2" == codexia && "$3" == -H ]] || return 1; shift 3; command "$@"; }
    update_from_certified_bundle ${JSON.stringify(candidate)} ${JSON.stringify(olderCandidate)} ${JSON.stringify(oldHead)} ${JSON.stringify(olderBundle)}
  `);
  assert.equal(olderRelease.status, 0, olderRelease.stderr);
  assert.equal(spawnSync('git', ['-C', olderCandidate, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), oldHead);
  assert.equal(fs.existsSync(olderBundle), false, 'already present objects need no bundle');
});

test('checkout lock opens O_NOFOLLOW with service ownership and the candidate swap is atomic', () => {
  const helper = path.join(here, 'checkout-lock-exec.py');
  const result = spawnSync('python3', ['-I', '-c', `
import fcntl, os, pathlib, runpy, stat, sys, tempfile
m = runpy.run_path(sys.argv[1])
with tempfile.TemporaryDirectory() as root:
    parent = pathlib.Path(root) / "state"
    parent.mkdir(mode=0o700)
    lock = parent / "host.lock"
    fd = m["open_service_lock"](lock, os.getuid(), os.getgid())
    info = os.fstat(fd)
    assert stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600
    try:
        other = os.open(lock, os.O_RDWR | os.O_NOFOLLOW)
        try:
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            raise AssertionError("host lock was not held")
        except BlockingIOError:
            pass
        os.close(other)
    finally:
        os.close(fd)
    swap_left, swap_right = parent / "left", parent / "right"
    swap_left.mkdir(); swap_right.mkdir()
    (swap_left / "value").write_text("new")
    (swap_right / "value").write_text("old")
    m["atomic_exchange"](swap_left, swap_right)
    assert (swap_right / "value").read_text() == "new"
    assert (swap_left / "value").read_text() == "old"
    victim = parent / "victim"
    victim.symlink_to(lock)
    try:
        m["open_service_lock"](victim, os.getuid(), os.getgid())
        raise AssertionError("symlink lock was followed")
    except OSError:
        pass
`, helper], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

describe('prepare-host main flow reaches the completion notice only after the host-lock child succeeds', () => {
  // The real install_checkout and main run; only host-dependent stages and the lock-holding launcher are replaced.
  const runMain = (launcherSource, mainArgs = '') => {
    const dir = fs.mkdtempSync(path.join(scratch, 'main-'));
    const home = path.join(dir, 'home');
    const launcherDir = path.join(dir, 'launcher');
    fs.mkdirSync(home);
    fs.mkdirSync(launcherDir);
    fs.writeFileSync(path.join(launcherDir, 'checkout-lock-exec.py'), launcherSource);
    return bash(`
      script_dir=${JSON.stringify(launcherDir)}
      SERVICE_HOME=${JSON.stringify(home)} SERVICE_ID=$(id -u) SERVICE_GID=$(id -g)
      check_platform() { :; }
      load_service_identity() { :; }
      ensure_original_sudo() { echo stage-sudo:$1; }
      install_distribution_packages() { echo stage-packages; }
      ensure_service_account() { echo stage-account; }
      install_toolchain() { echo stage-toolchain; }
      install_ansible() { echo stage-ansible; }
      sudo() { [[ "$1" == -u && "$2" == codexia && "$3" == -H ]] || return 1; shift 3; command "$@"; }
      main ${mainArgs}
    `);
  };
  const exitWith = code => `import sys\nprint("lock-holder-ran", file=sys.stderr)\nsys.exit(${code})\n`;

  test('success: the lock holder runs as a child and the next-step notice is printed once, after every stage', () => {
    const result = runMain(exitWith(0));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.match(/準備完了/gu).length, 1);
    assert.match(result.stdout, /codexia-bootstrap doctor/u);
    assert.match(result.stdout, /codexia-bootstrap run --release-tag/u);
    assert.ok(result.stdout.indexOf('stage-ansible') < result.stdout.indexOf('準備完了'));
    assert.match(result.stderr, /lock-holder-ran/u);
  });

  test('continued by install.sh: stages and the lock holder run but no manual next-step notice is printed', () => {
    const result = runMain(exitWith(0), '--installer-continues --create-service-account');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /stage-ansible/u);
    assert.doesNotMatch(result.stdout, /準備完了|codexia-bootstrap/u);
    assert.match(result.stderr, /lock-holder-ran/u);
  });

  test('failure: the child exit code is propagated and no completion notice is printed', () => {
    for (const code of [1, 2, 17]) {
      const result = runMain(exitWith(code));
      assert.equal(result.status, code);
      assert.doesNotMatch(result.stdout, /準備完了|codexia-bootstrap/u);
      assert.match(result.stderr, /lock-holder-ran/u);
    }
  });

  test('sudo-rs is switched to sudo.ws only with the explicit flag; sudo.ws is left untouched', () => {
    const main = runMain(exitWith(0), '--installer-continues --switch-sudo-ws');
    assert.equal(main.status, 0, main.stderr);
    assert.match(main.stdout, /stage-sudo:true/u);
    const refused = bash('sudo_is_rs() { return 0; }; update-alternatives() { echo SWITCHED; }; ensure_original_sudo false');
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /--switch-sudo-ws.*何も変更していない/u);
    assert.doesNotMatch(refused.stdout, /SWITCHED/u);
    const original = bash('sudo_is_rs() { return 1; }; update-alternatives() { echo SWITCHED; }; ensure_original_sudo false');
    assert.equal(original.status, 0, original.stderr);
    assert.doesNotMatch(original.stdout, /SWITCHED/u);
  });

  test('a launcher killed by a signal stops without the completion notice', () => {
    const result = runMain('import os, signal\nos.kill(os.getpid(), signal.SIGKILL)\n');
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /準備完了/u);
  });

  test('rerun: each run reports the state of that run (failure, success, success again)', () => {
    const failed = runMain(exitWith(2));
    assert.equal(failed.status, 2);
    assert.doesNotMatch(failed.stdout, /準備完了/u);
    for (let run = 0; run < 2; run += 1) {
      const ok = runMain(exitWith(0));
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /準備完了/u);
    }
  });
});

describe('privileges', () => {
  test('the script refuses to run unless started through sudo by a separate operator account', () => {
    const result = spawnSync('bash', [script], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /sudo|Ubuntu 26\.04|運用者/u);
  });
  test('an unknown argument is refused with the usage', () => {
    const result = spawnSync('bash', [script, '--force'], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /未知の引数/u);
  });
});


describe('R4 supervisor source binding', () => {
  const check = ({ operatorHead = 'a'.repeat(40), serviceHead = 'a'.repeat(40), operatorDirty = '', serviceDirty = '',
    operatorStatusFails = false, serviceStatusFails = false } = {}) =>
    bash(`
      SERVICE_HOME=/synthetic/service-home
      git() {
        case " \$* " in
          *" status "*) ${operatorStatusFails ? 'return 128' : `printf '%s' ${JSON.stringify(operatorDirty)}`} ;;
          *" rev-parse "*) printf '%s\\n' ${JSON.stringify(operatorHead)} ;;
        esac
      }
      sudo() {
        case " \$* " in
          *" status "*) ${serviceStatusFails ? 'return 128' : `printf '%s' ${JSON.stringify(serviceDirty)}`} ;;
          *" rev-parse "*) printf '%s\\n' ${JSON.stringify(serviceHead)} ;;
        esac
      }
      verify_run_sources
    `);
  test('clean operator and service checkout with identical SHA allows starting the supervisor', () => {
    const result = check();
    assert.equal(result.status, 0, result.stderr);
  });
  test('a different service commit or a dirty checkout stops before starting root supervisor code', () => {
    for (const case_ of [
      { serviceHead: 'b'.repeat(40) },
      { operatorDirty: ' M scripts/deployment/local/privilege-supervisor.py' },
      { serviceDirty: ' M scripts/deployment/local/bootstrap.mjs' },
      { operatorStatusFails: true },
      { serviceStatusFails: true },
    ]) {
      const result = check(case_);
      assert.equal(result.status, 2, JSON.stringify(case_));
      assert.match(result.stderr, /チェックアウト|commit|Git status/u);
    }
  });
});

test('root reads an operator-owned checkout as its owner, never loosening Git ownership protection', { skip: process.getuid?.() !== 0 || !fs.existsSync('/usr/bin/sudo') }, () => {
  const holder = fs.mkdtempSync(path.join(scratch, 'owned-'));
  fs.chmodSync(scratch, 0o755);
  fs.chmodSync(holder, 0o755);
  const repository = path.join(holder, 'repo');
  fs.mkdirSync(repository);
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
  const git = (...args) => spawnSync('git', args, { cwd: repository, env: gitEnv, encoding: 'utf8' });
  assert.equal(git('init', '-q').status, 0);
  assert.equal(git('remote', 'add', 'origin', 'https://github.com/owner/codexia.git').status, 0);
  fs.writeFileSync(path.join(repository, 'source.txt'), 'certified source');
  assert.equal(git('add', 'source.txt').status, 0);
  assert.equal(git('commit', '-q', '-m', 'certified').status, 0);
  const head = git('rev-parse', 'HEAD').stdout.trim();
  const owner = 65534; // nobody: a non-root owner that exists on Ubuntu and Debian
  assert.equal(spawnSync('chown', ['-R', String(owner), repository]).status, 0);
  const plain = spawnSync('git', ['-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  assert.notEqual(plain.status, 0, 'precondition: plain root Git refuses the operator-owned checkout');
  assert.match(plain.stderr, /dubious ownership/u);
  const result = bash(`
    repo_root=${JSON.stringify(repository)}
    [[ "$(operator_git rev-parse --verify HEAD)" == ${JSON.stringify(head)} ]]
    [[ -z "$(operator_git status --porcelain --untracked-files=all)" ]]
    [[ "$(operator_git remote get-url origin)" == https://github.com/owner/codexia.git ]]
    staging="$(mktemp -d)"
    operator_git bundle create - HEAD > "$staging/source.bundle"
    verify_bundle "$staging"
    rm -rf "$staging"
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(spawnSync('git', ['config', '--system', '--get-all', 'safe.directory'], { encoding: 'utf8' }).stdout.includes(repository), false);
  assert.equal(spawnSync('git', ['config', '--global', '--get-all', 'safe.directory'], { encoding: 'utf8' }).stdout.includes(repository), false);
});
