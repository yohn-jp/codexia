import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectVolume } from '../../../deploy/postgres/check-volume.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'codexia-volume-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function cluster(root) {
  const directory = join(root, '18', 'docker');
  mkdirSync(directory, { recursive: true });
  return directory;
}

test('an empty volume is safe for fresh initialization', t => {
  assert.deepEqual(inspectVolume(fixture(t)), { state: 'empty' });
});

test('lost+found does not make a new filesystem look adopted', t => {
  const root = fixture(t);
  mkdirSync(join(root, 'lost+found'));
  assert.deepEqual(inspectVolume(root), { state: 'empty' });
});

test('a PostgreSQL 18 cluster is adoptable', t => {
  const pgdata = cluster(fixture(t));
  writeFileSync(join(pgdata, 'PG_VERSION'), '18\n');
  for (const name of ['base', 'global', 'pg_wal']) mkdirSync(join(pgdata, name));
  writeFileSync(join(pgdata, 'global', 'pg_control'), 'control');
  assert.deepEqual(inspectVolume(join(pgdata, '..', '..')), { state: 'ready', version: '18' });
});

test('a version without core cluster files is rejected', t => {
  const root = fixture(t);
  const pgdata = cluster(root);
  writeFileSync(join(pgdata, 'PG_VERSION'), '18\n');
  mkdirSync(join(pgdata, 'global'));
  assert.equal(inspectVolume(root).state, 'mismatch');
});

test('another or malformed major version is rejected without rewriting the volume', t => {
  const root = fixture(t);
  const version = join(cluster(root), 'PG_VERSION');
  for (const bytes of [Buffer.from('17\n'), Buffer.from([0xb1, 0xb8, 10])]) {
    writeFileSync(version, bytes);
    assert.equal(inspectVolume(root).state, 'mismatch');
    assert.deepEqual(readFileSync(version), bytes);
  }
});

test('a nonempty cluster without PG_VERSION is rejected', t => {
  const root = fixture(t);
  mkdirSync(join(cluster(root), 'global'));
  assert.equal(inspectVolume(root).state, 'mismatch');
});

test('data outside the canonical pgdata directory is rejected without rewriting it', t => {
  for (const relative of ['PG_VERSION', 'pgdata/PG_VERSION']) {
    const root = fixture(t);
    if (relative.includes('/')) mkdirSync(join(root, 'pgdata'));
    const version = join(root, relative);
    writeFileSync(version, '17\n');
    assert.equal(inspectVolume(root).state, 'mismatch');
    assert.equal(readFileSync(version, 'utf8'), '17\n');
    assert.ok(!existsSync(join(root, '18')));
  }
});

test('a symlinked major directory is rejected', t => {
  const root = fixture(t);
  symlinkSync(fixture(t), join(root, '18'), 'dir');
  assert.equal(inspectVolume(root).state, 'mismatch');
  const alias = join(fixture(t), 'volume');
  symlinkSync(fixture(t), alias, 'dir');
  for (const mountpoint of [alias, `${alias}/`, `${alias}/.`]) assert.equal(inspectVolume(mountpoint).state, 'mismatch');
});

test('a symlinked pgdata directory is rejected', t => {
  const root = fixture(t);
  const outside = fixture(t);
  mkdirSync(join(root, '18'));
  writeFileSync(join(outside, 'PG_VERSION'), '18\n');
  symlinkSync(outside, join(root, '18', 'docker'), 'dir');
  assert.equal(inspectVolume(root).state, 'mismatch');
});
