// Read-only observation of the real Cloudflare resources (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc, import contract).
// It issues GET requests only. A resource is `absent` only when a complete listing was read and nothing matched;
// a refused, failed or ambiguous observation throws a coded error instead of being reported as absence.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertNativeAccess,
  nativeAccessAddress,
  nativeAccessName,
  nativeDestinations,
  publicOverridesOf,
} from '../../release/frontend/initial-publication.mjs';
import { stateResourceIds } from '../engine/tofu.mjs';

const API = 'https://api.cloudflare.com/client/v4';
const TIMEOUT_MS = 20_000;
const PER_PAGE = 50;
const MAX_PAGES = 100;
const here = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(here, '../../../');
const defaultContractFile = path.join(repositoryRoot, 'deploy/opentofu/cloudflare/import-contract.json');
const safeId = /^[A-Za-z0-9_.-]{1,128}$/u;
const hex32 = /^[0-9a-f]{32}$/u;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const purposeNames = ['probe', 'ssh_bootstrap', 'ssh_production'];

/** Coded error. Codes: INVALID_INPUT, CONTRACT_MISMATCH, PERMISSION_DENIED, API_FAILED, AMBIGUOUS. */
export class CloudflareObservationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CloudflareObservationError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new CloudflareObservationError(code, message);
};

export function loadContract(file = defaultContractFile) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const baseAddress = address => address.replace(/\[[^\]]*\]$/u, '');

/** `type.name` of every managed resource declared in the shipped HCL directory. */
function hclResourceAddresses(directory) {
  const addresses = new Set();
  for (const file of fs
    .readdirSync(directory)
    .filter(name => name.endsWith('.tf'))
    .sort()) {
    const text = fs.readFileSync(path.join(directory, file), 'utf8');
    for (const match of text.matchAll(/^resource\s+"([a-z0-9_]+)"\s+"([A-Za-z0-9_-]+)"/gmu)) addresses.add(`${match[1]}.${match[2]}`);
  }
  return addresses;
}

function readContractJson(directory, name) {
  return JSON.parse(fs.readFileSync(path.join(directory, `${name}.json`), 'utf8'));
}

function createClient({ token, fetchImpl }) {
  async function get(label, endpoint) {
    let response;
    let body;
    try {
      response = await fetchImpl(API + endpoint, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      body = await response.json();
    } catch (error) {
      // Keep the failure class (never the request or response body, which may carry credentials or private data).
      const kind = [error?.name, error?.cause?.code ?? error?.code].filter(
        item => typeof item === 'string' && /^[A-Za-z0-9_]{1,64}$/u.test(item),
      );
      fail('API_FAILED', `Cloudflare ${label} could not be observed${kind.length ? ` (${kind.join(' ')})` : ''}`);
    }
    if (response.status === 401 || response.status === 403) {
      fail('PERMISSION_DENIED', `Cloudflare ${label} was refused (HTTP ${response.status}); this is not an observed absence`);
    }
    if (!response.ok || body?.success !== true || (body.errors ?? []).length > 0 || body.result === undefined) {
      fail('API_FAILED', `Cloudflare ${label} failed (HTTP ${response.status}); this is not an observed absence`);
    }
    return body;
  }

  /** A complete listing: stops only on the reported last page; an unbounded listing is an error. */
  async function list(label, endpoint) {
    const separator = endpoint.includes('?') ? '&' : '?';
    const fetchPage = async page => {
      const body = await get(label, `${endpoint}${separator}page=${page}&per_page=${PER_PAGE}`);
      if (!Array.isArray(body.result)) fail('API_FAILED', `Cloudflare ${label} list is invalid`);
      return body;
    };
    const first = await fetchPage(1);
    const items = [...first.result];
    const total = first.result_info?.total_pages;
    if (!Number.isSafeInteger(total)) {
      // Without a reported page count the last page is the first short one: pages must be read in order.
      for (let page = 2; first.result.length >= PER_PAGE && page <= MAX_PAGES; page += 1) {
        const body = await fetchPage(page);
        items.push(...body.result);
        if (body.result.length < PER_PAGE) return items;
      }
      return first.result.length < PER_PAGE ? items : fail('API_FAILED', `Cloudflare ${label} pagination exceeded its bound`);
    }
    if (total > MAX_PAGES) return fail('API_FAILED', `Cloudflare ${label} pagination exceeded its bound`);
    // The count is known after the first page: the rest are independent reads, concurrent and joined in page order.
    const rest = await Promise.allSettled(Array.from({ length: Math.max(0, total - 1) }, (_, i) => fetchPage(i + 2)));
    const failed = rest.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    for (const result of rest) items.push(...result.value.result);
    return items;
  }
  /** A non-paginated endpoint returns its entire inventory in result. */
  async function listUnpaginated(label, endpoint) {
    const body = await get(label, endpoint);
    if (!Array.isArray(body.result)) fail('API_FAILED', `Cloudflare ${label} list is invalid`);
    return body.result;
  }
  return { get, list, listUnpaginated };
}

/** Per-path Bypass Applications and their policy left by an earlier deployment, still present in Cloudflare. */
export const retiredProtocolResources = observation =>
  Object.keys(observation.existing).filter(address => /_access_(application|policy)\.public_protocol\[/u.test(address));

/** Rebuild closes the published Native app as well; normal updates only retire the older per-path resources. */
export const closingPublicResources = (observation, rebuilding = false) => [
  ...retiredProtocolResources(observation),
  ...(rebuilding && observation.existing[nativeAccessAddress] ? [nativeAccessAddress] : []),
];

/** Variables that give the retired resources a configuration for the duration of their import. */
export function retiredImportVariables(addresses) {
  const applications = addresses.flatMap(address => /_application\.public_protocol\["([a-z0-9_]+)"\]$/u.exec(address)?.[1] ?? []);
  return {
    retired_public_protocol_applications: JSON.stringify(applications.sort()),
    retired_public_protocol_policy: String(addresses.some(address => address.includes('_policy.public_protocol['))),
  };
}

/**
 * Creates the observer. `variables` carries the approved identity inputs (repository_id, hostnames, tunnel/worker
 * names, author_policy_id, service_token_purposes, public_protocol_enabled). `hcl.directory` is the shipped
 * deploy/opentofu/cloudflare directory; its resource addresses must equal the import contract exactly.
 */
export function createCloudflareObserver({ token, fetch: fetchImpl = globalThis.fetch, contract, hcl, variables }) {
  assert.ok(typeof token === 'string' && token.length >= 20 && !/\s/u.test(token), 'A Cloudflare API token is required');
  assert.equal(typeof fetchImpl, 'function', 'A fetch implementation is required');
  const rules = contract ?? loadContract();
  assert.ok(path.isAbsolute(hcl?.directory ?? ''), 'hcl.directory must be absolute');
  const declared = hclResourceAddresses(hcl.directory);
  const contracted = new Set(Object.keys(rules.resources));
  // Retired resources are observed to be deleted; the HCL declares them only so that they can be imported first.
  const current = Object.keys(rules.resources).filter(address => !rules.resources[address].retired);
  const extra = [...declared].filter(address => !contracted.has(address));
  const missing = current.filter(address => !declared.has(address));
  if (extra.length || missing.length)
    fail('CONTRACT_MISMATCH', `HCL and import contract differ (extra: ${extra.join(', ') || '-'}; missing: ${missing.join(', ') || '-'})`);

  const v = variables ?? {};
  assert.ok(Number.isSafeInteger(v.repository_id) && v.repository_id > 0, 'repository_id must be a positive integer');
  assert.ok(uuid.test(v.author_policy_id ?? ''), 'author_policy_id must be an Access policy UUID');
  for (const key of ['product_hostname', 'management_hostname', 'tunnel_name', 'worker_name']) {
    assert.ok(typeof v[key] === 'string' && v[key].length > 0, `${key} is required`);
  }
  const purposes = [...(v.service_token_purposes ?? [])];
  assert.ok(
    purposes.every(purpose => purposeNames.includes(purpose)),
    'service_token_purposes accepts only probe, ssh_bootstrap and ssh_production',
  );
  const contractDirectory = v.contract_directory ?? path.resolve(hcl.directory, '../../cloudflare');
  const probes = readContractJson(contractDirectory, 'identity-probes');
  const uiRoutes = readContractJson(contractDirectory, 'ui-routes');
  const publicPaths = readContractJson(contractDirectory, 'public-protocol-paths');
  const product = v.product_hostname;
  const management = v.management_hostname;
  const repo = v.repository_id;
  const client = createClient({ token, fetchImpl });

  return {
    async assertTunnelConnectors(accountId, tunnelId, localId = null) {
      assert.ok(hex32.test(accountId) && uuid.test(tunnelId), 'Invalid Tunnel identity');
      const connections = await client.listUnpaginated('tunnel connections', `/accounts/${accountId}/cfd_tunnel/${tunnelId}/connections`);
      if (localId !== null) {
        assert.ok(uuid.test(localId), '新 VM の connector ID を確認できません');
        assert.ok(
          connections.length === 1 &&
            connections[0].id === localId &&
            connections[0].conns?.some(connection => connection.is_pending_reconnect === false),
          '新 VM だけが接続することを Cloudflare で確認できません',
        );
      } else if (connections.length) fail('AMBIGUOUS', '既存 Tunnel に接続中の connector があります。旧 VM を停止して再観測してください');
    },
    /** Observes `{ target: {accountId, zoneId}, existing: {address: id}, absent: [address] }` under the caller's lock. */
    async observe({ accountId, zoneId }) {
      assert.ok(hex32.test(accountId ?? '') && hex32.test(zoneId ?? ''), 'accountId and zoneId must be 32-character hex identifiers');
      const account = `/accounts/${accountId}`;
      const zone = `/zones/${zoneId}`;
      const dnsFor = async hostname => client.list('DNS records', `${zone}/dns_records?name=${encodeURIComponent(hostname)}`);
      // The inventories are independent reads: they run concurrently. A failure is reported in the fixed order below (never by
      // which request finished first), so the same input always stops with the same error.
      const settled = await Promise.allSettled([
        client.list('tunnel inventory', `${account}/cfd_tunnel?is_deleted=false`),
        client.list('Access tags', `${account}/access/tags`),
        client.list('Access policies', `${account}/access/policies`),
        client.list('Access applications', `${account}/access/apps`),
        client.list('Worker inventory', `${account}/workers/workers`),
        // List Routes has no pagination parameters or result_info in the Cloudflare API contract.
        client.listUnpaginated('Worker routes', `${zone}/workers/routes`),
        purposes.length > 0 ? client.list('Access service tokens', `${account}/access/service_tokens`) : [],
        dnsFor(product),
        dnsFor(management),
      ]);
      const failed = settled.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      const [tunnels, tags, policies, apps, workers, routes, tokens, productDns, managementDns] = settled.map(result => result.value);

      const existing = {};
      const absent = [];
      const expected = new Set();
      const decide = (address, matches, label) => {
        assert.ok(!expected.has(address), `Duplicate observation of ${address}`);
        expected.add(address);
        if (matches.length > 1) fail('AMBIGUOUS', `${label}: ${matches.length} resources match the identity`);
        if (matches.length === 1) {
          const [{ id }] = matches;
          assert.ok(typeof id === 'string' && safeId.test(id), `${label}: the observed identifier is unsafe`);
          existing[address] = id;
        } else absent.push(address);
      };
      const appsFor = (domain, label) => {
        const matches = apps.filter(app => app.domain === domain);
        if (matches.some(app => app.type !== 'self_hosted')) fail('AMBIGUOUS', `${label}: a non-self_hosted application owns the domain`);
        return matches.map(app => ({ id: app.id }));
      };

      // Tunnel: name + cloudflare-managed + not deleted. Any same-name tunnel that fails the requirement is a conflict.
      const tunnelName = tunnels.filter(item => item.name === v.tunnel_name);
      if (tunnelName.some(item => item.config_src !== 'cloudflare' || item.deleted_at)) {
        fail('AMBIGUOUS', 'tunnel: a same-name tunnel is not a cloudflare-managed, undeleted tunnel');
      }
      decide(
        'cloudflare_zero_trust_tunnel_cloudflared.codexia',
        tunnelName.map(item => ({ id: item.id })),
        'tunnel',
      );
      const tunnelId = existing['cloudflare_zero_trust_tunnel_cloudflared.codexia'];
      // The connector configuration is keyed by the tunnel: it is observed exactly when the tunnel is.
      decide('cloudflare_zero_trust_tunnel_cloudflared_config.codexia', tunnelId ? [{ id: tunnelId }] : [], 'tunnel configuration');

      // DNS: a same-name record that is not the exact tunnel CNAME (proxied) is another owner's record: stop.
      const tunnelCname = tunnelId ? `${tunnelId}.cfargotunnel.com` : null;
      for (const [address, hostname, records] of [
        ['cloudflare_dns_record.product', product, productDns],
        ['cloudflare_dns_record.management', management, managementDns],
      ]) {
        const same = records.filter(record => record.name === hostname);
        const ours = tunnelCname
          ? same.filter(
              record => record.type === 'CNAME' && String(record.content).toLowerCase() === tunnelCname && record.proxied === true,
            )
          : [];
        if (same.length !== ours.length) fail('AMBIGUOUS', `${address}: a record with the hostname is not the tunnel CNAME`);
        decide(
          address,
          ours.map(record => ({ id: record.id })),
          address,
        );
      }

      // Access tag: name identity; its import identifier is the name.
      const tagName = `codexia-${repo}`;
      decide(
        'cloudflare_zero_trust_access_tag.codexia',
        tags.filter(tag => tag.name === tagName).map(tag => ({ id: tag.name })),
        'access tag',
      );

      // Reusable policies: dedicated names only. A name that resolves to the shared author policy is an ownership conflict.
      const policyNames = {
        'cloudflare_zero_trust_access_policy.probe': `Codexia ${repo} identity-probe`,
        'cloudflare_zero_trust_access_policy.ssh': `Codexia SSH (${repo})`,
        'cloudflare_zero_trust_access_policy.public_protocol[0]': `Codexia ${repo} public-protocol`,
      };
      for (const [address, name] of Object.entries(policyNames)) {
        const matches = policies.filter(policy => policy.name === name);
        if (matches.some(policy => policy.id === v.author_policy_id))
          fail('AMBIGUOUS', `${address}: the shared author policy carries a dedicated name`);
        // The per-path policy is deleted by the migration: only a Bypass policy of that name is ours.
        if (address.includes('.public_protocol') && matches.some(policy => policy.decision !== 'bypass'))
          fail('AMBIGUOUS', `${address}: the dedicated name is not on a Bypass policy`);
        decide(
          address,
          matches.map(policy => ({ id: policy.id })),
          address,
        );
      }

      // Access applications, identified by domain and self_hosted type.
      decide('cloudflare_zero_trust_access_application.product', appsFor(product, 'product application'), 'product application');
      for (const key of Object.keys(probes)) {
        const address = `cloudflare_zero_trust_access_application.probe["${key}"]`;
        decide(address, appsFor(`${product}${probes[key].path}`, address), address);
      }
      decide(
        'cloudflare_zero_trust_access_application.management',
        appsFor(management, 'management application'),
        'management application',
      );
      const nativeDomains = nativeDestinations(product, publicPaths);
      const native = apps.filter(
        app =>
          app.name === nativeAccessName(repo) ||
          [app.domain, ...(app.self_hosted_domains ?? []), ...(app.destinations ?? []).map(item => item.uri)].some(domain =>
            nativeDomains.includes(domain),
          ),
      );
      let nativeAccessPaths = [];
      for (const app of native) {
        try {
          const appPolicies = await client.list('Native Access policies', `${account}/access/apps/${app.id}/policies`);
          nativeAccessPaths = assertNativeAccess(app, appPolicies, product, repo, null);
        } catch {
          fail('AMBIGUOUS', 'Native Access application is not proven to belong to this deployment');
        }
      }
      decide(
        nativeAccessAddress,
        native.map(app => ({ id: app.id })),
        'native API application',
      );
      // Per-path public-protocol resources of an earlier deployment are observed so that the migration can delete them.
      // Deleting needs proven ownership: besides the domain, the declared name, the repository tag and the dedicated policy.
      const bypass = existing['cloudflare_zero_trust_access_policy.public_protocol[0]'];
      for (const key of Object.keys(publicPaths).filter(key => !publicPaths[key].nativeAccess)) {
        const address = `cloudflare_zero_trust_access_application.public_protocol["${key}"]`;
        const domain = `${product}${publicPaths[key].path}`;
        const matches = appsFor(domain, address);
        for (const app of apps.filter(item => item.domain === domain)) {
          const owned =
            app.name === publicPaths[key].name &&
            app.tags?.includes(tagName) &&
            app.policies?.length === 1 &&
            app.policies[0].id === bypass;
          if (!owned) fail('AMBIGUOUS', `${address}: the application at the path is not proven to be ours`);
        }
        decide(address, matches, address);
      }

      // Service tokens: only the requested purposes are observed; the Secret is never read back.
      for (const purpose of purposes) {
        const address = `cloudflare_zero_trust_access_service_token.purpose["${purpose}"]`;
        const name = `codexia-${repo}-${purpose.replace(/_/gu, '-')}`;
        decide(
          address,
          tokens.filter(item => item.name === name).map(item => ({ id: item.id })),
          address,
        );
      }

      // Worker: name identity; the required private subdomain settings must be present and disabled.
      const workerName = workers.filter(worker => worker.name === v.worker_name);
      if (workerName.some(worker => worker.subdomain?.enabled !== false || worker.subdomain?.previews_enabled !== false)) {
        fail('AMBIGUOUS', 'worker: a same-name Worker does not declare disabled subdomain and previews');
      }
      decide(
        'cloudflare_worker.frontend',
        workerName.map(worker => ({ id: worker.id })),
        'worker',
      );

      // Cloudflare accepts a route to the Worker only after its first version exists. Without an explicit request the Worker's own
      // state decides, so a deployed Worker always has its routes observed (and adopted) and a never-deployed one has none declared.
      const workerNeverDeployed = workerName.length === 0 || workerName.every(worker => worker.deployed_on === null);
      const workerRoutes = v.worker_routes_enabled === undefined ? !workerNeverDeployed : v.worker_routes_enabled !== false;
      // Worker routes: pattern identity; the script must match the contract (Worker for routes, none for origin routes).
      const routeScript = new Map([
        ...(workerRoutes ? uiRoutes.routes.map(item => [`${product}${item}`, v.worker_name]) : []),
        ...uiRoutes.originRoutes.map(item => [`${product}${item}`, null]),
      ]);
      for (const [pattern, script] of routeScript) {
        const address = `cloudflare_workers_route.codexia["${pattern}"]`;
        const matches = routes.filter(route => route.pattern === pattern);
        if (matches.some(route => (route.script ?? null) !== script))
          fail('AMBIGUOUS', `${address}: a route with this pattern points elsewhere`);
        decide(
          address,
          matches.map(route => ({ id: route.id })),
          address,
        );
      }

      // Completeness: every observed address was decided exactly once, and every contracted resource was reached
      // (service tokens are reached only when a purpose is requested).
      const observed = new Set([...Object.keys(existing), ...absent]);
      assert.equal(observed.size, expected.size, 'Observation produced an unexpected address');
      const observedBases = new Set([...observed].map(baseAddress));
      for (const base of contracted) {
        if (base.startsWith('cloudflare_zero_trust_access_service_token.')) continue;
        assert.ok(observedBases.has(base), `Observation is incomplete for ${base}`);
      }
      // The first version's existence decides when OpenTofu may declare the Worker routes.
      // The public path overrides actually set on the product application (an empty list while the protocol is disabled).
      const productApp = apps.find(app => app.domain === product);
      const publicPathOverrides = productApp ? publicOverridesOf(productApp) : [];
      return {
        target: { accountId, zoneId },
        existing,
        absent: absent.sort(),
        workerNeverDeployed,
        publicPathOverrides,
        nativeAccessPaths,
        productAccessAud: productApp?.aud,
        nativeAccessAud: native[0]?.aud,
      };
    },
  };
}

/**
 * Import identifiers for the observed existing resources, built from the contract templates. `<account_id>` and
 * `<zone_id>` come from the observation target; every other placeholder is the resource's own observed identifier.
 */
export function importIdsFor(observation, contract = loadContract()) {
  const { accountId, zoneId } = observation.target ?? {};
  return Object.fromEntries(
    Object.keys(observation.existing).map(address => {
      const rule = contract.resources[baseAddress(address)];
      assert.ok(rule, `No import contract for ${address}`);
      const id = observation.existing[address];
      const importId = rule.importId.replace(/<([a-z_]+)>/gu, (_, token) => {
        if (token === 'account_id') return accountId;
        if (token === 'zone_id') return zoneId;
        return id;
      });
      assert.ok(!/[<>]/u.test(importId), `Unresolved import placeholder for ${address}`);
      return [address, importId];
    }),
  );
}

/** Existing resources that the State does not hold yet: `[{address, importId}]` (sorted). Pure; no tofu run. */
export function plannedImports({ observation, state, contract = loadContract() }) {
  const recorded = stateResourceIds(state);
  const ids = importIdsFor(observation, contract);
  return Object.keys(observation.existing)
    .filter(address => !recorded.has(address))
    .sort()
    .map(address => ({ address, importId: ids[address] }));
}
