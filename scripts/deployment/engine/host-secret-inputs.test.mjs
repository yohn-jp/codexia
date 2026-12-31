import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { authSecretInputs, baseSecretInputs } from './host-secret-inputs.mjs';

test('controller secret files require owner-only regular files and are read without following symlinks', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'codexia-secret-inputs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'database-secret');
  writeFileSync(file, 'synthetic-secret\n', { mode: 0o600 });
  const inputs = baseSecretInputs({ codexia_postgres_admin_password_file: file });
  assert.deepEqual(inputs, { 'codexia-postgres-admin-password': 'synthetic-secret\n' });
  assert.equal(authSecretInputs({ codexia_postgres_admin_password_file: file }), null, 'base input names are never reused as Auth inputs');
  assert.equal(baseSecretInputs({ codexia_auth_secret_file: file }), null, 'Auth input names are never reused as base inputs');
  const link = path.join(directory, 'link');
  symlinkSync(file, link);
  assert.throws(() => baseSecretInputs({ codexia_postgres_admin_password_file: link }), { code: 'ERR_ASSERTION' });
  chmodSync(file, 0o644);
  assert.throws(() => baseSecretInputs({ codexia_postgres_admin_password_file: file }), { code: 'ERR_ASSERTION' });
});
