import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildPushDeploymentCertificate } from '../admission/certificate.mjs';
import { withHostLock } from '../engine/lock.mjs';
import { zipOf } from '../engine/zip-fixture.mjs';
import { approvalDigest, createTerminalSelector } from './approvals.mjs';
import { fixture, flags, h } from './bootstrap.fixture.mjs';
import { assertPriorSetupHost, buildDeps, main, parseCli } from './bootstrap.mjs';
import { BOOTSTRAP_DEFAULT_RELEASE_DIRECTORY } from './release.mjs';

const run = async (argv, seams, lines) => main(argv, { stdout: { write: line => lines.push(line) } }, seams);
const omitOptions = (args, omitted) => {
  const result = [];
  for (let index = 0; index < args.length; index += 1) {
    if (omitted.has(args[index])) {
      if (args[index] !== '--non-interactive') index += 1;
    } else result.push(args[index]);
  }
  return result;
};

test('installed planning starts at the package deployment set without a source or repository flag', async () => {
  const f = fixture();
  const lines = [];
  try {
    const packagedDirectory = path.join(f.home, BOOTSTRAP_DEFAULT_RELEASE_DIRECTORY);
    fs.mkdirSync(packagedDirectory, { recursive: true });
    const acquisition = [];
    const seams = {
      ...f.seams,
      runtimeRoot: f.home,
      acquireBootstrapRelease: options => {
        acquisition.push({ source: options.source, repository: options.target.repository });
        return f.seams.acquireBootstrapRelease(options);
      },
    };
    const noSource = omitOptions(flags, new Set(['--release-dir', '--release-tag', '--repository', '--repository-id', '--owner-id']));
    assert.equal(await run(['plan', ...noSource, '--service-home', f.home], seams, lines), 0, lines.join(''));
    assert.deepEqual(acquisition, [{ source: { directory: packagedDirectory }, repository: undefined }]);
    const override = [];
    assert.equal(await run(['plan', ...flags, '--service-home', f.home], seams, override), 2, override.join(''));
    assert.match(override.join(''), /差し替えできません/u);
    assert.equal(acquisition.length, 1, 'an explicit current source cannot bypass the installed package proof');
  } finally {
    f.cleanup();
  }
});

test('terminal selector delegates cursor choice while retaining candidate-set digest binding', async () => {
  const candidate = { id: '11111111-1111-4111-8111-111111111111', name: 'Shared author policy', decision: 'allow', appCount: 2 };
  const binding = { accountId: 'a'.repeat(32), teamName: 'team', candidates: [candidate] };
  const expectedDigest = approvalDigest('cloudflare-identity', { binding, candidate });
  let prompt;
  const select = createTerminalSelector({
    isTTY: true,
    presentation: {
      select: async request => {
        prompt = request;
        return request.candidates[0];
      },
    },
  });
  const result = await select({
    id: 'cloudflare-identity',
    title: 'shared policy',
    candidates: [candidate],
    binding,
    label: item => item.name,
    describeCandidate: () => ['include (OR): [{"everyone":{}}]', 'require (AND): []', 'exclude (NOT): []'],
  });
  assert.deepEqual(await result, candidate);
  assert.equal(prompt.title, 'shared policy');
  assert.deepEqual(prompt.details, []);
  assert.equal(prompt.label(candidate), candidate.name);
  assert.ok(expectedDigest.length === 64, 'selection binding remains a full internal digest');
});

test('terminal selector cancellation does not select the first candidate by default', async () => {
  const select = createTerminalSelector({ isTTY: true, presentation: { select: async () => null } });
  const result = select({
    id: 'cloudflare-identity',
    title: 'shared policy',
    candidates: [{ id: 'id', name: 'candidate' }],
    binding: {},
    label: item => item.name,
  });
  assert.equal(await result, null);
});

test('plan through the canonical entry reaches the plan with a lazily-derived origin, real selection and observation', async () => {
  const f = fixture();
  const lines = [];
  try {
    const status = await run(['plan', ...flags, '--service-home', f.home], f.seams, lines);
    assert.equal(status, 0, lines.join(''));
    const text = lines.join('');
    assert.match(text, /認定Release検証済み/u);
    assert.match(text, /対象: Account a{32} \/ Zone b{32}/u);
    assert.match(text, /経路: .*R4|ホスト/u);
    assert.deepEqual(
      f.calls.find(call => call[0] === 'observer').slice(1),
      ['token-observation', 'example.test'],
      'the observer is wired lazily with the origin from the signed Frontend',
    );
    assert.ok(!f.calls.some(call => call[0] === 'toolchain'), 'plan never prepares or runs OpenTofu');
  } finally {
    f.cleanup();
  }
});

test('plan asks for the observation role only and a declined token never becomes an absent-resource plan', async () => {
  const granted = fixture();
  const scopes = [];
  const createSession = granted.seams.createCloudflareSession;
  granted.seams.createCloudflareSession = options => ({
    ...createSession(options),
    isAuthenticated: async () => false,
    login: async options => {
      scopes.push(...options.scopes);
    },
  });
  const grantedLines = [];
  try {
    assert.equal(await run(['plan', ...flags, '--service-home', granted.home], granted.seams, grantedLines), 0, grantedLines.join(''));
    assert.deepEqual(
      granted.calls.filter(call => call[0] === 'issue'),
      [['issue', 'observation']],
      'plan issues no infrastructure or publication role',
    );
    assert.ok(scopes.includes('account_api_tokens:create'), 'plan can mint the separately approved observation token');
    assert.ok(
      scopes.every(scope => !scope.endsWith('.write')),
      'plan requests no write scopes',
    );
  } finally {
    granted.cleanup();
  }

  const declined = fixture();
  const lines = [];
  const create = declined.seams.createCloudflareSession;
  declined.seams.createCloudflareSession = (...args) => ({
    ...create(...args),
    issue: async ({ role }) => {
      declined.calls.push(['issue', role]);
      throw new Error('NOT_APPROVED');
    },
  });
  try {
    const status = await run(['plan', ...flags, '--service-home', declined.home], declined.seams, lines);
    assert.notEqual(status, 0, 'a declined observation token stops the plan');
    assert.deepEqual(
      declined.calls.filter(call => call[0] === 'issue'),
      [['issue', 'observation']],
    );
    assert.ok(
      !declined.calls.some(call => call[0] === 'observer' || call[0] === 'toolchain'),
      'nothing is observed or changed without the token',
    );
    assert.doesNotMatch(lines.join(''), /変更なし|資源なし|経路: /u, 'the failure is never reported as an empty or unchanged world');
  } finally {
    declined.cleanup();
  }
});

test('interactive plan discovers team and policy through Device Flow and selects an observed candidate by digest', async () => {
  const f = fixture();
  const lines = [];
  let choice;
  f.seams.createTerminalSelector = () => async request => {
    choice = request;
    return request.candidates[0];
  };
  try {
    const interactiveFlags = omitOptions(flags, new Set(['--non-interactive', '--author-policy-id', '--team-name']));
    const deps = await buildDeps(parseCli(['plan', ...interactiveFlags, '--service-home', f.home]), {
      ui: { notice: line => lines.push(line) },
      seams: f.seams,
    });
    try {
      await deps.acquireRelease();
      await deps.cloudflare.select();
      assert.deepEqual(
        [deps.infrastructure.variables.author_policy_id, deps.infrastructure.variables.team_name],
        ['11111111-1111-4111-8111-111111111111', 'team'],
      );
      const policy = await deps.cloudflare.verifyAuthorPolicy();
      assert.deepEqual(policy, {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Shared author policy',
        conditionsSha256: 'c'.repeat(64),
      });
    } finally {
      await deps.dispose();
    }
    assert.equal(choice.id, 'cloudflare-identity');
    assert.equal(choice.candidates[0].name, 'Shared author policy');
    assert.deepEqual(choice.candidates[0].include, [{ email_domain: { domain: 'example.test' } }]);
    assert.deepEqual(choice.candidates[0].require, [{ login_method: { id: 'fixture-idp' } }]);
    assert.deepEqual(choice.candidates[0].exclude, [{ email: { email: 'blocked@example.test' } }]);
    assert.deepEqual([choice.binding.authDomain, choice.binding.teamName], ['team.cloudflareaccess.com', 'team']);
    assert.deepEqual(choice.binding.candidates[0].exclude, choice.candidates[0].exclude);
    assert.match(lines.join(''), /Cloudflare identityを観測・選択: team=team/u);
    assert.ok(f.calls.some(call => call[0] === 'organization'));
    assert.ok(f.calls.some(call => call[0] === 'policies'));
    assert.ok(f.calls.some(call => call[0] === 'get-policy'));
  } finally {
    f.cleanup();
  }
});

test('a supplied team name must match the Device Flow observation before any token or resource observer is used', async () => {
  const f = fixture();
  const lines = [];
  try {
    const args = [...flags];
    args[args.indexOf('--team-name') + 1] = 'wrong-team';
    const status = await run(['plan', ...args, '--service-home', f.home], f.seams, lines);
    assert.notEqual(status, 0);
    assert.match(lines.join(''), /TEAM_MISMATCH|一致しない/u);
    assert.ok(!f.calls.some(call => call[0] === 'observer'));
    assert.ok(!f.calls.some(call => call[0] === 'issue'));
  } finally {
    f.cleanup();
  }
});

test('a changed shared-policy condition stops before the Cloudflare change approval or token issuance', async () => {
  const f = fixture();
  f.seams.createTerminalSelector = () => async request => request.candidates[0];
  const interactiveFlags = omitOptions(flags, new Set(['--non-interactive', '--author-policy-id', '--team-name']));
  const deps = await buildDeps(parseCli(['plan', ...interactiveFlags, '--service-home', f.home]), {
    ui: { notice: () => {} },
    seams: f.seams,
  });
  try {
    await deps.acquireRelease();
    await deps.cloudflare.select();
    f.setPolicyConditionsSha256('d'.repeat(64));
    await assert.rejects(deps.cloudflare.verifyAuthorPolicy(), /選択後に共有Allow policyの条件が変わった/u);
    assert.ok(!f.calls.some(call => call[0] === 'issue'), 'a policy mismatch is detected before short-lived token issuance');
  } finally {
    await deps.dispose();
    f.cleanup();
  }
});

test('an explicit --author-policy-id naming one observed candidate is not asked again, while without it the operator still chooses', async () => {
  for (const explicit of [true, false]) {
    const f = fixture();
    let asked = 0;
    f.seams.createTerminalSelector = () => async request => {
      asked += 1;
      return request.candidates[0];
    };
    const interactiveFlags = omitOptions(flags, new Set(['--non-interactive', ...(explicit ? [] : ['--author-policy-id', '--team-name'])]));
    const deps = await buildDeps(
      parseCli(['plan', ...interactiveFlags.filter(flag => flag !== '--non-interactive'), '--service-home', f.home]),
      {
        ui: { notice: () => {} },
        seams: f.seams,
      },
    );
    try {
      await deps.acquireRelease();
      await deps.cloudflare.select();
      assert.equal(asked, explicit ? 0 : 1);
    } finally {
      await deps.dispose();
      f.cleanup();
    }
  }
});

test('run without a grant stops at the approval with the exact grant to pass, and changes nothing', async () => {
  const f = fixture();
  const scopes = [];
  const createSession = f.seams.createCloudflareSession;
  f.seams.createCloudflareSession = options => ({
    ...createSession(options),
    isAuthenticated: async () => false,
    login: async options => {
      scopes.push(...options.scopes);
    },
  });
  const lines = [];
  try {
    const status = await run(['run', ...flags, '--service-home', f.home], f.seams, lines);
    assert.equal(status, 2, lines.join(''));
    assert.match(lines.join(''), /--approve r4@[a-f0-9]{64}/u);
    assert.ok(!f.calls.some(call => call[0] === 'toolchain'));
    for (const scope of ['access.write', 'access-tag.write', 'teams-connector-cloudflared.write']) {
      assert.ok(scopes.includes(scope), `run can delegate ${scope} to the approved infrastructure token`);
    }
  } finally {
    f.cleanup();
  }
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
      assert.throws(
        () => deps.infrastructure.variables,
        /origin|undefined|null/u,
        'variables need the signed origin and are not evaluated eagerly',
      );
    } finally {
      await deps.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('an existing Tunnel without a readable probe credential still plans R4 when the Worker or its deployment is positively absent (real observeWorld)', async () => {
  for (const workerExists of [false, true]) {
    const f = fixture();
    const lines = [];
    let deploymentReads = 0;
    // Interrupted ordinary R4: secrets already exist, base has not started PostgreSQL.
    const dir = path.join(f.home, '.config/codexia-opentofu');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of ['state.pgpass', 'state.passphrase']) fs.writeFileSync(path.join(dir, name), 'test', { mode: 0o600 });
    f.seams.createCloudflareObserver = () => ({
      observe: async target => ({
        target,
        existing: {
          'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tunnel-existing',
          ...(workerExists ? { 'cloudflare_worker.frontend': 'worker-existing' } : {}),
        },
        absent: workerExists ? [] : ['cloudflare_worker.frontend'],
      }),
    });
    const original = f.seams.createCloudflareSession;
    f.seams.createCloudflareSession = () => ({
      ...original(),
      issue: async ({ role }) => {
        assert.equal(role, 'observation', 'no write credential for a read-only plan');
        return { role, token: `token-${role}` };
      },
    });
    f.seams.createDeploymentEdge = options => {
      assert.equal(options.workerToken, undefined);
      return {
        observeDeployment: async () => {
          deploymentReads++;
          assert.ok(workerExists, 'a missing Worker must not be queried for deployments');
          return null;
        },
      };
    };
    try {
      const status = await run(['plan', ...flags, '--service-home', f.home], f.seams, lines);
      const text = lines.join('');
      assert.equal(status, 0, text);
      assert.doesNotMatch(text, /PROBE_CREDENTIAL|公開経路の実観測に必要/u);
      assert.match(text, /R4/u);
      assert.equal(deploymentReads > 0, workerExists);
      assert.ok(!f.calls.some(call => call[0] === 'toolchain'), 'plan never prepares or runs OpenTofu');
    } finally {
      f.cleanup();
    }
  }
});

test('an existing Tunnel with an existing Frontend and no probe credential stops naming the credential, never guessing', async () => {
  const f = fixture();
  const lines = [];
  f.seams.createCloudflareObserver = () => ({
    observe: async target => ({
      target,
      existing: { 'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tunnel-existing', 'cloudflare_worker.frontend': 'worker-existing' },
      absent: [],
    }),
  });
  f.seams.createDeploymentEdge = () => ({ observeDeployment: async () => ({ id: 'd' }) });
  try {
    const status = await run(['plan', ...flags, '--service-home', f.home], f.seams, lines);
    assert.notEqual(status, 0);
    assert.match(lines.join(''), /probe Service Token/u);
  } finally {
    f.cleanup();
  }
});

test('a prepared VM with a missing probe secret only repairs the independently approved probe resource', async t => {
  for (const interruption of [
    'none',
    'response-lost',
    'deleted',
    'setup-current',
    'setup-prior',
    'topology-changed',
    'rebind-prior',
    'restored',
  ])
    await t.test(interruption, async t => {
      const f = fixture();
      const createSession = f.seams.createCloudflareSession;
      f.seams.createCloudflareSession = () => ({ ...createSession(), issue: async ({ role }) => ({ role, token: 't'.repeat(40) }) });
      const address = 'cloudflare_zero_trust_access_service_token.purpose["probe"]';
      const tunnel = '00000000-0000-4000-8000-000000000001';
      const connector = '00000000-0000-4000-8000-000000000002';
      const socket = path.join(f.home, '.local/share/codexia-backup-postgres/socket/.s.PGSQL.5432');
      let socketPresent = true;
      const lstat = fs.lstatSync;
      t.mock.method(fs, 'lstatSync', (file, options) =>
        file === socket && socketPresent ? { isSocket: () => true } : lstat(file, options),
      );
      const credentials = path.join(f.home, '.config/codexia-opentofu');
      fs.mkdirSync(credentials, { recursive: true, mode: 0o700 });
      for (const name of ['state.pgpass', 'state.passphrase']) fs.writeFileSync(path.join(credentials, name), 'test', { mode: 0o600 });
      const stateFile = path.join(f.home, 'state.json');
      const outputsFile = path.join(f.home, 'outputs.json');
      const tofu = path.join(f.home, 'tofu');
      fs.writeFileSync(
        tofu,
        `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === 'state') process.stdout.write(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (process.argv[2] === 'output') process.stdout.write(fs.readFileSync(${JSON.stringify(outputsFile)}, 'utf8'));
`,
        { mode: 0o700 },
      );
      f.seams.prepareToolchain = async () => ({ tofuBinary: tofu, cliConfigFile: tofu });
      const writeProbe = (id, secret) => {
        fs.writeFileSync(
          stateFile,
          JSON.stringify({
            resources: id
              ? [
                  {
                    mode: 'managed',
                    type: 'cloudflare_zero_trust_access_service_token',
                    name: 'purpose',
                    instances: [{ index_key: 'probe', attributes: { id, client_id: 'client-id', client_secret: secret } }],
                  },
                ]
              : [],
          }),
        );
        fs.writeFileSync(
          outputsFile,
          JSON.stringify(
            secret ? { service_token_credentials: { value: { probe: { client_id: 'client-id', client_secret: secret } } } } : {},
          ),
        );
      };
      let tokenId = 'old-token';
      writeProbe(tokenId, null);
      const setupMode = interruption.startsWith('setup-');
      const rebindMode = interruption === 'rebind-prior';
      const restoredMode = interruption === 'restored';
      if (restoredMode) f.seams.createTerminalSelector = () => async request => request.candidates[0];
      const normalEdgeCase = setupMode || rebindMode ? interruption : 'normal';
      let edgeCase = normalEdgeCase;
      let secretHash = 'a'.repeat(64);
      let publicPathOverrides = [];
      let changeOverridesOnApproval = false;
      let currentCertificate, priorCertificate, catalog;
      const acquire = f.seams.acquireBootstrapRelease;
      f.seams.acquireBootstrapRelease = async input => {
        const release = await acquire(input);
        if (rebindMode) {
          const certificate = input.source.directory === '/prior' ? certifiedPreparation('e', '0.1.1') : certifiedPreparation('f', '0.1.2');
          if (input.source.directory === '/prior') priorCertificate = certificate;
          return { ...release, admission: { ...release.admission, certificate } };
        }
        if (input.source.directory === '/prior') {
          priorCertificate = { ...release.admission.certificate, image: `ghcr.io/yohn-jp/codexia-backend@sha256:${'e'.repeat(64)}` };
          return { ...release, admission: { ...release.admission, certificate: priorCertificate } };
        }
        return release;
      };
      const createHost = f.seams.localHostObserver;
      f.seams.localHostObserver = (...args) => ({
        observe: async options => {
          const observed = await createHost(...args).observe(options);
          observed.host.H = 'ready';
          if (edgeCase === 'expected-backend-failed') observed.host.backend = { state: 'running', writer: {} };
          observed.host.database = { state: 'initialized', authState: 'pending', clusterId: '123' };
          observed.host.topology = {
            systemUnits: { unitsMatch: true, connectorActive: true, connectorReady: true, gateState: 'closed' },
            secretHashes: { 'codexia-auth-secret': secretHash },
          };
          if (rebindMode) {
            observed.host.database = {
              ...observed.host.database,
              databaseOid: '456',
              setupImage: priorCertificate.image,
              schemaFingerprint: priorCertificate.identity.migrationFingerprint,
              authSchemaSha256: catalog,
              authoringEmpty: true,
              ownerSetupCheckpoint: { setupMarkerPresent: true, grantBindingSha256: null },
            };
            observed.host.topology.preparedSecrets = { base: true, auth: true };
          }
          if (edgeCase.startsWith('setup-')) {
            const cert = edgeCase === 'setup-prior' ? priorCertificate : currentCertificate;
            observed.host.backend = { state: 'setup', containerSha256: 'f'.repeat(64) };
            observed.host.database = {
              ...observed.host.database,
              authState: edgeCase === 'setup-prior' ? 'unprepared' : 'pending',
              setupImage: edgeCase === 'setup-unknown-image' ? 'unknown' : cert.image,
              schemaFingerprint: cert.identity.migrationFingerprint,
              authSchemaSha256: catalog,
              ownerBindingSha256: null,
              ownerSetupCheckpoint: { setupMarkerPresent: true, grantBindingSha256: '7'.repeat(64) },
            };
            if (edgeCase === 'setup-prior') observed.host.database.ownerBindingSha256 = `sha256:${'8'.repeat(64)}`;
            observed.host.topology.systemUnits.gateState = 'open';
          }
          if (restoredMode) {
            if (edgeCase !== 'expected-backend-failed') observed.host.backend = { state: 'absent' };
            observed.host.database = { state: 'initialized', clusterId: '123', databaseOid: '456', authState: 'ready' };
          }
          if (edgeCase === 'bad-fault' || edgeCase === 'bad-unknown') observed.host.backend = { state: edgeCase.slice(4) };
          return observed;
        },
      });
      f.seams.readLocalConnector = async () => ({ tunnelID: tunnel, connectorID: connector, connections: [{ isConnected: true }] });
      f.seams.createCloudflareObserver = () => ({
        observe: async target => ({
          target,
          existing: {
            'cloudflare_zero_trust_tunnel_cloudflared.codexia': tunnel,
            'cloudflare_worker.frontend': 'worker',
            ...(tokenId ? { [address]: tokenId } : {}),
          },
          absent: tokenId ? [] : [address],
          workerNeverDeployed: false,
          publicPathOverrides,
        }),
        assertTunnelConnectors: async (_account, id, local) => assert.deepEqual([id, local], [tunnel, connector]),
      });
      f.seams.createDeploymentEdge = ({ accessEnv }) => ({
        observeDeployment: async () => (edgeCase === 'setup-no-frontend' ? null : { id: 'deployment' }),
        observeLifecycle: async () => {
          assert.equal(accessEnv.CODEXIA_ACCESS_CLIENT_SECRET, 'new-secret');
          return {
            frontendState: edgeCase === 'no-components' ? 'absent' : edgeCase === 'frontend-denied' ? 'unknown' : 'running',
            backend: null,
            routesReady: true,
            publicProtocolEnabled: false,
            probeFailures:
              edgeCase === 'frontend-denied'
                ? { frontend: 'edge-access-denied' }
                : { backend: edgeCase === 'backend-denied' ? 'edge-access-denied' : 'edge-upstream-error' },
          };
        },
      });
      let approve = false;
      const requests = [];
      f.seams.createTerminalApprover = () => async request => {
        requests.push(request);
        if (approve && changeOverridesOnApproval) publicPathOverrides = ['public /mcp'];
        return approve;
      };
      const common = ['run', ...omitOptions(flags, new Set(['--non-interactive'])), '--service-home', f.home];
      let repairArgs = [
        ...common,
        '--allow-rotate',
        address,
        ...(interruption === 'setup-prior' || rebindMode ? ['--prior-release-dir', '/prior'] : []),
      ];
      if (restoredMode) {
        const recovery = await buildDeps(parseCli([...common, '--recover-restored']), { ui: { notice() {} }, seams: f.seams });
        try {
          await recovery.acquireRelease();
          await recovery.cloudflare.select();
          await assert.rejects(
            recovery.observeWorld({ inspectAdoption: false }),
            error => error.code === 'PROBE_REPAIR_REQUIRED' && error.next.includes('--recover-restored'),
          );
          const resume = recovery
            .resumeCommand({ probeRepair: true })
            .match(/'[^']*'|\S+/gu)
            .map(part => part.replace(/^'|'$/gu, ''));
          repairArgs = resume.slice(resume.indexOf('run'));
          assert.deepEqual(parseCli(repairArgs).values['allow-rotate'], [address]);
          assert.equal(parseCli(repairArgs).values['recover-restored'], undefined);
        } finally {
          await recovery.dispose();
        }
      }
      const deps = await buildDeps(parseCli(repairArgs), { ui: { notice() {} }, seams: f.seams });
      try {
        currentCertificate = (await deps.acquireRelease()).admission.certificate;
        catalog = deps.authSchemas[0];
        await deps.cloudflare.select();
        socketPresent = false;
        await assert.rejects(deps.observeWorld({ inspectAdoption: true }), { code: 'PROBE_REPAIR_STATE' });
        socketPresent = true;
        writeProbe('foreign-state-id', null);
        await assert.rejects(deps.observeWorld({ inspectAdoption: true }), /同一性/u);
        writeProbe(tokenId, 'old-valid-secret');
        fs.writeFileSync(outputsFile, '{}');
        await assert.rejects(deps.observeWorld({ inspectAdoption: true }), /同一性/u);
        writeProbe(tokenId, null);
        for (const bad of interruption === 'none' ? ['bad-fault', 'bad-unknown', 'setup-unknown-image', 'setup-no-frontend'] : []) {
          edgeCase = bad;
          await assert.rejects(deps.observeWorld({ inspectAdoption: true }), /setup|Backend/u);
        }
        edgeCase = normalEdgeCase;
        if (interruption === 'setup-current') {
          for (const overrides of [['public /mcp'], undefined]) {
            publicPathOverrides = overrides;
            await assert.rejects(deps.observeWorld({ inspectAdoption: true }), /setup-only.*公開/u);
          }
          publicPathOverrides = [];
        }
        const observed = await deps.observeWorld({ inspectAdoption: true });
        assert.equal(observed.probeRepair.tokenId, tokenId);
        let applies = 0;
        deps.engine.changeInfrastructure = async (lock, _config, options) => {
          assert.ok(lock.held());
          const replacing = tokenId !== null;
          assert.deepEqual(options.allow, {
            create: replacing ? [] : [address],
            update: [],
            rotate: replacing ? [address] : [],
            delete: [],
          });
          assert.deepEqual(options.replace, replacing ? [address] : []);
          const accepted = await options.confirm({
            digest: '1'.repeat(64),
            summary: { replace: 1 },
            plan: { resource_changes: [{ mode: 'managed', address, change: { actions: replacing ? ['delete', 'create'] : ['create'] } }] },
          });
          if (!accepted) return { status: 'NOT_APPROVED' };
          applies++;
          if (interruption === 'deleted' && applies === 1) {
            tokenId = null;
            writeProbe(null, null);
            throw new Error('create failed after delete');
          }
          tokenId = 'new-token';
          writeProbe(tokenId, 'new-secret');
          if (interruption === 'response-lost') throw new Error('apply response unknown');
          if (interruption === 'topology-changed') secretHash = 'b'.repeat(64);
          return { status: 'APPLIED' };
        };
        await assert.rejects(deps.repairProbe(observed.probeRepair), /承認/u);
        assert.equal(applies, 0);
        approve = true;
        if (interruption === 'setup-current') {
          changeOverridesOnApproval = true;
          await assert.rejects(deps.repairProbe(observed.probeRepair), /setup-only.*公開/u);
          assert.equal(applies, 0);
          publicPathOverrides = [];
          changeOverridesOnApproval = false;
        }
        if (interruption === 'none' || setupMode || rebindMode || restoredMode) await deps.repairProbe(observed.probeRepair);
        else {
          await assert.rejects(deps.repairProbe(observed.probeRepair), /after delete|response unknown|修復後の同一State/u);
          await assert.rejects(deps.repairProbe(observed.probeRepair), { code: 'PROBE_REPAIR_CHANGED' });
          if (interruption === 'deleted') {
            const next = await deps.observeWorld({ inspectAdoption: true });
            assert.equal(next.probeRepair.tokenId, null);
            edgeCase = 'no-components';
            const repaired = await deps.repairProbe(next.probeRepair);
            assert.equal(repaired.probeReachability, false);
          }
        }
        assert.equal(applies, interruption === 'deleted' ? 2 : 1);
        assert.equal(requests[1].id, 'probe-repair');
        assert.match(requests[1].impact.join(' '), /GitHub/u);
        const verified = await deps.observeWorld({ inspectAdoption: true });
        assert.equal(verified.probeRepair, null);
        assert.equal(verified.probeReachability, interruption !== 'deleted');
        assert.equal(verified.edge.frontendState, interruption === 'deleted' ? 'absent' : 'running');
        for (const bad of ['frontend-denied', 'backend-denied', 'expected-backend-failed']) {
          edgeCase = bad;
          await assert.rejects(deps.observeWorld({ inspectAdoption: true }), { code: 'PROBE_REPAIR_UNVERIFIED' });
        }
        edgeCase = interruption === 'deleted' ? 'no-components' : normalEdgeCase;
        await assert.rejects(deps.repairProbe(observed.probeRepair), { code: 'PROBE_REPAIR_CHANGED' });
        assert.equal(applies, interruption === 'deleted' ? 2 : 1);
        assert.doesNotMatch(deps.resumeCommand(), /--allow-rotate/u);
        assert.ok(deps.resumeCommand({ probeRepair: true }).includes(`--allow-rotate '${address}'`));
        deps.engine.runDeployment = async () => assert.fail('probe-only repair cannot enter product deployment');
        const { runLocalBootstrap } = await import('./session.mjs');
        assert.equal(await runLocalBootstrap({ command: 'run', deps }), 0);
        assert.equal(applies, interruption === 'deleted' ? 2 : 1);
        if (restoredMode) {
          const recovery = await buildDeps(parseCli([...common, '--recover-restored']), { ui: { notice() {} }, seams: f.seams });
          try {
            await recovery.acquireRelease();
            await recovery.cloudflare.select();
            const observed = await recovery.observeWorld({ inspectAdoption: false });
            assert.equal(observed.edge.frontendState, 'running');
            assert.equal(observed.edge.backend, null);
            assert.equal(recovery.recoverRestored, true);
            assert.match(recovery.resumeCommand(), / --recover-restored$/u);
            assert.equal(applies, 1);
          } finally {
            await recovery.dispose();
          }
        }
        if (rebindMode) {
          assert.equal(verified.host.database.setupImage, priorCertificate.image);
          const normal = await buildDeps(
            parseCli([
              'run',
              ...omitOptions(flags, new Set(['--non-interactive'])),
              '--service-home',
              f.home,
              '--prior-release-dir',
              '/prior',
            ]),
            { ui: { notice() {} }, seams: f.seams },
          );
          try {
            approve = false;
            normal.rebindPreparedCandidate = async () => assert.fail('separate rebind approval was not given');
            assert.equal(await runLocalBootstrap({ command: 'run', deps: normal }), 2);
            assert.equal(requests.at(-1).id, 'prepared-candidate');
            assert.equal(requests.at(-1).binding.priorImage, priorCertificate.image);
            assert.equal(requests.at(-1).binding.image, currentCertificate.image);
            assert.equal(applies, 1);
          } finally {
            await normal.dispose();
          }
        }
      } finally {
        await deps.dispose();
        f.cleanup();
      }
    });
});

test('新 VM の既存 Frontend は不在と見なさず、plan と未承認 run は State 作成前に停止する', async () => {
  const f = fixture();
  const createHost = f.seams.localHostObserver;
  f.seams.localHostObserver = (...args) => ({
    observe: async options => {
      const observed = await createHost(...args).observe(options);
      observed.host.topology.storagePresent = false;
      return observed;
    },
  });
  let idle = true;
  f.seams.createCloudflareObserver = () => ({
    observe: async target => ({
      target,
      existing: {
        'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tunnel',
        'cloudflare_worker.frontend': 'worker',
      },
      absent: [],
    }),
    assertTunnelConnectors: async () => {
      assert.ok(idle, '旧 connector が接続中');
    },
  });
  f.seams.createDeploymentEdge = () => ({ observeDeployment: async () => ({ id: 'deployment' }) });
  try {
    for (const [command, expected] of [
      ['plan', /新しい VM に State がなく/u],
      ['run', /対話承認が必要/u],
      ['run', /旧 connector が接続中/u],
    ]) {
      const lines = [];
      assert.notEqual(await run([command, ...flags, '--service-home', f.home], f.seams, lines), 0);
      assert.match(lines.join(''), expected);
      assert.equal(fs.existsSync(path.join(f.home, '.local/state/codexia-deploy/state-adoption.json')), false);
      if (command === 'run') idle = false;
    }
  } finally {
    f.cleanup();
  }
});

test('建て直しは旧配備の廃止資源をimportして削除し、connector起動後の中断は本人の接続と公開実測で完了する', t =>
  checkAdoption(t, 'running'));
test('建て直しはFrontendが未配備でも同じ経路で完了し、公開は通常段階に任せる', t => checkAdoption(t, 'absent'));

async function checkAdoption(t, deployed) {
  const tunnelConfig = 'cloudflare_zero_trust_tunnel_cloudflared_config.codexia';
  const f = fixture();
  const createHost = f.seams.localHostObserver;
  const createSession = f.seams.createCloudflareSession;
  f.seams.createCloudflareSession = () => ({ ...createSession(), issue: async ({ role }) => ({ role, token: 't'.repeat(40) }) });
  const tofu = path.join(f.home, 'tofu');
  fs.writeFileSync(tofu, `#!${process.execPath}\nif (process.argv[2] === 'output') process.stdout.write('{}');\n`, { mode: 0o700 });
  f.seams.prepareToolchain = async () => ({ tofuBinary: tofu, cliConfigFile: tofu });
  const tunnel = '00000000-0000-4000-8000-000000000001';
  const local = '00000000-0000-4000-8000-000000000002';
  let connected = null;
  let gateState = 'closed';
  let prepared = false;
  let socketPresent = false;
  const socketPath = path.join(f.home, '.local/share/codexia-backup-postgres/socket/.s.PGSQL.5432');
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, options) =>
    file === socketPath && socketPresent ? { isSocket: () => true } : lstat(file, options),
  );
  let frontendState = 'unknown';
  let interruptedImage = null;
  let corruptFinalHost;
  let hostReads = 0;
  let authSchemaSha256;
  const existing = {
    [tunnelConfig]: tunnel,
    'cloudflare_zero_trust_tunnel_cloudflared.codexia': tunnel,
    'cloudflare_worker.frontend': 'worker',
    'cloudflare_zero_trust_access_application.public_protocol["mcp"]': 'old-app',
    'cloudflare_zero_trust_access_policy.public_protocol[0]': 'old-policy',
  };
  const retired = Object.keys(existing).filter(address => address.includes('.public_protocol['));
  f.seams.localHostObserver = (...args) => ({
    observe: async options => {
      const observed = await createHost(...args).observe(options);
      observed.host.topology = {
        storagePresent: Boolean(connected),
        systemUnits: {
          unitsMatch: Boolean(connected),
          connectorReady: Boolean(connected),
          connectorActive: Boolean(connected),
          gateState,
        },
      };
      if (prepared) {
        observed.host.topology.hostReadyExceptConnector = true;
        observed.host.database = {
          state: 'initialized',
          authState: 'pending',
          schemaFingerprint: `sha256:${'b'.repeat(64)}`,
          authSchemaSha256,
          setupImage: interruptedImage,
          clusterId: '7',
          databaseOid: '16384',
          ownerSetupCheckpoint: { grantBindingSha256: null },
        };
      }
      if (interruptedImage && !prepared) {
        observed.host.database = {
          state: 'initialized',
          authState: 'absent',
          clusterId: '7',
          databaseOid: '16384',
          bootstrapIntent: { clusterId: '7', databaseOid: '16384', image: interruptedImage },
        };
      }
      if (connected) observed.host.H = 'ready';
      if (corruptFinalHost && ++hostReads === 2) corruptFinalHost(observed.host);
      return observed;
    },
  });
  f.seams.readLocalConnector = async () => ({ tunnelID: tunnel, connectorID: local, connections: [{ isConnected: true }] });
  f.seams.createCloudflareObserver = () => ({
    observe: async target => ({ target, existing: { ...existing }, absent: [] }),
    assertTunnelConnectors: async (_account, id, connector = null) => {
      assert.equal(id, tunnel);
      assert.equal(connected, connector, '別VMの接続');
    },
  });
  f.seams.createDeploymentEdge = () => ({
    observeDeployment: async () => ({ id: 'deployment' }),
    observeLifecycle: async () => ({
      frontendState,
      observedAt: new Date().toISOString(),
      origin: 'https://example.test',
      ingressDigest: `sha256:${'c'.repeat(64)}`,
      deployment: frontendState === 'absent' ? null : { versionId: 'fixture' },
      frontend: null,
      routesReady: true,
      publicProtocolEnabled: false,
      backend: null,
    }),
  });
  const deps = await buildDeps(parseCli(['run', ...flags, '--service-home', f.home]), { ui: { notice() {} }, seams: f.seams });
  try {
    await deps.acquireRelease();
    authSchemaSha256 = deps.authSchemas[0];
    await deps.cloudflare.select();
    const { adoption } = await deps.observeWorld({ inspectAdoption: true });
    const calls = [];
    deps.ports.ansible.run = async (stage, { extraVarsFile }, lock) => {
      const vars = JSON.parse(fs.readFileSync(extraVarsFile, 'utf8'));
      assert.ok(lock.held());
      assert.equal(vars.codexia_host_lock_holder_pid, process.pid);
      assert.ok(vars.codexia_connector_deferred);
      assert.equal(stage, 'bootstrap');
      calls.push(stage);
      if (!socketPresent) {
        socketPresent = true;
        interruptedImage = vars.codexia_auth_bootstrap_image;
        fs.mkdirSync(path.join(f.home, '.config/codexia-opentofu'), { recursive: true, mode: 0o700 });
        throw new Error('Interrupted after the application was initialized');
      }
      assert.equal(vars.codexia_database_initialization_approved, false);
      assert.equal(vars.codexia_auth_continuation_approved, true);
      assert.equal(vars.codexia_expected_bootstrap_resume.image, interruptedImage);
      prepared = true;
      const dir = path.join(f.home, '.config/codexia-opentofu');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const name of ['state.pgpass', 'state.passphrase']) fs.writeFileSync(path.join(dir, name), 'test', { mode: 0o600 });
    };
    deps.engine.importObservedResources = async (lock, _config, options) => {
      assert.ok(lock.held());
      assert.deepEqual(options.observation.existing, existing);
      assert.throws(() => options.imports(options.observation, { serial: 7, resources: [] }), /空ではない/u);
      assert.equal(options.variables.retired_public_protocol_applications, '["mcp"]');
      assert.equal(options.variables.retired_public_protocol_policy, 'true');
      calls.push('import');
      return { status: 'IMPORTED' };
    };
    deps.engine.changeInfrastructure = async (lock, _config, options) => {
      assert.ok(lock.held());
      assert.equal(options.variables.retired_public_protocol_applications, undefined, 'planでは廃止資源を宣言しない');
      assert.equal(options.variables.public_protocol_enabled, 'false');
      assert.deepEqual(options.allow, {
        create: [],
        update: Object.keys(existing).filter(address => !retired.includes(address)),
        delete: retired,
        rotate: [deps.probeTokenAddress],
      });
      for (const address of retired) delete existing[address];
      calls.push('plan');
      return { status: 'NOOP' };
    };
    await assert.rejects(deps.prepareStateForAdoption(adoption), /Interrupted/u);
    // A corrected package (different source) finishes the adoption the earlier one started.
    const preparing = path.join(deps.stateDirectory, 'state-adoption-preparing.json');
    fs.writeFileSync(preparing, JSON.stringify({ ...adoption, sourceSha: '0'.repeat(40) }));
    assert.equal((await deps.observeWorld({ inspectAdoption: true })).adoption.sourceSha, adoption.sourceSha);
    // Evidence of another image never becomes a new initialization approval.
    const installedImage = interruptedImage;
    interruptedImage = `${installedImage}0`;
    await assert.rejects(deps.prepareStateForAdoption(adoption), /署名済み旧Releaseが必要/u);
    assert.deepEqual(calls, ['bootstrap']);
    assert.equal(JSON.parse(fs.readFileSync(preparing, 'utf8')).sourceSha, '0'.repeat(40), '拒否時は記録も変えない');
    interruptedImage = installedImage;
    await deps.prepareStateForAdoption(adoption);
    assert.deepEqual(calls, ['bootstrap', 'bootstrap', 'import', 'plan']);
    const receipt = path.join(deps.stateDirectory, 'state-adoption.json');
    assert.ok(fs.existsSync(receipt));
    existing['cloudflare_dns_record.management'] = 'foreign';
    interruptedImage = `${installedImage}0`;
    await assert.rejects(deps.observeWorld({ inspectAdoption: true }), /記録のない資源/u);
    interruptedImage = installedImage;
    delete existing['cloudflare_dns_record.management'];
    const receiptBytes = fs.readFileSync(receipt, 'utf8');
    connected = '00000000-0000-4000-8000-000000000003';
    await assert.rejects(deps.observeWorld({ inspectAdoption: true }), /別VMの接続/u);
    connected = local;
    gateState = 'open';
    await assert.rejects(deps.observeWorld({ inspectAdoption: true }), /公開ゲートの閉鎖/u);
    gateState = 'closed';
    await assert.rejects(deps.observeWorld({ inspectAdoption: true }), { code: 'PROBE_ADOPTION_CREDENTIAL' });
    assert.equal(fs.readFileSync(receipt, 'utf8'), receiptBytes);
    connected = null;
    assert.deepEqual((await deps.observeWorld({ inspectAdoption: true })).adoption, adoption);
    assert.deepEqual(calls, ['bootstrap', 'bootstrap', 'import', 'plan']);
    deps.rememberProbe({ clientId: 'test-client', clientSecret: 'test-secret' });
    connected = '00000000-0000-4000-8000-000000000003';
    await assert.rejects(deps.completeStateAdoption(adoption), /別VMの接続/u);
    connected = local;
    await assert.rejects(deps.completeStateAdoption(adoption), /Frontend identity/u);
    assert.ok(fs.existsSync(receipt));
    frontendState = deployed;
    const creations = path.join(deps.stateDirectory, 'state-adoption-creates.json');
    fs.writeFileSync(creations, '{}', { mode: 0o600 });
    const recordedReceipts = [receipt, creations].map(file => fs.readFileSync(file, 'utf8'));
    for (const corrupt of [
      host => {
        host.M = 'unknown';
      },
      host => {
        host.database.state = 'unknown';
      },
      host => {
        host.database.authState = 'unknown';
      },
      host => {
        host.transaction = { phase: 'unknown' };
      },
      host => {
        host.database.authSchemaSha256 = 'unknown';
      },
      host => {
        host.hostId = '2'.repeat(64);
      },
      host => {
        host.database.databaseOid = '16385';
      },
      host => {
        host.database.setupImage = 'unknown';
      },
      host => {
        host.database.ownerSetupCheckpoint.grantBindingSha256 = 'f'.repeat(64);
      },
    ]) {
      hostReads = 0;
      corruptFinalHost = corrupt;
      await assert.rejects(deps.completeStateAdoption(adoption), /公開経路または新 VM/u);
      assert.deepEqual(
        [receipt, creations].map(file => fs.readFileSync(file, 'utf8')),
        recordedReceipts,
      );
    }
    corruptFinalHost = undefined;
    if (deployed === 'absent') {
      // A crash between the durable completion marker and cleanup of the now irrelevant creation evidence.
      const address = 'cloudflare_dns_record.management';
      existing[address] = 'approved-created';
      fs.writeFileSync(creations, JSON.stringify({ [address]: existing[address] }));
      const rm = fs.rmSync;
      const fault = t.mock.method(fs, 'rmSync', (file, options) => {
        if (file === creations) throw new Error('Interrupted after durable completion');
        return rm(file, options);
      });
      try {
        await assert.rejects(deps.completeStateAdoption(adoption), /Interrupted after durable completion/u);
      } finally {
        fault.mock.restore();
      }
      assert.equal(fs.existsSync(receipt), false, 'the creation evidence must not be deleted before adoption is durably completed');
      assert.equal(fs.existsSync(creations), true, 'leftover creation evidence is harmless without an unfinished adoption');
      const observed = await deps.observeWorld({ inspectAdoption: true });
      assert.equal(observed.adoption, undefined);
      assert.equal(observed.edge.frontendState, 'absent');
      const { admission } = await deps.acquireRelease();
      const now = new Date();
      const next = deps.createPlan({
        ...observed,
        candidateBackend: admission.certificate,
        candidateFrontend: { identity: admission.frontend.identity, artifactDigest: admission.frontend.certifiedArchiveSha256 },
        authSchemas: deps.authSchemas,
        intent: 'install',
        context: deps.target,
        now,
        window: { id: 'resume', notBefore: now.toISOString(), notAfter: new Date(now.getTime() + 60000).toISOString() },
      });
      assert.equal(next.plan.candidateRoute, 'R5');
      assert.deepEqual(next.plan.blockers, ['approval-required']);
    } else {
      const verified = await deps.completeStateAdoption(adoption);
      assert.equal(verified.edge.frontendState, deployed);
      assert.equal(fs.existsSync(receipt), false);
      assert.equal(fs.existsSync(creations), false);
    }
    assert.deepEqual(calls, ['bootstrap', 'bootstrap', 'import', 'plan']);
  } finally {
    await deps.dispose();
    f.cleanup();
  }
}

test('R8 prior Backend: the running image is backed by its own signed Release', async () => {
  const f = fixture();
  const acquired = [];
  const base = f.seams.acquireBootstrapRelease;
  const priorCertificate = {
    format: 'codexia-backend-deployment-certificate/v1',
    image: `ghcr.io/yohn-jp/codexia-backend@sha256:${'e'.repeat(64)}`,
  };
  f.seams.acquireBootstrapRelease = async input => {
    acquired.push(input);
    const release = await base(input);
    return input.source.directory === '/prior'
      ? { ...release, admission: { ...release.admission, certificate: priorCertificate } }
      : release;
  };
  try {
    const { buildDeps } = await import('./bootstrap.mjs');
    const deps = await buildDeps(
      {
        command: 'plan',
        values: {
          repository: 'yohn-jp/codexia',
          'repository-id': '1450072993',
          'owner-id': '405',
          'public-origin': 'https://example.test',
          'management-hostname': 'ssh.example.test',
          'author-policy-id': '11111111-1111-4111-8111-111111111111',
          'team-name': 'team',
          'release-dir': '/unused',
          'prior-release-dir': '/prior',
          'service-home': f.home,
          'non-interactive': true,
        },
      },
      { ui: { notice() {} }, seams: f.seams },
    );
    assert.equal(deps.priorBackend, null, 'nothing is trusted before the signed Release is acquired');
    await deps.acquireRelease();
    assert.deepEqual(deps.priorBackend, priorCertificate);
    assert.deepEqual(
      acquired.map(input => input.source.directory),
      ['/unused', '/prior'],
    );
    await deps.dispose();
  } finally {
    f.cleanup();
  }
});

test('the public origin may be given as a bare FQDN; anything that is not a bare host or an https origin is refused', async () => {
  const { buildDeps } = await import('./bootstrap.mjs');
  const attempt = async origin => {
    const f = fixture();
    try {
      const deps = await buildDeps(
        {
          command: 'plan',
          values: {
            repository: 'yohn-jp/codexia',
            'repository-id': '1450072993',
            'owner-id': '405',
            'public-origin': origin,
            'management-hostname': 'ssh.example.test',
            'author-policy-id': '11111111-1111-4111-8111-111111111111',
            'team-name': 'team',
            'release-dir': '/unused',
            'service-home': f.home,
            'non-interactive': true,
          },
        },
        { ui: { notice() {} }, seams: f.seams },
      );
      try {
        await deps.acquireRelease();
        await deps.configureTarget();
        return 'accepted';
      } finally {
        await deps.dispose();
      }
    } catch (error) {
      return error.code ?? 'refused';
    } finally {
      f.cleanup();
    }
  };
  assert.equal(await attempt('codexia.example.test'), 'accepted');
  assert.equal(await attempt('Codexia.Example.TEST'), 'accepted');
  assert.equal(await attempt('https://codexia.example.test'), 'accepted');
  for (const bad of [
    'http://codexia.example.test',
    'codexia.example.test/path',
    'codexia.example.test:8443',
    'https://codexia.example.test/',
    'localhost',
    'exa mple.test',
  ]) {
    assert.notEqual(await attempt(bad), 'accepted', bad);
  }
});

test('R5 selects Frontend publication while the Frontend is absent and Owner setup once it serves the certified candidate', async () => {
  const { shapeKey, stageOf } = await import('./session.mjs');
  const plan = (F, changeAxes = []) => ({
    blockers: ['approval-required'],
    candidateRoute: 'R5',
    observation: { state: { A: 'pending', F }, changeAxes },
  });
  // An older Frontend of the same epoch is replaced before Owner setup can open behind it.
  assert.equal(shapeKey(plan('compatible', ['frontend'])), 'R5');
  assert.equal(shapeKey(plan('absent')), 'R5');
  assert.equal(stageOf(plan('absent')).bootstrapMode, 'publish-frontend');
  assert.equal(shapeKey(plan('compatible')), 'R5-owner');
  assert.equal(stageOf(plan('compatible')).bootstrapMode, 'owner-setup');
  assert.deepEqual(stageOf(plan('compatible')).changes, { ownerSetup: true });
});

test('a non-tmpfs credential location stops before cf is prepared or started', async () => {
  const f = fixture();
  const lines = [];
  let prepared = false;
  f.seams.createCredentialStore = () => {
    throw Object.assign(new Error('保存先が tmpfs ではありません（ext4）'), { code: 'CRED_NOT_TMPFS' });
  };
  f.seams.prepareCfRuntime = async () => {
    prepared = true;
    return { cleanup: async () => {} };
  };
  try {
    const status = await run(['plan', ...flags, '--service-home', f.home], f.seams, lines);
    assert.notEqual(status, 0);
    assert.equal(prepared, false, 'cf must not be prepared without a verified tmpfs store');
    assert.match(lines.join(''), /tmpfs/u);
  } finally {
    f.cleanup();
  }
});

test('the tmpfs credential store is removed when cf preparation fails', async () => {
  const f = fixture();
  const lines = [];
  f.seams.prepareCfRuntime = async () => {
    throw new Error('署名を検証できません');
  };
  try {
    const status = await run(['plan', ...flags, '--service-home', f.home], f.seams, lines);
    assert.notEqual(status, 0);
    assert.ok(
      f.calls.some(call => call[0] === 'credentialStore.remove'),
      'residue removed on the failure path',
    );
  } finally {
    f.cleanup();
  }
});

test('the canonical entry reports unknown rather than success when token revocation is unconfirmed', async () => {
  const f = fixture();
  const lines = [];
  const original = f.seams.createCloudflareSession;
  f.seams.createCloudflareSession = () => ({ ...original(), close: async () => ({ revoked: [], unknown: ['token-id'] }) });
  try {
    assert.equal(await run(['plan', ...flags, '--service-home', f.home], f.seams, lines), 3);
    assert.match(lines.join(''), /後始末: UNKNOWN/u);
  } finally {
    f.cleanup();
  }
});

test('a cleanup rejection still attempts credential removal and cannot report success', async () => {
  const f = fixture();
  const lines = [];
  const original = f.seams.createCloudflareSession;
  f.seams.createCloudflareSession = () => ({
    ...original(),
    close: async () => {
      throw new Error('private detail');
    },
  });
  f.seams.createCredentialStore = () => ({
    directory: '/run/test',
    remove: () => {
      f.calls.push(['remove-attempt']);
      throw new Error('private detail');
    },
  });
  try {
    assert.equal(await run(['plan', ...flags, '--service-home', f.home], f.seams, lines), 3);
    assert.ok(f.calls.some(call => call[0] === 'remove-attempt'));
    assert.match(lines.join(''), /後始末: UNKNOWN/u);
    assert.doesNotMatch(lines.join(''), /private detail/u);
  } finally {
    f.cleanup();
  }
});

test('an existing probe supports read-only observation without requesting a publication credential', async () => {
  const f = fixture();
  const roles = [];
  const original = f.seams.createCloudflareSession;
  f.seams.createCloudflareSession = () => ({
    ...original(),
    issue: async ({ role }) => {
      roles.push(role);
      assert.equal(role, 'observation');
      return { role, token: 'token-observation' };
    },
  });
  f.seams.createCloudflareObserver = () => ({
    observe: async target => ({ target, existing: { 'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tunnel-existing' }, absent: [] }),
  });
  const observedEdge = { marker: 'observed' };
  f.seams.createDeploymentEdge = options => {
    assert.equal(options.workerToken, undefined);
    assert.equal(options.readToken, 'token-observation');
    assert.equal(options.accessEnv.CODEXIA_ACCESS_CLIENT_ID, 'probe-id');
    return { observeLifecycle: async () => observedEdge };
  };
  try {
    const deps = await buildDeps(parseCli(['plan', ...flags, '--service-home', f.home]), { ui: { notice() {} }, seams: f.seams });
    try {
      await deps.acquireRelease();
      await deps.cloudflare.select();
      deps.rememberProbe({ clientId: 'probe-id', clientSecret: 'probe-secret' });
      assert.equal((await deps.observeWorld()).edge, observedEdge);
      assert.deepEqual(roles, ['observation']);
    } finally {
      await deps.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('the local observation expects a public Backend over a residual API slot with a verified absent database, as the common Preflight does', async () => {
  const f = fixture();
  const original = f.seams.createCloudflareSession;
  f.seams.createCloudflareSession = () => ({ ...original(), issue: async ({ role }) => ({ role, token: `token-${role}` }) });
  f.seams.createCloudflareObserver = () => ({
    observe: async target => ({ target, existing: { 'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tunnel-existing' }, absent: [] }),
  });
  const requests = [];
  f.seams.createDeploymentEdge = () => ({
    observeLifecycle: async request => {
      requests.push(request);
      return { marker: 'observed' };
    },
  });
  const hostFor = backend => () => ({
    observe: async () => ({
      host: {
        format: 'codexia-lifecycle-host/v1',
        hostId: 'a'.repeat(64),
        M: 'ready',
        H: 'ready',
        observedAt: new Date().toISOString(),
        transaction: null,
        topology: { containers: { 'codexia-api': true } },
        database: { state: 'missing', authState: 'absent' },
        backend,
      },
      hostPinSha256: 'f'.repeat(64),
      authSchemaQuery: 'select 1',
    }),
  });
  try {
    for (const [backend, expected] of [
      [{ state: 'fault', databaseAbsent: true }, true],
      [{ state: 'fault' }, false],
      [{ state: 'absent' }, false],
    ]) {
      f.seams.localHostObserver = hostFor(backend);
      const deps = await buildDeps(parseCli(['plan', ...flags, '--service-home', f.home]), {
        ui: { notice() {}, step() {} },
        seams: f.seams,
      });
      try {
        await deps.acquireRelease();
        await deps.cloudflare.select();
        deps.rememberProbe({ clientId: 'probe-id', clientSecret: 'probe-secret' });
        await deps.observeWorld();
        assert.equal(requests.at(-1).backendExpected, expected, JSON.stringify(backend));
      } finally {
        await deps.dispose();
      }
    }
  } finally {
    f.cleanup();
  }
});

test('the publication port obtains its write credential only after read-only observation, and publishes the admitted archive', async () => {
  const f = fixture();
  const roles = [];
  const published = [];
  const original = f.seams.createCloudflareSession;
  f.seams.createCloudflareSession = () => ({
    ...original(),
    issue: async ({ role }) => {
      roles.push(role);
      return { role, token: `token-${role}` };
    },
  });
  f.seams.createCloudflareObserver = () => ({
    observe: async target => ({ target, existing: { 'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tunnel-existing' }, absent: [] }),
  });
  const observed = { backend: { state: 'running' }, deployment: { versionId: 'previous' } };
  let initialEdge = null;
  f.seams.createDeploymentEdge = options =>
    initialEdge ?? {
      observeLifecycle: async () => observed,
      stage: async input => {
        assert.equal(options.workerToken, 'token-publication');
        assert.equal(input.previousVersionId, 'previous');
        assert.equal(input.assets.get('index.html').toString(), 'x');
        published.push(input.artifactDigest);
        return { versionId: 'candidate' };
      },
      deployNormalVersion: async ({ staged }) => {
        assert.equal(options.workerToken, 'token-publication');
        assert.equal(staged.versionId, 'candidate');
        published.push('deployed');
      },
    };
  try {
    const deps = await buildDeps(parseCli(['run', ...flags, '--service-home', f.home]), { ui: { notice() {} }, seams: f.seams });
    try {
      const release = await deps.acquireRelease();
      await deps.cloudflare.select();
      deps.rememberProbe({ clientId: 'probe-id', clientSecret: 'probe-secret' });
      await deps.observeWorld();
      assert.deepEqual(roles, ['observation']);
      const frontend = release.admission.frontend;
      // Exercise the actual publication adapter, substituting only the external edge.
      await deps.ports.publishFrontend({
        admitted: {
          mode: 'normal',
          frontend: {
            archive: frontend.archive,
            archiveSha256: frontend.certifiedArchiveSha256,
            identity: frontend.identity,
          },
        },
      });
      assert.deepEqual(roles, ['observation', 'publication']);
      assert.deepEqual(published, [`sha256:${frontend.certifiedArchiveSha256}`, 'deployed']);

      // Initial publication keeps one immutable record per release tag: a newer version and a rerun both succeed.
      // Worker route convergence (OpenTofu) is outside this case.
      deps.infrastructure.prepare = async () => {};
      Object.defineProperty(deps.infrastructure, 'prepared', { get: () => true });
      deps.infrastructure.observer = () => ({ observe: async () => ({ existing: {}, absent: [] }), plannedImports: () => [] });
      deps.infrastructure.config = () => ({});
      deps.infrastructure.reconcileProbeRotation = async () => {};
      deps.engine.importObservedResources = async () => ({ status: 'NOOP' });
      deps.engine.changeInfrastructure = async () => ({ status: 'NOOP' });
      let live = null;
      let next = null;
      initialEdge = {
        observeLifecycle: async () => ({
          routesReady: true,
          publicProtocolEnabled: false,
          backend: null,
          ingressDigest: 'ingress',
          frontendState: live ? 'running' : 'absent',
          frontend: live,
          deployment: live ? { versionId: 'live' } : null,
        }),
        stage: async () => ({ versionId: 'candidate' }),
        deployForOwnerEnrollment: async () => {
          live = next;
        },
      };
      const publishInitial = version => {
        next = { ...frontend.identity, version };
        const archive = zipOf({
          'index.html': version,
          _headers: 'x',
          _redirects: 'x',
          'desktop/update-identity.json': JSON.stringify(next),
        });
        const archiveSha256 = createHash('sha256').update(archive).digest('hex');
        const producer = { artifactDigest: archiveSha256, runId: 1, producerAttempt: 1, artifactId: 2 };
        return deps.ports.publishFrontend({
          admitted: { mode: 'bootstrap', target: deps.target, frontend: { archive, archiveSha256, identity: next, producer } },
          lock: { stdio: [] },
        });
      };
      fs.mkdirSync(deps.stateDirectory, { recursive: true, mode: 0o700 });
      const first = await publishInitial('0.1.2');
      const second = await publishInitial('0.1.3');
      assert.deepEqual(await publishInitial('0.1.3'), { deployed: false, releaseTag: second.releaseTag });
      assert.deepEqual(
        fs
          .readdirSync(deps.stateDirectory)
          .filter(name => name.startsWith('frontend-release-record'))
          .sort(),
        [first, second].map(result => `frontend-release-record-${result.releaseTag}.json`).sort(),
      );
    } finally {
      await deps.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('a failed final credential removal prevents a successful exit even if session close succeeds', async () => {
  const f = fixture();
  const lines = [];
  f.seams.createCredentialStore = () => ({
    directory: '/run/test',
    remove: () => {
      throw new Error('private detail');
    },
  });
  try {
    assert.equal(await run(['plan', ...flags, '--service-home', f.home], f.seams, lines), 3);
    assert.match(lines.join(''), /最終後始末: UNKNOWN/u);
    assert.doesNotMatch(lines.join(''), /private detail/u);
  } finally {
    f.cleanup();
  }
});

test('the public protocol is observed enabled only when the product Application carries exactly the contracted overrides', async () => {
  const { protocolObserved, retiredProtocolResources } = await import('./bootstrap.mjs');
  const overrides = Object.values(
    JSON.parse(fs.readFileSync(new URL('../../../deploy/cloudflare/public-protocol-paths.json', import.meta.url), 'utf8')),
  )
    .map(item => `public ${item.path}`)
    .sort();
  assert.equal(protocolObserved({ publicPathOverrides: overrides }), true);
  assert.equal(protocolObserved({ publicPathOverrides: [] }), false);
  assert.equal(protocolObserved({ publicPathOverrides: overrides.slice(1) }), false);
  assert.equal(protocolObserved({ publicPathOverrides: [...overrides, 'public /api/projects'] }), false);
  const app = 'cloudflare_zero_trust_access_application.public_protocol["mcp"]';
  const policy = 'cloudflare_zero_trust_access_policy.public_protocol[0]';
  assert.deepEqual(
    retiredProtocolResources({
      existing: { [app]: 'a', [policy]: 'p', 'cloudflare_zero_trust_access_application.product': 'x' },
    }),
    [app, policy],
  );
});

test('doctor, plan and run judge the same preconditions, including credential storage, and write one machine-readable report', async () => {
  const f = fixture();
  const lines = [];
  try {
    const seams = {
      ...f.seams,
      checkCredentialStorage: () => ({
        id: 'credential.tmpfs',
        status: 'MISSING',
        detail: 'XDG_RUNTIME_DIR 未設定',
        remedy: 'ログインし直す',
      }),
    };
    for (const command of ['doctor', 'plan', 'run']) {
      const out = [];
      const file = path.join(f.home, `diag-${command}.json`);
      const status = await run([command, ...flags, '--service-home', f.home, '--diagnostics-file', file], seams, out);
      assert.equal(status, 2, `${command}: ${out.join('')}`);
      assert.match(out.join(''), /\[MISSING\] credential\.tmpfs/u, `${command} reports the credential storage`);
      const report = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(report.format, 'codexia-bootstrap-diagnostics/v1');
      assert.equal(report.state, 'NOT_RUN');
      assert.equal(report.accepted, 'NOT_CHECKED');
      const record = report.records.find(entry => entry.id === 'environment.credential.tmpfs');
      assert.deepEqual([record.status, record.reason, record.next], ['FAILED', 'ENV_CREDENTIAL_TMPFS', 'ログインし直す']);
    }
    // a report is never written over an existing file
    const file = path.join(f.home, 'diag-plan.json');
    assert.equal(await run(['plan', ...flags, '--service-home', f.home, '--diagnostics-file', file], seams, lines), 2);
    assert.match(lines.join(''), /診断レポートを書けない/u);
  } finally {
    f.cleanup();
  }
});

test('supervisor internal signal requests graceful stop without consuming the force-stop counter', async () => {
  const f = fixture();
  const output = [];
  const original = f.seams.acquireBootstrapRelease;
  const priorRequest = process.env.CODEXIA_LEASE_REQUEST_FD;
  const priorResponse = process.env.CODEXIA_LEASE_RESPONSE_FD;
  const priorSignalListeners = process.listeners('SIGUSR2');
  process.env.CODEXIA_LEASE_REQUEST_FD = '39';
  process.env.CODEXIA_LEASE_RESPONSE_FD = '40';
  f.seams.acquireBootstrapRelease = async args => {
    const release = await original(args);
    process.emit('SIGUSR2');
    process.emit('SIGUSR2');
    return release;
  };
  try {
    const status = await main(['plan', ...flags, '--service-home', f.home], { stdout: { write: value => output.push(value) } }, f.seams);
    assert.equal(status, 130, output.join(''));
    assert.doesNotMatch(output.join(''), /再度の中断要求/u);
    assert.deepEqual(process.listeners('SIGUSR2'), priorSignalListeners, 'internal signal listener must be removed on exit');
  } finally {
    if (priorRequest === undefined) delete process.env.CODEXIA_LEASE_REQUEST_FD;
    else process.env.CODEXIA_LEASE_REQUEST_FD = priorRequest;
    if (priorResponse === undefined) delete process.env.CODEXIA_LEASE_RESPONSE_FD;
    else process.env.CODEXIA_LEASE_RESPONSE_FD = priorResponse;
    f.cleanup();
  }
});

test('Account and Zone are shown by name with the reason, and a single candidate is announced as auto-selected', async () => {
  const f = fixture();
  const lines = [];
  try {
    const deps = await buildDeps(parseCli(['plan', ...flags, '--service-home', f.home]), {
      ui: { notice: line => lines.push(line) },
      seams: f.seams,
    });
    try {
      await deps.acquireRelease();
      await deps.cloudflare.select();
      const text = lines.join('\n');
      assert.match(text, /Accountを自動選択: acct（ID a{32}）.*根拠: このログインで操作できる Account（候補は 1 件のみ）/u);
      assert.match(text, /Zoneを自動選択: example\.test.*ssh\.example\.test.*両方を含む Zone/u);
      assert.match(text, /公開先: 公開 FQDN example\.test \/ 管理用 ssh\.example\.test/u);
    } finally {
      await deps.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('the shared policy is explained and compared per candidate before selection', async () => {
  const f = fixture();
  let request;
  f.seams.createTerminalSelector = () => async req => {
    request = req;
    return req.candidates[0];
  };
  try {
    const interactiveFlags = omitOptions(flags, new Set(['--non-interactive', '--author-policy-id', '--team-name']));
    const deps = await buildDeps(parseCli(['plan', ...interactiveFlags, '--service-home', f.home]), {
      ui: { notice() {} },
      seams: f.seams,
    });
    try {
      await deps.acquireRelease();
      await deps.cloudflare.select();
      const text = request.details.join('\n');
      assert.match(text, /既存の共有 policy の内容は変更しません/u);
      assert.match(text, /管理用ホスト名（SSH）には適用しません/u);
      const detail = request.detail(request.candidates[0]).join('\n');
      assert.match(detail, /既存アプリ数: 2/u);
      assert.match(detail, /sha256\): c{12}/u);
      assert.match(request.label(request.candidates[0]), /Shared author policy \(11111111\)/u);
    } finally {
      await deps.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('Release verification and target configuration are separate steps; preflightHost, resumeCommand and summaryFacts expose only non-secret values', async () => {
  const f = fixture();
  const steps = [];
  try {
    const deps = await buildDeps(parseCli(['run', ...flags, '--service-home', f.home, '--enable-public-protocol']), {
      ui: { notice() {}, step: line => steps.push(line) },
      seams: f.seams,
    });
    try {
      assert.equal(deps.summaryFacts().origin, null);
      await deps.acquireRelease();
      assert.deepEqual(steps, [], 'verifying the Release asks for nothing and shows no target heading');
      assert.equal(deps.summaryFacts().origin, null);
      await deps.configureTarget();
      assert.match(steps[0], /公開先の設定/u);
      assert.equal(
        deps.resumeCommand({ privileged: false }),
        `sudo -u codexia -H /usr/bin/codexia-bootstrap run --repository yohn-jp/codexia --repository-id 1450072993 --owner-id 405 --release-dir /unused --service-home ${f.home} --public-origin https://example.test --management-hostname ssh.example.test --enable-public-protocol`,
      );
      assert.deepEqual(deps.summaryFacts(), {
        origin: 'https://example.test',
        managementHostname: 'ssh.example.test',
        repository: 'yohn-jp/codexia',
        releaseTag: null,
        sourceSha: 'a'.repeat(40),
      });
      assert.equal(
        deps.resumeCommand(),
        `sudo /usr/bin/codexia-bootstrap run --repository yohn-jp/codexia --repository-id 1450072993 --owner-id 405 --release-dir /unused --service-home ${f.home} --public-origin https://example.test --management-hostname ssh.example.test --enable-public-protocol`,
      );
      assert.doesNotMatch(deps.resumeCommand({ publicProtocol: false }), /--enable-public-protocol/u);
      const command = deps.resumeCommand();
      assert.doesNotMatch(command, /--approve|token|secret/u);
      const resumed = parseCli(command.split(' ').slice(2));
      assert.equal(resumed.command, 'run');
      assert.equal(resumed.values['enable-public-protocol'], true);
      assert.equal((await deps.preflightHost()).host.M, 'ready');
      assert.equal(typeof deps.progress, 'object');
    } finally {
      await deps.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('preliminary host observation skips native schema planning without weakening the next full observation', async () => {
  const f = fixture();
  const priorFingerprint = `sha256:${'d'.repeat(64)}`;
  const candidateFingerprint = `sha256:${'b'.repeat(64)}`;
  const priorImage = `ghcr.io/yohn-jp/codexia-backend@sha256:${'e'.repeat(64)}`;
  let planCount = 0;
  f.seams.localHostObserver = () => ({
    observe: async () => ({
      host: {
        format: 'codexia-lifecycle-host/v1',
        hostId: 'a'.repeat(64),
        M: 'ready',
        H: 'ready',
        observedAt: new Date().toISOString(),
        transaction: null,
        topology: {},
        database: { state: 'initialized', authState: 'ready', schemaFingerprint: priorFingerprint },
        backend: { state: 'running', writer: { image: priorImage, identity: { migrationFingerprint: priorFingerprint } } },
      },
      hostPinSha256: 'f'.repeat(64),
      authSchemaQuery: 'select 1',
    }),
  });
  f.seams.planSchema = async () => {
    planCount += 1;
    return { from: priorFingerprint, target: candidateFingerprint, steps: 1, digest: `sha256:${'c'.repeat(64)}` };
  };
  try {
    const deps = await buildDeps(parseCli(['plan', ...flags, '--service-home', f.home]), {
      ui: { notice() {}, step() {} },
      seams: f.seams,
    });
    try {
      await deps.acquireRelease();
      await deps.cloudflare.select();
      const preliminary = await deps.ports.observe({ skipSchemaPlan: true });
      assert.equal(preliminary.host.database.schemaPlan, undefined);
      assert.equal(planCount, 0, 'preliminary observation must not execute the pgschema planner');
      const reviewed = await deps.ports.observe();
      assert.equal(planCount, 1, 'full observation must invoke the native planner');
      assert.equal(reviewed.host.database.schemaPlan.steps, 1);
      assert.equal(reviewed.host.database.schemaPlan.digest, `sha256:${'c'.repeat(64)}`);
    } finally {
      await deps.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('the read-only VM preflight observation is reused once by the first world observation of the run, never by a later one', async () => {
  const f = fixture();
  let observed = 0;
  const original = f.seams.localHostObserver;
  f.seams.localHostObserver = options => {
    const inner = original(options);
    return {
      observe: async (...args) => {
        observed += 1;
        return inner.observe(...args);
      },
    };
  };
  try {
    const deps = await buildDeps(parseCli(['plan', ...flags, '--service-home', f.home]), {
      ui: { notice() {}, step() {} },
      seams: f.seams,
    });
    try {
      await deps.acquireRelease();
      await deps.cloudflare.select();
      await deps.preflightHost();
      assert.equal(observed, 1);
      await deps.ports.observe();
      assert.equal(observed, 1, 'the first world observation reuses the preflight VM observation');
      await deps.ports.observe();
      assert.equal(observed, 2, 'every later observation is fresh');
    } finally {
      await deps.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('an unexpected failure is explained in structure and saved as redacted diagnostics under the State directory; success writes none', async () => {
  const f = fixture();
  const out = [];
  try {
    const failing = {
      ...f.seams,
      acquireBootstrapRelease: async () => {
        throw Object.assign(new Error('署名検証に失敗'), { code: 'RELEASE_REJECTED', next: 'Release を確認' });
      },
    };
    // an error that escapes the session (here: option validation in buildDeps) reaches the entry's own structured report
    const status = await run(['plan', ...flags.map(flag => (flag === '1450072993' ? 'x' : flag)), '--service-home', f.home], failing, out);
    assert.equal(status, 1);
    const text = out.join('');
    assert.match(text, /失敗: --repository-id が不正/u);
    assert.match(text, /次の操作:/u);
    assert.match(text, /診断を保存しました（秘密を含みません）/u);
    const directory = path.join(f.home, '.local/state/codexia-deploy/diagnostics');
    const [name] = fs.readdirSync(directory);
    assert.match(name, /^bootstrap-\d{8}T\d{6}Z-\d+\.json$/u);
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(directory, name)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')).records.at(-1).id, 'bootstrap.failure');
    const ok = await run(['doctor', ...flags.slice(0, 0), '--service-home', path.join(f.home, 'other')], f.seams, []);
    assert.equal(ok, 0);
    assert.equal(fs.existsSync(path.join(f.home, 'other')), false);
  } finally {
    f.cleanup();
  }
});

test('--help works without a command and the usage names every option; a missing input without a terminal names its flag; resume keeps the State placement', async () => {
  assert.equal(parseCli(['--help']).values.help, true);
  const lines = [];
  assert.equal(await run(['--help'], {}, lines), 0);
  for (const option of ['--account-id', '--zone-id', '--allow-update', '--window-minutes', '--service-home', '--state-dir', '--socket-dir'])
    assert.ok(lines.join('').includes(option), option);
  const f = fixture();
  const out = [];
  try {
    const noInput = flags.filter(
      (flag, index) =>
        !['--public-origin', '--management-hostname'].includes(flag) &&
        !['--public-origin', '--management-hostname'].includes(flags[index - 1]),
    );
    assert.equal(await run(['run', ...noInput, '--service-home', f.home], f.seams, out), 2);
    assert.match(out.join(''), /--public-origin を指定するか対話端末で再実行/u);
    const deps = await buildDeps(
      parseCli(['plan', ...flags, '--service-home', f.home, '--state-dir', path.join(f.home, '.local/state/codexia-deploy')]),
      { ui: { notice() {} }, seams: f.seams },
    );
    try {
      assert.match(deps.resumeCommand(), /--service-home \S+ --state-dir \S+/u);
    } finally {
      await deps.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('doctor, plan and run exit 3 for unobserved checks, 2 when anything is missing, and the report states it', async () => {
  const f = fixture();
  try {
    const checks = statuses => async () => statuses.map((status, index) => ({ id: `c${index}`, status, detail: status, remedy: 'fix' }));
    for (const [statuses, exit, state] of [
      [['OK', 'UNKNOWN'], 3, 'UNKNOWN'],
      [['UNKNOWN', 'MISSING'], 2, 'NOT_RUN'],
      [['OK', 'PENDING'], null, null],
    ]) {
      for (const command of ['doctor-standalone', 'doctor', 'plan', 'run']) {
        if (exit === null) continue;
        const standalone = command === 'doctor-standalone';
        const out = [];
        const file = path.join(f.home, `d-${statuses.join('')}-${command}.json`);
        const argv = [standalone ? 'doctor' : command, ...(standalone ? [] : flags), '--service-home', f.home, '--diagnostics-file', file];
        const status = await run(argv, { ...f.seams, checkEnvironment: checks(statuses) }, out);
        assert.equal(status, exit, `${command} ${statuses}: ${out.join('')}`);
        const report = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.deepEqual([report.exit, report.state], [exit, state], command);
      }
    }
    // nothing is missing or unobserved: the first run proceeds (no precondition stop)
    assert.equal(await run(['doctor', '--service-home', f.home], { ...f.seams, checkEnvironment: checks(['OK', 'PENDING']) }, []), 0);
  } finally {
    f.cleanup();
  }
});

test('a deployment accepts only the canonical State and socket locations; other values are refused with the way out, doctor may inspect them', async () => {
  const f = fixture();
  try {
    for (const [flag, value] of [
      ['--state-dir', path.join(f.home, 'elsewhere')],
      ['--socket-dir', path.join(f.home, 'sock')],
    ]) {
      for (const command of ['plan', 'run']) {
        const out = [];
        assert.equal(await run([command, ...flags, '--service-home', f.home, flag, value], f.seams, out), 2, `${command} ${flag}`);
        assert.match(out.join(''), new RegExp(`--${flag.slice(2)} .* は配備（plan/run）では使えない`, 'u'));
        assert.match(out.join(''), /を外して再実行（例: codexia-bootstrap/u);
      }
    }
    const canonical = path.join(f.home, '.local/state/codexia-deploy');
    assert.equal(
      await run(['plan', ...flags, '--service-home', f.home, '--state-dir', canonical], f.seams, []),
      0,
      'the canonical path is accepted',
    );
    assert.equal(
      await run(['doctor', ...flags, '--service-home', f.home, '--state-dir', path.join(f.home, 'elsewhere')], f.seams, []),
      0,
      'doctor only inspects',
    );
  } finally {
    f.cleanup();
  }
});

test('without a terminal the prompt itself reports NEEDS_TERMINAL as the missing input with its flag', async () => {
  const f = fixture();
  try {
    const interactive = omitOptions(
      flags,
      new Set(['--non-interactive', '--author-policy-id', '--team-name', '--public-origin', '--management-hostname']),
    );
    const deps = await buildDeps(parseCli(['plan', ...interactive, '--service-home', f.home]), {
      ui: { notice() {} },
      stdin: { isTTY: false },
      stdout: { isTTY: false, write() {} },
      seams: f.seams,
    });
    try {
      await deps.acquireRelease();
      await assert.rejects(
        deps.configureTarget(),
        error => error.code === 'INPUT_REQUIRED' && /--public-origin を指定するか対話端末で再実行/u.test(error.next),
      );
    } finally {
      await deps.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('a stop request during the final cleanup is part of the result: exit, notice and diagnostics; an unconfirmed cleanup keeps exit 3', async () => {
  for (const [removeFails, expected] of [
    [false, 130],
    [true, 3],
  ]) {
    const f = fixture();
    const out = [];
    const file = path.join(f.home, `cleanup-${expected}.json`);
    try {
      const seams = {
        ...f.seams,
        createCredentialStore: options => {
          const store = f.seams.createCredentialStore(options);
          return {
            ...store,
            remove: () => {
              process.emit('SIGTERM');
              if (removeFails) throw new Error('remove failed');
              return store.remove?.();
            },
          };
        },
      };
      assert.equal(await run(['plan', ...flags, '--service-home', f.home, '--diagnostics-file', file], seams, out), expected, out.join(''));
      assert.match(out.join(''), /後始末中に中断要求を受けた/u);
      const report = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(report.exit, expected);
      assert.equal(report.records.find(entry => entry.id === 'cleanup.interrupted').reason, 'CLEANUP_INTERRUPTED');
    } finally {
      f.cleanup();
    }
  }
});

for (const [code, message] of [['RELEASE_SIGNATURE_INVALID', '署名検証結果が一意ではない']]) {
  test(`${code} stops before Cloudflare and directs the operator to installation`, async () => {
    const f = fixture();
    const out = [];
    try {
      const file = path.join(f.home, 'release-error.json');
      const seams = {
        ...f.seams,
        acquireBootstrapRelease: async () => {
          throw Object.assign(new Error(message), { code });
        },
        createCloudflareSession: () => assert.fail('Cloudflare must not start'),
      };
      assert.equal(await run(['run', ...flags, '--service-home', f.home, '--diagnostics-file', file], seams, out), 1);
      const record = JSON.parse(fs.readFileSync(file, 'utf8')).records.find(entry => entry.reason === code);
      assert.match(record.next, /導入手順/u);
      assert.match(out.join(''), new RegExp(code, 'u'));
      assert.ok(out.join('').includes(`次の操作: ${record.next}`));
      assert.doesNotMatch(out.join(''), /codexia-bootstrap run/u);
    } finally {
      f.cleanup();
    }
  });
}

test('enable-backup runs the base stage from the verified deployment set with only the backup runtime approval', async () => {
  const f = fixture();
  const lines = [];
  try {
    const state = path.join(f.home, '.local/state/codexia-deploy');
    const config = path.join(f.home, '.config/codexia-backup');
    fs.mkdirSync(state, { recursive: true });
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(state, 'deployed-release.json'), '{}');
    fs.writeFileSync(path.join(config, 'age-recipient.txt'), 'age1example\n');
    fs.writeFileSync(path.join(config, 'policy.json'), '{}');
    const inventories = [];
    let expected;
    const seams = {
      ...f.seams,
      createTerminalApprover: () => async () => true,
      localInventory: options => {
        inventories.push({ stage: options.stage, approvals: options.approvals, repository: options.target.repository });
        expected = options.variables;
        throw new Error('stop before spawning Ansible');
      },
    };
    const source = flags.slice(flags.indexOf('--repository'), flags.indexOf('--repository') + 2);
    const release = flags.slice(flags.indexOf('--release-dir'), flags.indexOf('--release-dir') + 2);
    await run(['enable-backup', ...source, ...release, '--service-home', f.home], seams, lines);
    assert.deepEqual(inventories, [
      {
        stage: 'base',
        approvals: { codexia_backup_runtime_approved: true, codexia_database_initialization_approved: false },
        repository: source[1],
      },
    ]);
    assert.equal(expected.codexia_backup_expected_age_recipient, 'age1example');
    assert.match(expected.codexia_backup_expected_policy_sha256, /^[a-f0-9]{64}$/u);
  } finally {
    f.cleanup();
  }
});

test('the probe token version and previous-secret expiry come from the State resource, and an approved rotation reissues the token', async () => {
  const f = fixture();
  const address = 'cloudflare_zero_trust_access_service_token.purpose["probe"]';
  const credentials = path.join(f.home, '.config/codexia-opentofu');
  fs.mkdirSync(credentials, { recursive: true, mode: 0o700 });
  for (const name of ['state.pgpass', 'state.passphrase']) fs.writeFileSync(path.join(credentials, name), 'x\n', { mode: 0o600 });
  const stateFile = path.join(f.home, 'fake-state.json');
  const tofuBinary = path.join(f.home, 'tofu');
  fs.writeFileSync(
    tofuBinary,
    `#!${process.execPath}\nif (process.argv[2] === 'state') process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(stateFile)}, 'utf8'));\n`,
    { mode: 0o700 },
  );
  const deps = await buildDeps(parseCli(['plan', ...flags, '--service-home', f.home]), { ui: { notice() {} }, seams: f.seams });
  try {
    await deps.acquireRelease();
    await deps.cloudflare.select();
    const config = {
      serviceHome: f.home,
      socketDirectory: '/run/pg',
      cliConfigFile: tofuBinary,
      tofuBinary,
      workingDirectory: f.home,
      token: 't'.repeat(40),
    };
    const earlier = '2020-01-01T00:00:00Z';
    const reconcile = async (attributes, rotate, rebuild = true) => {
      const resource = { mode: 'managed', type: 'cloudflare_zero_trust_access_service_token', name: 'purpose' };
      fs.writeFileSync(stateFile, JSON.stringify({ resources: [{ ...resource, instances: [{ index_key: 'probe', attributes }] }] }));
      const replace = await withHostLock(path.join(f.home, 'lock'), lock =>
        deps.infrastructure.reconcileProbeRotation({ lock, config, observation: { existing: { [address]: 'token' } }, rotate, rebuild }),
      );
      const { service_token_secret_versions: versions, service_token_previous_secret_expires_at: previousExpiresAt } =
        deps.infrastructure.variables;
      return { replace, version: versions && JSON.parse(versions).probe, previousExpiresAt };
    };
    const rotated = { client_secret: 's', client_secret_version: 3, previous_client_secret_expires_at: earlier };
    assert.deepEqual(await reconcile(rotated, []), { replace: [], version: 3, previousExpiresAt: earlier });
    await assert.rejects(reconcile({ client_secret: 's', client_secret_version: 3 }, []), { code: 'PROBE_ROTATION_UNKNOWN' });
    // A token that keeps its secret is never destroyed, and only a rebuild reissues one without it.
    await assert.rejects(reconcile({ client_secret: 's', client_secret_version: 3 }, [address]), { code: 'PROBE_ROTATION_UNKNOWN' });
    await assert.rejects(reconcile({ client_secret_version: null }, [address], false), { code: 'PROBE_REPAIR_REQUIRED' });
    // No version is sent for the reissued token: the import records none, and any number Bootstrap chose would be invented.
    const reissued = { replace: [address], version: undefined, previousExpiresAt: undefined };
    assert.deepEqual(await reconcile({ client_secret_version: null }, [address]), reissued);
    assert.deepEqual(await reconcile({ client_secret_version: 3, previous_client_secret_expires_at: earlier }, [address]), reissued);
  } finally {
    await deps.dispose();
    f.cleanup();
  }
});

function certifiedPreparation(i, version) {
  const context = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
  const repo = { full_name: context.repository, id: context.repositoryId, owner: { id: context.ownerId } };
  const sha = i.repeat(40);
  return buildPushDeploymentCertificate({
    context,
    verifiedMainSha: sha,
    verifiedMainTree: 'c'.repeat(40),
    verifyRun: {
      path: '.github/workflows/verify.yml',
      event: 'push',
      head_branch: 'main',
      status: 'completed',
      conclusion: 'success',
      repository: repo,
      head_repository: repo,
      head_sha: sha,
      id: 10,
      run_attempt: 1,
    },
    producerReceipt: {
      ...context,
      format: 'codexia-backend-build/v1',
      event: 'workflow_run',
      sourceSha: sha,
      version,
      workflowRunId: 11,
      workflowRunNumber: 12,
      sourceTree: 'c'.repeat(40),
      artifacts: { full: { id: 13, digest: `sha256:${h('d')}`, producerAttempt: 1, archiveSha256: h('e') } },
    },
    profile: 'full',
    image: `ghcr.io/yohn-jp/codexia-backend@sha256:${h(i)}`,
    identity: {
      format: 'codexia-backend-identity/v1',
      sourceSha: sha,
      version,
      profile: 'full',
      platform: 'linux/amd64',
      migrationFingerprint: `sha256:${h('b')}`,
      persistenceFormat: 1,
      apiEpoch: 1,
    },
  });
}

test('a certified same-schema preparation requires exact grant and Owner preservation evidence', async () => {
  const { preparedCandidateBinding } = await import('./bootstrap.mjs');
  const context = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
  const prior = certifiedPreparation('a', '0.1.1');
  const candidate = certifiedPreparation('f', '0.1.2');
  const database = {
    state: 'initialized',
    authState: 'pending',
    authSchemaSha256: /const EXPECTED_SETUP_AUTH_SCHEMA = ['"](sha256:[a-f0-9]{64})/u.exec(
      fs.readFileSync(new URL('../../../packages/api/src/auth-schema.ts', import.meta.url), 'utf8'),
    )[1],
    schemaFingerprint: prior.identity.migrationFingerprint,
    setupImage: prior.image,
    clusterId: '123',
    databaseOid: '456',
    authoringEmpty: true,
    ownerSetupCheckpoint: { setupMarkerPresent: true, grantBindingSha256: null },
  };
  const host = {
    M: 'ready',
    H: 'ready',
    hostId: h('a'),
    backend: { state: 'absent' },
    transaction: null,
    database,
    topology: {
      systemUnits: { gateState: 'closed' },
      secretHashes: { 'codexia-auth-secret': h('a') },
      preparedSecrets: { base: true, auth: true },
    },
  };
  const result = preparedCandidateBinding({ host, target: context, prior, candidate });
  assert.equal(result.priorImage, prior.image);
  assert.equal(result.image, candidate.image);
  assert.equal(result.evidence.database, '123:456');
  assert.equal(result.evidence.checkpoint, 'pending');
  const { authResumeCheckpoint } = await import('../preflight/observe.mjs');
  for (const emptyAuthSchema of [false, true]) {
    const restored = {
      ...database,
      authState: 'absent',
      ownerSetupCheckpoint: undefined,
      setupImage: undefined,
      emptyAuthSchema: emptyAuthSchema || undefined,
      bootstrapIntent: { image: prior.image, clusterId: '123', databaseOid: '456' },
    };
    const binding = preparedCandidateBinding({ host: { ...host, database: restored }, target: context, prior, candidate });
    assert.equal(binding.evidence.checkpoint, emptyAuthSchema ? 'empty-auth-schema' : 'auth-absent');
    const rebound = { ...restored, bootstrapIntent: { ...restored.bootstrapIntent, image: candidate.image } };
    assert.ok(authResumeCheckpoint(rebound, candidate.image, candidate.identity.migrationFingerprint));
  }
  assert.equal(
    preparedCandidateBinding({
      host: { ...host, database: { ...database, setupImage: candidate.image } },
      target: context,
      prior,
      candidate,
    }),
    null,
  );
  for (const changed of [
    { ...host, backend: { state: 'setup' } },
    { ...host, topology: { systemUnits: { gateState: 'open' } } },
    { ...host, M: 'unknown' },
    { ...host, H: 'drift', topology: { ...host.topology, hostReadyExceptConnector: true } },
    { ...host, topology: { systemUnits: { gateState: 'closed' } } },
    { ...host, database: { ...database, authSchemaSha256: `sha256:${h('f')}` } },
    { ...host, database: { ...database, ownerBindingSha256: `sha256:${h('f')}` } },
    { ...host, database: { ...database, authoringEmpty: false } },
    { ...host, database: { ...database, ownerSetupCheckpoint: { setupMarkerPresent: true, grantBindingSha256: h('e') } } },
    { ...host, database: { ...database, authState: 'ready' } },
    { ...host, database: { ...database, schemaFingerprint: `sha256:${h('c')}` } },
  ])
    assert.throws(() => preparedCandidateBinding({ host: changed, target: context, prior, candidate }));
  for (const authState of ['pending', 'unprepared', 'ready']) {
    const registered = {
      ...database,
      authState,
      ownerSetupCheckpoint: { setupMarkerPresent: true, grantBindingSha256: h('e') },
      preparedOwnerSha256: h('2'),
      ownerBindingSha256: authState === 'pending' ? null : `sha256:${h('d')}`,
      settingsSha256: authState === 'ready' ? h('3') : undefined,
    };
    assert.ok(preparedCandidateBinding({ host: { ...host, database: registered }, target: context, prior, candidate }));
    for (const changed of [
      { ...registered, preparedOwnerSha256: null },
      { ...registered, authoringEmpty: null },
      { ...registered, ownerSetupCheckpoint: { ...registered.ownerSetupCheckpoint, setupMarkerPresent: false } },
    ])
      assert.throws(() => preparedCandidateBinding({ host: { ...host, database: changed }, target: context, prior, candidate }));
  }
  assert.throws(
    () =>
      preparedCandidateBinding({
        host: { ...host, database: { ...database, authState: 'recovery', ownerGrant: 'expired' } },
        target: context,
        prior,
        candidate,
      }),
    /期限が切れています/u,
  );
  assert.throws(() => preparedCandidateBinding({ host, target: context, prior: null, candidate }));
  const f = fixture();
  const acquire = f.seams.acquireBootstrapRelease;
  f.seams.acquireBootstrapRelease = async input => {
    const release = await acquire(input);
    return { ...release, admission: { ...release.admission, certificate: input.source.directory === '/prior' ? prior : candidate } };
  };
  const observe = f.seams.localHostObserver;
  f.seams.localHostObserver = (...args) => ({
    observe: async options => ({ ...(await observe(...args).observe(options)), host }),
  });
  const lines = [];
  try {
    assert.equal(await run(['plan', ...flags, '--prior-release-dir', '/prior', '--service-home', f.home], f.seams, lines), 2);
    assert.match(lines.join(''), /prepared-candidate@[a-f0-9]{64}/u);
    assert.match(lines.join(''), /準備済みDB/u);

    // A genuine adoption interruption still permits the separately approved candidate change.
    // After the image record is corrected, the same adoption receipt resumes without a new import.
    let observedHost = {
      ...host,
      H: 'absent',
      database: { state: 'absent', authState: 'absent' },
      topology: { storagePresent: false },
    };
    f.seams.localHostObserver = (...args) => ({
      observe: async options => ({ ...(await observe(...args).observe(options)), host: observedHost }),
    });
    f.seams.createCloudflareObserver = () => ({
      observe: async target => ({
        target,
        existing: { 'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tunnel' },
        absent: [],
      }),
      assertTunnelConnectors: async () => {},
    });
    const deps = await buildDeps(parseCli(['run', ...flags, '--prior-release-dir', '/prior', '--service-home', f.home]), {
      ui: { notice() {} },
      seams: f.seams,
    });
    await deps.acquireRelease();
    await deps.cloudflare.select();
    const { adoption } = await deps.observeWorld({ inspectAdoption: true });
    assert.ok(adoption);
    const receipt = path.join(deps.stateDirectory, 'state-adoption-preparing.json');
    fs.mkdirSync(deps.stateDirectory, { recursive: true, mode: 0o700 });
    const recorded = JSON.stringify(adoption);
    fs.writeFileSync(receipt, recorded, { mode: 0o600 });
    observedHost = host;
    assert.deepEqual((await deps.observeWorld({ inspectAdoption: true })).preparedCandidate, result);
    observedHost = { ...host, database: { ...database, setupImage: candidate.image } };
    assert.deepEqual((await deps.observeWorld({ inspectAdoption: true })).adoption, adoption);
    assert.equal(fs.readFileSync(receipt, 'utf8'), recorded);
  } finally {
    f.cleanup();
  }
});

test('a retained snapshot interrupts read-only planning before the first product observation, without a push or cleanup', async () => {
  const f = fixture();
  try {
    const directory = path.join(f.home, '.local/state/codexia-deploy/opentofu');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const retained = path.join(directory, 'errored.tfstate');
    fs.writeFileSync(retained, 'encrypted-fixture', { mode: 0o600 });
    const lines = [];
    assert.equal(await run(['plan', ...flags, '--service-home', f.home], f.seams, lines), 2, lines.join(''));
    assert.match(lines.join(''), /STATE_RETAINED/u);
    assert.equal(fs.readFileSync(retained, 'utf8'), 'encrypted-fixture');
    assert.ok(!f.calls.some(([name]) => name === 'toolchain'));
    const recoveryArgs = ['run', ...omitOptions(flags, new Set(['--non-interactive'])), '--service-home', f.home, '--recover-restored'];
    const recoveryLines = [];
    assert.equal(await run(recoveryArgs, f.seams, recoveryLines), 2, recoveryLines.join(''));
    assert.match(recoveryLines.join(''), /RECOVERY_STATE_RETAINED/u);
    const recovery = await buildDeps(parseCli(recoveryArgs), { ui: { notice() {} }, seams: f.seams });
    try {
      await recovery.acquireRelease();
      await recovery.cloudflare.select();
      await assert.rejects(recovery.recoverRetainedState({ command: 'run', target: {} }), { code: 'RECOVERY_STATE_RETAINED' });
      assert.doesNotMatch(recovery.resumeCommand({ stateRecovery: true }), /--recover-restored/u);
      assert.equal(fs.readFileSync(retained, 'utf8'), 'encrypted-fixture');
      assert.ok(!f.calls.some(([name]) => name === 'toolchain'));
      fs.rmSync(retained);
      assert.equal(await recovery.recoverRetainedState({ command: 'run', target: {} }), false);
    } finally {
      await recovery.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('explicit prior setup completion selects the independently acquired old full set, never a package fallback', async () => {
  const f = fixture();
  const acquire = f.seams.acquireBootstrapRelease;
  const current = await acquire();
  const prior = structuredClone({ summary: current.summary, admission: { certificate: current.admission.certificate } });
  prior.admission.certificate.image = `ghcr.io/yohn-jp/codexia-backend@sha256:${'1'.repeat(64)}`;
  prior.admission.certificate.identity.version = '0.1.1';
  prior.admission.certificate.identity.sourceSha = 'b'.repeat(40);
  prior.summary.sourceSha = 'b'.repeat(40);
  prior.admission.frontend = { ...current.admission.frontend, identity: { ...current.admission.frontend.identity, version: '0.1.1' } };
  prior.cleanup = async () => {};
  let previousHost = null;
  let existingTunnel = false;
  let existingWorker = false;
  const hostObserver = f.seams.localHostObserver;
  f.seams.localHostObserver = (...args) => ({
    observe: async options => {
      const read = await hostObserver(...args).observe(options);
      return previousHost ? { ...read, host: previousHost } : read;
    },
  });
  const cloudObserver = f.seams.createCloudflareObserver;
  f.seams.createCloudflareObserver = options => {
    const read = cloudObserver(options);
    return {
      ...read,
      observe: async target =>
        existingTunnel || existingWorker
          ? {
              target,
              existing: {
                [existingTunnel ? 'cloudflare_zero_trust_tunnel_cloudflared.codexia' : 'cloudflare_worker.frontend']: 'existing',
              },
              absent: [],
              workerNeverDeployed: false,
            }
          : { ...(await read.observe(target)), workerNeverDeployed: true },
    };
  };
  const selected = [];
  f.seams.acquireBootstrapRelease = async ({ source }) => {
    selected.push(source.directory);
    return source.directory === '/old' ? prior : current;
  };
  try {
    assert.throws(() => parseCli(['run', ...flags, '--complete-prior-setup']), /prior-release/u);
    assert.throws(
      () => parseCli(['run', ...flags, '--prior-release-dir', '/old', '--complete-prior-setup', '--enable-public-protocol']),
      /同時/u,
    );
    const probeAddress = 'cloudflare_zero_trust_access_service_token.purpose["probe"]';
    assert.throws(
      () => parseCli(['run', ...flags, '--prior-release-dir', '/old', '--complete-prior-setup', '--allow-rotate', probeAddress]),
      /同時/u,
    );
    assert.throws(
      () => parseCli(['run', ...flags, '--prior-release-dir', '/old', '--complete-prior-setup', '--intermediate-release-dir', '/middle']),
      /同時/u,
    );
    const args = ['run', ...flags, '--service-home', f.home, '--prior-release-dir', '/old'];
    const normal = await buildDeps(parseCli(args), { ui: { notice() {} }, seams: f.seams });
    try {
      assert.equal(await normal.acquireRelease(), current);
    } finally {
      await normal.dispose();
    }
    const observe = f.seams.localHostObserver;
    f.seams.localHostObserver = () => ({
      observe: async () => ({
        host: {
          backend: { state: 'setup' },
          database: {
            setupImage: prior.admission.certificate.image,
            clusterId: '123',
            databaseOid: '456',
            bootstrapIntent: { image: prior.admission.certificate.image, clusterId: '123', databaseOid: '456' },
          },
        },
      }),
    });
    const wrong = await buildDeps(parseCli(args), { ui: { notice() {} }, seams: f.seams });
    try {
      await wrong.acquireRelease();
      await assert.rejects(
        wrong.preflightHost(),
        error => error.code === 'PRIOR_SETUP_REQUIRED' && error.next.includes('--complete-prior-setup'),
      );
    } finally {
      await wrong.dispose();
    }
    const repair = await buildDeps(parseCli([...args, '--allow-rotate', probeAddress]), { ui: { notice() {} }, seams: f.seams });
    try {
      await repair.acquireRelease();
      assert.equal((await repair.preflightHost()).host.backend.state, 'setup');
    } finally {
      await repair.dispose();
      f.seams.localHostObserver = observe;
    }
    const finish = await buildDeps(parseCli([...args, '--complete-prior-setup']), { ui: { notice() {} }, seams: f.seams });
    try {
      assert.equal(await finish.acquireRelease(), prior);
      assert.deepEqual(selected, ['/unused', '/old', '/unused', '/old', '/unused', '/old', '/unused', '/old']);
      assert.match(finish.resumeCommand(), /--complete-prior-setup/u);
      assert.doesNotMatch(finish.resumeCommand({ probeRepair: true }), /--complete-prior-setup/u);
      assert.match(finish.resumeCommand({ probeRepair: true }), /--allow-rotate/u);
      assert.match(finish.resumeCommand({ probeRepair: true }), /--prior-release-dir \/old/u);
      await assert.rejects(finish.preflightHost(), { code: 'PRIOR_SETUP_UNVERIFIED' });
      const image = prior.admission.certificate.image;
      previousHost = {
        M: 'ready',
        H: 'partial',
        hostId: 'a'.repeat(64),
        transaction: null,
        backend: { state: 'absent' },
        topology: { systemUnits: { gateState: 'closed' } },
        database: {
          state: 'pristine',
          authState: 'absent',
          clusterId: '123',
          databaseOid: '456',
          bootstrapIntent: { image, clusterId: '123', databaseOid: '456' },
        },
      };
      await finish.preflightHost();
      await finish.configureTarget();
      await finish.cloudflare.select();
      const clean = await finish.observeWorld({ inspectAdoption: true });
      assert.equal(clean.edge.frontendState, 'absent');
      assert.equal(clean.host.database.bootstrapIntent.image, image);
      existingWorker = true;
      await assert.rejects(finish.observeWorld({ inspectAdoption: true }), { code: 'PRIOR_SETUP_STATE' });
      existingWorker = false;
      existingTunnel = true;
      await assert.rejects(finish.observeWorld({ inspectAdoption: true }), { code: 'PRIOR_SETUP_STATE' });
      previousHost.H = 'ready';
      previousHost.backend = { state: 'setup', containerSha256: 'a'.repeat(64) };
      previousHost.topology.systemUnits.gateState = 'open';
      previousHost.database = {
        ...previousHost.database,
        state: 'initialized',
        setupImage: image,
        authState: 'recovery',
        ownerGrant: 'expired',
        schemaFingerprint: prior.admission.certificate.identity.migrationFingerprint,
        authSchemaSha256: finish.authSchemas[0],
        ownerSetupCheckpoint: { setupMarkerPresent: true, grantBindingSha256: 'b'.repeat(64) },
      };
      await assert.rejects(
        finish.observeWorld({ inspectAdoption: true }),
        error => error.code === 'OWNER_GRANT_EXPIRED' && error.next.includes('--replace-explicitly-approved'),
      );
      assert.ok(!f.calls.some(([name]) => name === 'toolchain'));
    } finally {
      await finish.dispose();
    }
  } finally {
    f.cleanup();
  }
});

test('older setup accepts only its exact observed installation and never reconstructs grant or owner', () => {
  const image = `ghcr.io/yohn-jp/codexia-backend@sha256:${'1'.repeat(64)}`;
  const hash = 'a'.repeat(64);
  const schema = `sha256:${hash}`;
  const cert = { image, identity: { migrationFingerprint: schema } };
  const base = {
    hostPinSha256: hash,
    host: {
      M: 'ready',
      H: 'ready',
      hostId: hash,
      transaction: null,
      database: {
        state: 'initialized',
        clusterId: '123',
        databaseOid: '456',
        setupImage: image,
        schemaFingerprint: schema,
        authSchemaSha256: schema,
        bootstrapIntent: { image, clusterId: '123', databaseOid: '456' },
        authState: 'pending',
        ownerSetupCheckpoint: { setupMarkerPresent: true, grantBindingSha256: hash },
      },
      backend: { state: 'setup', containerSha256: hash },
      topology: { systemUnits: { gateState: 'open' } },
    },
  };
  assert.doesNotThrow(() => assertPriorSetupHost(base, cert, [schema]));
  for (const mutate of [
    o => {
      o.host.M = 'unknown';
    },
    o => {
      o.host.database.setupImage = 'foreign';
    },
    o => {
      o.host.database.bootstrapIntent.databaseOid = '789';
    },
    o => {
      o.host.database.authSchemaSha256 = 'foreign';
    },
    o => {
      o.host.database.ownerSetupCheckpoint.grantBindingSha256 = null;
    },
    o => {
      o.host.database.ownerBindingSha256 = schema;
    },
    o => {
      o.host.transaction = {};
    },
    o => {
      o.host.backend = { state: 'running' };
    },
    o => {
      o.host.backend = { state: 'absent' };
    },
    o => {
      o.host.backend = { state: 'setup' };
    },
  ]) {
    const value = structuredClone(base);
    mutate(value);
    assert.throws(() => assertPriorSetupHost(value, cert, [schema]), { code: 'PRIOR_SETUP_UNVERIFIED' });
  }
  for (const state of ['pristine', 'unconverged', 'initialized']) {
    const unregistered = structuredClone(base);
    unregistered.host.H = 'partial';
    unregistered.host.backend = { state: 'absent' };
    unregistered.host.topology.systemUnits.gateState = 'closed';
    unregistered.host.database = {
      state,
      authState: 'absent',
      clusterId: '123',
      databaseOid: '456',
      bootstrapIntent: { image, clusterId: '123', databaseOid: '456' },
      ...(state === 'initialized' ? { schemaFingerprint: schema } : {}),
    };
    assert.equal(assertPriorSetupHost(unregistered, cert, [schema]), true);
    const changed = structuredClone(unregistered);
    changed.host.database.bootstrapIntent.image = 'foreign';
    assert.throws(() => assertPriorSetupHost(changed, cert, [schema]), { code: 'PRIOR_SETUP_UNVERIFIED' });
    changed.host.database.bootstrapIntent.image = image;
    changed.host.topology.systemUnits.gateState = 'open';
    assert.throws(() => assertPriorSetupHost(changed, cert, [schema]), { code: 'PRIOR_SETUP_UNVERIFIED' });
  }
  const noGrant = structuredClone(base);
  noGrant.host.backend = { state: 'absent' };
  noGrant.host.topology.systemUnits.gateState = 'closed';
  noGrant.host.database.ownerSetupCheckpoint.grantBindingSha256 = null;
  noGrant.host.database.authoringEmpty = true;
  assert.equal(assertPriorSetupHost(noGrant, cert, [schema]), true);
  noGrant.host.database.authoringEmpty = false;
  assert.throws(() => assertPriorSetupHost(noGrant, cert, [schema]), { code: 'PRIOR_SETUP_UNVERIFIED' });
  const stopped = structuredClone(base);
  stopped.host.backend = { state: 'setup', unitSha256: hash };
  stopped.host.topology.systemUnits.gateState = 'closed';
  assert.doesNotThrow(() => assertPriorSetupHost(stopped, cert, [schema]));
  stopped.host.database.authState = 'unprepared';
  assert.throws(() => assertPriorSetupHost(stopped, cert, [schema]), { code: 'PRIOR_SETUP_UNVERIFIED' });
  stopped.host.database.ownerBindingSha256 = schema;
  assert.doesNotThrow(() => assertPriorSetupHost(stopped, cert, [schema]));
  stopped.host.database.authState = 'ready';
  stopped.host.backend = { state: 'absent' };
  assert.throws(() => assertPriorSetupHost(stopped, cert, [schema]), { code: 'PRIOR_SETUP_UNVERIFIED' });
  stopped.host.database.settingsSha256 = hash;
  assert.doesNotThrow(() => assertPriorSetupHost(stopped, cert, [schema]));
});

test('R3 is an explicit interactive recovery-only entry, not a combination of other mutation flags', () => {
  for (const command of ['plan', 'run']) assert.equal(parseCli([command, '--recover-restored']).values['recover-restored'], true);
  for (const flags of [
    ['doctor'],
    ['enable-backup'],
    ['run', '--non-interactive'],
    ['run', '--auto-approve'],
    ['run', '--approve', 'r3@digest'],
    ['run', '--enable-public-protocol'],
    ['run', '--complete-prior-setup', '--prior-release-dir', '/tmp/prior'],
    ['run', '--intermediate-release-dir', '/tmp/prior'],
    ['run', '--allow-rotate', 'cloudflare_zero_trust_access_service_token.purpose["probe"]'],
    ['run', '--allow-update', 'example'],
    ['run', '--allow-delete', 'example'],
    ['run', '--oidc-allowed-origins', ''],
  ])
    assert.throws(() => parseCli([...flags, '--recover-restored']), /R3 --recover-restored/u);
});

test('the R3 option reaches both host observations and the resume command without enabling adoption', async () => {
  const f = fixture();
  const observations = [];
  const original = f.seams.localHostObserver;
  f.seams.localHostObserver = options => {
    observations.push(options.recovery);
    return original(options);
  };
  try {
    const interactiveFlags = flags.filter(flag => flag !== '--non-interactive');
    const deps = await buildDeps(parseCli(['plan', ...interactiveFlags, '--service-home', f.home, '--recover-restored']), {
      ui: { notice() {}, step() {} },
      seams: f.seams,
    });
    try {
      await deps.acquireRelease();
      await deps.cloudflare.select();
      await deps.preflightHost();
      await deps.ports.observe();
      await deps.ports.observe();
      assert.deepEqual(observations, [true, true]);
      assert.equal(deps.recoverRestored, true);
      assert.match(deps.resumeCommand({ privileged: false }), / --recover-restored$/u);
    } finally {
      await deps.dispose();
    }
  } finally {
    f.cleanup();
  }
});
