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

// Protected target identity is written by CTL only after official GitHub App
// repository-variable observation and Cloudflare target validation. Unlike the
// unqualified vars context it binds the selected repo, owner and both hosts.
function assertProtectedTarget(target, { repository, repositoryId, ownerId }, origin, hostname, identity) {
  let record;
  try { record = JSON.parse(target); } catch { throw new Error('Protected Cloudflare target is invalid'); }
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      record.repository !== repository || record.repositoryId !== repositoryId || record.ownerId !== ownerId ||
      record.origin !== origin || record.sshHostname !== hostname || record.configIdentity !== identity ||
      !/^[a-f0-9]{32}$/u.test(record.accountId ?? '') || !/^[a-f0-9]{32}$/u.test(record.zoneId ?? '') ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(record.tunnelId ?? '')) {
    throw new Error('Protected target is not bound to the reviewed repository configuration and Cloudflare account');
  }
}

export async function readDeploymentConfiguration(env = process.env) {
  const target = actionsRepository(env);
  const mode = env.CODEXIA_CONFIGURATION_MODE;
  const values = names.map(name => env[name]);
  if (mode === 'fixture') {
    if (env.GITHUB_EVENT_NAME !== 'pull_request' || values[0] !== 'https://codexia.example.test' ||
        values[1] !== 'codexia-ssh.example.test') throw new Error('Nonproduction configuration is restricted to the explicit PR fixture');
  } else if (mode === 'candidate') {
    // The unprivileged main artifact producer has no protected Environment.
    // Its identity is a proposal, not deployment authority. The protected
    // consumer must verify it against the signed-off target before publishing.
    if (env.GITHUB_EVENT_NAME !== 'workflow_run' || env.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET) {
      throw new Error('Unprotected candidate configuration must originate from the main-source artifact producer');
    }
  } else if (mode === 'repository') {
    if (env.GITHUB_EVENT_NAME === 'pull_request') throw new Error('PR runs cannot use production deployment configuration');
  } else {
    throw new Error('Explicit deployment configuration mode is required');
  }
  const [publicOrigin, managementHostname] = values;
  const identity = deploymentConfigIdentity(target, publicOrigin, managementHostname);
  if (mode === 'repository') {
    assertProtectedTarget(env.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET, target, publicOrigin, managementHostname, identity);
  }
  return { publicOrigin, managementHostname, identity, mode };
}

export async function loadPublicEnvironment(env = process.env) {
  const product = JSON.parse(readFileSync(new URL('../../../deploy/product-contract.json', import.meta.url)));
  const { publicOrigin: origin, managementHostname, identity, mode } = await readDeploymentConfiguration(env);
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
