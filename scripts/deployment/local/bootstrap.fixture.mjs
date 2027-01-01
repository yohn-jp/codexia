// Shared fixture for tests that drive the canonical entry (`main` → `buildDeps` → `runLocalBootstrap`).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipOf } from '../engine/zip-fixture.mjs';
import { createOperatorSession } from './operator-protocol.mjs';

// The canonical entry (`main` → `buildDeps` → `runLocalBootstrap`) with only the external-process collaborators replaced.
// Everything between them (lazy origin/variables, Account/Zone selection, observation wiring, plan, approvals) is real.
export const h = c => c.repeat(64);
const digest = c => `sha256:${c.repeat(64)}`;
const main40 = 'a'.repeat(40);
export const flags = [
  '--repository',
  'yohn-jp/codexia',
  '--repository-id',
  '1450072993',
  '--owner-id',
  '405',
  '--public-origin',
  'https://example.test',
  '--management-hostname',
  'ssh.example.test',
  '--author-policy-id',
  '11111111-1111-4111-8111-111111111111',
  '--team-name',
  'team',
  '--release-dir',
  '/unused',
  '--non-interactive',
];

// The real operator validates and consumes each plan before asking the fixture's existing approver.
export function fixtureOperatorApprover(approve) {
  const session = createOperatorSession({
    approve: plan =>
      approve({
        id: plan.stage === 'host-config' ? 'r4' : 'connector',
        title: plan.stage === 'host-config' ? 'R4 基盤準備' : 'Connector配置',
        binding: plan.planSha256,
        details: [plan.target.repository, ...plan.operations.map(item => item.operation)],
      }),
  });
  return async plan => (await session.handle({ kind: 'authorize', ...plan })).ok;
}

export function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-main-'));
  const identity = { format: 'codexia-frontend-identity/v1', version: '0.1.2', sourceSha: main40, profile: 'full', apiEpoch: 1 };
  const archive = zipOf({ 'index.html': 'x', 'desktop/update-identity.json': JSON.stringify(identity) });
  const archiveSha = createHash('sha256').update(archive).digest('hex');
  const certificate = {
    format: 'codexia-backend-deployment-certificate/v1',
    verifiedMainSha: main40,
    identity: {
      format: 'codexia-backend-identity/v1',
      version: '0.1.2',
      sourceSha: main40,
      profile: 'full',
      platform: 'linux/amd64',
      migrationFingerprint: `sha256:${h('b')}`,
      persistenceFormat: 1,
      apiEpoch: 1,
    },
    image: `ghcr.io/yohn-jp/codexia-backend@${digest('f')}`,
  };
  const calls = [];
  let policyConditionsSha256 = 'c'.repeat(64);
  const seams = {
    operator: {
      authorize: async () => false,
      withSlot: async (_plan, body) => body(undefined),
      execute: async () => ({ verified: true }),
    },
    checkEnvironment: async () => [
      { id: 'x', status: 'OK', detail: 'ok' },
      { id: 'state.directory', status: 'PENDING', detail: '新規VM', remedy: '' },
    ],
    acquireBootstrapRelease: async () => ({
      summary: {
        repository: 'yohn-jp/codexia',
        repositoryId: 1450072993,
        ownerId: 405,
        sourceSha: main40,
        backendImage: certificate.image,
        frontendSha256: archiveSha,
      },
      cleanup: async () => {},
      admission: {
        certificate,
        expectedMainSha: main40,
        main: main40,
        git: {},
        frontend: { archive, certifiedArchiveSha256: archiveSha, identity, certifiedSourceSha: main40 },
        bootstrapRelease: { archiveSha256: h('b') },
        verifyRelease: async () => ({}),
      },
    }),
    loadCfApproval: async () => ({}),
    createCredentialStore: () => ({
      remove: () => {
        calls.push(['credentialStore.remove']);
      },
      directory: '/run/test',
    }),
    checkCredentialStorage: () => ({ id: 'credential.tmpfs', status: 'OK', detail: 'ok', remedy: '' }),
    prepareCfRuntime: async () => ({ cleanup: async () => {} }),
    createCloudflareSession: () => ({
      isAuthenticated: async () => true,
      login: async () => ({}),
      listAccounts: async () => [{ id: 'a'.repeat(32), name: 'acct' }],
      listZones: async () => [{ id: 'b'.repeat(32), name: 'example.test' }],
      verifyTarget: async input => {
        calls.push(['verifyTarget', input]);
        return {};
      },
      getZeroTrustOrganization: async accountId => {
        calls.push(['organization', accountId]);
        return { authDomain: 'team.cloudflareaccess.com', teamName: 'team' };
      },
      listAccessPolicies: async accountId => {
        calls.push(['policies', accountId]);
        return [
          {
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Shared author policy',
            decision: 'allow',
            appCount: 2,
            include: [{ email_domain: { domain: 'example.test' } }],
            require: [{ login_method: { id: 'fixture-idp' } }],
            exclude: [{ email: { email: 'blocked@example.test' } }],
            conditionsSha256: policyConditionsSha256,
          },
        ];
      },
      getAccessPolicy: async (accountId, policyId) => {
        calls.push(['get-policy', accountId, policyId]);
        return {
          id: policyId,
          name: 'Shared author policy',
          decision: 'allow',
          appCount: 2,
          include: [{ email_domain: { domain: 'example.test' } }],
          require: [{ login_method: { id: 'fixture-idp' } }],
          exclude: [{ email: { email: 'blocked@example.test' } }],
          conditionsSha256: policyConditionsSha256,
        };
      },
      issue: async ({ role }) => {
        calls.push(['issue', role]);
        return { role, token: `token-${role}`, expiresOn: new Date(Date.now() + 3_600_000) };
      },
      assertUsable: async () => {},
      close: async () => ({ revoked: [], unknown: [] }),
    }),
    createCloudflareObserver: ({ token, variables }) => {
      calls.push(['observer', token, variables.product_hostname]);
      return {
        observe: async target => ({
          target,
          existing: {},
          absent: ['cloudflare_zero_trust_tunnel_cloudflared.codexia'],
        }),
      };
    },
    readAuthSchemaQuery: async () => 'select 1',
    localHostObserver: () => ({
      observe: async () => ({
        host: {
          format: 'codexia-lifecycle-host/v1',
          hostId: h('a'),
          M: 'ready',
          observedAt: new Date().toISOString(),
          transaction: null,
          topology: {},
          H: 'absent',
          database: { state: 'absent', authState: 'absent' },
          backend: { state: 'absent' },
        },
        hostPinSha256: h('f'),
        authSchemaQuery: 'select 1',
      }),
    }),
    prepareToolchain: async () => {
      calls.push(['toolchain']);
      return { tofuBinary: '/tofu', cliConfigFile: '/cli.tfrc' };
    },
  };
  return {
    home,
    seams,
    calls,
    setPolicyConditionsSha256: value => {
      policyConditionsSha256 = value;
    },
    cleanup: () => fs.rmSync(home, { recursive: true, force: true }),
  };
}
