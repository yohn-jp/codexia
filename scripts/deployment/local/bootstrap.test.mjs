import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { migrationSetFingerprint } from '../../../packages/persistence-postgres/src/migration-set.ts';
import { frontendOAuthConfigIdentity } from '../../build/frontend/oauth-config.mjs';
import { zipOf } from '../engine/zip-fixture.mjs';
import { buildDeps, main, parseCli } from './bootstrap.mjs';

// The canonical entry (`main` → `buildDeps` → `runLocalBootstrap`) with only the external-process collaborators replaced.
// Everything between them (lazy origin/variables, Account/Zone selection, observation wiring, plan, approvals) is real.
const h = c => c.repeat(64); const digest = c => `sha256:${c.repeat(64)}`;
const main40 = 'a'.repeat(40);
const settings = { VITE_CODEXIA_OAUTH_ISSUER: 'https://example.test/api/auth', VITE_CODEXIA_OAUTH_CLIENT_ID: 'fixture-public-config',
  VITE_CODEXIA_API_AUDIENCE: 'https://example.test/api', VITE_CODEXIA_OAUTH_DESKTOP_REDIRECT_URI: 'https://example.test/desktop' };
const flags = ['--repository', 'yohn-jp/codexia', '--repository-id', '1450072993', '--owner-id', '405', '--management-hostname', 'ssh.example.test',
  '--author-policy-id', '11111111-1111-4111-8111-111111111111', '--team-name', 'team', '--release-dir', '/unused', '--non-interactive'];

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-main-'));
  const identity = { format: 'codexia-frontend-identity/v1', version: '0.1.2', sourceSha: main40, profile: 'full', apiEpoch: 1, oauthConfigIdentity: frontendOAuthConfigIdentity(settings) };
  const archive = zipOf({ 'index.html': 'x', 'desktop/update-identity.json': JSON.stringify(identity) });
  const archiveSha = createHash('sha256').update(archive).digest('hex');
  const certificate = { format: 'codexia-backend-deployment-certificate/v1', verifiedMainSha: main40,
    identity: { format: 'codexia-backend-identity/v1', version: '0.1.2', sourceSha: main40, profile: 'full', platform: 'linux/amd64',
      migrationFingerprint: migrationSetFingerprint([{ version: '0001-initial.sql', checksum: h('b') }]), persistenceFormat: 1, apiEpoch: 1 },
    image: `ghcr.io/yohn-jp/codexia-backend@${digest('f')}` };
  const calls = [];
  const seams = {
    checkEnvironment: async () => [{ id: 'x', status: 'OK', detail: 'ok' }, { id: 'state.directory', status: 'PENDING', detail: '新規VM', remedy: '' }],
    acquireBootstrapRelease: async () => ({ summary: { sourceSha: main40, backendImage: certificate.image, frontendSha256: archiveSha }, cleanup: async () => {},
      admission: { certificate, expectedMainSha: main40, main: main40, git: {}, frontend: { archive, certifiedArchiveSha256: archiveSha, identity, certifiedSourceSha: main40 },
        bootstrapRelease: { archiveSha256: h('b') }, verifyRelease: async () => ({}) } }),
    loadCfApproval: async () => ({}),
    createCredentialStore: () => ({ remove: () => { calls.push(['credentialStore.remove']); }, directory: '/run/test' }),
    checkCredentialStorage: () => ({ id: 'credential.tmpfs', status: 'OK', detail: 'ok', remedy: '' }),
    prepareCfRuntime: async () => ({ cleanup: async () => {} }),
    createCloudflareSession: () => ({
      isAuthenticated: async () => true, login: async () => ({}), listAccounts: async () => [{ id: 'a'.repeat(32), name: 'acct' }],
      listZones: async () => [{ id: 'b'.repeat(32), name: 'example.test' }], verifyTarget: async input => { calls.push(['verifyTarget', input]); return {}; },
      issue: async ({ role }) => ({ role, token: `token-${role}` }), assertUsable: async () => {}, close: async () => ({ revoked: [], unknown: [] }) }),
    createCloudflareObserver: ({ token, variables }) => {
      calls.push(['observer', token, variables.product_hostname]);
      return { observe: async target => ({ target, existing: {}, absent: ['cloudflare_zero_trust_tunnel_cloudflared.codexia'] }) };
    },
    // The real localInventory runs; only the sandbox user identity (not the codexia account) is substituted.
    serviceIdentity: () => ({ serviceUser: 'codexia', serviceGroup: 'codexia', serviceUid: 1001, serviceGid: 1001, serviceHome: '/home/codexia' }),
    readAuthSchemaQuery: async () => 'select 1',
    localHostObserver: () => ({ observe: async () => ({ host: { format: 'codexia-lifecycle-host/v1', hostId: h('a'), M: 'ready', observedAt: new Date().toISOString(),
      transaction: null, topology: {}, H: 'absent', database: { state: 'absent', authState: 'absent' }, backend: { state: 'absent' } }, hostPinSha256: h('f'), authSchemaQuery: 'select 1' }) }),
    prepareToolchain: async () => { calls.push(['toolchain']); return { tofuBinary: '/tofu', cliConfigFile: '/cli.tfrc' }; },
  };
  return { home, seams, calls, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

const run = async (argv, seams, lines) => main(argv, { stdout: { write: line => lines.push(line) } }, seams);

test('plan through the canonical entry reaches the plan with a lazily-derived origin, real selection and observation', async () => {
  const f = fixture(); const lines = [];
  try {
    const status = await run(['plan', ...flags, '--service-home', f.home], f.seams, lines);
    assert.equal(status, 0, lines.join(''));
    const text = lines.join('');
    assert.match(text, /認定Release検証済み/u);
    assert.match(text, /対象: Account a{32} \/ Zone b{32}/u);
    assert.match(text, /経路: .*R4|ホスト/u);
    assert.deepEqual(f.calls.find(call => call[0] === 'observer').slice(1), ['token-observation', 'example.test'], 'the observer is wired lazily with the origin from the signed Frontend');
    assert.ok(!f.calls.some(call => call[0] === 'toolchain'), 'plan never prepares or runs OpenTofu');
  } finally { f.cleanup(); }
});

test('run without a grant stops at the approval with the exact grant to pass, and changes nothing', async () => {
  const f = fixture(); const lines = [];
  try {
    const status = await run(['run', ...flags, '--service-home', f.home], f.seams, lines);
    assert.equal(status, 2, lines.join(''));
    assert.match(lines.join(''), /--approve r4@[a-f0-9]{64}/u);
    assert.ok(!f.calls.some(call => call[0] === 'toolchain'));
  } finally { f.cleanup(); }
});

test('OpenTofu configuration is unavailable until the toolchain is prepared, then carries the real binary and CLI config', async () => {
  const f = fixture();
  try {
    const cli = parseCli(['plan', ...flags, '--service-home', f.home]);
    const deps = await buildDeps(cli, { ui: { notice: () => {} }, seams: f.seams });
    try {
      assert.throws(() => deps.infrastructure.config('token'), /ツールチェーンが未準備/u);
      await deps.infrastructure.prepare();
      const config = deps.infrastructure.config('token');
      assert.equal(config.tofuBinary, '/tofu');
      assert.equal(config.cliConfigFile, '/cli.tfrc');
      assert.throws(() => deps.infrastructure.variables, /origin|undefined|null/u, 'variables need the signed origin and are not evaluated eagerly');
    } finally { await deps.dispose(); }
  } finally { f.cleanup(); }
});

test('the connector unit and pinned release have one authority until the legacy CTL copy is retired', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
  const canonical = fs.readFileSync(path.join(root, 'deploy/systemd/codexia-cloudflared.service'));
  assert.ok(canonical.equals(fs.readFileSync(path.join(root, 'cmd/codexiactl/assets/codexia-cloudflared.service'))), 'the CTL asset must stay byte-identical until Phase E removes it');
  const vars = fs.readFileSync(path.join(root, 'deploy/ansible/repository-vars.yml'), 'utf8');
  const go = fs.readFileSync(path.join(root, 'cmd/codexiactl/cloudflare_connector.go'), 'utf8');
  assert.equal(/codexia_connector_binary_sha256: ([a-f0-9]{64})/u.exec(vars)[1], /cloudflareConnectorSHA256\s*=\s*"([a-f0-9]{64})"/u.exec(go)[1]);
  const play = fs.readFileSync(path.join(root, 'deploy/ansible/base-runtime.yml'), 'utf8');
  assert.match(fs.readFileSync(path.join(root, 'deploy/ansible/prepare-api-gate.yml'), 'utf8'), /codexia_connector_deferred/u);
  assert.ok(play.includes('prepare-api-gate.yml'));
});

test('an existing Tunnel without a readable probe credential reports an UNKNOWN edge and still plans the approved R4 (real observeWorld)', async () => {
  const f = fixture(); const lines = [];
  f.seams.createCloudflareObserver = () => ({ observe: async target => ({ target,
    existing: { 'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tunnel-existing' }, absent: [] }) });
  f.seams.createDeploymentEdge = () => ({ observeDeployment: async () => null });
  try {
    const status = await run(['plan', ...flags, '--service-home', f.home], f.seams, lines);
    const text = lines.join('');
    assert.equal(status, 0, text);
    assert.doesNotMatch(text, /PROBE_CREDENTIAL|公開経路の実観測に必要/u);
    assert.match(text, /R4/u);
    assert.ok(!f.calls.some(call => call[0] === 'toolchain'), 'plan never prepares or runs OpenTofu');
  } finally { f.cleanup(); }
});

test('an existing Tunnel with an existing Frontend and no probe credential stops naming the credential, never guessing', async () => {
  const f = fixture(); const lines = [];
  f.seams.createCloudflareObserver = () => ({ observe: async target => ({ target,
    existing: { 'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tunnel-existing' }, absent: [] }) });
  f.seams.createDeploymentEdge = () => ({ observeDeployment: async () => ({ id: 'd' }) });
  try {
    const status = await run(['plan', ...flags, '--service-home', f.home], f.seams, lines);
    assert.notEqual(status, 0);
    assert.match(lines.join(''), /probe Service Token/u);
  } finally { f.cleanup(); }
});

test('R8 prior Backend: the running image is backed by its own signed Release, acquired without the checkout match', async () => {
  const f = fixture(); const acquired = [];
  const base = f.seams.acquireBootstrapRelease;
  const priorCertificate = { format: 'codexia-backend-deployment-certificate/v1', image: 'ghcr.io/yohn-jp/codexia-backend@sha256:' + 'e'.repeat(64) };
  f.seams.acquireBootstrapRelease = async input => {
    acquired.push(input);
    const release = await base(input);
    return input.checkout === false ? { ...release, admission: { ...release.admission, certificate: priorCertificate } } : release;
  };
  try {
    const { buildDeps } = await import('./bootstrap.mjs');
    const deps = await buildDeps({ command: 'plan', values: { repository: 'yohn-jp/codexia', 'repository-id': '1450072993', 'owner-id': '405',
      'management-hostname': 'ssh.example.test', 'author-policy-id': '11111111-1111-4111-8111-111111111111', 'team-name': 'team',
      'release-dir': '/unused', 'prior-release-dir': '/prior', 'service-home': f.home, 'non-interactive': true } },
    { ui: { notice() {} }, seams: f.seams });
    assert.equal(deps.priorBackend, null, 'nothing is trusted before the signed Release is acquired');
    await deps.acquireRelease();
    assert.deepEqual(deps.priorBackend, priorCertificate);
    assert.deepEqual(acquired.map(input => [input.source.directory, input.checkout]), [['/unused', undefined], ['/prior', false]]);
    await deps.dispose();
  } finally { f.cleanup(); }
});

test('R5 selects Frontend publication while the Frontend is absent and Owner setup once it serves the certified candidate', async () => {
  const { shapeKey, stageOf } = await import('./session.mjs');
  const plan = F => ({ blockers: ['approval-required'], candidateRoute: 'R5', observation: { state: { F } } });
  assert.equal(shapeKey(plan('absent')), 'R5');
  assert.equal(stageOf(plan('absent')).bootstrapMode, 'publish-frontend');
  assert.equal(shapeKey(plan('compatible')), 'R5-owner');
  assert.equal(stageOf(plan('compatible')).bootstrapMode, 'owner-setup');
  assert.deepEqual(stageOf(plan('compatible')).changes, { ownerSetup: true });
});

test('a non-tmpfs credential location stops before cf is prepared or started', async () => {
  const f = fixture(); const lines = [];
  let prepared = false;
  f.seams.createCredentialStore = () => { throw Object.assign(new Error('保存先が tmpfs ではありません（ext4）'), { code: 'CRED_NOT_TMPFS' }); };
  f.seams.prepareCfRuntime = async () => { prepared = true; return { cleanup: async () => {} }; };
  try {
    const status = await run(['plan', ...flags, '--service-home', f.home], f.seams, lines);
    assert.notEqual(status, 0);
    assert.equal(prepared, false, 'cf must not be prepared without a verified tmpfs store');
    assert.match(lines.join(''), /tmpfs/u);
  } finally { f.cleanup(); }
});

test('the tmpfs credential store is removed when cf preparation fails', async () => {
  const f = fixture(); const lines = [];
  f.seams.prepareCfRuntime = async () => { throw new Error('署名を検証できません'); };
  try {
    const status = await run(['plan', ...flags, '--service-home', f.home], f.seams, lines);
    assert.notEqual(status, 0);
    assert.ok(f.calls.some(call => call[0] === 'credentialStore.remove'), 'residue removed on the failure path');
  } finally { f.cleanup(); }
});

test('a catchable termination signal logs out, removes the tmpfs credentials and exits 130', async () => {
  const f = fixture(); const lines = [];
  let reachedSelection; const reached = new Promise(resolve => { reachedSelection = resolve; });
  f.seams.createCloudflareSession = () => ({ isAuthenticated: async () => true, listAccounts: () => { reachedSelection(); return new Promise(() => {}); },
    close: async () => { f.calls.push(['logout']); return { revoked: [], unknown: [] }; } });
  try {
    const pending = run(['plan', ...flags, '--service-home', f.home], f.seams, lines);
    await reached;
    process.emit('SIGTERM');
    const status = await pending;
    assert.equal(status, 130, lines.join(''));
    assert.ok(f.calls.some(call => call[0] === 'logout'), 'cf logout (session close) ran');
    assert.ok(f.calls.some(call => call[0] === 'credentialStore.remove'), 'credentials removed');
    assert.equal(f.calls.filter(call => call[0] === 'credentialStore.remove').length >= 1, true);
  } finally { f.cleanup(); }
});
