import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Pool } from 'pg';
import { convergeApplication, initializeFreshPostgresSchema } from './schema.js';
import { packagedSchemaFingerprint, schemaDirectory } from './schema-source.js';

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required');
const admin = new Pool({ connectionString });
after(async () => { await admin.end(); });

test('certified additive schema convergence preserves existing data and rejects destructive plans', async t => {
  const database = 'codexia_schema_maintenance_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE DATABASE "${database}"`);
  const url = new URL(connectionString);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.toString() });
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-schema-maintenance-'));
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE "${database}"`);
    await rm(directory, { recursive: true, force: true });
  });
  await cp(schemaDirectory, directory, { recursive: true });
  const prior = await packagedSchemaFingerprint();
  await initializeFreshPostgresSchema(url.toString());
  const source = path.join(directory, 'public.sql');
  const original = await readFile(source, 'utf8');
  await writeFile(source, original + '\nCREATE TABLE maintenance_probe (value text);\n');
  const target = await packagedSchemaFingerprint(directory);
  await assert.rejects(convergeApplication(url.toString(), {}, prior, prior, directory), /differs from certified target/);
  await assert.rejects(convergeApplication(url.toString(), {}, target, target, directory), /differs from certified prior/);
  assert.deepEqual(await convergeApplication(url.toString(), {}, prior, target, directory), ['public']);
  await pool.query("INSERT INTO maintenance_probe VALUES ('preserved')");
  assert.deepEqual(await convergeApplication(url.toString(), {}, target, target, directory), []);
  await writeFile(source, original);
  await assert.rejects(convergeApplication(url.toString(), {}, target, prior, directory), /outside the atomic additive policy/);
  assert.deepEqual((await pool.query('SELECT * FROM maintenance_probe')).rows, [{ value: 'preserved' }]);
});
