#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
// Bootstrap .deb生成入口。ローカル・PR・正式公開で同じ入口を使う。
// 使い方: node scripts/deployment/package/build-deb.mjs --version <SemVer> --out <dir> [--default-release <dir>]
import { build } from 'esbuild';
import { CF_PINNED_VERSION, installCfPackage } from '../local/cf-runtime.mjs';
import {
  BOOTSTRAP_DEFAULT_RELEASE_DIRECTORY,
  BOOTSTRAP_RELEASE_MANIFEST,
  parseBootstrapManifest,
  readReleaseDirectory,
  validateBootstrapReleaseFiles,
} from '../local/release.mjs';
import { APT_IDENTITY } from './apt-identity.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const here = path.join(root, 'scripts/deployment/package');
const prefix = 'usr/lib/codexia-bootstrap';
// .debの内容は実行入口のモジュール依存閉包と、実際に参照する非JS資産だけに限定する。
// ディレクトリ全体のコピーは禁止。新しい資産は利用箇所を確認したうえで明示的に追加する。
const runtimeEntries = [
  'scripts/deployment/local/bootstrap.mjs',
  'deploy/ansible/lifecycle.mjs',
  'scripts/deployment/engine/schema-fingerprint.mjs',
  'scripts/deployment/host/main.mjs', // 対象VM上の秘密、Auth、基盤、観測、DB計画、配備。固定操作として起動する
  'scripts/deployment/host/configure.mjs', // Ubuntu標準機能によるR4ホスト・Connector収束
  'scripts/deployment/recovery/restore-drill.mjs',
  'scripts/deployment/host/backup-release.mjs',
  'scripts/deployment/host/backup-tools.mjs',
  'scripts/deployment/host/base-runtime.mjs',
];
const runtimeAssets = [
  ...[
    'backup-database.yml',
    'backup-runtime.yml',
    'host-program.yml',
    'host-lock-held.py',
    'managed-bootstrap-secrets.py',
    'owner-setup.container.j2',
    'owner-setup.sh',
    'observe-postgres-cluster.sql',
    'preflight-observe.py',
    'preflight-writer-observe.sh',
    'prepare-deploy-ssh.sh',
    'provision-auth-database.sh',
    'recover-passkey-owner.sh',
    'require-clean-api-target.mjs',
    'repository-vars.yml',
    'requirements.txt',
    'site.yml',
    'with-host-lock.sh',
  ].map(name => `deploy/ansible/${name}`),
  ...[
    'backup-control.sh',
    'backup-extract-runtime.sh',
    'follow-release.sh',
    'backup-runner.sh',
    'backup.sh',
    'entrypoints.json',
    'codexia-backup-executor.service',
    'codexia-backup-deploy@.service',
    'codexia-backup-probe@.service',
    'codexia-backup-recover.service',
    'codexia-backup-run@.service',
    'codexia-backup-scheduled@.service',
    'verify-console-roles.sql',
    'dormant-state.sql',
  ].map(name => `deploy/backup/${name}`),
  ...[
    'cloudflare/.terraform.lock.hcl',
    'cloudflare/access.tf',
    'cloudflare/dns.tf',
    'cloudflare/import-contract.json',
    'cloudflare/locals.tf',
    'cloudflare/outputs.tf',
    'cloudflare/tunnel.tf',
    'cloudflare/variables.tf',
    'cloudflare/versions.tf',
    'cloudflare/worker.tf',
    'supply/cf-approval.json',
    'supply/cf-runtime/package-lock.json',
    'supply/cf-runtime/package.json',
    'supply/manifest.json',
    'supply/trust/cloudflare-provider-signing.asc',
    'supply/trust/opentofu-release-signing.asc',
  ].map(name => `deploy/opentofu/${name}`),
  'deploy/cloudflare/public-protocol-paths.json',
  'deploy/cloudflare/ui-routes.json',
  'deploy/postgres/010-create-app-role.sh',
  'deploy/postgres/check-volume.py',
  'deploy/postgres/provision-state-database.sql',
  'deploy/postgres/recover-app-role.sql',
  'deploy/postgres/reset-absent-app-database.py',
  'deploy/postgres/state-backend-files.py',
  'deploy/postgres/verify-roles.sql',
  'deploy/product-contract.json',
  'deploy/systemd/codexia-api-gate',
  ...['aqua.yaml', 'aqua-checksums.json', 'bootstrap-pin.json'].map(name => `deploy/tools/${name}`),
  'scripts/deployment/host/db-container.mjs',
  'deploy/release-impact-paths.json',
  'deploy/quadlet/codexia-api.container',
  'deploy/quadlet/codexia-data.network',
  'deploy/quadlet/codexia-data.volume',
  'deploy/quadlet/codexia-db.container',
  'deploy/quadlet/codexia-postgres.volume',
  'deploy/quadlet/codexia.network',
  'deploy/systemd/codexia-api-gate.service',
  'deploy/systemd/codexia-api.socket',
  'deploy/systemd/codexia-cloudflared.service',
  'scripts/deployment/local/prestart-pins.json',
  'scripts/deployment/local/privilege-supervisor.py',
  'scripts/deployment/local/uninstall.py',
  'scripts/deployment/lifecycle/runtime-continuity.policy.json',
  'scripts/deployment/ssh/cloudflared-proxy.sh',
  'scripts/shared/python-env.sh',
  'scripts/deployment/package/package-integrity.sh',
  'packages/api/queries/auth-schema/auth-schema-fingerprint-with-pg-class.sql',
  'packages/persistence-postgres/schema/codexia_activity.sql',
  'packages/persistence-postgres/schema/codexia_job_history.sql',
  'packages/persistence-postgres/schema/codexia_speaker_state.sql',
  'packages/persistence-postgres/schema/codexia_drive_sync.sql',
  'packages/persistence-postgres/schema/public.sql',
  'packages/persistence-postgres/schema/auth-catalog.json',
  // The release identity is derived from the declarations and migration steps.
  'packages/persistence-postgres/schema/migrations/steps.json',
  ...JSON.parse(readFileSync(path.join(root, 'packages/persistence-postgres/schema/migrations/steps.json'), 'utf8'))
    .map(step => (typeof step === 'string' ? step : step.id))
    .flatMap(step => [`${step}.sql`, `${step}.auth.sql`])
    .map(name => `packages/persistence-postgres/schema/migrations/${name}`)
    .filter(file => existsSync(path.join(root, file))),
  'package.json',
  'edge/frontend/wrangler.jsonc',
];
// 第三者の依存だけを、同梱する node_modules として単一ファイルにする（ソースは変換しない）。
const vendored = ['@clack/prompts', '@zip.js/zip.js'];

const { values } = parseArgs({
  options: { version: { type: 'string' }, out: { type: 'string' }, 'default-release': { type: 'string' } },
});
if (!/^\d+\.\d+\.\d+(~pr\d+)?$/.test(values.version ?? '') || !values.out) throw new Error('--version <SemVer> と --out <dir> が必要');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function readDefaultRelease(directory) {
  const files = readReleaseDirectory(directory);
  const manifest = parseBootstrapManifest(files.get(BOOTSTRAP_RELEASE_MANIFEST));
  const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  if (manifest.mainSha !== sourceSha) throw new Error('同梱の配備セットがビルド元と一致しない');
  validateBootstrapReleaseFiles(files, manifest);
  return files;
}
const defaultRelease = values['default-release'] ? readDefaultRelease(path.resolve(values['default-release'])) : null;
const pins = JSON.parse(readFileSync(path.join(root, 'scripts/deployment/local/prestart-pins.json'), 'utf8'));
// Nodeの版の正本は .node-version だけ。配布物のURLと esbuild target はここから導出し、prestart-pins.json はSHA-256だけを持つ。
const nodeVersion = readFileSync(path.join(root, '.node-version'), 'utf8').trim();
const nodeTarget = `node${nodeVersion.split('.')[0]}`;
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });
// 固定版の公式配布物だけを受け付け、取得した全バイトのSHA-256を固定値と照合してから、ファイルへ書かずにtarへ渡す。
async function pinnedArchive(name, pin, url) {
  if (pin.url !== url || !/^[0-9a-f]{64}$/.test(pin.sha256)) throw new Error(`${name}固定値が公式配布物の形式ではない`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${name}取得失敗: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== pin.sha256) throw new Error(`${name}配布物のsha256が固定値と一致しない`);
  return bytes;
}
const nodeUrl = `https://nodejs.org/dist/v${nodeVersion}/node-v${nodeVersion}-linux-x64.tar.xz`;
const nodeArchive = await pinnedArchive('node', { ...pins.node, url: nodeUrl }, nodeUrl);
const ghArchive = await pinnedArchive(
  'gh',
  pins.gh,
  `https://github.com/cli/cli/releases/download/v${pins.gh.version}/gh_${pins.gh.version}_linux_amd64.tar.gz`,
);

const aquaPin = JSON.parse(readFileSync(path.join(root, 'deploy/tools/bootstrap-pin.json'), 'utf8'));
const aquaUrl = `https://github.com/aquaproj/aqua/releases/download/${aquaPin.version}/aqua_linux_amd64.tar.gz`;
const aquaArchive = await pinnedArchive('aqua', { url: aquaUrl, sha256: aquaPin.assets['linux-amd64'] }, aquaUrl);

const stage = mkdtempSync(path.join(out, '.stage-'));
const install = path.join(stage, prefix);
mkdirSync(path.join(install, 'node'), { recursive: true });
// ビルド時に固定cfを検証するため、公式Nodeと同じ配布物のnpmを使う。
execFileSync(
  'tar',
  [
    '-xJf',
    '-',
    '-C',
    path.join(install, 'node'),
    '--strip-components=1',
    '--exclude=*/lib/node_modules/npm/docs',
    '--exclude=*/lib/node_modules/npm/man',
    '--wildcards',
    '*/bin/node',
    '*/lib/node_modules/npm',
    '*/LICENSE',
  ],
  {
    input: nodeArchive,
  },
);
// esbuildは依存の探索だけに利用する。実行時には認定済みの元ファイルをそのまま配置する。
const graph = await build({
  absWorkingDir: root,
  entryPoints: runtimeEntries,
  outdir: path.join(stage, 'dependency-scan'),
  bundle: true,
  write: false,
  metafile: true,
  platform: 'node',
  format: 'esm',
  target: nodeTarget,
  packages: 'external',
  logLevel: 'error',
});
const shipped = new Set([...runtimeEntries, ...runtimeAssets, ...Object.keys(graph.metafile.inputs)]);
for (const relative of [...shipped].sort()) {
  const absolute = path.resolve(root, relative);
  const forbidden = relative
    .split('/')
    .some(
      segment =>
        segment.startsWith('test_') ||
        segment.includes('.test.') ||
        segment.includes('.fixture.') ||
        segment === '__pycache__' ||
        segment === 'node_modules',
    );
  if (!absolute.startsWith(root + path.sep) || forbidden) {
    throw new Error(`Bootstrapの配布対象外ファイル: ${relative}`);
  }
  const target = path.join(install, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(absolute, target);
}
// npm の一時プロファイル/キャッシュは .deb に含めない。固定依存閉包だけを収録する。
const cfScratch = mkdtempSync(path.join(out, '.cf-build-'));
try {
  const { workDir, cli } = await installCfPackage({
    root: cfScratch,
    supplyDirectory: path.join(root, 'deploy/opentofu/supply'),
    nodeExecutable: path.join(install, 'node/bin/node'),
  });
  cpSync(path.join(workDir, 'node_modules'), path.join(install, 'deploy/opentofu/supply/cf-runtime/node_modules'), {
    recursive: true,
    verbatimSymlinks: true,
  });
  const version = execFileSync(
    path.join(install, 'node/bin/node'),
    [path.join(install, 'deploy/opentofu/supply/cf-runtime', path.relative(workDir, cli)), '--version'],
    {
      cwd: cfScratch,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: cfScratch, NO_COLOR: '1', CF_SEND_TELEMETRY: '0' },
      timeout: 30_000,
    },
  ).trim();
  if (version !== CF_PINNED_VERSION) throw new Error('同梱した cf が固定版で起動できません');
} finally {
  rmSync(cfScratch, { recursive: true, force: true });
}
if (defaultRelease) {
  const directory = path.join(install, BOOTSTRAP_DEFAULT_RELEASE_DIRECTORY);
  mkdirSync(directory, { recursive: true });
  for (const [name, bytes] of defaultRelease) writeFileSync(path.join(directory, name), bytes);
}
mkdirSync(path.join(install, 'gh'));
execFileSync('tar', ['-xzf', '-', '-C', path.join(install, 'gh'), '--strip-components=1', '--wildcards', '*/bin/gh', '*/LICENSE'], {
  input: ghArchive,
});
// aqua本体のみを署名済みBootstrap .debで供給する。管理対象CLIは公式配布元からaquaが取得する。
mkdirSync(path.join(install, 'aqua'));
execFileSync('tar', ['-xzf', '-', '-C', path.join(install, 'aqua'), '--wildcards', 'aqua', 'LICENSE', 'third_party_licenses/*'], {
  input: aquaArchive,
});
mkdirSync(path.join(install, 'bin'));
renameSync(path.join(install, 'aqua/aqua'), path.join(install, 'bin/aqua'));
chmodSync(path.join(install, 'bin/aqua'), 0o755);
symlinkSync('../gh/bin/gh', path.join(install, 'bin/gh'));
symlinkSync('../node/bin/node', path.join(install, 'bin/node'));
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
    target: nodeTarget,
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
  `${sums
    .map(
      file =>
        `${createHash('md5')
          .update(readFileSync(path.join(stage, file)))
          .digest('hex')}  ${file}`,
    )
    .join('\n')}\n`,
);
const hostLockGuard = readFileSync(path.join(here, 'host-lock-guard.sh'), 'utf8');
for (const script of ['preinst', 'prerm']) {
  const hook = readFileSync(path.join(here, 'debian', script), 'utf8');
  writeFileSync(path.join(stage, 'DEBIAN', script), `${hook + hostLockGuard}codexia_assert_host_lock_free\n`, { mode: 0o755 });
}
writeFileSync(
  path.join(stage, 'DEBIAN/control'),
  [
    `Package: ${APT_IDENTITY.name}`,
    `Version: ${values.version}`,
    'Section: admin',
    'Priority: optional',
    `Architecture: ${APT_IDENTITY.architecture}`,
    'Maintainer: Codexia <noreply@codexia.invalid>',
    'Depends: ca-certificates, curl, util-linux, python3, git, libatomic1',
    'Description: Codexia Bootstrap CLI',
    ' Ubuntu 26.04 amd64 専用の初回配備CLI。固定版Node.jsを同梱する。',
    '',
  ].join('\n'),
);
const deb = path.join(out, `${APT_IDENTITY.name}_${values.version}_${APT_IDENTITY.architecture}.deb`);
// 所有者をrootに固定し、時刻をSOURCE_DATE_EPOCHで固定する。
execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', stage, deb], {
  env: { ...process.env, SOURCE_DATE_EPOCH: process.env.SOURCE_DATE_EPOCH ?? '0' },
});
rmSync(stage, { recursive: true, force: true });
console.log(deb);
