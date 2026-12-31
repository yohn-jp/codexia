// The one verifier of the existing PostgreSQL container, shared by observation, deployment and the base stages.
// Self-contained: the remaining Ansible stages run it as `node --input-type=module -` with this file on stdin.
import { execFileSync } from 'node:child_process';

const format = `{"image":{{json .Config.Image}},
"mounts":{{json .Mounts}},
"networks":{{json .NetworkSettings.Networks}},
"ports":{{json .HostConfig.PortBindings}},
"environment":{{json .Config.Env}},
"secrets":{{json .Config.Secrets}}}`;
const secretNames = ['codexia-postgres-admin-password', 'codexia-postgres-app-password'];

/** The reviewed Quadlet owns the PostgreSQL image; a missing or ambiguous assignment fails closed. */
export function databaseImage(quadlet) {
  const lines = quadlet.split('\n').filter(line => /^[ \t]*Image[ \t]*=/u.test(line));
  const image = lines.length === 1 ? lines[0].replace(/^Image=/u, '') : '';
  if (!/^docker\.io\/library\/postgres:18\.[0-9]+-bookworm@sha256:[a-f0-9]{64}$/u.test(image))
    throw new Error('The repository PostgreSQL image pin is missing or ambiguous');
  return image;
}

export function assertDatabaseContainer({ container, secrets, image, home }) {
  // Podman 5.7 reports a digest-only reference in Config.Image for some rootless containers.
  if (container.image !== image && container.image !== image.replace(/:[^@]+@/u, '@'))
    throw new Error("The existing database container does not use the repository's verified PostgreSQL image pin.");
  const mounts = container.mounts ?? [];
  const one = expected => mounts.filter(mount => Object.entries(expected).every(([key, value]) => mount[key] === value)).length === 1;
  const socket = `${home}/.local/share/codexia-backup-postgres`;
  const ids = name => secrets.filter(secret => secret.Spec.Name === name).map(secret => secret.ID);
  const environment = value => (container.environment ?? []).filter(item => item === value).length === 1;
  const valid =
    one({ Type: 'volume', Name: 'codexia-postgres', Destination: '/var/lib/postgresql' }) &&
    one({ Type: 'volume' }) &&
    mounts.filter(mount => /^\/var\/lib\/postgresql(\/|$)/u.test(mount.Destination)).length === 1 &&
    one({
      Destination: '/docker-entrypoint-initdb.d/010-create-app-role.sh',
      Type: 'bind',
      Source: '/etc/codexia/postgres/010-create-app-role.sh',
      RW: false,
    }) &&
    mounts.filter(mount => mount.Type === 'bind').length === 3 &&
    one({ Destination: '/run/codexia-backup-postgresql', Type: 'bind', Source: `${socket}/socket`, RW: true }) &&
    one({ Destination: '/run/codexia-backup-pg_hba.conf', Type: 'bind', Source: `${socket}/pg_hba.conf`, RW: false }) &&
    secrets.length === 2 &&
    Object.keys(container.networks ?? {}).join() === 'codexia-data' &&
    Object.keys(container.ports ?? {}).length === 0 &&
    [
      'PGDATA=/var/lib/postgresql/18/docker',
      'POSTGRES_DB=codexia',
      'POSTGRES_USER=codexia_admin',
      'POSTGRES_PASSWORD_FILE=/run/secrets/admin-password',
    ].every(environment) &&
    container.secrets?.length === 2 &&
    secretNames.every(
      name => ids(name).length === 1 && container.secrets.filter(item => item.Name === name && item.ID === ids(name)[0]).length === 1,
    );
  if (!valid)
    throw new Error('Database container has unexpected PGDATA, storage, network, port, or current secret identity configuration.');
}

export function verifyDatabaseContainer({ home, image, env = process.env }) {
  databaseImage(`Image=${image}`);
  const podman = args => execFileSync('podman', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 });
  let container;
  let secrets;
  try {
    container = JSON.parse(podman(['inspect', '--format', format, 'codexia-db']));
    secrets = JSON.parse(podman(['secret', 'inspect', ...secretNames]));
  } catch {
    // Command output can carry the container environment; it never travels in the error.
    throw new Error('The database container or its secret identities cannot be inspected');
  }
  assertDatabaseContainer({ container, secrets, image, home });
}

if (process.argv[1] === '-') {
  try {
    verifyDatabaseContainer({ home: process.env.HOME, image: process.env.CODEXIA_DB_IMAGE });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
