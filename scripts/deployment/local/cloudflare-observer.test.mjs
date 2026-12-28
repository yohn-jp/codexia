import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertCreatesObservedAbsent, assertObservationTarget, assertStateBoundToObservation } from '../engine/tofu.mjs';
import { createCloudflareObserver, importIdsFor, loadContract, plannedImports } from './cloudflare-observer.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');
const hclDirectory = path.join(root, 'deploy/opentofu/cloudflare');
const contractDirectory = path.join(root, 'deploy/cloudflare');
const contract = loadContract();
const readJson = name => JSON.parse(fs.readFileSync(path.join(contractDirectory, `${name}.json`), 'utf8'));

const ACCOUNT = 'a'.repeat(32);
const ZONE = 'b'.repeat(32);
const TUNNEL = '11111111-2222-4333-8444-555555555555';
const AUTHOR = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const PRODUCT = 'codexia.example.com';
const MANAGEMENT = 'ssh.example.com';
const REPO = 42;
const TOKEN = 't'.repeat(40);
const base = {
  repository_id: REPO,
  product_hostname: PRODUCT,
  management_hostname: MANAGEMENT,
  author_policy_id: AUTHOR,
  tunnel_name: 'codexia',
  worker_name: 'codexia-frontend',
  service_token_purposes: [],
  public_protocol_enabled: false,
};

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const envelope = (result, extra = {}) => ({ success: true, errors: [], messages: [], result, ...extra });

/** The complete, correctly owned world, generated from the shipped contract JSON. */
function world(overrides = {}) {
  const probes = readJson('identity-probes');
  const publics = readJson('public-protocol-paths');
  const ui = readJson('ui-routes');
  const apps = [
    { id: 'app-product', domain: PRODUCT, type: 'self_hosted' },
    { id: 'app-management', domain: MANAGEMENT, type: 'self_hosted' },
  ];
  for (const key of Object.keys(probes))
    apps.push({ id: `app-probe-${key}`, domain: `${PRODUCT}${probes[key].path}`, type: 'self_hosted' });
  for (const key of Object.keys(publics).filter(key => !publics[key].nativeAccess))
    apps.push({
      id: `app-public-${key}`,
      domain: `${PRODUCT}${publics[key].path}`,
      type: 'self_hosted',
      name: publics[key].name,
      tags: [`codexia-${REPO}`],
      policies: [{ id: 'pol-public' }],
    });
  const routes = [
    ...ui.routes.map(p => ({ script: 'codexia-frontend', pattern: `${PRODUCT}${p}` })),
    ...ui.originRoutes.map(p => ({ script: null, pattern: `${PRODUCT}${p}` })),
  ].map((r, i) => ({ id: `route-${i}`, ...r }));
  const data = {
    tunnels: [{ id: TUNNEL, name: 'codexia', config_src: 'cloudflare', deleted_at: null }],
    tags: [{ name: `codexia-${REPO}` }],
    policies: [
      { id: 'pol-probe', name: `Codexia ${REPO} identity-probe` },
      { id: 'pol-ssh', name: `Codexia SSH (${REPO})` },
      { id: 'pol-public', name: `Codexia ${REPO} public-protocol`, decision: 'bypass' },
      { id: AUTHOR, name: 'Shared author policy' },
    ],
    apps,
    workers: [{ id: 'worker-1', name: 'codexia-frontend', subdomain: { enabled: false, previews_enabled: false } }],
    routes,
    tokens: [],
    dns: {
      [PRODUCT]: [{ id: 'dns-product', name: PRODUCT, type: 'CNAME', content: `${TUNNEL}.cfargotunnel.com`, proxied: true }],
      [MANAGEMENT]: [{ id: 'dns-management', name: MANAGEMENT, type: 'CNAME', content: `${TUNNEL}.cfargotunnel.com`, proxied: true }],
    },
    ...overrides,
  };
  return data;
}

/** A fake Cloudflare REST API over `data`. Records every request so the tests can inspect headers and URLs. */
function fakeApi(data, { status = {}, network = new Set(), pageSize } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const u = new URL(url);
    const p = u.pathname.replace('/client/v4', '');
    const fail = status[p];
    if (network.has(p)) throw new TypeError('socket hang up');
    if (fail) return json(fail, { success: false, errors: [{ code: 10000, message: 'denied' }], result: null });
    const pageOf = items => {
      const size = pageSize?.[p] ?? 50;
      const page = Number(u.searchParams.get('page') ?? 1);
      const chunk = items.slice((page - 1) * size, page * size);
      return json(200, envelope(chunk, { result_info: { page, total_pages: Math.max(1, Math.ceil(items.length / size)) } }));
    };
    if (p === `/accounts/${ACCOUNT}/cfd_tunnel`) return pageOf(data.tunnels);
    if (p === `/accounts/${ACCOUNT}/access/tags`) return pageOf(data.tags);
    if (p === `/accounts/${ACCOUNT}/access/policies`) return pageOf(data.policies);
    if (p === `/accounts/${ACCOUNT}/access/apps`) return pageOf(data.apps);
    if (p === `/accounts/${ACCOUNT}/access/apps/11111111-1111-4111-8111-111111111111/policies`) return pageOf(data.nativePolicies ?? []);
    if (p === `/accounts/${ACCOUNT}/workers/workers`) return pageOf(data.workers);
    if (p === `/accounts/${ACCOUNT}/access/service_tokens`) return pageOf(data.tokens);
    if (p === `/zones/${ZONE}/workers/routes`) {
      // The real List Routes API is not paginated and returns no result_info.
      assert.equal(u.search, '');
      return json(200, envelope(data.routes));
    }
    if (p === `/zones/${ZONE}/dns_records`) return pageOf(data.dns[u.searchParams.get('name')] ?? []);
    return json(404, { success: false, errors: [{ code: 7003, message: 'not found' }], result: null });
  };
  return { fetch, calls };
}

const observer = (api, variables = {}, extra = {}) =>
  createCloudflareObserver({
    token: TOKEN,
    fetch: api.fetch,
    hcl: { directory: hclDirectory },
    variables: { ...base, ...variables },
    ...extra,
  });
const target = { accountId: ACCOUNT, zoneId: ZONE };

test('既存 Tunnel の takeover は接続ゼロ、または自VMの単独接続だけを受け入れる', async () => {
  const local = '00000000-0000-4000-8000-000000000001';
  const other = '00000000-0000-4000-8000-000000000002';
  let clients = [];
  const api = observer({
    fetch: async input => {
      assert.ok(String(input).endsWith(`/accounts/${ACCOUNT}/cfd_tunnel/${TUNNEL}/connections`));
      return json(200, envelope(clients));
    },
  });
  await api.assertTunnelConnectors(ACCOUNT, TUNNEL);
  await assert.rejects(api.assertTunnelConnectors(ACCOUNT, TUNNEL, local));
  clients = [{ id: local, conns: [{ is_pending_reconnect: false }] }];
  await api.assertTunnelConnectors(ACCOUNT, TUNNEL, local);
  await assert.rejects(api.assertTunnelConnectors(ACCOUNT, TUNNEL));
  clients.push({ id: other, conns: [{ is_pending_reconnect: false }] });
  await assert.rejects(api.assertTunnelConnectors(ACCOUNT, TUNNEL, local));
});

describe('observation of a complete, correctly owned world', () => {
  test('every contracted resource is existing with its real identifier, nothing is absent, and no address is reported twice', async () => {
    const data = world();
    data.routes.unshift(
      ...Array.from({ length: 50 }, (_, i) => ({ id: `foreign-route-${i}`, pattern: `other-${i}.example.com/*`, script: 'other-worker' })),
    );
    const api = fakeApi(data);
    const observation = await observer(api).observe(target);
    assert.equal(api.calls.filter(call => new URL(call.url).pathname.endsWith('/workers/routes')).length, 1);
    assert.deepEqual(observation.target, target);
    assert.equal(observation.existing['cloudflare_zero_trust_tunnel_cloudflared.codexia'], TUNNEL);
    assert.equal(observation.existing['cloudflare_zero_trust_tunnel_cloudflared_config.codexia'], TUNNEL);
    assert.equal(observation.existing['cloudflare_dns_record.product'], 'dns-product');
    assert.equal(observation.existing['cloudflare_zero_trust_access_policy.public_protocol[0]'], 'pol-public');
    assert.equal(observation.existing['cloudflare_zero_trust_access_application.product'], 'app-product');
    assert.equal(observation.existing['cloudflare_zero_trust_access_application.probe["backend"]'], 'app-probe-backend');
    assert.equal(observation.existing['cloudflare_workers_route.codexia["codexia.example.com/*"]'], 'route-0');
    assert.deepEqual(observation.absent, ['cloudflare_zero_trust_access_application.native[0]']);
    assert.equal(Object.values(observation.existing).includes(AUTHOR), false);
  });

  test('the observation satisfies the State and creation bindings of the engine', async () => {
    const observation = await observer(fakeApi(world())).observe(target);
    assertObservationTarget({ approvedTarget: { accountId: ACCOUNT, zoneId: ZONE }, observation });
    const state = {
      serial: 3,
      resources: Object.entries(observation.existing).map(([address, id]) => {
        const match = /^([a-z0-9_]+)\.([A-Za-z0-9_-]+)(?:\["(.*)"\]|\[(\d+)\])?$/u.exec(address);
        return {
          mode: 'managed',
          type: match[1],
          name: match[2],
          instances: [
            {
              attributes: { id },
              ...(match[3] !== undefined ? { index_key: match[3] } : match[4] !== undefined ? { index_key: Number(match[4]) } : {}),
            },
          ],
        };
      }),
    };
    assertStateBoundToObservation({ state, observation });
    assertCreatesObservedAbsent({ allowCreate: new Set(), observation });
    assert.deepEqual(plannedImports({ observation, state }), []);
  });

  test('requests are read-only GETs with a bearer header, redirects refused and no credential in the URL', async () => {
    const api = fakeApi(world());
    await observer(api).observe(target);
    assert.ok(api.calls.length > 0);
    for (const { url, init } of api.calls) {
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
      assert.equal(url.includes(TOKEN), false);
    }
  });

  test('import identifiers follow the contract templates', async () => {
    const observation = await observer(fakeApi(world())).observe(target);
    const ids = importIdsFor(observation, contract);
    assert.equal(ids['cloudflare_zero_trust_tunnel_cloudflared.codexia'], `${ACCOUNT}/${TUNNEL}`);
    assert.equal(ids['cloudflare_zero_trust_tunnel_cloudflared_config.codexia'], `${ACCOUNT}/${TUNNEL}`);
    assert.equal(ids['cloudflare_dns_record.product'], `${ZONE}/dns-product`);
    assert.equal(ids['cloudflare_zero_trust_access_tag.codexia'], `${ACCOUNT}/codexia-${REPO}`);
    assert.equal(ids['cloudflare_zero_trust_access_policy.ssh'], `${ACCOUNT}/pol-ssh`);
    assert.equal(ids['cloudflare_zero_trust_access_application.management'], `accounts/${ACCOUNT}/app-management`);
    assert.equal(ids['cloudflare_worker.frontend'], `${ACCOUNT}/worker-1`);
    assert.equal(ids['cloudflare_workers_route.codexia["codexia.example.com/*"]'], `${ZONE}/route-0`);
  });
});

describe('absence is reported only from a complete, consistent observation', () => {
  test('an empty account and zone make every contracted resource absent (tunnel-dependent DNS too)', async () => {
    const empty = world({ tunnels: [], tags: [], policies: [], apps: [], workers: [], routes: [], dns: {} });
    const observation = await observer(fakeApi(empty)).observe(target);
    assert.deepEqual(observation.existing, {});
    assert.ok(observation.absent.includes('cloudflare_zero_trust_tunnel_cloudflared.codexia'));
    assert.ok(observation.absent.includes('cloudflare_dns_record.management'));
    assert.ok(observation.absent.includes('cloudflare_worker.frontend'));
    assert.ok(observation.absent.includes('cloudflare_zero_trust_access_policy.public_protocol[0]'));
    assert.equal(new Set(observation.absent).size, observation.absent.length);
    assertCreatesObservedAbsent({ allowCreate: new Set(observation.absent), observation });
  });

  test('a State-less account with resources present is imported, not created', async () => {
    const observation = await observer(fakeApi(world())).observe(target);
    const imports = plannedImports({ observation, state: null });
    assert.equal(imports.length, Object.keys(observation.existing).length);
    assert.deepEqual(
      imports.find(item => item.address === 'cloudflare_worker.frontend'),
      { address: 'cloudflare_worker.frontend', importId: `${ACCOUNT}/worker-1` },
    );
  });

  test('a permission refusal on the Access applications throws and is never reported as absence', async () => {
    const api = fakeApi(world(), { status: { [`/accounts/${ACCOUNT}/access/apps`]: 403 } });
    await assert.rejects(observer(api).observe(target), error => error.code === 'PERMISSION_DENIED');
  });

  test('the independent inventories are read concurrently, not one after another', async () => {
    const api = fakeApi(world());
    let inFlight = 0;
    let peak = 0;
    const fetch = async (url, init) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setImmediate(resolve));
      try {
        return await api.fetch(url, init);
      } finally {
        inFlight -= 1;
      }
    };
    const observation = await observer({ fetch }).observe(target);
    assert.ok(peak >= 8, `expected the inventories to overlap, peak concurrency was ${peak}`);
    assert.deepEqual(observation.absent, ['cloudflare_zero_trust_access_application.native[0]']);
  });

  test('with several failures the error is the first in the fixed read order, whatever finishes first', async () => {
    // Tags (network) precede Access applications (403) in the fixed order; the 403 answers first here.
    const api = fakeApi(world(), {
      status: { [`/accounts/${ACCOUNT}/access/apps`]: 403 },
      network: new Set([`/accounts/${ACCOUNT}/access/tags`]),
    });
    const slowTags = async (url, init) => {
      if (new URL(url).pathname.endsWith('/access/tags')) await new Promise(resolve => setTimeout(resolve, 20));
      return api.fetch(url, init);
    };
    await assert.rejects(observer({ fetch: slowTags }).observe(target), error => error.code === 'API_FAILED');
  });

  test('a failed listing and a network failure throw API_FAILED instead of absence', async () => {
    await assert.rejects(
      observer(fakeApi(world(), { status: { [`/accounts/${ACCOUNT}/access/policies`]: 500 } })).observe(target),
      error => error.code === 'API_FAILED',
    );
    await assert.rejects(
      observer(fakeApi(world(), { network: new Set([`/zones/${ZONE}/workers/routes`]) })).observe(target),
      error => error.code === 'API_FAILED',
    );
  });

  test('an unbounded listing stops with an error after the bounded number of pages', async () => {
    const data = world({ tags: Array.from({ length: 50 }, (_, i) => ({ name: `other-${i}` })) });
    const api = fakeApi({ ...data }, { pageSize: {} });
    const endless = {
      ...api,
      fetch: async (url, init) => {
        api.calls.push({ url, init });
        if (new URL(url).pathname.endsWith('/access/tags'))
          return json(200, envelope(Array.from({ length: 50 }, (_, i) => ({ name: `x${i}` }))));
        return api.fetch(url, init);
      },
    };
    await assert.rejects(observer(endless).observe(target), error => error.code === 'API_FAILED' && /bound/u.test(error.message));
  });

  test('pagination reads every page and finds a resource on the second page', async () => {
    const tags = Array.from({ length: 50 }, (_, i) => ({ name: `other-${i}` })).concat([{ name: `codexia-${REPO}` }]);
    const api = fakeApi(world({ tags }), { pageSize: { [`/accounts/${ACCOUNT}/access/tags`]: 50 } });
    const observation = await observer(api).observe(target);
    assert.equal(observation.existing['cloudflare_zero_trust_access_tag.codexia'], `codexia-${REPO}`);
    assert.ok(api.calls.some(call => call.url.includes('/access/tags') && call.url.includes('page=2')));
  });
});

describe('ambiguous or foreign ownership stops the observation', () => {
  test('two tunnels with the same name are AMBIGUOUS', async () => {
    const data = world({
      tunnels: [
        { id: TUNNEL, name: 'codexia', config_src: 'cloudflare', deleted_at: null },
        { id: 'other', name: 'codexia', config_src: 'cloudflare', deleted_at: null },
      ],
    });
    await assert.rejects(observer(fakeApi(data)).observe(target), error => error.code === 'AMBIGUOUS');
  });

  test('a same-name tunnel that is locally managed does not satisfy the require and is AMBIGUOUS', async () => {
    const data = world({ tunnels: [{ id: 'local-1', name: 'codexia', config_src: 'local', deleted_at: null }] });
    await assert.rejects(observer(fakeApi(data)).observe(target), error => error.code === 'AMBIGUOUS');
  });

  test('a dedicated policy name that resolves to the shared author policy is AMBIGUOUS', async () => {
    const data = world({ policies: [{ id: AUTHOR, name: `Codexia ${REPO} identity-probe` }] });
    await assert.rejects(observer(fakeApi(data)).observe(target), error => error.code === 'AMBIGUOUS');
  });

  test('the public-protocol policy name resolving to the shared author policy or to two policies is AMBIGUOUS, while disabled', async () => {
    const name = `Codexia ${REPO} public-protocol`;
    for (const policies of [
      [{ id: AUTHOR, name }],
      [
        { id: 'pol-a', name },
        { id: 'pol-b', name },
      ],
    ]) {
      await assert.rejects(
        observer(fakeApi(world({ policies })), { public_protocol_enabled: false }).observe(target),
        error => error.code === 'AMBIGUOUS',
      );
    }
  });

  test('an application at a public path without our name, tag and dedicated policy is never taken for deletion', async () => {
    for (const change of [{ name: 'foreign' }, { tags: [] }, { policies: [{ id: 'pol-public' }, { id: AUTHOR }] }]) {
      const data = world();
      Object.assign(
        data.apps.find(app => app.id === 'app-public-mcp'),
        change,
      );
      await assert.rejects(observer(fakeApi(data)).observe(target), error => error.code === 'AMBIGUOUS');
    }
  });

  test('a record with the product hostname that is not the tunnel CNAME is AMBIGUOUS', async () => {
    const data = world({
      dns: { [PRODUCT]: [{ id: 'foreign', name: PRODUCT, type: 'A', content: '192.0.2.10', proxied: true }], [MANAGEMENT]: [] },
    });
    await assert.rejects(observer(fakeApi(data)).observe(target), error => error.code === 'AMBIGUOUS');
  });

  test('a Worker whose subdomain or previews are enabled does not satisfy the require and is AMBIGUOUS', async () => {
    const data = world({ workers: [{ id: 'worker-1', name: 'codexia-frontend', subdomain: { enabled: true, previews_enabled: false } }] });
    await assert.rejects(observer(fakeApi(data)).observe(target), error => error.code === 'AMBIGUOUS');
  });

  test('a route with the same pattern that points to another Worker is AMBIGUOUS', async () => {
    const data = world();
    data.routes = data.routes.map(route => (route.pattern === `${PRODUCT}/*` ? { ...route, script: 'someone-else' } : route));
    await assert.rejects(observer(fakeApi(data)).observe(target), error => error.code === 'AMBIGUOUS');
  });

  test('a non-self-hosted application on the product domain is AMBIGUOUS', async () => {
    const data = world({ apps: [{ id: 'bookmark', domain: PRODUCT, type: 'bookmark' }] });
    await assert.rejects(observer(fakeApi(data)).observe(target), error => error.code === 'AMBIGUOUS');
  });
});

describe('service tokens, optional resources and contract binding', () => {
  test('only requested service-token purposes are observed, and the Secret is never requested', async () => {
    const data = world({ tokens: [{ id: 'token-probe', name: `codexia-${REPO}-probe` }] });
    const api = fakeApi(data);
    const observation = await observer(api, { service_token_purposes: ['probe'] }).observe(target);
    assert.equal(observation.existing['cloudflare_zero_trust_access_service_token.purpose["probe"]'], 'token-probe');
    assert.ok(api.calls.some(call => call.url.includes('/access/service_tokens')));
    assert.ok(!api.calls.some(call => /secret|rotate/iu.test(call.url)));
    const withoutRequest = await observer(fakeApi(world())).observe(target);
    assert.equal(
      Object.keys(withoutRequest.existing).some(address => address.includes('service_token')),
      false,
    );
    assert.equal(
      withoutRequest.absent.some(address => address.includes('service_token')),
      false,
    );
  });

  test('the public path overrides of the product Application are observed as set', async () => {
    const data = world();
    data.apps[0].destinations = [{ type: 'public', uri: PRODUCT, overrides: [{ behavior: 'public', path_pattern: '/mcp' }] }];
    assert.deepEqual((await observer(fakeApi(data)).observe(target)).publicPathOverrides, ['public /mcp']);
    assert.deepEqual((await observer(fakeApi(world())).observe(target)).publicPathOverrides, []);
  });

  test('public-protocol resources are observed while disabled, so a State holding them can be reconciled', async () => {
    const observation = await observer(fakeApi(world()), { public_protocol_enabled: false }).observe(target);
    assert.equal(observation.existing['cloudflare_zero_trust_access_policy.public_protocol[0]'], 'pol-public');
  });

  test('a contract that differs from the shipped HCL is refused before any request', async () => {
    const api = fakeApi(world());
    const extra = {
      ...contract,
      resources: { ...contract.resources, 'cloudflare_worker.unknown': contract.resources['cloudflare_worker.frontend'] },
    };
    assert.throws(
      () => observer(api, {}, { contract: extra }),
      error => error.code === 'CONTRACT_MISMATCH',
    );
    assert.equal(api.calls.length, 0);
  });

  test('a short or whitespace token and a malformed account are refused', async () => {
    assert.throws(() =>
      createCloudflareObserver({ token: 'short', fetch: fakeApi(world()).fetch, hcl: { directory: hclDirectory }, variables: base }),
    );
    await assert.rejects(observer(fakeApi(world())).observe({ accountId: 'not-hex', zoneId: ZONE }), /hexadecimal|32-character/u);
  });
});

test('recognizes only the exact owned Native Access application and its scoped policy', async () => {
  const data = world();
  const domains = Object.values(readJson('public-protocol-paths'))
    .filter(item => item.nativeAccess === 'standalone')
    .map(item => PRODUCT + item.path)
    .sort();
  const app = {
    id: '11111111-1111-4111-8111-111111111111',
    domain: domains[0],
    type: 'self_hosted',
    aud: 'a'.repeat(64),
    name: `Codexia ${REPO} native-api`,
    tags: [`codexia-${REPO}`],
    destinations: domains.map(uri => ({ type: 'public', uri })),
  };
  data.apps.push(app);
  data.nativePolicies = [{ name: 'Native API', decision: 'bypass', precedence: 1, include: [{ everyone: {} }] }];
  const observation = await observer(fakeApi(data)).observe(target);
  assert.equal(observation.existing['cloudflare_zero_trust_access_application.native[0]'], app.id);
  assert.ok(
    plannedImports({ observation, state: null }).some(item => item.address === 'cloudflare_zero_trust_access_application.native[0]'),
  );
  app.destinations[0].uri = `${PRODUCT}/api/*`;
  await assert.rejects(observer(fakeApi(data)).observe(target), error => error.code === 'AMBIGUOUS');
  app.destinations[0].uri = domains[0];
  data.nativePolicies[0].include = [{ email: { email: 'foreign@example.test' } }];
  await assert.rejects(observer(fakeApi(data)).observe(target), error => error.code === 'AMBIGUOUS');
});

describe('Worker routes follow the Worker first version (Cloudflare refuses a route to a Worker that has no version)', () => {
  const workerRouteAddress = 'cloudflare_workers_route.codexia["codexia.example.com/*"]';
  const originRouteAddress = 'cloudflare_workers_route.codexia["codexia.example.com/api*"]';
  const neverDeployed = () => {
    const data = world();
    data.workers = [{ ...data.workers[0], deployed_on: null }];
    data.routes = data.routes.filter(route => route.script === null);
    return data;
  };

  test('a never-deployed Worker has only its origin routes expected, and the route to the Worker is not reported absent', async () => {
    const observation = await observer(fakeApi(neverDeployed())).observe(target);
    assert.equal(observation.workerNeverDeployed, true);
    assert.ok(originRouteAddress in observation.existing);
    assert.ok(!observation.absent.includes(workerRouteAddress));
    assert.ok(!(workerRouteAddress in observation.existing));
  });

  test('a deployed Worker has its routes expected again, so a missing one is reported absent', async () => {
    const data = neverDeployed();
    data.workers = [{ ...data.workers[0], deployed_on: '2026-12-19T00:00:00Z' }];
    const observation = await observer(fakeApi(data)).observe(target);
    assert.equal(observation.workerNeverDeployed, false);
    assert.ok(observation.absent.includes(workerRouteAddress));
  });

  test('the publication requests the Worker routes before the first deployment: they are expected and reported absent', async () => {
    const observation = await observer(fakeApi(neverDeployed()), { worker_routes_enabled: true }).observe(target);
    assert.equal(observation.workerNeverDeployed, true);
    assert.ok(observation.absent.includes(workerRouteAddress));
  });
});
