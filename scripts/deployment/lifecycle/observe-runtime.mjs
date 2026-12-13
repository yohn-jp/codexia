import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Run as the existing isolated fixture user. Do not replace real Podman,
// systemd or PostgreSQL observation with a fake transport or test-only API.
const [home] = process.argv.slice(2);
if (!home || !home.startsWith('/home/')) throw new Error('Fixture home is required');
const podman = '/usr/bin/podman';
const systemctl = '/usr/bin/systemctl';

function run(executable, args, label) {
  try {
    return execFileSync(executable, args, { encoding: 'utf8', maxBuffer: 1024 * 1024 }).trim();
  } catch {
    // Do not expose raw OCI inspect data, command stdout or secret-bearing stderr.
    throw new Error(`Runtime observation unavailable: ${label}`);
  }
}
function inspect(name) {
  return JSON.parse(run(podman, ['inspect', '--format', '{{json .}}', name], `inspect ${name}`));
}
function volume(name) {
  const data = JSON.parse(run(podman, ['volume', 'inspect', '--format', '{{json .}}', name], `volume ${name}`));
  return { name: data.Name, mountpoint: data.Mountpoint, createdAt: data.CreatedAt };
}
function hash(relative) {
  return createHash('sha256')
    .update(readFileSync(join(home, relative)))
    .digest('hex');
}
function database(query) {
  return run(
    podman,
    [
      'exec',
      'codexia-db',
      'sh',
      '-ec',
      'export PGPASSWORD="$(cat /run/secrets/admin-password)"; exec psql -X -qAt -v ON_ERROR_STOP=1 -U codexia_admin -d codexia -c "$1"',
      'sh',
      query,
    ],
    'PostgreSQL sentinel',
  );
}

const api = inspect('codexia-api');
const db = inspect('codexia-db');
const volumeState = {
  postgres: volume('codexia-postgres'),
  data: volume('codexia-data'),
};
// PostgreSQL resolves relations before CASE evaluation; preserve the two-step
// absence check and never treat a failed query as an absent database.
const exists = database("SELECT to_regclass('codexia_lifecycle.sentinel') IS NOT NULL");
let databaseSentinel;
if (exists === 't') databaseSentinel = database('SELECT value FROM codexia_lifecycle.sentinel WHERE id = 1');
else if (exists === 'f') databaseSentinel = 'not-created';
else throw new Error('PostgreSQL sentinel existence is unknown');

const writers = run(podman, ['ps', '--filter', 'name=codexia-api', '--format', '{{.ID}}'], 'API writer count');
const current = {
  apiContainer: api.Id,
  apiImage: api.Image,
  apiHealth: api.State?.Health?.Status,
  apiUnit: run(systemctl, ['--user', 'show', '--property=ActiveState', '--value', 'codexia-api.service'], 'API unit'),
  quadletSha: hash('.config/containers/systemd/codexia-api.container'),
  releaseSha: hash('.local/state/codexia-deploy/deployed-release.json'),
  dbContainer: db.Id,
  dbImage: db.Image,
  volumes: volumeState,
  apiWriterCount: writers === '' ? 0 : writers.split(/\r?\n/u).length,
  databaseSentinel,
};
process.stdout.write(JSON.stringify(current) + '\n');
