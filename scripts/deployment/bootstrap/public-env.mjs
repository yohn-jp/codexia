import { appendFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { actionsRepository } from '../../github/repository.mjs';

const names = ['CODEXIA_PUBLIC_ORIGIN', 'CODEXIA_MANAGEMENT_HOSTNAME'];
const validHost = value => typeof value === 'string' && value.length <= 253 &&
  value.includes('.') && isIP(value) === 0 &&
  value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label));

export function deploymentConfigIdentity({ repositoryId, ownerId }, publicOrigin, managementHostname) {
  if (![repositoryId, ownerId].every(id => Number.isSafeInteger(id) && id > 0) ||
      typeof publicOrigin !== 'string' || !publicOrigin.startsWith('https://') ||
      !validHost(publicOrigin.slice(8)) || !validHost(managementHostname) ||
      publicOrigin.slice(8) === managementHostname) throw new Error('Invalid repository deployment configuration');
  return createHash('sha256').update(JSON.stringify({
    schemaVersion: 1, repositoryId, ownerId, publicOrigin, managementHostname,
  })).digest('hex');
}

// A vars context is not evidence of repository scope: Organization/Environment
// values may be inherited. Verify the exact repository REST resource and match
// the immutable values supplied to the job. Denial is not proof of absence.
async function observeRepositoryVariable(target, name, token, fetchImpl) {
  if (!token) throw new Error('Repository Variables read authorization is unavailable');
  const response = await fetchImpl(`https://api.github.com/repos/${target.repository}/actions/variables/${name}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28' }, redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Repository-scoped ${name} could not be verified (HTTP ${response.status}); Variables: read is required`);
  const record = await response.json();
  if (record?.name !== name || typeof record.value !== 'string') throw new Error(`Invalid Repository Variable response for ${name}`);
  return record.value;
}

export async function readDeploymentConfiguration(env = process.env, fetchImpl = fetch) {
  const target = actionsRepository(env);
  const mode = env.CODEXIA_CONFIGURATION_MODE;
  const values = names.map(name => env[name]);
  if (mode === 'fixture') {
    if (env.GITHUB_EVENT_NAME !== 'pull_request' || values[0] !== 'https://codexia.example.test' ||
        values[1] !== 'codexia-ssh.example.test') throw new Error('Nonproduction configuration is restricted to the explicit PR fixture');
  } else if (mode === 'repository') {
    if (env.GITHUB_EVENT_NAME === 'pull_request') throw new Error('PR runs cannot use production deployment configuration');
    const observed = await Promise.all(names.map(name => observeRepositoryVariable(target, name, env.GH_TOKEN, fetchImpl)));
    if (observed.some((value, i) => value !== values[i])) throw new Error('Workflow variables differ from the selected Repository Variables');
  } else {
    throw new Error('Explicit deployment configuration mode is required');
  }
  const [publicOrigin, managementHostname] = values;
  const identity = deploymentConfigIdentity(target, publicOrigin, managementHostname);
  return { publicOrigin, managementHostname, identity, mode };
}

export async function loadPublicEnvironment(env = process.env, fetchImpl = fetch) {
  const product = JSON.parse(readFileSync(new URL('../../../deploy/product-contract.json', import.meta.url)));
  const { publicOrigin: origin, managementHostname, identity, mode } = await readDeploymentConfiguration(env, fetchImpl);
  return {
    CODEXIA_PUBLIC_ORIGIN: origin,
    CODEXIA_MANAGEMENT_HOSTNAME: managementHostname,
    CODEXIA_DEPLOYMENT_CONFIG_IDENTITY: identity,
    CODEXIA_DEPLOYMENT_CONFIG_MODE: mode,
    VITE_CODEXIA_OAUTH_ISSUER: origin + '/api/auth',
    VITE_CODEXIA_OAUTH_CLIENT_ID: product.webClientId,
    VITE_CODEXIA_API_AUDIENCE: origin + '/api',
    VITE_CODEXIA_OAUTH_DESKTOP_REDIRECT_URI: origin + product.desktopCallbackPath,
    VITE_CODEXIA_OAUTH_SCOPES: product.scopes,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const settings = await loadPublicEnvironment();
  for (const [key, value] of Object.entries(settings)) {
    if (typeof value !== 'string' || !value || /[\r\n]/u.test(value)) throw new Error('Invalid production setting ' + key);
    appendFileSync(process.env.GITHUB_ENV, key + '=' + value + '\n');
  }
}
