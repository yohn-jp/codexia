import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { classifyEdgeFailure } from '../../deployment/preflight/edge-failure.mjs';
import { actionsRepository, assertReleaseRepositoryBinding } from '../../github/repository.mjs';
import {
  assertProbeDenied,
  IDENTITY_PROBE_PATHS,
  probeScopedIdentityAccess,
  readLiveJson,
} from '../../verification/infrastructure/identity-probe-client.mjs';
import { assertFrontendIdentity, readFrontendReleaseConfiguration } from '../frontend/verify-compatibility.mjs';

const readConfig = async name => JSON.parse(await readFile(new URL(`../../../deploy/cloudflare/${name}.json`, import.meta.url), 'utf8'));
const [identities, routes, protocols] = await Promise.all([
  readConfig('identity-probes'),
  readConfig('ui-routes'),
  readConfig('public-protocol-paths'),
]);
const worker = 'codexia-frontend';
const publicationControls = ['_headers', '_redirects'];
const root = fileURLToPath(new URL('../../../', import.meta.url));
const identityPaths = Object.values(identities).map(({ path }) => path);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const hexId = /^[a-f0-9]{32}$/u;
const workerIdPattern = /^[a-zA-Z0-9_-]{1,128}$/u;
const api = 'https://api.cloudflare.com/client/v4';
const publicationService = 'unix:/run/codexia-ingress.sock';
const managementService = 'ssh://127.0.0.1:22';
const serviceTokenTag = 'codexia-scope';
// 初回アップロードで使う拡張子別のContent-Type（認定済みFrontend archiveの静的資産）。未登録の拡張子は下で application/null とする。
const contentTypes = Object.freeze({
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  map: 'application/json',
  webmanifest: 'application/manifest+json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/vnd.microsoft.icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  txt: 'text/plain',
  xml: 'application/xml',
  wasm: 'application/wasm',
});
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function parseOrigin(origin) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error('Deployment requires a valid HTTPS application origin');
  }
  assert.ok(
    parsed.protocol === 'https:' &&
      parsed.href === `https://${parsed.hostname}/` &&
      /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])$/u.test(parsed.hostname) &&
      !isIP(parsed.hostname),
    'Deployment requires a valid HTTPS application origin',
  );
  return parsed;
}

export function protectedCloudflareTarget(env = process.env) {
  const target = JSON.parse(env.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET || 'null');
  const keys = [
    'repository',
    'repositoryId',
    'ownerId',
    'origin',
    'accountId',
    'zoneId',
    'tunnelId',
    'authorPolicyId',
    'ciPolicyId',
    'sshHostname',
    'sshPolicyId',
    'tunnelTeamName',
    'publicProtocolEnabled',
    'configIdentity',
  ];
  assert.ok(
    target && keys.every(key => Object.hasOwn(target, key)) && Object.keys(target).length === keys.length,
    'Invalid protected Cloudflare target',
  );
  assertReleaseRepositoryBinding(target, actionsRepository(env));
  assert.equal(target.origin, env.CODEXIA_PUBLIC_ORIGIN, 'Protected Cloudflare origin differs from the certified source');
  assert.equal(target.sshHostname, env.CODEXIA_MANAGEMENT_HOSTNAME, 'Protected SSH hostname differs from the certified source');
  assert.ok(
    /^[a-f0-9]{64}$/u.test(target.configIdentity) && target.configIdentity === env.CODEXIA_DEPLOYMENT_CONFIG_IDENTITY,
    'Protected Cloudflare target configuration identity differs from the certified repository settings',
  );
  return target;
}

export function deploymentEdgeFromEnvironment(env = process.env, fetchImpl = fetch) {
  return createDeploymentEdge({
    ...protectedCloudflareTarget(env),
    readToken: env.CODEXIA_DEPLOYMENT_CLOUDFLARE_READ_TOKEN,
    accessEnv: env,
    fetchImpl,
  });
}

function candidateTag(artifactDigest) {
  assert.ok(
    typeof artifactDigest === 'string' && /^sha256:[a-f0-9]{64}$/u.test(artifactDigest),
    'Frontend artifact SHA-256 digest is invalid',
  );
  return `frontend-${artifactDigest.slice(7)}`;
}

function publicationControl(assets, name) {
  const bytes = assets.get(name);
  assert.ok(Buffer.isBuffer(bytes), 'Missing certified frontend publication control');
  return bytes;
}

// The first version must be created without a deployment, even when no
// previous version exists. Do not use a script upload or wrangler deploy here.
// https://developers.cloudflare.com/workers/static-assets/direct-upload/
export async function runInitialWorkerUpload({ accountId, workerId, workerToken, tag, assets, fetchImpl = fetch, mimeLookup }) {
  assert.ok(hexId.test(accountId) && workerIdPattern.test(workerId), 'Invalid initial Worker target');
  assert.ok(
    typeof workerToken === 'string' && workerToken.length > 0 && workerToken.trim() === workerToken,
    'Missing Worker publication credential',
  );
  assert.match(tag, /^frontend-[a-f0-9]{64}$/u);
  assert.ok(assets instanceof Map, 'Initial Worker upload requires the certified frontend archive');
  const config = JSON.parse(await readFile(join(root, 'edge/frontend/wrangler.jsonc'), 'utf8'));
  assert.equal(config.name, worker);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.match(config.compatibility_date, /^\d{4}-\d{2}-\d{2}$/u);
  assert.equal(config.assets.html_handling, 'none');
  assert.equal(config.assets.not_found_handling, 'none');

  const lookup = mimeLookup ?? (name => contentTypes[extname(name).slice(1).toLowerCase()]);
  const modules = publicationControls.map(name => ({
    name,
    content_type: 'text/plain',
    content_base64: publicationControl(assets, name).toString('base64'),
  }));
  const manifest = {};
  const byHash = new Map();
  for (const [name, bytes] of assets) {
    if (publicationControls.includes(name)) continue;
    const hash = sha256(bytes.toString('base64') + extname(name).slice(1)).slice(0, 32);
    const type = lookup(name) || 'application/null';
    const previous = byHash.get(hash);
    assert.ok(!previous || (previous.bytes.equals(bytes) && previous.type === type), 'Ambiguous frontend asset hash');
    byHash.set(hash, { bytes, type });
    manifest[`/${name}`] = { hash, size: bytes.length };
  }
  assert.ok(byHash.size > 0, 'No frontend assets to upload');

  // Keep credentials and server response bodies out of diagnostics, including
  // when the fetch implementation throws an error with request details.
  async function post(label, path, token, body, { allowMissingResult = false } = {}) {
    let response, envelope;
    try {
      const headers = { Authorization: `Bearer ${token}` };
      if (!(body instanceof FormData)) headers['Content-Type'] = 'application/json';
      response = await fetchImpl(api + path, {
        method: 'POST',
        headers,
        body: body instanceof FormData ? body : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(120_000),
      });
      envelope = await response.json();
    } catch {
      throw new Error(`Cloudflare ${label} response could not be verified`);
    }
    const result = envelope?.result;
    // Only a successful intermediate asset upload may omit its result.
    const validResult = result !== null && typeof result === 'object' && !Array.isArray(result);
    assert.ok(
      response.ok &&
        envelope?.success === true &&
        !envelope.errors?.length &&
        (validResult || (allowMissingResult && [200, 202].includes(response.status) && result == null)),
      `Cloudflare ${label} failed`,
    );
    return { status: response.status, result: result ?? {} };
  }
  const validJwt = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
  const account = `/accounts/${accountId}/workers`;
  const { result: session } = await post('asset upload session', `${account}/scripts/${worker}/assets-upload-session`, workerToken, {
    manifest,
  });
  assert.ok(validJwt(session.jwt) && Array.isArray(session.buckets), 'Invalid asset upload session');
  const requested = new Set();
  for (const bucket of session.buckets) {
    assert.ok(Array.isArray(bucket) && bucket.length > 0, 'Invalid asset upload bucket');
    for (const hash of bucket) {
      assert.ok(byHash.has(hash) && !requested.has(hash), 'Invalid or duplicate requested asset hash');
      requested.add(hash);
    }
  }
  let completionJwt = session.buckets.length === 0 ? session.jwt : undefined;
  for (let index = 0; index < session.buckets.length; index++) {
    const form = new FormData();
    for (const hash of session.buckets[index]) {
      const { bytes, type } = byHash.get(hash);
      form.append(hash, new Blob([bytes.toString('base64')], { type }), hash);
    }
    const last = index === session.buckets.length - 1;
    const { result, status } = await post('asset upload', `${account}/assets/upload?base64=true`, session.jwt, form, {
      allowMissingResult: !last,
    });
    // Cloudflare answers an intermediate bucket with 202 (Accepted, no token) and the bucket that completes the set with 201 and the token.
    if (last) {
      assert.ok(status === 201 && validJwt(result.jwt), 'Missing completed asset upload token');
      completionJwt = result.jwt;
    } else {
      assert.ok(
        [200, 202].includes(status) && !result.jwt,
        `Asset upload bucket ${index + 1}/${session.buckets.length} ended with status ${status}`,
      );
    }
  }
  const { result: version } = await post(
    'initial Worker version',
    `${account}/workers/${encodeURIComponent(workerId)}/versions?deploy=false`,
    workerToken,
    {
      compatibility_date: config.compatibility_date,
      annotations: { 'workers/tag': tag },
      assets: { jwt: completionJwt, config: { html_handling: 'none', not_found_handling: 'none' } },
      modules,
    },
  );
  assert.ok(
    uuid.test(version.id) && Array.isArray(version.urls) && version.urls.length === 0,
    'Invalid or publicly addressable staged first Worker version',
  );
  return version.id;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map(key => [key, canonical(value[key])]),
    );
  }
  return value;
}

function allowsHostname(pattern, hostname) {
  const host = pattern
    .replace(/^https?:\/\//u, '')
    .split('/')[0]
    .toLowerCase();
  if (!host.includes('*')) return host === hostname;
  const escaped = host
    .split('*')
    .map(part => part.replaceAll('.', '\\.'))
    .join('.*');
  if (!/^[a-z0-9.*\\-]+$/u.test(escaped)) return true;
  return new RegExp(`^${escaped}$`, 'u').test(hostname);
}

function assertPolicyIds(policies, expected) {
  assert.ok(
    Array.isArray(policies) && policies.length === expected.length,
    'Cloudflare Access application policies differ from the intended boundary',
  );
  for (const [index, [decision, id, tags]] of expected.entries()) {
    const policy = policies.find(item => Number(item.precedence) === index + 1);
    assert.ok(
      policy?.decision === decision && (!id || policy.id === id),
      'Cloudflare Access application policy decision or identity changed',
    );
    if (decision === 'non_identity') {
      assert.ok(
        !policy.require?.length && !policy.exclude?.length && Array.isArray(policy.include),
        'Cloudflare Service Auth policy constraints changed',
      );
      assert.deepEqual(
        policy.include.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        tags.toSorted().map(value => ({ service_token_tag: { key: serviceTokenTag, value } })),
        'Cloudflare Service Auth policy must select only the repository and purpose tags',
      );
    }
  }
}

// Access's path destinations inherit subpaths, while overrides are exact unless wildcarded.
// Keep the two parent exceptions and separate the non-overlapping Native destinations.
export const parentProtocolOverrides = (paths = protocols) =>
  Object.values(paths)
    .filter(item => item.nativeAccess !== 'standalone')
    .map(item => `public ${item.path}`)
    .sort();
export const nativeAccessName = repositoryId => `Codexia ${repositoryId} native-api`;
export const nativeAccessAddress = 'cloudflare_zero_trust_access_application.native[0]';
export const nativeDestinations = (host, paths = protocols) =>
  Object.values(paths)
    .filter(item => item.nativeAccess === 'standalone')
    .map(item => host + item.path)
    .sort();

export function assertNativeAccess(app, policies, host, repositoryId, paths = protocols) {
  const expected = paths && nativeDestinations(host, paths);
  const actual = (app.destinations ?? [])
    .map(item => {
      assert.ok(item.type === 'public' && !item.overrides?.length, 'Native Access destination is not a public URI');
      return item.uri;
    })
    .sort();
  assert.ok(
    app.type === 'self_hosted' &&
      uuid.test(app.id) &&
      /^[a-f0-9]{64}$/u.test(app.aud) &&
      app.name === nativeAccessName(repositoryId) &&
      actual.includes(app.domain) &&
      actual.every(uri => typeof uri === 'string' && uri.startsWith(`${host}/`) && uri.length > host.length + 1 && !/[?#\s]/u.test(uri)) &&
      new Set(actual).size === actual.length &&
      isDeepStrictEqual(app.tags, [`codexia-${repositoryId}`]),
    'Native Access application identity is not owned by this deployment',
  );
  if (expected) assert.deepEqual(actual, expected, 'Native Access application destinations differ from the reviewed topology');
  if (app.self_hosted_domains?.length) assert.deepEqual([...app.self_hosted_domains].sort(), actual);
  assertPolicyIds(policies, [['bypass']]);
  const [policy] = policies;
  assert.ok(
    policy.name === 'Native API' && !policy.require?.length && !policy.exclude?.length,
    'Native Access policy is not the dedicated application policy',
  );
  assert.deepEqual(policy.include, [{ everyone: {} }], 'Native Access policy is not the exact approved policy');
  return actual;
}

export const protocolResourceAddresses = Object.freeze({
  product: 'cloudflare_zero_trust_access_application.product',
  native: nativeAccessAddress,
  tunnel: 'cloudflare_zero_trust_tunnel_cloudflared_config.codexia',
});

export const publicOverridesOf = app =>
  (app.destinations ?? [])
    .flatMap(item => item.overrides ?? [])
    .map(item => `${item.behavior} ${item.path_pattern}`)
    .sort();

export const validPublicOverrides = values =>
  Array.isArray(values) && values.every(value => /^public \/[^\s?#]*$/u.test(value)) && new Set(values).size === values.length;

export function publishedOverrides(observed) {
  return isDeepStrictEqual(observed, parentProtocolOverrides());
}

// One projection of the provider's State/Plan attributes. No historical source list or credentials.
export function protocolAttributes(product, native, tunnel) {
  const ingress = tunnel?.config?.ingress;
  return {
    overrides: product ? publicOverridesOf(product) : null,
    productIdentity: product?.id && { id: product.id, aud: product.aud },
    nativeIdentity: native?.id && { id: native.id, aud: native.aud },
    native: native ? (native.destinations ?? []).map(item => item.uri).sort() : [],
    ingress: ingress ? ingress.slice(0, Math.max(0, ingress.length - Object.keys(identities).length - 3)).map(item => item.path) : null,
  };
}

export function priorProtocolOfPlan(plan) {
  const before = address => {
    const change = plan.resource_changes?.find(item => item.address === address);
    return change
      ? change.change?.before
      : plan.prior_state?.values?.root_module?.resources?.find(item => item.address === address)?.values;
  };
  return {
    ...protocolAttributes(...Object.values(protocolResourceAddresses).map(before)),
    nativeCreated:
      plan.resource_changes?.some(item => item.address === nativeAccessAddress && item.change?.actions?.includes('create')) === true,
  };
}

/** Cloudflare accepts a Worker version before its reads and the served screen show it: at most 30 seconds. */
export const PROPAGATION = Object.freeze({ attempts: 6, intervalMs: 5_000 });

/** Observe again, never changing anything, while `settled` says the approved previous state is still read. */
export async function observeUntil(observe, settled, wait = delay) {
  // Every observation is judged, the last one included: a conflicting state read at the bound must still stop.
  for (let attempt = 1; ; attempt += 1) {
    const value = await observe();
    if (settled(value) || attempt === PROPAGATION.attempts) return value;
    await wait(PROPAGATION.intervalMs);
  }
}

export function createDeploymentEdge({
  origin,
  accountId,
  zoneId,
  tunnelId,
  repositoryId,
  authorPolicyId,
  ciPolicyId,
  sshHostname,
  sshPolicyId,
  tunnelTeamName,
  publicProtocolEnabled,
  ownedProtocolDrift = false,
  priorProtocol,
  readToken,
  workerToken,
  accessEnv = process.env,
  fetchImpl = fetch,
  uploadInitialVersion = runInitialWorkerUpload,
  wait,
}) {
  const target = parseOrigin(origin);
  const managementHost = parseOrigin(`https://${sshHostname}`).hostname;
  assert.ok(
    sshHostname === managementHost && managementHost !== target.hostname && Number.isSafeInteger(repositoryId) && repositoryId > 0,
    'Invalid certified SSH hostname or repository identity',
  );
  assert.ok(hexId.test(accountId) && hexId.test(zoneId) && uuid.test(tunnelId), 'Cloudflare deployment resource IDs are invalid');
  const accountPath = `/accounts/${accountId}`;
  const zonePath = `/zones/${zoneId}`;
  const workerPath = `${accountPath}/workers/scripts/${worker}`;

  async function request(label, path, { method = 'GET', token = readToken, body } = {}) {
    assert.ok(typeof token === 'string' && token.length > 0 && token.trim() === token, `Missing Cloudflare credential for ${label}`);
    let response, envelope;
    try {
      response = await fetchImpl(api + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(20_000),
      });
      envelope = await response.json();
    } catch {
      throw new Error(`Cloudflare ${label} response could not be verified`);
    }
    if (!response.ok || envelope?.success !== true || envelope.errors?.length || envelope.result == null) {
      throw new Error(`Cloudflare ${label} failed (HTTP ${response.status})`);
    }
    return envelope;
  }

  async function result(label, path, options) {
    return (await request(label, path, options)).result;
  }

  async function list(label, path) {
    const items = [];
    const separator = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= 100; page++) {
      const envelope = await request(label, `${path}${separator}page=${page}&per_page=50`);
      assert.ok(Array.isArray(envelope.result), `Cloudflare ${label} list is invalid`);
      items.push(...envelope.result);
      const total = envelope.result_info?.total_pages;
      if ((Number.isSafeInteger(total) && page >= total) || (total === undefined && envelope.result.length < 50)) return items;
    }
    throw new Error(`Cloudflare ${label} pagination exceeded its bound`);
  }

  async function observeDeployment({ allowAbsent = false, path = workerPath } = {}) {
    const { deployments } = await result('Worker deployments', `${path}/deployments?per_page=1`);
    if (allowAbsent && Array.isArray(deployments) && deployments.length === 0) return null;
    const latest = deployments?.[0];
    const created = latest?.created_on;
    const timestamp =
      typeof created === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(created)
        ? Date.parse(created)
        : NaN;
    assert.ok(
      latest?.strategy === 'percentage' &&
        uuid.test(latest.id) &&
        latest.versions?.length === 1 &&
        uuid.test(latest.versions[0].version_id) &&
        latest.versions[0].percentage === 100 &&
        Number.isFinite(timestamp),
      'Expected one Worker version serving 100% of traffic with a deployment timestamp',
    );
    return { id: latest.id, versionId: latest.versions[0].version_id, createdAt: new Date(timestamp).toISOString() };
  }

  function assertPrivateWorker(settings) {
    assert.ok(settings?.enabled === false && settings?.previews_enabled === false, 'Worker subdomain and preview URLs must be disabled');
  }

  async function readVersion(versionId, path, { includeModules = false } = {}) {
    assert.ok(typeof versionId === 'string' && uuid.test(versionId), 'Worker version UUID is invalid');
    const version = await result('Worker version', `${path}/versions/${versionId}${includeModules ? '?include=modules' : ''}`);
    assert.ok(version.id === versionId, 'Cloudflare did not confirm the exact Worker version UUID');
    return version;
  }

  async function readWorkerInventory() {
    const workers = await list('Worker inventory', `${accountPath}/workers/workers`);
    assert.ok(
      workers.every(
        item => typeof item?.id === 'string' && workerIdPattern.test(item.id) && typeof item.name === 'string' && item.name.length > 0,
      ) &&
        new Set(workers.map(item => item.id)).size === workers.length &&
        new Set(workers.map(item => item.name)).size === workers.length,
      'Worker inventory is ambiguous',
    );
    return workers;
  }

  async function readNormalVersion(versionId, { initialWorkerId, includeModules = false } = {}) {
    const resource = (await readWorkerInventory()).find(item => item.name === worker);
    assert.ok(resource && (!initialWorkerId || resource.id === initialWorkerId), 'Normal Worker resource identity changed');
    assertPrivateWorker(resource.subdomain);
    return readVersion(versionId, `${accountPath}/workers/workers/${resource.id}`, { includeModules });
  }

  async function assertWorkerArtifact({ versionId, artifactDigest, initialWorkerId, initialControls }) {
    const tag = candidateTag(artifactDigest);
    const version = await readNormalVersion(versionId, { initialWorkerId, includeModules: initialControls !== undefined });
    assert.ok(version.annotations?.['workers/tag'] === tag, 'Candidate Worker version tag does not match the verified frontend archive');
    assert.ok(Array.isArray(version.urls) && version.urls.length === 0, 'Candidate Worker must not have a public preview');
    if (initialControls !== undefined) {
      const settings = version.assets?.config;
      assert.ok(
        initialControls &&
          Object.keys(initialControls).length === publicationControls.length &&
          settings?.html_handling === 'none' &&
          settings.not_found_handling === 'none' &&
          !version.main_module &&
          Array.isArray(version.modules) &&
          version.modules.length === publicationControls.length,
        'Initial Worker version must contain only static assets and the certified publication controls',
      );
      for (const name of publicationControls) {
        const module = version.modules.find(entry => entry.name === name && entry.content_type === 'text/plain');
        assert.ok(
          typeof module?.content_base64 === 'string' && sha256(Buffer.from(module.content_base64, 'base64')) === initialControls[name],
          'Initial Worker publication controls differ from the certified archive',
        );
      }
    }
    return { versionId, tag };
  }

  async function assertStaged(input) {
    const [staged, deployment] = await Promise.all([assertWorkerArtifact(input), observeDeployment({ allowAbsent: true })]);
    assert.notEqual(staged.versionId, deployment?.versionId, 'Candidate Worker must be staged without live traffic');
    return staged;
  }

  // `assets` (the verified archive's files) is the only upload input: Cloudflare receives exactly those bytes through
  // the direct asset upload, never the repository's local static directory.
  async function stage({ previousVersionId, artifactDigest, assets }) {
    const tag = candidateTag(artifactDigest);
    assert.ok(assets instanceof Map, 'Worker upload requires the certified frontend archive');
    const initial = previousVersionId === null ? await observeIngress({ lifecycle: true }) : null;
    if (initial) {
      assert.ok(
        initial.workerId && initial.routesReady && initial.workerNeverDeployed && initial.deployment === null,
        'Prepare the unused private Worker and canonical routes before the initial candidate upload',
      );
    }
    const [before] = initial
      ? [initial.deployment]
      : await Promise.all([observeDeployment({ allowAbsent: true }), readNormalVersion(previousVersionId)]);
    assert.ok((before?.versionId ?? null) === previousVersionId, 'Active Worker version changed before candidate upload');
    assert.ok(
      typeof workerToken === 'string' && workerToken.length > 0 && workerToken.trim() === workerToken,
      'Missing Cloudflare credential for candidate upload',
    );
    const normalWorkerId = initial ? undefined : (await readWorkerInventory()).find(item => item.name === worker)?.id;
    assert.ok(initial || normalWorkerId, 'Normal Worker resource is missing');
    const initialControls = Object.fromEntries(publicationControls.map(name => [name, sha256(publicationControl(assets, name))]));
    const versionId = await uploadInitialVersion({
      accountId,
      workerId: initial?.workerId ?? normalWorkerId,
      workerToken,
      tag,
      assets,
      fetchImpl,
    });
    const [staged, after] = await Promise.all([
      assertStaged({ versionId, artifactDigest, initialWorkerId: initial?.workerId ?? normalWorkerId, initialControls }),
      observeDeployment({ allowAbsent: true }),
    ]);
    assert.deepEqual(after, before, 'Active Worker deployment changed during candidate upload');
    if (initial) {
      const latest = await observeIngress({ lifecycle: true });
      assert.ok(
        latest.ingressDigest === initial.ingressDigest && latest.workerNeverDeployed && latest.deployment === null,
        'Initial Worker or ingress changed during candidate upload',
      );
    }
    return { ...staged, initialControls };
  }

  async function promoteVersion({ fromVersionId, toVersionId }, assertBoundary) {
    await assertBoundary(false);
    const [before] = await Promise.all([observeDeployment({ allowAbsent: true }), readNormalVersion(toVersionId)]);
    if (before?.versionId === toVersionId) return before;
    assert.ok(
      (fromVersionId === null || uuid.test(fromVersionId)) && (before?.versionId ?? null) === fromVersionId,
      'Cloudflare has an unexpected live Worker version',
    );
    try {
      await result('Worker deployment update', `${workerPath}/deployments`, {
        method: 'POST',
        token: workerToken,
        body: { strategy: 'percentage', versions: [{ version_id: toVersionId, percentage: 100 }] },
      });
    } catch {
      // Observe the deployment even when Cloudflare did not return a usable reply.
    }
    // The promotion is sent once; only its observation is repeated, and only while the version it replaces is read.
    const after = await observeUntil(
      () => observeDeployment({ allowAbsent: true }),
      current => (current?.versionId ?? null) !== fromVersionId,
      wait,
    );
    assert.ok(after?.versionId === toVersionId, 'Cloudflare did not confirm the requested Worker version at 100%');
    await assertBoundary(true);
    return after;
  }

  // A later read may still show the replaced version; any third version is a conflicting change.
  function assertPromoted(current, fromVersionId, toVersionId, message) {
    assert.ok([fromVersionId, toVersionId].includes(current.deployment?.versionId ?? null), message);
  }

  // The R5 controller has already admitted a certified fresh installation.
  // The normal Access topology is required throughout publication.
  async function deployForOwnerEnrollment({ observed, staged, artifactDigest }) {
    assert.ok(
      observed?.workerId &&
        observed.routesReady &&
        observed.workerRoutesDeclared !== false &&
        observed.publicProtocolEnabled === false &&
        observed.backend === null,
      'Owner enrollment requires protected canonical ingress',
    );
    await assertWorkerArtifact({ ...staged, artifactDigest, initialWorkerId: observed.workerId });
    const fromVersionId = observed.deployment?.versionId ?? null;
    const toVersionId = staged.versionId;
    return promoteVersion({ fromVersionId, toVersionId }, async after => {
      const current = await observeLifecycle({ backendExpected: false, ownerSetup: true });
      assert.ok(
        current.routesReady && current.ingressDigest === observed.ingressDigest && current.workerId === observed.workerId,
        'Canonical ingress changed during owner enrollment publication',
      );
      if (!after) assert.deepEqual(current.deployment, observed.deployment, 'Approved Worker deployment changed before publication');
      else assertPromoted(current, fromVersionId, toVersionId, 'Owner enrollment Worker version changed after publication');
    });
  }

  // Ordinary update: a staged candidate replaces the existing Worker version while the Backend serves traffic. The
  // same version promotion and ingress/Worker boundary checks as owner enrollment, with the Backend expected live.
  // A protected restore (`recovery`) replaces the retained screen before the restored Backend is published, so the Backend
  // must be absent there instead.
  async function deployNormalVersion({ observed, staged, artifactDigest, recovery = false }) {
    assert.ok(
      observed?.workerId && observed.routesReady && observed.deployment?.versionId && (recovery ? !observed.backend : observed.backend),
      recovery
        ? 'A restored Frontend update requires an unpublished Backend and an existing Worker version'
        : 'An ordinary Frontend update requires a running Backend and an existing Worker version',
    );
    await assertWorkerArtifact({ ...staged, artifactDigest, initialWorkerId: observed.workerId });
    const fromVersionId = observed.deployment.versionId;
    const toVersionId = staged.versionId;
    return promoteVersion({ fromVersionId, toVersionId }, async after => {
      const current = await observeLifecycle({ backendExpected: !recovery });
      assert.ok(
        current.routesReady && current.ingressDigest === observed.ingressDigest && current.workerId === observed.workerId,
        'Canonical ingress changed during Frontend publication',
      );
      if (!after) assert.deepEqual(current.deployment, observed.deployment, 'Approved Worker deployment changed before publication');
      else assertPromoted(current, fromVersionId, toVersionId, 'Frontend Worker version changed after publication');
    });
  }

  async function observeIngress({ lifecycle = false, tolerateStaleIngress = false, settlingPublicProtocol = false } = {}) {
    const policyIds = [authorPolicyId, ciPolicyId, sshPolicyId];
    assert.ok(
      policyIds.every(id => uuid.test(id)) &&
        new Set(policyIds).size === policyIds.length &&
        typeof publicProtocolEnabled === 'boolean' &&
        /^[a-z0-9-]+$/u.test(tunnelTeamName ?? ''),
      'Access policy IDs, Tunnel team and protocol ingress setting must be pinned',
    );
    const host = target.hostname;
    const publicOverrides = parentProtocolOverrides();
    const expectedNative = nativeDestinations(host);
    const publicDrift = lifecycle && tolerateStaleIngress && Boolean(ownedProtocolDrift) && !settlingPublicProtocol;
    const boundIdentity = kind => (publicDrift ? ownedProtocolDrift : settlingPublicProtocol ? priorProtocol : null)?.[`${kind}Identity`];
    const assertBoundIdentity = (kind, app) => {
      const bound = boundIdentity(kind);
      if (publicDrift || settlingPublicProtocol) {
        assert.ok(
          (bound && app.id === bound.id && app.aud === bound.aud) ||
            (kind === 'native' && settlingPublicProtocol && !bound && priorProtocol?.nativeCreated),
          'Cloudflare Access identity changed since the State or Plan observation',
        );
      }
    };
    const expectedPaths = ['', ...identityPaths];
    const expectedOverrides = publicProtocolEnabled ? publicOverrides : [];
    let observedPublicProtocol = publicProtocolEnabled;
    // A publication of an earlier path contract. Only an observation that the approved OpenTofu run may converge tolerates it.
    let stalePublicPaths = false;
    // Positive absence requires an authenticated inventory, not a 404, failed
    // identity probe, or denied token.
    const workers = await readWorkerInventory();
    const normalWorker = workers.find(item => item.name === worker);
    const scriptPresent = normalWorker !== undefined;
    assert.ok(lifecycle || scriptPresent, 'Expected an existing normal Worker');
    if (normalWorker) {
      assertPrivateWorker(normalWorker.subdomain);
    }
    const [dns, managementDns, workerRoutes, domains, applications, tunnel, deployment] = await Promise.all([
      list('proxied application DNS', `${zonePath}/dns_records?name=${host}`),
      list('proxied SSH DNS', `${zonePath}/dns_records?name=${managementHost}`),
      result('Worker routes', `${zonePath}/workers/routes`),
      Promise.all([
        list('Worker custom domains', `${accountPath}/workers/domains?service=${worker}`),
        list('Worker custom domains for application', `${accountPath}/workers/domains?hostname=${host}`),
        list('Worker custom domains for SSH', `${accountPath}/workers/domains?hostname=${managementHost}`),
      ]),
      list('Access applications', `${accountPath}/access/apps`),
      result('Tunnel configuration', `${accountPath}/cfd_tunnel/${tunnelId}/configurations`),
      scriptPresent ? observeDeployment({ allowAbsent: lifecycle }) : null,
    ]);
    assert.ok(
      dns.length === 1 &&
        dns[0].name === host &&
        dns[0].proxied === true &&
        dns[0].type === 'CNAME' &&
        dns[0].content === `${tunnelId}.cfargotunnel.com`,
      'Application DNS must be the pinned proxied Tunnel CNAME',
    );
    assert.ok(
      managementDns.length === 1 &&
        managementDns[0].name === managementHost &&
        managementDns[0].proxied === true &&
        managementDns[0].type === 'CNAME' &&
        managementDns[0].content === dns[0].content,
      'SSH DNS must point to the same pinned proxied Tunnel',
    );
    assert.ok(
      domains.every(items => items.length === 0),
      'Worker custom domains permit alternate ingress',
    );
    assert.ok(Array.isArray(workerRoutes), 'Cloudflare Worker route inventory is invalid');
    assert.ok(
      workerRoutes.every(route => !allowsHostname(route.pattern, managementHost)),
      'Worker routes overlap the SSH hostname',
    );
    const relevantRoutes = workerRoutes.filter(route => route.script === worker || allowsHostname(route.pattern, host));
    const canonicalRoutes = [
      ...routes.routes.map(path => ({ pattern: host + path, script: worker })),
      ...routes.originRoutes.map(path => ({ pattern: host + path, script: null })),
    ];
    const sortedRoutes = routes => [...routes].sort((a, b) => a.pattern.localeCompare(b.pattern));
    const observedRoutes = sortedRoutes(relevantRoutes.map(route => ({ pattern: route.pattern, script: route.script ?? null })));
    const originOnlyRoutes = canonicalRoutes.filter(route => route.script === null);
    // Cloudflare accepts a route to the Worker only after its first version exists. Before the first deployment the origin routes
    // alone are the complete canonical state; once the candidate is uploaded the Worker routes are declared and become required.
    const workerRoutesDeclared = JSON.stringify(observedRoutes) === JSON.stringify(sortedRoutes(canonicalRoutes));
    const routePlan = lifecycle && deployment === null && !workerRoutesDeclared ? originOnlyRoutes : canonicalRoutes;
    assert.ok(scriptPresent || routePlan.every(route => route.script === null), 'Normal frontend routes require an existing Worker');
    const actualRoutes = relevantRoutes
      .map(route => ({ pattern: route.pattern, script: route.script ?? null }))
      .sort((a, b) => a.pattern.localeCompare(b.pattern));
    const plannedRoutes = routePlan.sort((a, b) => a.pattern.localeCompare(b.pattern));
    const routesComplete = JSON.stringify(actualRoutes) === JSON.stringify(plannedRoutes);
    if (lifecycle && deployment === null) {
      // Before the first deployment an interrupted infrastructure apply can leave only some canonical routes. That is not an alternate
      // ingress: every observed route must still be a canonical one, and `routesReady` stays false until all of them exist.
      assert.ok(
        actualRoutes.every(route => canonicalRoutes.some(item => item.pattern === route.pattern && item.script === route.script)),
        'Worker routes expose alternate ingress or differ from the canonical routing contract',
      );
    } else {
      assert.deepEqual(actualRoutes, plannedRoutes, 'Worker routes expose alternate ingress or differ from the canonical routing contract');
    }

    const relevantApps = applications.filter(app =>
      [
        app.domain,
        ...(app.self_hosted_domains ?? []),
        ...(app.destinations ?? []).filter(destination => destination.type === 'public').map(destination => destination.uri),
      ].some(domain => typeof domain === 'string' && (allowsHostname(domain, host) || allowsHostname(domain, managementHost))),
    );
    const nativeApps = relevantApps.filter(app => app.name === nativeAccessName(repositoryId));
    assert.ok(nativeApps.length <= 1, 'Multiple Native Access applications');
    const nativeApp = nativeApps[0];
    let nativePolicies;
    let nativeStage = 0;
    if (nativeApp) {
      assertBoundIdentity('native', nativeApp);
      const policies = await list('Native Access policies', `${accountPath}/access/apps/${nativeApp.id}/policies`);
      const paths = assertNativeAccess(nativeApp, policies, host, repositoryId, null);
      nativeStage = isDeepStrictEqual(paths, expectedNative) ? 2 : 1;
      assert.ok(
        nativeStage === 2 || publicDrift || (settlingPublicProtocol && isDeepStrictEqual(paths, priorProtocol?.native)),
        'Native Access application destinations differ from the reviewed topology',
      );
      nativePolicies = policies;
      assert.ok(publicProtocolEnabled || settlingPublicProtocol, 'Native Access application exists while publication is disabled');
    } else if (settlingPublicProtocol) {
      assert.ok(!priorProtocol?.native?.length, 'Native Access application disappeared during publication');
    }
    const protectedApps = relevantApps.filter(app => app !== nativeApp);
    assert.deepEqual(
      protectedApps.map(app => app.domain).sort(),
      [...expectedPaths.map(path => host + path), managementHost].sort(),
      'Cloudflare Access application paths differ from the reviewed topology',
    );
    const relevantPolicies = await Promise.all(
      protectedApps.map(async app => {
        const domains = [
          ...(app.self_hosted_domains ?? []),
          ...(app.destinations ?? []).filter(destination => destination.type === 'public').map(destination => destination.uri),
        ];
        assert.ok(
          app.type === 'self_hosted' &&
            uuid.test(app.id) &&
            /^[a-f0-9]{64}$/u.test(app.aud) &&
            domains.every(domain => domain === app.domain),
          'Cloudflare Access application identity or destinations are invalid',
        );
        const overrides = publicOverridesOf(app);
        if (app.domain === host) assertBoundIdentity('product', app);
        if (app.domain === host && (publicDrift || settlingPublicProtocol)) {
          // Treat owned drift as unconverged, never as an alternative desired state.
          const current = isDeepStrictEqual(overrides, publicOverrides);
          assert.ok(
            validPublicOverrides(overrides) && (current || publicDrift || isDeepStrictEqual(overrides, priorProtocol?.overrides)),
            'Cloudflare Access public path overrides differ from the reviewed topology',
          );
          stalePublicPaths = !current && (publicDrift ? publicProtocolEnabled : overrides.length > 0);
          observedPublicProtocol = publicDrift ? publicProtocolEnabled : overrides.length > 0;
        } else {
          assert.deepEqual(
            overrides,
            app.domain === host ? expectedOverrides : [],
            'Cloudflare Access public path overrides differ from the reviewed topology',
          );
        }
        const management = app.domain === managementHost;
        const path = management ? null : app.domain.slice(host.length);
        const policies = await list('Access policies', `${accountPath}/access/apps/${app.id}/policies`);
        const expected = management
          ? [['non_identity', sshPolicyId, [`repo-${repositoryId}-ssh-codexia`]]]
          : path === ''
            ? [['allow', authorPolicyId]]
            : [
                ['non_identity', ciPolicyId, [`repo-${repositoryId}-probe-codexia-production`]],
                ['allow', authorPolicyId],
              ];
        assertPolicyIds(policies, expected);
        return { path, app, policies: policies.sort((a, b) => a.precedence - b.precedence) };
      }),
    );
    const audits = Object.fromEntries(relevantPolicies.map(({ path, app }) => [path ?? managementHost, app.aud]));
    // The same protocol declaration determines the public prefix and its exact order.
    const publicIngress = Object.keys(protocols)
      .sort()
      .map(key => protocols[key].tunnelPath)
      .filter(Boolean);
    // Target identity is never tolerated: the account-scoped request and the independently pinned Tunnel identity are
    // authoritative. Configuration GET response metadata are optional in the provider schema; any supplied contradiction,
    // and any ingress entry for a host other than the target or its management host, remain fatal for every caller.
    const ingress = tunnel?.config?.ingress;
    assert.ok(
      tunnel &&
        (tunnel.tunnel_id === undefined || tunnel.tunnel_id === tunnelId) &&
        (tunnel.account_id === undefined || tunnel.account_id === accountId) &&
        (tunnel.source === undefined || tunnel.source === 'cloudflare') &&
        Array.isArray(ingress) &&
        ingress.every(
          item => item && typeof item === 'object' && (!item.hostname || item.hostname === host || item.hostname === managementHost),
        ),
      'Cloudflare Tunnel authority or ingress list differs from the reviewed topology',
    );
    // Reviewed HCL moves the Tunnel ingress (for example its origin service or Access audience). Only that drift, which the
    // approved OpenTofu run converges, is reported as unconverged to a read-only world observation; every acting caller stays strict.
    const assertIngress = paths => {
      assert.ok(
        paths.every(path => typeof path === 'string' && path.startsWith('^') && path.endsWith('$')) && new Set(paths).size === paths.length,
        'Cloudflare public Tunnel prefix is invalid',
      );
      const expected = [
        ...paths.map(path => [path, null]),
        ...Object.values(identities).map(({ path, tunnelPath }) => [tunnelPath, [audits[path], audits['']].sort()]),
        [null, [audits['']]],
      ];
      assert.ok(ingress.length === expected.length + 2, 'Cloudflare Tunnel ingress list differs from the reviewed topology');
      for (const [index, [path, aud]] of expected.entries()) {
        const item = ingress[index];
        const access = item.originRequest?.access;
        assert.ok(
          item.hostname === host &&
            (item.path || null) === path &&
            item.service === publicationService &&
            item.originRequest?.httpHostHeader === host,
          'Cloudflare Tunnel ingress endpoint differs from the reviewed topology',
        );
        if (aud) {
          assert.ok(
            access?.required === true &&
              access.teamName === tunnelTeamName &&
              Array.isArray(access.audTag) &&
              aud.length === access.audTag.length &&
              aud.every(tag => access.audTag.includes(tag)),
            'Cloudflare Tunnel Access audience differs from the reviewed topology',
          );
        } else {
          assert.ok(!access || access.required === false, 'Cloudflare public protocol Tunnel entry has unexpected Access settings');
        }
      }
      const sshIngress = ingress.at(-2);
      const sshAccess = sshIngress.originRequest?.access;
      assert.ok(
        sshIngress.hostname === managementHost &&
          !sshIngress.path &&
          sshIngress.service === managementService &&
          sshAccess?.required === true &&
          sshAccess.teamName === tunnelTeamName &&
          Array.isArray(sshAccess.audTag) &&
          sshAccess.audTag.length === 1 &&
          sshAccess.audTag[0] === audits[managementHost],
        'Cloudflare SSH ingress target or Access audience differs from the reviewed topology',
      );
      assert.ok(
        !ingress.at(-1).hostname && !ingress.at(-1).path && ingress.at(-1).service === 'http_status:404',
        'Cloudflare Tunnel must end with an unconditional 404',
      );
      return paths.length;
    };
    let ingressConverged = !stalePublicPaths && nativeStage === (observedPublicProtocol ? 2 : 0);
    if (!ingressConverged && !tolerateStaleIngress && !settlingPublicProtocol)
      throw new Error('Native Access application or public paths differ from the reviewed topology');
    // During propagation the observer may see any *whole* canonical snapshot (closed, old public, new public).
    // Never treat an arbitrary partial/foreign ingress as a settling snapshot.
    let tunnelStage = observedPublicProtocol ? 2 : 0;
    let publicPrefixLength;
    try {
      publicPrefixLength = assertIngress(observedPublicProtocol ? publicIngress : []);
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      if (settlingPublicProtocol) {
        const reflected = [
          [2, publicIngress],
          ...(priorProtocol?.ingress ? [[priorProtocol.ingress.length ? 1 : 0, priorProtocol.ingress]] : []),
        ].some(([stage, paths]) => {
          try {
            publicPrefixLength = assertIngress(paths);
            tunnelStage = stage;
            return true;
          } catch (candidateError) {
            if (!(candidateError instanceof assert.AssertionError)) throw candidateError;
            return false;
          }
        });
        if (!reflected) throw error;
      } else if (publicDrift) {
        // Validate the entire protected suffix and public carrier of this State-owned drift before a Plan may narrow it.
        const prefixLength = ingress.length - Object.keys(identities).length - 3;
        assert.ok(prefixLength >= 0, 'Cloudflare Tunnel ingress is incomplete');
        const observedPaths = ingress.slice(0, prefixLength).map(item => item.path);
        assertIngress(observedPaths);
      } else if (!tolerateStaleIngress && !stalePublicPaths) throw error;
      ingressConverged = false;
    }
    const workerId = normalWorker?.id ?? null;
    const topology = {
      dns: dns[0].id,
      managementDns: managementDns[0].id,
      workerId,
      workerRoutes: routePlan,
      access: relevantPolicies.sort((a, b) => a.app.domain.localeCompare(b.app.domain)),
      ...(nativeApp ? { nativeAccess: { app: nativeApp, policies: nativePolicies } } : {}),
      tunnel: tunnel.config,
    };
    const topologyDigest = value =>
      `sha256:${createHash('sha256')
        .update(JSON.stringify(canonical(value)))
        .digest('hex')}`;
    const ingressDigest = topologyDigest(topology);
    // A transient comparison only: retain every existing DNS, policy, Worker, SSH, and protected Tunnel fact.
    // Both removed fields have already been independently checked against the entire canonical old/new contract.
    const retainedNative = () => {
      if (!nativeApp) return null;
      const { domain: _domain, destinations: _destinations, self_hosted_domains: _domains, updated_at: _updated, ...app } = nativeApp;
      return topologyDigest({ app, policies: nativePolicies });
    };
    const protocolReflection = settlingPublicProtocol
      ? {
          progress: [observedPublicProtocol ? (stalePublicPaths ? 1 : 2) : 0, nativeStage, tunnelStage],
          nativeIdentity: retainedNative(),
          retained: topologyDigest({
            ...topology,
            nativeAccess: undefined,
            access: topology.access.map(item => {
              if (item.app.domain !== host) return item;
              const { updated_at: _updated, destinations, ...app } = item.app;
              return {
                ...item,
                app: { ...app, destinations: destinations?.map(({ overrides: _overrides, ...destination }) => destination) },
              };
            }),
            tunnel: {
              ...topology.tunnel,
              ingress: ingress.slice(publicPrefixLength),
            },
          }),
        }
      : undefined;
    return {
      observedAt: new Date().toISOString(),
      origin: target.origin,
      deployment,
      ingressDigest,
      workerId,
      ...(lifecycle
        ? {
            scriptPresent,
            workerNeverDeployed: normalWorker?.deployed_on === null,
            routesReady: scriptPresent && routePlan.length > 0 && routesComplete,
            workerRoutesDeclared,
            publicProtocolEnabled: observedPublicProtocol,
            ingressConverged,
            ...(protocolReflection ? { protocolReflection } : {}),
          }
        : {}),
    };
  }

  async function observeLifecycle({ backendExpected, ownerSetup = false, tolerateStaleIngress = false, settlingPublicProtocol = false }) {
    assert.ok(typeof backendExpected === 'boolean', 'Lifecycle backend observation mode is invalid');
    const ingress = await observeIngress({ lifecycle: true, tolerateStaleIngress, settlingPublicProtocol });
    const { origin: liveOrigin, clientId, clientSecret } = readFrontendReleaseConfiguration(accessEnv);
    assert.ok(liveOrigin.origin === target.origin, 'Protected identity origin differs from the pinned hostname');
    const credentials = { clientId, clientSecret };
    // Check both anonymous identity paths and author-route denial even when a
    // component is absent. A failed authenticated probe never proves absence.
    const boundary = await probeScopedIdentityAccess({
      origin: liveOrigin,
      credentials,
      fetchImpl,
      checkBoundary: true,
      includeBackend: false,
      includeFrontend: false,
    });
    assert.deepEqual(boundary, {});
    if (ownerSetup) {
      assert.ok(!ingress.publicProtocolEnabled, 'Owner setup requires protected canonical ingress');
      await Promise.all(
        ['/console/setup', '/api/auth/codexia/setup/status', '/api/projects', '/api/auth/oauth2/authorize', '/mcp'].flatMap(path => [
          assertProbeDenied(path, liveOrigin, null, fetchImpl),
          assertProbeDenied(path, liveOrigin, credentials, fetchImpl),
        ]),
      );
    }
    // A failed identity probe is unknown, never absence; only its fixed class is kept for diagnosis.
    const probeFailures = {};
    let frontend = null;
    let frontendArtifactDigest = null;
    let frontendState = ingress.deployment === null ? 'absent' : 'unknown';
    if (ingress.deployment !== null) {
      try {
        const value = assertFrontendIdentity(await readLiveJson(IDENTITY_PROBE_PATHS.frontend, liveOrigin, credentials, fetchImpl));
        // Expose only canonical identity fields, with the public OAuth
        // configuration reduced to its digest by the lifecycle controller.
        frontend = {
          format: value.format,
          sourceSha: value.sourceSha,
          version: value.version,
          profile: value.profile,
          apiEpoch: value.apiEpoch,
          ...(value.deploymentConfigIdentity === undefined
            ? {}
            : {
                deploymentConfigIdentity: value.deploymentConfigIdentity,
                deploymentConfigMode: value.deploymentConfigMode,
              }),
        };
        // The served identity alone does not prove which archive runs: the Worker version tag binds the artifact itself.
        const version = await readNormalVersion(ingress.deployment.versionId, { initialWorkerId: ingress.workerId });
        frontendArtifactDigest = /^frontend-([a-f0-9]{64})$/u.exec(version.annotations?.['workers/tag'] ?? '')?.[1] ?? null;
        frontendState = 'running';
      } catch (error) {
        probeFailures.frontend = classifyEdgeFailure(error);
      }
    }
    let backend = null;
    try {
      const value = await readLiveJson(IDENTITY_PROBE_PATHS.backend, liveOrigin, credentials, fetchImpl);
      assert.ok(
        value?.name === 'codexia' &&
          value.profile === 'full' &&
          typeof value.version === 'string' &&
          /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(value.version) &&
          Number.isSafeInteger(value.apiEpoch) &&
          value.apiEpoch > 0,
        'Invalid protected backend identity',
      );
      const standaloneOAuth =
        Array.isArray(value.auth) && value.auth.length === 2 && value.auth.includes('oauth-owner') && value.auth.includes('oauth-mcp');
      backend = { name: value.name, profile: value.profile, version: value.version, apiEpoch: value.apiEpoch, standaloneOAuth };
    } catch (error) {
      probeFailures.backend = classifyEdgeFailure(error);
    }
    if (!backendExpected && backend !== null) throw new Error('Public backend contradicts observed host absence');
    const after = await observeIngress({ lifecycle: true, tolerateStaleIngress, settlingPublicProtocol });
    const { protocolReflection: first } = ingress;
    const { protocolReflection: last, ...observed } = after;
    const reflected =
      settlingPublicProtocol &&
      first &&
      last &&
      first.retained === last.retained &&
      first.progress.every((stage, index) => stage <= last.progress[index]) &&
      first.progress.some((stage, index) => stage < last.progress[index]) &&
      (first.nativeIdentity === null || first.nativeIdentity === last.nativeIdentity) &&
      isDeepStrictEqual(ingress.deployment, after.deployment) &&
      ingress.scriptPresent === after.scriptPresent;
    if (!reflected)
      assert.deepEqual(
        { deployment: ingress.deployment, ingressDigest: ingress.ingressDigest, scriptPresent: ingress.scriptPresent },
        { deployment: after.deployment, ingressDigest: after.ingressDigest, scriptPresent: after.scriptPresent },
        'Ingress changed during observation',
      );
    // A probe between two different (otherwise canonical) snapshots is not a convergence proof. Re-observe in the existing wait.
    return {
      ...observed,
      ingressConverged: observed.ingressConverged && !reflected,
      frontendState,
      frontend,
      ...(frontendArtifactDigest ? { frontendArtifactDigest } : {}),
      backend,
      ...(Object.keys(probeFailures).length ? { probeFailures } : {}),
    };
  }

  return {
    observeLifecycle,
    observeIngress,
    observeDeployment,
    stage,
    assertStaged,
    assertWorkerArtifact,
    deployForOwnerEnrollment,
    deployNormalVersion,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    assert.equal(process.argv[2], 'observe-ingress');
    await deploymentEdgeFromEnvironment().observeIngress();
  } catch (error) {
    console.error('Protected Cloudflare ingress validation failed:', error.message);
    process.exitCode = 1;
  }
}
