import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveCertifiedCertificate } from './resolve-certificate.mjs';

const main = 'a'.repeat(40);
const certificate = { format: 'codexia-backend-deployment-certificate/v1', verifiedMainSha: main, image: 'ghcr.io/o/b@sha256:' + 'f'.repeat(64) };
const outputs = { fullImage: certificate.image, verifiedMainSha: main, fullCertificate: Buffer.from(JSON.stringify(certificate)).toString('base64') };

test('the certificate comes only from the verified publication and is written exactly as verified', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxrc-'));
  try {
    const seen = [];
    const out = path.join(dir, 'certificate.json');
    const result = await resolveCertifiedCertificate({ publisherRunId: 42, outputFile: out, backendSource: main,
      verify: async id => { seen.push(id); return {}; }, createOutputs: () => outputs });
    assert.deepEqual(seen, [42]);
    assert.equal(result.image, certificate.image);
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), certificate);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a publication certified for another main commit, or a failed verification, produces no certificate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxrc-'));
  try {
    const out = path.join(dir, 'certificate.json');
    await assert.rejects(resolveCertifiedCertificate({ publisherRunId: 1, outputFile: out, backendSource: 'b'.repeat(40), verify: async () => ({}), createOutputs: () => outputs }), /selected Backend source/u);
    await assert.rejects(resolveCertifiedCertificate({ publisherRunId: 1, outputFile: out, backendSource: main, verify: async () => { throw new Error('unverified'); }, createOutputs: () => outputs }), /unverified/u);
    assert.ok(!fs.existsSync(out));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the certificate command requires a positive publisher run ID before it reads anything', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const script = fileURLToPath(new URL('./resolve-certificate.mjs', import.meta.url));
  for (const args of [[], ['--publisher-run-id', '0'], ['--publisher-run-id', 'abc'], ['--publisher-run-id', '1234567890123456789']]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 30_000 });
    assert.notEqual(result.status, 0, JSON.stringify(args));
    assert.match(result.stderr, /--publisher-run-id is required/u, JSON.stringify(args));
  }
});
