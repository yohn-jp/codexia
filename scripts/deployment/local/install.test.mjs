import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'install.sh');
const source = fs.readFileSync(script, 'utf8');
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
  GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

let scratch;
let remote;
let mainSha;
let nextSha;
let sideSha;
before(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cxinstall-'));
  remote = path.join(scratch, 'github', 'owner', 'codexia.git');
  const work = path.join(scratch, 'work');
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  fs.mkdirSync(work);
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: work, env: gitEnv, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'source.txt'), 'one');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  mainSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'side');
  fs.writeFileSync(path.join(work, 'source.txt'), 'side');
  git('commit', '-q', '-am', 'side');
  sideSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  fs.writeFileSync(path.join(work, 'source.txt'), 'two');
  git('commit', '-q', '-am', 'two');
  nextSha = git('rev-parse', 'HEAD');
  git('clone', '-q', '--bare', work, remote);
});
after(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

/** Sources the script's functions (main is not invoked); the operator runs Git directly and GitHub is a local mirror. */
const bash = (body, extra = {}) => spawnSync('bash', ['-c', `set -euo pipefail
source ${JSON.stringify(script)}
operator_uid="$(id -u)"
operator_home=${JSON.stringify(extra.home ?? scratch)}
operator=fixture
repository=owner/codexia
checkout="$operator_home/codexia"
as_operator() { env -i HOME="$operator_home" PATH="$PATH" GIT_TERMINAL_PROMPT=0 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \\
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://${path.join(scratch, 'github')}/.insteadOf" GIT_CONFIG_VALUE_0=https://github.com/ "$@"; }
${body}`], { encoding: 'utf8', cwd: scratch });

const freshHome = name => { const home = path.join(scratch, name); fs.mkdirSync(home); return home; };

describe('arguments', () => {
  test('repository must be <owner>/codexia; credentials, URLs and other names stop before any change', () => {
    for (const bad of ['', 'owner/other', 'https://github.com/owner/codexia', 'user:token@owner/codexia', '../codexia', 'owner/codexia/x']) {
      const result = bash(`parse_arguments --repository ${JSON.stringify(bad)}`);
      assert.equal(result.status, 2, `${bad}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /--repository <owner>\/codexia/u);
    }
    const missing = bash('repository=; parse_arguments');
    assert.equal(missing.status, 2);
  });
  test('good arguments are consumed and the rest is passed to the Bootstrap run unchanged', () => {
    const result = bash(`parse_arguments --repository owner/codexia --release-tag bootstrap-v1.2.3 --public-origin https://x.example --management-hostname ssh.example
      printf '%s|%s|%s\\n' "$repository" "$release_tag" "\${passthrough[*]}"`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'owner/codexia|bootstrap-v1.2.3|--public-origin https://x.example --management-hostname ssh.example');
  });
});

describe('Release resolution', () => {
  const releases = [
    { tag_name: 'backend-v1', draft: false, prerelease: false, assets: [] },
    { tag_name: 'bootstrap-v9', draft: true, prerelease: false, assets: [{ name: 'bootstrap-release.json' }] },
    { tag_name: 'bootstrap-v8', draft: false, prerelease: true, assets: [{ name: 'bootstrap-release.json' }] },
    { tag_name: 'bootstrap-v7', draft: false, prerelease: false, assets: [{ name: 'frontend.zip' }] },
    { tag_name: 'bootstrap-v6', draft: false, prerelease: false, assets: [{ name: 'bootstrap-release.json' }] },
    { tag_name: 'bootstrap-v5', draft: false, prerelease: false, assets: [{ name: 'bootstrap-release.json' }] },
  ];
  test('the newest public bootstrap Release with a manifest is selected (drafts, prereleases and other families skipped)', () => {
    const result = bash(`fetch_text() { printf '%s' ${JSON.stringify(JSON.stringify(releases))}; }
      resolve_release_tag; printf '%s' "$release_tag"`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'bootstrap-v6');
  });
  test('a full page of Backend releases does not hide the latest Bootstrap; a later API failure stops', () => {
    const page = JSON.stringify(Array(100).fill(releases[0]));
    for (const second of [`printf '%s' '${JSON.stringify(releases)}'`, 'return 22']) {
      const result = bash(`fetch_text() {
        case "$1" in
          *'page=1') printf '%s' '${page}' ;;
          *'page=2') ${second} ;;
          *) return 1 ;;
        esac
      }
      resolve_release_tag; printf '%s' "$release_tag"`);
      assert.equal(result.status, second === 'return 22' ? 2 : 0, result.stderr);
      assert.equal(result.stdout, second === 'return 22' ? '' : 'bootstrap-v6');
    }
  });
  test('no public Release, API failure and malformed JSON stop with a next action', () => {
    for (const body of ['printf "[]"', 'return 22', 'printf "not json"']) {
      const result = bash(`fetch_text() { ${body}; }; resolve_release_tag`);
      assert.equal(result.status, 2, body);
      assert.match(result.stderr, /公開Bootstrap Releaseを取得できない/u);
    }
  });
  test('only a 40-hex mainSha is accepted from the manifest', () => {
    const ok = bash(`fetch_text() { printf '{"mainSha":"${mainSha}"}'; }; release_tag=bootstrap-v1; fetch_main_sha`);
    assert.equal(ok.stdout.trim(), mainSha);
    for (const body of ['{"mainSha":"HEAD"}', '{"mainSha":"ABCDEF"}', '{}', `{"mainSha":"${mainSha.toUpperCase()}"}`]) {
      const bad = bash(`fetch_text() { printf '%s' '${body}'; }; release_tag=bootstrap-v1; fetch_main_sha`);
      assert.equal(bad.status, 2, body);
    }
  });
});

test('first-stage APT only installs missing packages, including CA certificates', () => {
  const result = bash(`
    dpkg-query() {
      case "$*" in *ca-certificates) return 1 ;; esac
      printf 'install ok installed'
    }
    apt-get() { printf 'apt %s\\n' "$*"; }
    ensure_download_packages
    dpkg-query() { printf 'install ok installed'; }
    ensure_download_packages
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('apt ')), [
    'apt update -qq',
    'apt install -y -qq --no-install-recommends ca-certificates',
  ]);
});

describe('the README one-liner', () => {
  test('a download failure ends non-zero even when the caller shell has no pipefail', () => {
    const readme = fs.readFileSync(path.join(here, 'README.md'), 'utf8');
    const line = /^sudo (bash -c '.*install\.sh \| bash -s -- .*')$/mu.exec(readme)?.[1];
    assert.ok(line, 'README has the one-liner');
    const unreachable = line.replace(/https:\/\/raw\.githubusercontent\.com\/\S+install\.sh/u, 'http://127.0.0.1:9/install.sh');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-c', unreachable], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.notEqual(result.status, 0, result.stderr);
  });
});

describe('the operator checkout', () => {
  test('a fresh checkout is cloned from the public URL, detached at the certified SHA, with no temporary directory left', () => {
    const home = freshHome('fresh');
    const result = bash(`prepare_operator_checkout ${mainSha}; trap - EXIT`, { home });
    assert.equal(result.status, 0, result.stderr);
    const head = spawnSync('git', ['-C', path.join(home, 'codexia'), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    assert.equal(head, mainSha);
    assert.equal(fs.readFileSync(path.join(home, 'codexia', 'source.txt'), 'utf8'), 'one');
    assert.deepEqual(fs.readdirSync(home), ['codexia']);
  });
  test('a commit that is not in main history (e.g. only a fork-network or side branch commit) is refused and leaves nothing behind', () => {
    const home = freshHome('side');
    const result = bash(`trap cleanup EXIT; prepare_operator_checkout ${sideSha}`, { home });
    assert.equal(result.status, 2, result.stdout);
    assert.match(result.stderr, /履歴上にない|存在しない/u);
    assert.deepEqual(fs.readdirSync(home), [], 'the half-made clone is removed');
  });
  test('a missing SHA is refused', () => {
    const home = freshHome('missing');
    const result = bash(`trap cleanup EXIT; prepare_operator_checkout ${'1'.repeat(40)}`, { home });
    assert.equal(result.status, 2);
    assert.deepEqual(fs.readdirSync(home), []);
  });
  test('rerun on a clean checkout advances it to the new certified SHA and is idempotent', () => {
    const home = freshHome('update');
    assert.equal(bash(`prepare_operator_checkout ${mainSha}; trap - EXIT`, { home }).status, 0);
    for (let run = 0; run < 2; run += 1) {
      const result = bash(`prepare_operator_checkout ${nextSha}; trap - EXIT`, { home });
      assert.equal(result.status, 0, result.stderr);
    }
    assert.equal(spawnSync('git', ['-C', path.join(home, 'codexia'), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), nextSha);
  });
  test('a dirty checkout is not changed', () => {
    const home = freshHome('dirty');
    assert.equal(bash(`prepare_operator_checkout ${mainSha}; trap - EXIT`, { home }).status, 0);
    fs.writeFileSync(path.join(home, 'codexia', 'local-note.txt'), 'mine');
    const result = bash(`prepare_operator_checkout ${nextSha}; trap - EXIT`, { home });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /未コミット/u);
    assert.equal(spawnSync('git', ['-C', path.join(home, 'codexia'), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), mainSha);
    assert.equal(fs.readFileSync(path.join(home, 'codexia', 'local-note.txt'), 'utf8'), 'mine');
  });
  test('another repository, a symbolic link and a non-Git directory are not changed', () => {
    const other = freshHome('other');
    assert.equal(bash(`prepare_operator_checkout ${mainSha}; trap - EXIT`, { home: other }).status, 0);
    spawnSync('git', ['-C', path.join(other, 'codexia'), 'remote', 'set-url', 'origin', 'https://github.com/someone/codexia.git']);
    const different = bash(`prepare_operator_checkout ${nextSha}; trap - EXIT`, { home: other });
    assert.equal(different.status, 2);
    assert.match(different.stderr, /repositoryが/u);
    const linked = freshHome('linked');
    fs.symlinkSync(other, path.join(linked, 'codexia'));
    assert.equal(bash(`prepare_operator_checkout ${nextSha}; trap - EXIT`, { home: linked }).status, 2);
    const plain = freshHome('plain');
    fs.mkdirSync(path.join(plain, 'codexia'));
    assert.equal(bash(`prepare_operator_checkout ${nextSha}; trap - EXIT`, { home: plain }).status, 2);
    assert.deepEqual(fs.readdirSync(path.join(plain, 'codexia')), []);
  });
  test('interrupting the clone removes the half-made checkout', () => {
    const home = freshHome('interrupt');
    const result = bash(`as_operator() { env -i HOME="$operator_home" PATH="$PATH" "$@"; }
      git() { if [[ "$1" == clone ]]; then mkdir -p "\${@: -1}"; kill -TERM $$; sleep 2; fi; command git "$@"; }
      export -f git
      trap cleanup EXIT
      prepare_operator_checkout ${mainSha}`, { home });
    assert.notEqual(result.status, 0);
    assert.deepEqual(fs.readdirSync(home), []);
  });
  test('as root, an operator-owned checkout is read as its owner (no dubious ownership, no safe.directory)', { skip: process.getuid?.() !== 0 || !fs.existsSync('/usr/bin/sudo') }, () => {
    const home = freshHome('owned');
    assert.equal(bash(`prepare_operator_checkout ${mainSha}; trap - EXIT`, { home }).status, 0);
    fs.writeFileSync(path.join(home, 'codexia', 'local-note.txt'), 'mine');
    fs.chmodSync(scratch, 0o755);
    fs.chmodSync(home, 0o755);
    assert.equal(spawnSync('chown', ['-R', '65534', home]).status, 0);
    const result = spawnSync('bash', ['-c', `set -euo pipefail
      source ${JSON.stringify(script)}
      operator_uid=65534; operator_home=${JSON.stringify(home)}; repository=owner/codexia; checkout="$operator_home/codexia"
      prepare_operator_checkout ${nextSha}`], { encoding: 'utf8', cwd: scratch });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /未コミット/u, 'the dirty state was observed through the owner, not refused by Git ownership protection');
    assert.doesNotMatch(result.stderr, /dubious ownership|Git statusを確認できない/u);
  });
});

describe('the pre-Node service account approval', () => {
  const run = (answer, extra = '') => {
    const tty = path.join(scratch, `tty-${Math.random().toString(16).slice(2)}`);
    fs.writeFileSync(tty, answer);
    const result = bash(`getent() { return 2; }
      approval_tty=${JSON.stringify(tty)}
      mkdir -p "$checkout/deploy"
      printf '{"serviceUid":1001,"serviceGid":1001}' > "$checkout/deploy/product-contract.json"
      ${extra}
      decide_service_account
      printf 'create_account=%s\\n' "$create_account"`, { home: freshHome(`approve-${Math.random().toString(16).slice(2)}`) });
    return { result, shown: fs.readFileSync(tty, 'utf8') };
  };
  test('the screen states what is created, what is not changed, the consequence of declining and how to resume', () => {
    const { result, shown } = run('y\n');
    assert.equal(result.status, 0, result.stderr);
    for (const phrase of ['アカウント codexia', 'uid/gid 1001/1001', 'パスワードロック', '/opt/codexia', 'sshd・authorized_keys・firewall',
      '既存unit・データ・State・秘密', 'sudoers', '承認しない場合', '同じ一行の再実行', '[y/N]']) {
      assert.ok(shown.includes(phrase), phrase);
    }
    assert.match(result.stdout, /create_account=true/u);
  });
  test('Enter, any other answer and end of input all decline: nothing is approved and the run stops with the resume hint', () => {
    for (const answer of ['\n', 'n\n', 'yess\n', '']) {
      const { result } = run(answer);
      assert.equal(result.status, 2, JSON.stringify(answer));
      assert.doesNotMatch(result.stdout, /create_account=true/u);
      assert.match(result.stderr, /承認されなかった.*作成していない.*同じ一行を再実行/u);
    }
  });
  test('an existing account or an explicit flag asks nothing', () => {
    const existing = bash('getent() { return 0; }; approval_tty=/nonexistent/tty; decide_service_account; echo ok');
    assert.equal(existing.status, 0, existing.stderr);
    const flagged = bash('getent() { return 2; }; approval_tty=/nonexistent/tty; create_account=true; decide_service_account; echo ok');
    assert.equal(flagged.status, 0, flagged.stderr);
  });
  test('sudo-rs needs a default-No approval before the switch flag is passed; sudo.ws or the flag asks nothing', () => {
    const ask = answer => bash(`/usr/bin/sudo() { echo "sudo-rs 0.2"; }; approval_tty=/dev/stdin; decide_sudo_provider <<<${JSON.stringify(answer)}; echo switch=$switch_sudo`);
    assert.match(ask('y').stdout, /switch=true/u);
    for (const answer of ['', 'n', 'yess']) {
      const result = ask(answer);
      assert.equal(result.status, 2, JSON.stringify(answer));
      assert.match(result.stderr, /承認されなかった.*sudoは変更していない/u);
    }
    assert.match(bash('/usr/bin/sudo() { echo "Sudo version 1.9"; }; approval_tty=/nonexistent/tty; decide_sudo_provider; echo switch=$switch_sudo').stdout, /switch=false/u);
    assert.match(bash('/usr/bin/sudo() { echo "sudo-rs 0.2"; }; approval_tty=/nonexistent/tty; switch_sudo=true; decide_sudo_provider; echo switch=$switch_sudo').stdout, /switch=true/u);
  });
  test('the screen is plain text: no escape or control characters, no colour, whatever NO_COLOR/TERM say', () => {
    for (const env of [{}, { NO_COLOR: '1' }, { TERM: 'dumb' }]) {
      const result = spawnSync('bash', ['-c', `source ${JSON.stringify(script)}; approval_screen 1001 1001`], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /[\u0000-\u0008\u000b-\u001f\u007f]/u);
    }
  });
  test('values from the contract are validated before they reach the terminal', () => {
    for (const bad of [['10;1', '1001'], ['1001', '$(id)'], ['1001', '\u001b[31m']]) {
      const result = spawnSync('bash', ['-c', `source ${JSON.stringify(script)}; approval_screen "$1" "$2"`, '_', ...bad], { encoding: 'utf8' });
      assert.equal(result.status, 2, bad.join());
      assert.equal(result.stdout, '');
    }
  });
  test('install.sh hands the continuation to itself: prepare-host gets --installer-continues and install.sh prints the one completion line', () => {
    assert.match(source, /flags=\(--installer-continues\)/u);
    assert.equal(source.match(/事前準備が完了した/gu).length, 1);
  });
});
