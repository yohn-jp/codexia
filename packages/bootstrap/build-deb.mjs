#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
// Bootstrap .deb生成入口。ローカル・PR・正式公開で同じ入口を使う。
// 使い方: node packages/bootstrap/build-deb.mjs --version <SemVer> --out <dir> [--node-cache <dir>]
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const here = path.join(root, 'packages/bootstrap');
const prefix = 'usr/lib/codexia-bootstrap';
const entries = ['scripts/deployment/local/bootstrap.mjs', 'deploy/ansible/lifecycle.mjs'];
// 実行時にrepositoryRoot相対で読む資産。JS以外の閉包はここだけが定義する。
const assets = [
  'deploy/ansible',
  'deploy/cloudflare',
  'deploy/opentofu',
  'deploy/quadlet',
  'deploy/systemd',
  'deploy/product-contract.json',
  'deploy/update-compatibility.json',
  'deploy/release-impact-paths.json',
  'packages/api/src/auth-schema.ts',
  'packages/api/package.json',
  'packages/http-contract/src/main.tsp',
  'app/package.json',
  'edge/frontend/wrangler.jsonc',
  'scripts/deployment/local/prestart-pins.json',
  'scripts/deployment/lifecycle/runtime-continuity.policy.json',
];

// ESM単一ファイル化すると、各モジュールの「直接実行時のみ」判定（process.argv[1]とimport.meta.urlの比較）が全て真になる。
// 入口以外では常に偽へ置換する（外側の括弧を数えて条件式だけを置換）。
const guardPattern = /\bif\s*\(\s*process\.argv\[1\]/g;
const disableMainGuards = {
  name: 'disable-main-guards',
  setup(b) {
    b.onLoad({ filter: /\.mjs$/ }, args => {
      if (args.path.includes('node_modules') || entries.some(entry => args.path === path.join(root, entry))) return null;
      let text = readFileSync(args.path, 'utf8');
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
};

const { values } = parseArgs({ options: { version: { type: 'string' }, out: { type: 'string' }, 'node-cache': { type: 'string' } } });
if (!/^\d+\.\d+\.\d+$/.test(values.version ?? '') || !values.out) throw new Error('--version <SemVer> と --out <dir> が必要');

const pins = JSON.parse(readFileSync(path.join(root, 'scripts/deployment/local/prestart-pins.json'), 'utf8'));
const nodeCache = path.resolve(values['node-cache'] ?? path.join(tmpdir(), 'codexia-bootstrap-node-cache'));
mkdirSync(nodeCache, { recursive: true });
const archive = path.join(nodeCache, `node-${pins.node.version}-${pins.node.sha256}.tar.xz`);
if (!existsSync(archive)) {
  const response = await fetch(pins.node.url);
  if (!response.ok) throw new Error(`Node.js取得失敗: ${response.status}`);
  writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
}
if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== pins.node.sha256) {
  rmSync(archive);
  throw new Error('Node.js配布物のsha256が固定値と一致しない');
}

const stage = mkdtempSync(path.join(tmpdir(), 'codexia-deb-'));
const install = path.join(stage, prefix);
mkdirSync(path.join(install, 'node'), { recursive: true });
// cf-runtimeがnpm-cli.jsを使うためbin/nodeとlib/node_modules/npmだけを残す。
execFileSync('tar', [
  '-xJf',
  archive,
  '-C',
  path.join(install, 'node'),
  '--strip-components=1',
  '--wildcards',
  '*/bin/node',
  '*/lib/node_modules/npm',
  '*/LICENSE',
]);
for (const entry of entries) {
  await build({
    entryPoints: [path.join(root, entry)],
    outfile: path.join(install, entry),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    logLevel: 'warning',
    plugins: [disableMainGuards],
  });
}
for (const asset of assets) cpSync(path.join(root, asset), path.join(install, asset), { recursive: true });
mkdirSync(path.join(stage, 'usr/bin'), { recursive: true });
copyFileSync(path.join(here, 'bin/codexia-bootstrap'), path.join(stage, 'usr/bin/codexia-bootstrap'));
chmodSync(path.join(stage, 'usr/bin/codexia-bootstrap'), 0o755);
mkdirSync(path.join(stage, 'DEBIAN'));
copyFileSync(path.join(here, 'debian/preinst'), path.join(stage, 'DEBIAN/preinst'));
chmodSync(path.join(stage, 'DEBIAN/preinst'), 0o755);
writeFileSync(
  path.join(stage, 'DEBIAN/control'),
  [
    'Package: codexia-bootstrap',
    `Version: ${values.version}`,
    'Section: admin',
    'Priority: optional',
    'Architecture: amd64',
    'Maintainer: Codexia <noreply@codexia.invalid>',
    'Depends: ca-certificates, util-linux',
    'Description: Codexia Bootstrap CLI',
    ' Ubuntu 26.04 amd64 専用の初回配備CLI。固定版Node.jsを同梱する。',
    '',
  ].join('\n'),
);
mkdirSync(values.out, { recursive: true });
const deb = path.join(path.resolve(values.out), `codexia-bootstrap_${values.version}_amd64.deb`);
// 所有者をrootに固定し、時刻をSOURCE_DATE_EPOCHで固定する。
execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', stage, deb], {
  env: { ...process.env, SOURCE_DATE_EPOCH: process.env.SOURCE_DATE_EPOCH ?? '0' },
});
rmSync(stage, { recursive: true, force: true });
console.log(deb);
