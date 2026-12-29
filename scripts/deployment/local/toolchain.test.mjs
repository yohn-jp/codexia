import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { downloadPlan, prepareToolchain } from './toolchain.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const TOFU_VERSION = '1.13.11';
const CF_VERSION = '5.30.0';
const COSIGN_VERSION = 'v3.1.6';
const PROVIDER_ADDRESS = 'registry.opentofu.org/cloudflare/cloudflare';
const H1 = 'h1:FIXTUREHASHFORTEST=';

let root;
let fixture;

/**
 * A complete, self-consistent release fixture: a real gpg key signs a real SHA256SUMS, the OpenTofu archive is a real
 * tar.gz, and the tofu/cosign executables are small shell scripts run through the real spawn path.
 */
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cxtoolchain-'));
  const gnupg = path.join(root, 'gnupg');
  fs.mkdirSync(gnupg, { mode: 0o700 });
  const gpg = (args, input) => {
    const result = spawnSync('gpg', ['--batch', '--yes', '--pinentry-mode', 'loopback', '--passphrase', '', ...args], {
      env: { PATH: process.env.PATH, GNUPGHOME: gnupg, LC_ALL: 'C' },
      encoding: 'utf8',
      input,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  gpg(['--quick-gen-key', 'Codexia Toolchain Fixture <fixture.invalid>', 'ed25519', 'sign', 'never']);
  const fingerprint = gpg(['--with-colons', '--fingerprint'])
    .split('\n')
    .find(line => line.startsWith('fpr:'))
    .split(':')[9];

  const release = path.join(root, 'release');
  fs.mkdirSync(release);
  const interruptLock = path.join(root, 'interrupt-lock');
  const tofuSource = path.join(root, 'tofu-source');
  fs.mkdirSync(tofuSource);
  fs.writeFileSync(
    path.join(tofuSource, 'tofu'),
    [
      '#!/bin/sh',
      'case "$1" in',
      `  version) echo "OpenTofu v${TOFU_VERSION}"; exit 0 ;;`,
      '  providers) ',
      `    if [ -f "${interruptLock}" ]; then rm -- "${interruptLock}"; kill -KILL "$PPID"; exit 1; fi`,
      '    printf \'provider "registry.opentofu.org/cloudflare/cloudflare" {\\n  version     = "5.30.0"\\n  hashes = [\\n    "' +
        H1 +
        '",\\n  ]\\n}\\n\' > .terraform.lock.hcl; exit 0 ;;',
      'esac',
      'exit 1',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const archive = `tofu_${TOFU_VERSION}_linux_amd64.tar.gz`;
  assert.equal(spawnSync('tar', ['-czf', path.join(release, archive), '-C', tofuSource, 'tofu']).status, 0);
  const providerZip = `terraform-provider-cloudflare_${CF_VERSION}_linux_amd64.zip`;
  fs.writeFileSync(path.join(release, providerZip), 'provider-archive-fixture');
  const tofuSums = `tofu_${TOFU_VERSION}_SHA256SUMS`;
  const cfSums = `terraform-provider-cloudflare_${CF_VERSION}_SHA256SUMS`;
  fs.writeFileSync(path.join(release, tofuSums), `${sha(fs.readFileSync(path.join(release, archive)))}  ${archive}\n`);
  fs.writeFileSync(path.join(release, cfSums), `${sha(fs.readFileSync(path.join(release, providerZip)))}  ${providerZip}\n`);
  gpg(['--detach-sign', '-u', fingerprint, '--output', path.join(release, `${tofuSums}.gpgsig`), path.join(release, tofuSums)]);
  gpg(['--detach-sign', '-u', fingerprint, '--output', path.join(release, `${cfSums}.sig`), path.join(release, cfSums)]);
  const cosignBinary = path.join(release, `cosign-${COSIGN_VERSION}-linux-amd64`);
  fs.writeFileSync(cosignBinary, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(release, `${tofuSums}.sig`), 'cosign-signature-fixture');
  fs.writeFileSync(path.join(release, `${tofuSums}.pem`), 'cosign-certificate-fixture');

  const supply = path.join(root, 'supply');
  fs.mkdirSync(path.join(supply, 'trust'), { recursive: true });
  const key = gpg(['--armor', '--export', fingerprint]);
  fs.writeFileSync(path.join(supply, 'trust/opentofu-release-signing.asc'), key);
  fs.writeFileSync(path.join(supply, 'trust/cloudflare-provider-signing.asc'), key);
  const cloudflare = path.join(root, 'cloudflare');
  fs.mkdirSync(cloudflare);
  fs.writeFileSync(
    path.join(cloudflare, '.terraform.lock.hcl'),
    `provider "${PROVIDER_ADDRESS}" {\n  version     = "${CF_VERSION}"\n  hashes = [\n    "${H1}",\n  ]\n}\n`,
  );
  fixture = { release, supply, archive, providerZip, tofuSums, cfSums, cosignBinary, fingerprint, gnupg, key, interruptLock };
  fixture.manifest = manifestFor(fixture);
  writeManifest(supply, fixture.manifest);
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function manifestFor(f) {
  const bytes = name => fs.readFileSync(path.join(f.release, name));
  const keySha = sha(Buffer.from(f.key));
  return {
    format: 'codexia-opentofu-supply/v1',
    platform: 'linux_amd64',
    opentofu: {
      version: TOFU_VERSION,
      baseUrl: 'https://fixture.test/tofu',
      archive: {
        name: f.archive,
        sha256: sha(bytes(f.archive)),
        binaryPath: 'tofu',
        binarySha256: sha(fs.readFileSync(path.join(root, 'tofu-source', 'tofu'))),
      },
      sums: { name: f.tofuSums, sha256: sha(bytes(f.tofuSums)) },
      gpg: {
        signature: { name: `${f.tofuSums}.gpgsig`, sha256: sha(bytes(`${f.tofuSums}.gpgsig`)) },
        fingerprint: f.fingerprint,
        key: { path: 'trust/opentofu-release-signing.asc', sha256: keySha },
      },
      cosign: {
        signature: { name: `${f.tofuSums}.sig`, sha256: sha(bytes(`${f.tofuSums}.sig`)) },
        certificate: { name: `${f.tofuSums}.pem`, sha256: sha(bytes(`${f.tofuSums}.pem`)) },
        identity: 'https://fixture.test/identity',
        issuer: 'https://fixture.test/issuer',
      },
    },
    cloudflareProvider: {
      version: CF_VERSION,
      address: PROVIDER_ADDRESS,
      baseUrl: 'https://fixture.test/cf',
      zip: { name: f.providerZip, sha256: sha(bytes(f.providerZip)) },
      sums: { name: f.cfSums, sha256: sha(bytes(f.cfSums)) },
      gpg: {
        signature: { name: `${f.cfSums}.sig`, sha256: sha(bytes(`${f.cfSums}.sig`)) },
        fingerprint: f.fingerprint,
        key: { path: 'trust/cloudflare-provider-signing.asc', sha256: keySha },
      },
      lockFile: '../cloudflare/.terraform.lock.hcl',
    },
    cosignTool: { version: COSIGN_VERSION, url: 'https://fixture.test/cosign', sha256: sha(fs.readFileSync(f.cosignBinary)) },
  };
}

function writeManifest(supplyDirectory, manifest) {
  fs.writeFileSync(path.join(supplyDirectory, 'manifest.json'), JSON.stringify(manifest, null, 2));
}

/** A fresh copy of the supply directory whose manifest is changed by `mutate`. The lock file is shared beside it. */
function supplyVariant(name, mutate) {
  const dir = path.join(root, `variant-${name}`, 'supply');
  fs.mkdirSync(path.join(root, `variant-${name}`));
  fs.cpSync(fixture.supply, dir, { recursive: true });
  fs.cpSync(path.join(root, 'cloudflare'), path.join(root, `variant-${name}`, 'cloudflare'), { recursive: true });
  const manifest = structuredClone(fixture.manifest);
  mutate?.(manifest);
  writeManifest(dir, manifest);
  return dir;
}

/** Serves the release fixture for the reviewed URLs; `override` replaces one URL's bytes. Counts every download. */
function releaseFetch(override = {}) {
  const served = new Map();
  const add = (base, name) => served.set(`${base}/${name}`, fs.readFileSync(path.join(fixture.release, name)));
  for (const name of [
    fixture.archive,
    fixture.tofuSums,
    `${fixture.tofuSums}.gpgsig`,
    `${fixture.tofuSums}.sig`,
    `${fixture.tofuSums}.pem`,
  ])
    add('https://fixture.test/tofu', name);
  for (const name of [fixture.providerZip, fixture.cfSums, `${fixture.cfSums}.sig`]) add('https://fixture.test/cf', name);
  served.set('https://fixture.test/cosign', fs.readFileSync(fixture.cosignBinary));
  for (const [url, bytes] of Object.entries(override)) served.set(url, bytes);
  const calls = [];
  const fetch = async url => {
    calls.push(url);
    const bytes = served.get(url);
    return bytes ? new Response(bytes, { status: 200 }) : new Response('missing', { status: 404 });
  };
  return { fetch, calls };
}

const workDirectories = name => {
  const base = path.join(root, `work-${name}`);
  fs.mkdirSync(base, { mode: 0o700 });
  return { download: path.join(base, 'download'), output: path.join(base, 'output') };
};

describe('prepareToolchain', () => {
  test('a full, verified fixture is downloaded, mirrored and reports the reviewed tofu version through a real spawn', async () => {
    const dirs = workDirectories('success');
    fs.mkdirSync(dirs.download, { mode: 0o700 });
    fs.mkdirSync(dirs.output, { mode: 0o700 });
    const net = releaseFetch();
    const result = await prepareToolchain({
      supplyDirectory: fixture.supply,
      downloadDirectory: dirs.download,
      outputDirectory: dirs.output,
      fetch: net.fetch,
    });
    assert.equal(result.report.failed, false);
    assert.equal(net.calls.length, downloadPlan(fixture.manifest).length);
    assert.equal(Boolean(fs.statSync(result.tofuBinary).mode & 0o111), true);
    assert.match(fs.readFileSync(result.cliConfigFile, 'utf8'), /filesystem_mirror/u);
    assert.ok(
      fs.existsSync(path.join(result.mirrorDirectory, ...fixture.manifest.cloudflareProvider.address.split('/'), fixture.providerZip)),
    );
  });

  test('a verified download and output are reused without any new download', async () => {
    const dirs = workDirectories('reuse');
    fs.mkdirSync(dirs.download, { mode: 0o700 });
    const first = releaseFetch();
    await prepareToolchain({
      supplyDirectory: fixture.supply,
      downloadDirectory: dirs.download,
      outputDirectory: dirs.output,
      fetch: first.fetch,
    });
    const second = releaseFetch();
    const again = await prepareToolchain({
      supplyDirectory: fixture.supply,
      downloadDirectory: dirs.download,
      outputDirectory: dirs.output,
      fetch: second.fetch,
    });
    assert.equal(second.calls.length, 0);
    assert.equal(again.report.failed, false);
  });

  test('interruption during provider lock verification leaves no published toolchain and the next run succeeds', async () => {
    const dirs = workDirectories('interrupted');
    fs.mkdirSync(dirs.download, { mode: 0o700 });
    for (const { name } of downloadPlan(fixture.manifest))
      fs.copyFileSync(path.join(fixture.release, name), path.join(dirs.download, name));
    fs.writeFileSync(fixture.interruptLock, '');
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { prepareToolchain } from ${JSON.stringify(new URL('./toolchain.mjs', import.meta.url).href)};
       const [supplyDirectory, downloadDirectory, outputDirectory] = process.argv.slice(1);
       await prepareToolchain({ supplyDirectory, downloadDirectory, outputDirectory,
         fetch: () => { throw new Error('Unexpected fixture download'); } });`,
        fixture.supply,
        dirs.download,
        dirs.output,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.equal(fs.existsSync(dirs.output), false, 'unverified output must not be published');
    const net = releaseFetch();
    const result = await prepareToolchain({
      supplyDirectory: fixture.supply,
      downloadDirectory: dirs.download,
      outputDirectory: dirs.output,
      fetch: net.fetch,
    });
    assert.equal(net.calls.length, 0);
    assert.equal(result.report.failed, false);
    assert.equal(fs.statSync(dirs.output).mode & 0o777, 0o700);
    assert.ok(fs.readFileSync(result.cliConfigFile, 'utf8').includes(`path    = "${result.mirrorDirectory}"`));
  });

  test('a digest that differs from the reviewed pin fails closed and leaves no output', async () => {
    const dirs = workDirectories('tampered');
    fs.mkdirSync(dirs.download, { mode: 0o700 });
    const tampered = releaseFetch({ [`https://fixture.test/tofu/${fixture.archive}`]: Buffer.from('not the archive') });
    await assert.rejects(
      prepareToolchain({
        supplyDirectory: fixture.supply,
        downloadDirectory: dirs.download,
        outputDirectory: dirs.output,
        fetch: tampered.fetch,
      }),
      error => {
        assert.equal(error.code, 'TOOLCHAIN_FAILED');
        assert.ok(error.report.checks.some(check => check.id === 'opentofu.archive.pin' && check.status === 'FAILED'));
        return true;
      },
    );
    assert.equal(fs.existsSync(path.join(dirs.output, 'bin')), false);
  });

  test('a BLOCKED check (the signing key is not committed) is a failure, not a partial pass', async () => {
    const supply = supplyVariant('no-key', () => {});
    fs.rmSync(path.join(supply, 'trust/opentofu-release-signing.asc'));
    const dirs = workDirectories('blocked');
    fs.mkdirSync(dirs.download, { mode: 0o700 });
    await assert.rejects(
      prepareToolchain({
        supplyDirectory: supply,
        downloadDirectory: dirs.download,
        outputDirectory: dirs.output,
        fetch: releaseFetch().fetch,
      }),
      error => {
        assert.equal(error.code, 'TOOLCHAIN_FAILED');
        assert.ok(error.report.checks.some(check => check.id === 'policy.require-full' && check.status === 'FAILED'));
        return true;
      },
    );
  });

  test('a cosign binary that differs from its reviewed pin is refused', async () => {
    const supply = supplyVariant('cosign-pin', manifest => {
      manifest.cosignTool.sha256 = '0'.repeat(64);
    });
    const dirs = workDirectories('cosign-pin');
    fs.mkdirSync(dirs.download, { mode: 0o700 });
    await assert.rejects(
      prepareToolchain({
        supplyDirectory: supply,
        downloadDirectory: dirs.download,
        outputDirectory: dirs.output,
        fetch: releaseFetch().fetch,
      }),
      error => error.code === 'TOOLCHAIN_FAILED',
    );
  });

  test('a non-empty output that is not a verified toolchain is refused before any download', async () => {
    const dirs = workDirectories('conflict');
    fs.mkdirSync(dirs.download, { mode: 0o700 });
    fs.mkdirSync(dirs.output, { mode: 0o700 });
    fs.writeFileSync(path.join(dirs.output, 'unexpected'), 'x');
    const net = releaseFetch();
    await assert.rejects(
      prepareToolchain({
        supplyDirectory: fixture.supply,
        downloadDirectory: dirs.download,
        outputDirectory: dirs.output,
        fetch: net.fetch,
      }),
      error => error.code === 'TOOLCHAIN_OUTPUT_CONFLICT',
    );
    assert.equal(net.calls.length, 0);
    assert.equal(fs.readFileSync(path.join(dirs.output, 'unexpected'), 'utf8'), 'x');
  });

  test('a shared (non-owner-only) download directory is refused', async () => {
    const dirs = workDirectories('shared');
    fs.mkdirSync(dirs.download, { mode: 0o755 });
    fs.chmodSync(dirs.download, 0o755);
    await assert.rejects(
      prepareToolchain({
        supplyDirectory: fixture.supply,
        downloadDirectory: dirs.download,
        outputDirectory: dirs.output,
        fetch: releaseFetch().fetch,
      }),
      /0700/u,
    );
  });
});
