#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
// Bootstrap .deb生成入口。ローカル・PR・正式公開で同じ入口を使う。
// 使い方: node scripts/deployment/package/build-deb.mjs --version <SemVer> --out <dir>
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const here = path.join(root, 'scripts/deployment/package');
const prefix = 'usr/lib/codexia-bootstrap';
// 実行時にrepositoryRoot相対で読む資産と、Bootstrapが参照する既存のソース。既存の責務境界であるディレクトリ単位で、素のファイルのまま同梱する。
const assets = [
  'deploy',
  'scripts/deployment',
  'scripts/infrastructure',
  'scripts/github',
  'scripts/release',
  'scripts/shared',
  'scripts/verification/infrastructure',
  'scripts/ci/evidence',
  'packages/persistence-postgres/schema',
  'package.json',
  'packages/api/src/auth-schema.ts',
  'packages/api/package.json',
  'packages/http-contract/src/main.tsp',
  'app/package.json',
  'edge/frontend/wrangler.jsonc',
];
const keep = source => !/(^|\/)node_modules(\/|$)/u.test(source) && !/\.test\.(mjs|py)$/u.test(source);
// 第三者の依存だけを、同梱する node_modules として単一ファイルにする（ソースは変換しない）。
const vendored = ['@clack/prompts', '@zip.js/zip.js'];

const { values } = parseArgs({ options: { version: { type: 'string' }, out: { type: 'string' } } });
if (!/^\d+\.\d+\.\d+(~pr\d+)?$/.test(values.version ?? '') || !values.out) throw new Error('--version <SemVer> と --out <dir> が必要');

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
const nodeArchive = await pinnedArchive(
  'node',
  pins.node,
  `https://nodejs.org/dist/v${pins.node.version}/node-v${pins.node.version}-linux-x64.tar.xz`,
);
const ghArchive = await pinnedArchive(
  'gh',
  pins.gh,
  `https://github.com/cli/cli/releases/download/v${pins.gh.version}/gh_${pins.gh.version}_linux_amd64.tar.gz`,
);

const stage = mkdtempSync(path.join(out, '.stage-'));
const install = path.join(stage, prefix);
mkdirSync(path.join(install, 'node'), { recursive: true });
// cf-runtimeがnpm-cli.jsを使うためbin/nodeとlib/node_modules/npmだけを残す。
execFileSync(
  'tar',
  [
    '-xJf',
    '-',
    '-C',
    path.join(install, 'node'),
    '--strip-components=1',
    '--wildcards',
    '*/bin/node',
    '*/lib/node_modules/npm',
    '*/LICENSE',
  ],
  {
    input: nodeArchive,
  },
);
for (const asset of assets) cpSync(path.join(root, asset), path.join(install, asset), { recursive: true, filter: keep });
mkdirSync(path.join(install, 'gh'));
execFileSync('tar', ['-xzf', '-', '-C', path.join(install, 'gh'), '--strip-components=1', '--wildcards', '*/bin/gh', '*/LICENSE'], {
  input: ghArchive,
});
mkdirSync(path.join(install, 'bin'));
symlinkSync('../gh/bin/gh', path.join(install, 'bin/gh'));
// Ansibleは `sudo codexia-bootstrap run` の起動前提の準備が既存のpython-env.shで /opt/codexia/ansible に導入する（版固定・root所有）。
symlinkSync('/opt/codexia/ansible/bin/ansible-playbook', path.join(install, 'bin/ansible-playbook'));
for (const name of vendored) {
  const directory = path.join(install, 'node_modules', name);
  await build({
    stdin: { contents: `export * from '${name}';`, resolveDir: path.join(root, 'scripts/ci/evidence') },
    outfile: path.join(directory, 'index.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    logLevel: 'warning',
  });
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, type: 'module', exports: './index.mjs' }));
}
mkdirSync(path.join(stage, 'usr/bin'), { recursive: true });
copyFileSync(path.join(here, 'bin/codexia-bootstrap'), path.join(stage, 'usr/bin/codexia-bootstrap'));
chmodSync(path.join(stage, 'usr/bin/codexia-bootstrap'), 0o755);
mkdirSync(path.join(stage, 'DEBIAN'));
// dpkg --verify が整合性（欠落・改変）を判定できるよう通常ファイルのmd5sumsを同梱する。
const sums = execFileSync('find', ['usr', '-type', 'f', '-print0'], { cwd: stage }).toString().split('\0').filter(Boolean).sort();
writeFileSync(
  path.join(stage, 'DEBIAN/md5sums'),
  sums
    .map(
      file =>
        `${createHash('md5')
          .update(readFileSync(path.join(stage, file)))
          .digest('hex')}  ${file}`,
    )
    .join('\n') + '\n',
);
const hostLockGuard = readFileSync(path.join(here, 'host-lock-guard.sh'), 'utf8');
for (const script of ['preinst', 'prerm']) {
  const hook = readFileSync(path.join(here, 'debian', script), 'utf8');
  writeFileSync(path.join(stage, 'DEBIAN', script), hook + hostLockGuard + 'codexia_assert_host_lock_free\n', { mode: 0o755 });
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
    'Depends: ca-certificates, curl, util-linux, python3, git',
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
