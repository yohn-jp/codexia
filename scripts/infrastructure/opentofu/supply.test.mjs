import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadManifest, sha256, verify, zipH1 } from './supply.mjs';

const gpgAvailable = spawnSync('gpg', ['--version']).status === 0 && spawnSync('python3', ['--version']).status === 0;

function statuses(report) { return Object.fromEntries(report.checks.map((c) => [c.id, c.status])); }

test('the reviewed manifest pins every artifact, the provider lock and the signing identities', () => {
  const manifest = loadManifest();
  assert.equal(manifest.format, 'codexia-opentofu-supply/v1');
  for (const hash of [manifest.opentofu.archive.sha256, manifest.opentofu.sums.sha256, manifest.cloudflareProvider.zip.sha256, manifest.cloudflareProvider.sums.sha256, manifest.cosignTool.sha256]) {
    assert.match(hash, /^[0-9a-f]{64}$/);
  }
  assert.match(manifest.opentofu.gpg.fingerprint, /^[0-9A-F]{40}$/);
  assert.match(manifest.cloudflareProvider.gpg.fingerprint, /^[0-9A-F]{40}$/);
  const lock = readFileSync(path.resolve('deploy/opentofu/supply', manifest.cloudflareProvider.lockFile), 'utf8');
  assert.ok(lock.includes(`version     = "${manifest.cloudflareProvider.version}"`));
  const config = readFileSync('deploy/opentofu/cloudflare/versions.tf', 'utf8');
  assert.ok(config.includes(`version = "${manifest.cloudflareProvider.version}"`));
  assert.ok(config.includes(`~> ${manifest.opentofu.version}`));
});

test('h1 hashing follows the OpenTofu package hash over sorted entry digests', { skip: !gpgAvailable }, () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-zip-'));
  try {
    const zipPath = path.join(directory, 'package.zip');
    const made = spawnSync('python3', ['-I', '-c', 'import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED)\nz.writestr("b.txt","bravo"*100)\nz.writestr("a.txt","alpha")\nz.close()', zipPath]);
    assert.equal(made.status, 0);
    const expected = `h1:${Buffer.from(sha256(Buffer.from(`${sha256(Buffer.from('alpha'))}  a.txt\n${sha256(Buffer.from('bravo'.repeat(100)))}  b.txt\n`)), 'hex').toString('base64')}`;
    assert.equal(zipH1(readFileSync(zipPath)), expected);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('verification fails closed for tampered artifacts and reports a missing trust root as BLOCKED, never VERIFIED', { skip: !gpgAvailable }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'codexia-supply-'));
  try {
    const home = path.join(root, 'gnupg');
    mkdirSync(home, { mode: 0o700 });
    const env = { PATH: process.env.PATH, GNUPGHOME: home };
    const generated = spawnSync('gpg', ['--batch', '--passphrase', '', '--quick-generate-key', 'fixture <fixture@example.invalid>', 'rsa2048', 'sign', '1d'], { env, encoding: 'utf8' });
    assert.equal(generated.status, 0, generated.stderr);
    const fingerprint = spawnSync('gpg', ['--with-colons', '--fingerprint'], { env, encoding: 'utf8' }).stdout.split('\n').find((l) => l.startsWith('fpr:')).split(':')[9];
    const supply = path.join(root, 'supply');
    mkdirSync(path.join(supply, 'trust'), { recursive: true });
    const keyPath = path.join(supply, 'trust', 'provider.asc');
    writeFileSync(keyPath, spawnSync('gpg', ['--armor', '--export', fingerprint], { env, encoding: 'utf8' }).stdout);
    const dir = path.join(root, 'release');
    mkdirSync(dir);
    const zipName = 'provider.zip';
    const zipPath = path.join(dir, zipName);
    assert.equal(spawnSync('python3', ['-I', '-c', 'import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1],"w")\nz.writestr("provider","binary")\nz.close()', zipPath]).status, 0);
    const sums = `${sha256(readFileSync(zipPath))}  ${zipName}\n`;
    writeFileSync(path.join(dir, 'SHA256SUMS'), sums);
    assert.equal(spawnSync('gpg', ['--batch', '--detach-sign', '--output', path.join(dir, 'SHA256SUMS.sig'), path.join(dir, 'SHA256SUMS')], { env }).status, 0);
    const lock = path.join(supply, 'lock.hcl');
    writeFileSync(lock, `provider "x" {\n  version     = "1.0.0"\n  hashes = [\n    "${zipH1(readFileSync(zipPath))}",\n  ]\n}\n`);
    const manifest = (overrides = {}) => ({
      opentofu: { sums: { name: 'MISSING', sha256: null }, archive: { name: 'MISSING', sha256: null }, gpg: { signature: { name: 'MISSING', sha256: null }, key: { path: 'x', sha256: null }, fingerprint: 'X' }, cosign: { signature: { name: 'MISSING', sha256: null }, certificate: { name: 'MISSING', sha256: null } } },
      cloudflareProvider: {
        version: '1.0.0', lockFile: 'lock.hcl',
        zip: { name: zipName, sha256: sha256(readFileSync(zipPath)) },
        sums: { name: 'SHA256SUMS', sha256: sha256(Buffer.from(sums)) },
        gpg: { signature: { name: 'SHA256SUMS.sig', sha256: sha256(readFileSync(path.join(dir, 'SHA256SUMS.sig'))) }, fingerprint, key: { path: 'trust/provider.asc', sha256: sha256(readFileSync(keyPath)) } },
        ...overrides,
      },
    });
    const run = (m) => statuses(verify(dir, { manifest: m, supplyDirectory: supply, offline: true }));
    const good = run(manifest());
    assert.equal(good['cloudflare-provider.sums.gpg'], 'VERIFIED');
    assert.equal(good['cloudflare-provider.zip.sums'], 'VERIFIED');
    assert.equal(good['cloudflare-provider.lock.h1'], 'VERIFIED');
    // A different fingerprint than the committed key carries must fail.
    const wrongFingerprint = manifest();
    wrongFingerprint.cloudflareProvider.gpg.fingerprint = 'A'.repeat(40);
    assert.equal(run(wrongFingerprint)['cloudflare-provider.sums.gpg'], 'FAILED');
    // A key that is not committed is BLOCKED, not a pass.
    const noKey = manifest();
    noKey.cloudflareProvider.gpg.key = { path: 'trust/absent.asc', sha256: null };
    assert.equal(run(noKey)['cloudflare-provider.sums.gpg'], 'BLOCKED');
    // A modified artifact fails its reviewed pin and is never trusted afterwards.
    const reviewed = manifest();
    writeFileSync(zipPath, 'tampered');
    const tampered = run(reviewed);
    assert.equal(tampered['cloudflare-provider.zip.pin'], 'FAILED');
    assert.equal(tampered['cloudflare-provider.lock.h1'], undefined);
    // --require-full turns any BLOCKED check into a failure.
    const required = verify(dir, { manifest: noKey, supplyDirectory: supply, offline: true, requireFull: true });
    assert.ok(required.checks.some((c) => c.id === 'policy.require-full' && c.status === 'FAILED'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
