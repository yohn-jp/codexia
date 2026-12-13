import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { catalog, cleanupRigs, index, rig } from './cf-rig.fixture.mjs';
import { createCloudflareObserver, loadContract } from './cloudflare-observer.mjs';

afterEach(cleanupRigs);

// Real session (role → permission groups → issued token) → real observer (its real GET endpoints) → the first R4 judgement.
// Only the Cloudflare REST boundary is replaced: it answers 200 or 403 from the permission groups of the token that was
// actually issued, using the accepted groups per endpoint below. These accepted groups are the test's model of the API
// (the official pages could not be read here); matching them to the real API is Phase F acceptance.
const READ_OR_WRITE = (read, write) => [read, write];
const ENDPOINTS = [
  [
    /\/accounts\/[^/]+\/cfd_tunnel/,
    READ_OR_WRITE('Cloudflare One Connector: cloudflared Read', 'Cloudflare One Connector: cloudflared Write'),
  ],
  [/\/accounts\/[^/]+\/access\/tags/, READ_OR_WRITE('Access: Tags Read', 'Access: Tags Write')],
  [/\/accounts\/[^/]+\/access\/(policies|apps)/, READ_OR_WRITE('Access: Apps and Policies Read', 'Access: Apps and Policies Write')],
  [/\/accounts\/[^/]+\/access\/service_tokens/, READ_OR_WRITE('Access: Service Tokens Read', 'Access: Service Tokens Write')],
  [/\/accounts\/[^/]+\/workers\/workers/, READ_OR_WRITE('Workers Scripts Read', 'Workers Scripts Write')],
  [/\/zones\/[^/]+\/workers\/routes/, READ_OR_WRITE('Workers Routes Read', 'Workers Routes Write')],
  [/\/zones\/[^/]+\/dns_records/, READ_OR_WRITE('DNS Read', 'DNS Write')],
];

/** A REST boundary that allows an endpoint only when the issued token holds an accepted group that is not in `ignored`. */
function authorizingFetch(ctl, { ignored = [], seen = [] } = {}) {
  return async (url, init) => {
    const bearer = /^Bearer (.+)$/.exec(init.headers.Authorization)[1];
    const tokens = JSON.parse(fs.readFileSync(path.join(ctl, 'tokens.json'), 'utf8'));
    const token = tokens.find(entry => entry.value === bearer && entry.status === 'active');
    const names = new Map(catalog().map(group => [group.id, group.name]));
    const held = new Set((token?.policies ?? []).flatMap(policy => policy.permission_groups.map(group => names.get(group.id))));
    const endpoint = ENDPOINTS.find(([pattern]) => pattern.test(url));
    assert.ok(endpoint, `the observer called an endpoint the test does not model: ${url}`);
    const allowed = endpoint[1].some(name => held.has(name) && !ignored.includes(name));
    seen.push({ url: url.replace(/^.*\/client\/v4/, ''), allowed });
    const body = allowed
      ? { success: true, errors: [], result: [], result_info: { page: 1, total_pages: 1 } }
      : { success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null };
    return { ok: allowed, status: allowed ? 200 : 403, json: async () => body };
  };
}

const observerSeam =
  options =>
  ({ ctl }) => ({
    createCloudflareObserver: input =>
      createCloudflareObserver({ ...input, contract: loadContract(), fetch: authorizingFetch(ctl, options(ctl)) }),
  });

describe('the observation role covers every GET of the first observation', () => {
  it('a token issued for the observation role passes real session → real observer → R4 judgement', async () => {
    const seen = [];
    const r = rig({ seamOverrides: observerSeam(_ctl => ({ seen })) });
    try {
      r.release('login');
      const status = await r.start();
      const text = r.lines.join('');
      assert.equal(status, 0, text);
      assert.match(text, /経路: .*R4/u, 'the initial observation reaches the R4 judgement');
      const urls = seen.map(entry => entry.url);
      for (const [pattern] of ENDPOINTS)
        assert.ok(
          urls.some(url => pattern.test(url)),
          `the observer read ${pattern}`,
        );
      assert.ok(
        seen.every(entry => entry.allowed),
        'every GET was authorised by the issued role alone',
      );
    } finally {
      r.cleanup();
    }
  });

  it('refuses the first observation when any one endpoint family is not covered, never reaching R4', async () => {
    for (const [pattern, accepted] of ENDPOINTS) {
      const r = rig({ seamOverrides: observerSeam(() => ({ ignored: accepted })) });
      try {
        r.release('login');
        const status = await r.start();
        const text = r.lines.join('');
        assert.notEqual(status, 0, `${pattern}: ${text}`);
        assert.doesNotMatch(text, /経路: .*R4/u, `${pattern} must stop before the plan`);
        assert.match(text, /refused \(HTTP 403\)|PERMISSION_DENIED|失敗/u);
      } finally {
        r.cleanup();
      }
    }
  });

  it('never substitutes write groups for the observation role', async () => {
    const seen = [];
    const r = rig({ seamOverrides: observerSeam(() => ({ seen })) });
    try {
      r.release('login');
      await r.start();
      const tokens = JSON.parse(fs.readFileSync(r.ctlFile('tokens.json'), 'utf8'));
      const names = new Map(catalog().map(group => [group.id, group.name]));
      const granted = tokens.flatMap(token => token.policies.flatMap(policy => policy.permission_groups.map(group => names.get(group.id))));
      assert.ok(granted.length > 0 && granted.every(name => /Read$/.test(name)), `only read groups: ${granted.join(', ')}`);
    } finally {
      r.cleanup();
    }
  });
});

// Issue #1303: `plan` obtains its read-only observation credential by issuing a temporary Account API token, which is an
// external Cloudflare mutation. Whatever contract wording is finally chosen, the mutation must never be silent, unapproved,
// wider than the observation role, or left unrevoked, and a missing credential must never be read as "no resources".
describe('plan token lifecycle (Cloudflare Account API token create/revoke)', () => {
  const tokensOf = r => (fs.existsSync(r.ctlFile('tokens.json')) ? JSON.parse(fs.readFileSync(r.ctlFile('tokens.json'), 'utf8')) : []);

  it('issues exactly one observation token only after its own approval and revokes it before exit', async () => {
    const r = rig();
    try {
      r.release('login');
      const status = await r.start();
      assert.equal(status, 0, r.lines.join(''));
      const events = r.events();
      const created = events.filter(event => event.startsWith('create-start'));
      assert.equal(created.length, 1, 'one token only');
      assert.match(created[0], /-observation$/u, 'only the observation role is issued by plan');
      assert.ok(r.approvals.includes('cf-token:observation'), 'the issuance was explicitly approved');
      assert.deepEqual(
        r.approvals.filter(id => id.startsWith('cf-token:') && id !== 'cf-token:observation'),
        [],
        'no other role is approved by plan',
      );
      assert.equal(events.filter(event => event.startsWith('delete ')).length, 1, 'the issued token is deleted');
      assert.ok(index(events, /^create-done/u) < index(events, /^delete /u));
      assert.ok(
        tokensOf(r).every(token => token.status === 'deleted'),
        'nothing remains active after plan',
      );
    } finally {
      r.cleanup();
    }
  });

  it('declined issuance creates nothing, stops, and is not read as absent resources', async () => {
    const r = rig({ approver: async request => request.id !== 'cf-token:observation' });
    try {
      r.release('login');
      const status = await r.start();
      const text = r.lines.join('');
      assert.notEqual(status, 0, text);
      assert.equal(r.events().filter(event => event.startsWith('create-start')).length, 0, 'no token create call');
      assert.equal(tokensOf(r).length, 0);
      assert.doesNotMatch(text, /経路: .*R4/u, 'no plan is derived without observation');
    } finally {
      r.cleanup();
    }
  });

  it('a lost create response stops plan, is reported as a residual token, and nothing is deleted by name', async () => {
    const r = rig();
    try {
      fs.writeFileSync(r.ctlFile('lose-create'), '');
      r.release('login');
      const status = await r.start();
      const text = r.lines.join('');
      assert.notEqual(status, 0, text);
      assert.doesNotMatch(text, /経路: .*R4/u);
      assert.match(text, /発行応答を失ったトークンが残存している可能性/u, 'the possibly-live token is reported to the operator');
      assert.match(text, /不明 .*一時 Token の失効/u, 'the cleanup is reported as unknown, not success');
      assert.equal(r.events().filter(event => event.startsWith('delete ')).length, 0, 'an unknown id is never deleted by name');
      assert.equal(tokensOf(r).filter(token => token.status === 'active').length, 1, 'the residue stays visible rather than hidden');
    } finally {
      r.cleanup();
    }
  });
});
