import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('./assemble-parts.mjs', import.meta.url));
const sha = 'a'.repeat(40);
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'codexia-pages-parts-'));
  const parts = join(root, 'parts');
  for (const name of ['audit', 'architecture', 'specification', 'reference']) {
    const dir = join(parts, 'pages-' + name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name + '.txt'), name + ' contents');
    const stamp = spawnSync(process.execPath, [script, 'stamp', dir, name, sha], { encoding: 'utf8' });
    assert.equal(stamp.status, 0, stamp.stderr);
  }
  return { root, parts, destination: join(root, 'site') };
}
function assemble({ parts, destination }, expectedSha = sha) {
  return spawnSync(process.execPath, [script, 'assemble', parts, destination], { encoding: 'utf8', env: { ...process.env, CODEXIA_EXPECTED_SHA: expectedSha } });
}
test('Pages parts assemble independent paths with verified source and content digest', () => {
  const context = setup();
  try {
    const result = assemble(context);
    assert.equal(result.status, 0, result.stderr);
    for (const name of ['audit', 'architecture', 'specification', 'reference']) {
      assert.equal(readFileSync(join(context.destination, name + '.txt'), 'utf8'), name + ' contents');
    }
    assert.equal(existsSync(join(context.destination, '.codexia-part-receipt.json')), false);
  } finally { rmSync(context.root, { recursive: true, force: true }); }
});
test('Pages assembly rejects altered content and wrong source SHA', () => {
  const context = setup();
  try {
    assert.notEqual(assemble({ ...context, destination: join(context.root, 'wrong-sha') }, 'b'.repeat(40)).status, 0);
    writeFileSync(join(context.parts, 'pages-architecture', 'architecture.txt'), 'tampered');
    const result = assemble(context);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /digest mismatch/u);
  } finally { rmSync(context.root, { recursive: true, force: true }); }
});

const cleanup = context => rmSync(context.root, { recursive: true, force: true });
const stderrFirst = result => String(result.stderr).split('\n').find(line => /Error|Pages|Expected|Invalid|Unknown|Duplicate|Colliding|Existing|Symlink|Non-regular|Wrong/u.test(line)) ?? '';

test('Pages stamping refuses an unknown producer, an invalid SHA, a repeated stamp and unsafe entries by reason', async () => {
  const { symlinkSync } = await import('node:fs');
  const context = setup();
  try {
    const stamp = (...args) => spawnSync(process.execPath, [script, 'stamp', ...args], { encoding: 'utf8' });
    const fresh = name => { const dir = join(context.root, name); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'a.txt'), 'a'); return dir; };
    const expectRefusal = (result, pattern, label) => {
      assert.notEqual(result.status, 0, label);
      assert.match(result.stderr, pattern, label);
    };
    assert.equal(stamp(fresh('control'), 'audit', sha).status, 0, 'control');
    expectRefusal(stamp(fresh('unknown'), 'other', sha), /Unknown Pages part/u, 'producer');
    for (const bad of [undefined, 'A'.repeat(40), 'a'.repeat(39), 'z'.repeat(40)]) {
      expectRefusal(stamp(...(bad === undefined ? [fresh('nosha-' + bad), 'audit'] : [fresh('sha-' + bad), 'audit', bad])), /Invalid source SHA/u, 'sha ' + bad);
    }
    expectRefusal(stamp(join(context.parts, 'pages-audit'), 'audit', sha), /Duplicate Pages part receipt/u, 'repeated stamp');
    const linked = fresh('linked');
    symlinkSync(join(linked, 'a.txt'), join(linked, 'link.txt'));
    expectRefusal(stamp(linked, 'audit', sha), /Symlink in Pages artifact/u, 'symlink');
    const file = join(context.root, 'plain-file');
    writeFileSync(file, 'x');
    expectRefusal(stamp(file, 'audit', sha), /ENOTDIR|Pages part root must be a directory/u, 'root is a file');
    expectRefusal(spawnSync(process.execPath, [script, 'other'], { encoding: 'utf8' }), /Expected stamp or assemble subcommand/u, 'subcommand');
    expectRefusal(spawnSync(process.execPath, [script], { encoding: 'utf8' }), /Expected stamp or assemble subcommand/u, 'missing subcommand');
  } finally { cleanup(context); }
});

test('Pages assembly refuses malformed invocations, receipts, counts and colliding or existing paths by reason', () => {
  const context = setup();
  try {
    const run = (args, expected = sha) => spawnSync(process.execPath, [script, 'assemble', ...args], { encoding: 'utf8', env: { ...process.env, CODEXIA_EXPECTED_SHA: expected } });
    const expectRefusal = (result, pattern, label) => {
      assert.notEqual(result.status, 0, label);
      assert.match(result.stderr, pattern, label);
    };
    expectRefusal(run([context.parts]), /Expected artifact root and destination/u, 'destination missing');
    expectRefusal(run([context.parts, context.destination, 'extra']), /Expected artifact root and destination/u, 'extra argument');
    expectRefusal(run([context.parts, context.destination], ''), /Invalid expected source SHA/u, 'expected SHA missing');
    expectRefusal(run([context.parts, context.destination], 'A'.repeat(40)), /Invalid expected source SHA/u, 'expected SHA format');
    const receiptFile = name => join(context.parts, 'pages-' + name, '.codexia-part-receipt.json');
    const receipt = name => JSON.parse(readFileSync(receiptFile(name), 'utf8'));
    const rewrite = (name, patch) => writeFileSync(receiptFile(name), JSON.stringify({ ...receipt(name), ...patch }) + '\n');
    const original = receipt('audit');
    for (const [name, patch, pattern] of [
      ['version', { version: 2 }, /Unknown part receipt version/u],
      ['producer', { producer: 'architecture' }, /Wrong producer identity/u],
      ['source', { sourceSha: 'b'.repeat(40) }, /Wrong source SHA: audit/u],
      ['count', { count: 5 }, /Wrong Pages file count: audit/u],
      ['digest', { contentSha256: '0'.repeat(64) }, /Pages part digest mismatch: audit/u],
    ]) {
      rewrite('audit', patch);
      expectRefusal(run([context.parts, join(context.root, 'out-' + name)]), pattern, name);
      rewrite('audit', original);
    }
    // A part that carries a path another part already published is refused, even with a valid receipt of its own.
    const shared = join(context.parts, 'pages-architecture');
    writeFileSync(join(shared, 'audit.txt'), 'collision');
    rmSync(join(shared, '.codexia-part-receipt.json'));
    assert.equal(spawnSync(process.execPath, [script, 'stamp', shared, 'architecture', sha], { encoding: 'utf8' }).status, 0);
    expectRefusal(run([context.parts, join(context.root, 'out-collision')]), /Colliding Pages artifact path: audit\.txt/u, 'collision');
    rmSync(join(shared, 'audit.txt'));
    rmSync(join(shared, '.codexia-part-receipt.json'));
    assert.equal(spawnSync(process.execPath, [script, 'stamp', shared, 'architecture', sha], { encoding: 'utf8' }).status, 0);
    // An already populated destination is never overwritten.
    mkdirSync(context.destination, { recursive: true });
    writeFileSync(join(context.destination, 'audit.txt'), 'existing');
    expectRefusal(run([context.parts, context.destination]), /Existing Pages artifact path: audit\.txt/u, 'existing destination');
    assert.equal(readFileSync(join(context.destination, 'audit.txt'), 'utf8'), 'existing');
  } finally { cleanup(context); }
});
