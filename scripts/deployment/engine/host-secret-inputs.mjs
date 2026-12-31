// Read operator-selected secret files on the controller with no-follow semantics and return only their bytes in memory.
// The caller places these values in the private, pinned host-program request; they are never arguments or diagnostics.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const BASE = {
  'codexia-postgres-admin-password': 'codexia_postgres_admin_password_file',
  'codexia-postgres-app-password': 'codexia_postgres_app_password_file',
};
const AUTH = {
  'codexia-auth-database-url': 'codexia_auth_database_url_file',
  'codexia-auth-secret': 'codexia_auth_secret_file',
  'codexia-oauth-introspection-client-secret': 'codexia_oauth_introspection_client_secret_file',
};

function readPrivateFile(file) {
  assert.equal(typeof file, 'string');
  assert.ok(file.startsWith('/') && !/[\r\n]/u.test(file));
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const info = fs.fstatSync(fd);
    assert.ok(info.isFile() && info.uid === process.getuid() && [0o400, 0o600].includes(info.mode & 0o777));
    return fs.readFileSync(fd, 'utf8');
  } catch {
    assert.fail('Protected secret input must be a regular, non-symlink file owned by the invoking identity with mode 0400 or 0600');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readSet(variables, names) {
  const values = {};
  for (const [name, variable] of Object.entries(names)) {
    if (variables[variable] === undefined) continue;
    values[name] = readPrivateFile(variables[variable]);
  }
  return Object.keys(values).length === 0 ? null : values;
}

export function baseSecretInputs(variables) {
  return readSet(variables, BASE);
}

export function authSecretInputs(variables) {
  return readSet(variables, AUTH);
}
