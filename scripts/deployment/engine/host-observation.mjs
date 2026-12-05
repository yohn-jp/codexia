import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAnsibleProcess, targetEnvironment } from './ansible-process.mjs';
import { digestEvidence } from '../preflight/evidence-digest.mjs';

const repositoryRoot = new URL('../../../', import.meta.url);
const baseQuadletNames = Object.freeze(['codexia.network', 'codexia-data.network',
  'codexia-postgres.volume', 'codexia-data.volume', 'codexia-db.container']);
export { baseQuadletNames };

/**
 * Read-only host observation through the existing Ansible `preflight-observe.yml`. The execution origin supplies
 * the explicit target, the protected SSH pin text and a private scratch directory; nothing here reads GitHub
 * variables. R4 installs only the permanent base Quadlets: the API slot belongs to setup-only R5 or the certified
 * R6/R8 deployment, not to host base readiness.
 */
export async function observeLifecycleHost({ context, inventory, targetHost, pin, scratchRoot, authSchemaQuery,
  environment, onProgress = null, recovery = false, adoption = false, lockHolderPid = null }) {
  const { repository, repositoryId, ownerId } = context;
  assert.ok(targetHost && pin && authSchemaQuery && environment && typeof environment === 'object', 'The observation needs its target, pin, auth query and base environment');
  const scratch = await mkdtemp(join(scratchRoot, 'codexia-lifecycle-'));
  try {
    const hostPinSha256 = digestEvidence({ repository, repositoryId, ownerId, target: targetHost, pin });
    const out = join(scratch, 'host.json');
    const vars = join(scratch, 'vars.json');
    const hashOf = async source => createHash('sha256').update(await readFile(new URL(source, repositoryRoot))).digest('hex');
    const quadlets = {};
    for (const name of baseQuadletNames) quadlets[name] = await hashOf('deploy/quadlet/' + name);
    const systemUnits = {};
    const systemUnitSources = {
      'codexia-api.socket': 'deploy/systemd/codexia-api.socket',
      'codexia-api-gate.service': 'deploy/systemd/codexia-api-gate.service',
      'codexia-cloudflared.service': 'deploy/systemd/codexia-cloudflared.service',
    };
    for (const [name, source] of Object.entries(systemUnitSources)) systemUnits[name] = await hashOf(source);
    await writeFile(vars, JSON.stringify({
      codexia_preflight_observation_file: out, codexia_preflight_auth_schema_query: authSchemaQuery,
      codexia_preflight_quadlets: quadlets, codexia_preflight_system_units: systemUnits,
      codexia_preflight_recovery: recovery, codexia_preflight_adoption: adoption,
      ...(lockHolderPid ? { codexia_host_lock_holder_pid: lockHolderPid } : {}),
    }), { mode: 0o600, flag: 'wx' });
    // The same target-identity environment the engine's stages use: `repository-vars.yml` reads it before inventory values.
    await runAnsibleProcess({ label: 'observation', program: 'ansible-playbook', args: ['-i', inventory, 'deploy/ansible/preflight-observe.yml', '--extra-vars', '@' + vars],
      cwd: fileURLToPath(repositoryRoot), env: { ...environment, ...targetEnvironment(context) }, timeoutMs: 180_000, readOnly: true, onProgress });
    return { hostPinSha256, host: JSON.parse(await readFile(out, 'utf8')), authSchemaQuery };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
