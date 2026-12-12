#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
// Bootstrap .deb生成入口。ローカル・PR・正式公開で同じ入口を使う。
// 使い方: node scripts/deployment/package/build-deb.mjs --version <SemVer> --out <dir> [--node-cache <dir>]
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const here = path.join(root, 'scripts/deployment/package');
const prefix = 'usr/lib/codexia-bootstrap';
const entries = ['scripts/deployment/local/bootstrap.mjs', 'deploy/ansible/lifecycle.mjs', 'scripts/deployment/admission/validate.mjs'];
// 実行時にrepositoryRoot相対で読む資産。JS以外の閉包はここだけが定義する。
const assets = [
  'deploy/ansible',
  'deploy/backup',
  'deploy/postgres',
  'packages/persistence-postgres/schema',
  'deploy/cloudflare',
  'deploy/opentofu',
  'deploy/quadlet',
  'deploy/systemd',
  'deploy/product-contract.json',
  'deploy/update-compatibility.json', 'package.json',
  'deploy/release-impact-paths.json',
  'packages/api/src/auth-schema.ts',
  'packages/api/package.json',
  'packages/http-contract/src/main.tsp',
  'app/package.json',
  'edge/frontend/wrangler.jsonc',
  'scripts/deployment/local/prestart-pins.json',
  'scripts/deployment/local/privilege-supervisor.py', 'scripts/shared/python-env.sh', 'deploy/ansible/requirements.txt',
  'scripts/deployment/lifecycle/runtime-continuity.policy.json',
];

// ESM単一ファイル化すると、各モジュールの「直接実行時のみ」判定（process.argv[1]とimport.meta.urlの比較）が全て真になる。
// 入口以外では常に偽へ置換する（外側の括弧を数えて条件式だけを置換）。
const guardPattern = /\bif\s*\(\s*process\.argv\[1\]/g;
// 入口は束ねごとに異なる。各束ねの入口だけを残し、他の束ねの入口を含む全モジュールの判定を偽にする。
const disableMainGuards = entry => ({
  name: 'disable-main-guards',
  setup(b) {
    b.onLoad({ filter: /\.mjs$/ }, args => {
      if (args.path.includes('node_modules') || args.path === path.join(root, entry)) return null;
      let text = readFileSync(args.path, 'utf8');
      // edge/frontendは別のpnpm lockfileを持つ。ソースは遅延requireで解決するため、束ねる際だけ静的に解決できるimportへ置換する。
      text = text.replace(/createRequire\(new URL\('\.\.\/\.\.\/\.\.\/edge\/frontend\/package\.json', import\.meta\.url\)\)\('mime-types'\)/u, "(await import('mime-types'))");
      for (const match of [...text.matchAll(guardPattern)].reverse()) {
        const open = text.indexOf('(', match.index);
        let depth = 0,
          close = open;
        for (; close < text.length; close++) {
          if (text[close] === '(') depth++;
          else if (text[close] === ')' && --depth === 0) break;
        }
        if (text.slice(open, close + 1).includes('import.meta.url')) text = `${text.slice(0, open)}(false)${text.slice(close + 1)}`;
      }
      return { contents: text, loader: 'js' };
    });
  },
});

const { values } = parseArgs({ options: { version: { type: 'string' }, out: { type: 'string' } } });
if (!/^\d+\.\d+\.\d+(~pr\d+)?$/.test(values.version ?? '') || !values.out) throw new Error("--version <SemVer> と --out <dir> が必要");

const pins = JSON.parse(readFileSync(path.join(root, 'scripts/deployment/local/prestart-pins.json'), 'utf8'));
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// 固定版の公式配布物だけを受け付け、取得した全バイトのSHA-256を固定値と照合してから、ファイルへ書かずにtarへ渡す。
async function pinnedArchive(name, pin, url) {
  if (pin.url !== url || !/^[0-9a-f]{64}$/.test(pin.sha256)) throw new Error(`prestart-pins.jsonの${name}固定値が公式配布物の形式ではない`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${name}取得失敗: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== pin.sha256) throw new Error(`${name}配布物のsha256が固定値と一致しない`);
  return bytes;
}
const nodeArchive = await pinnedArchive('node', pins.node, `https://nodejs.org/dist/v${pins.node.version}/node-v${pins.node.version}-linux-x64.tar.xz`);
const ghArchive = await pinnedArchive('gh', pins.gh, `https://github.com/cli/cli/releases/download/v${pins.gh.version}/gh_${pins.gh.version}_linux_amd64.tar.gz`);

const stage = mkdtempSync(path.join(out, '.stage-'));
const install = path.join(stage, prefix);
mkdirSync(path.join(install, 'node'), { recursive: true });
// cf-runtimeがnpm-cli.jsを使うためbin/nodeとlib/node_modules/npmだけを残す。
execFileSync('tar', ['-xJf', '-', '-C', path.join(install, 'node'), '--strip-components=1', '--wildcards', '*/bin/node', '*/lib/node_modules/npm', '*/LICENSE'], {
  input: nodeArchive,
});
for (const asset of assets) cpSync(path.join(root, asset), path.join(install, asset), { recursive: true });
mkdirSync(path.join(install, 'gh'));
execFileSync('tar', ['-xzf', '-', '-C', path.join(install, 'gh'), '--strip-components=1', '--wildcards', '*/bin/gh', '*/LICENSE'], { input: ghArchive });
mkdirSync(path.join(install, 'bin'));
symlinkSync('../gh/bin/gh', path.join(install, 'bin/gh'));
// Ansibleは導入入口が既存のpython-env.shで /opt/codexia/ansible に導入する（版固定・root所有）。
symlinkSync('/opt/codexia/ansible/bin/ansible-playbook', path.join(install, 'bin/ansible-playbook'));
for (const entry of entries) {
  await build({
    entryPoints: [path.join(root, entry)],
    outfile: path.join(install, entry),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    nodePaths: [path.join(root, 'edge/frontend/node_modules')],
      logLevel: 'warning',
    plugins: [disableMainGuards(entry)],
  });
}
// Ansibleが repo_root 相対で読む資産が全て同梱されていることをビルド時に確認する（実行時の欠落を新規VMで初めて知らない）。
for (const playbook of readdirSync(path.join(root, 'deploy/ansible')).filter(name => name.endsWith('.yml'))) {
  const text = readFileSync(path.join(root, 'deploy/ansible', playbook), 'utf8');
  for (const match of text.matchAll(/repo_root(?: \}\}|\s*\+\s*')\/([A-Za-z0-9_./-]+)/g)) {
    const reference = match[1].replace(/\/$/, '');
    if (!existsSync(path.join(install, reference))) throw new Error(`同梱されていない実行時資産: ${reference}（${playbook}）`);
  }
}
mkdirSync(path.join(stage, 'usr/bin'), { recursive: true });
copyFileSync(path.join(here, 'bin/codexia-bootstrap'), path.join(stage, 'usr/bin/codexia-bootstrap'));
chmodSync(path.join(stage, 'usr/bin/codexia-bootstrap'), 0o755);
copyFileSync(path.join(here, 'host-lock-guard.py'), path.join(stage, prefix, 'host-lock-guard.py'));
chmodSync(path.join(stage, prefix, 'host-lock-guard.py'), 0o755);
mkdirSync(path.join(stage, 'DEBIAN'));
// dpkg --verify が整合性（欠落・改変）を判定できるよう通常ファイルのmd5sumsを同梱する。
const sums = execFileSync('find', ['usr', '-type', 'f', '-print0'], { cwd: stage }).toString().split('\0').filter(Boolean).sort();
writeFileSync(path.join(stage, 'DEBIAN/md5sums'), sums.map(file => `${createHash('md5').update(readFileSync(path.join(stage, file))).digest('hex')}  ${file}`).join('\n') + '\n');
for (const script of ['preinst', 'prerm']) {
  copyFileSync(path.join(here, 'debian', script), path.join(stage, 'DEBIAN', script));
  chmodSync(path.join(stage, 'DEBIAN', script), 0o755);
}
writeFileSync(
  path.join(stage, 'DEBIAN/control'),
  [
    'Package: codexia-bootstrap',
    `Version: ${values.version}`,
    'Section: admin',
    'Priority: optional',
    'Architecture: amd64',
    'Maintainer: Codexia <noreply@codexia.invalid>',
    'Depends: ca-certificates, util-linux, python3, git',
    'Description: Codexia Bootstrap CLI',
    ' Ubuntu 26.04 amd64 専用の初回配備CLI。固定版Node.jsを同梱する。',
    '',
  ].join('\n'),
);
const deb = path.join(out, `codexia-bootstrap_${values.version}_amd64.deb`);
// 所有者をrootに固定し、時刻をSOURCE_DATE_EPOCHで固定する。
execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', stage, deb], {
  env: { ...process.env, SOURCE_DATE_EPOCH: process.env.SOURCE_DATE_EPOCH ?? '0' },
});
rmSync(stage, { recursive: true, force: true });
console.log(deb);
