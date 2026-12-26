import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readArtifactFiles } from '../../ci/evidence/artifact-zip.mjs';
import { hostLockFree } from '../engine/lock.mjs';
import { StateUnknown } from '../engine/phases.mjs';
import { readSensitiveOutputs } from '../engine/tofu.mjs';
import { approvalDigest, createGrantApprover } from './approvals.mjs';
import { assertPriorSetupHost, preparedCandidateBinding, rebindPreparation, resolvePreparedCandidate } from './bootstrap.mjs';
import { createCloudflareObserver, loadContract, plannedImports } from './cloudflare-observer.mjs';
import { createDiagnostics } from './diagnostics.mjs';
import { h, outputsOf, r4Infrastructure, scenario } from './integration.fixture.mjs';
import { EXIT, migratePublicProtocol, NeedsAction, runLocalBootstrap } from './session.mjs';

const approvePlan = (_s, sink) => async request => {
  sink.push(request);
  return true;
};

test('R8 updates only the independently changed certified components and converges on their actual identities', async () => {
  for (const [backend, frontend] of [
    [true, true],
    [false, true],
    [true, false],
  ]) {
    const s = scenario('r8');
    try {
      const release = await s.deps.acquireRelease();
      const candidateBackend = release.admission.certificate;
      const candidateFrontend = release.admission.frontend.identity;
      const world = s.readWorld();
      assert.notEqual(world.host.backend.writer.identity.sourceSha, candidateBackend.identity.sourceSha);
      assert.notEqual(world.host.backend.writer.image, candidateBackend.image);
      assert.notEqual(world.edge.frontend.sourceSha, candidateFrontend.sourceSha);
      if (!backend) {
        world.host.backend.writer = { image: candidateBackend.image, identity: candidateBackend.identity, authMode: 'better-auth' };
        world.edge.backend.version = candidateBackend.identity.version;
        fs.writeFileSync(path.join(s.state, 'deployed-release.json'), JSON.stringify({ image: candidateBackend.image }));
        s.deps.priorBackend = candidateBackend;
      }
      if (!frontend) {
        world.edge.frontend = candidateFrontend;
        world.edge.deployment = { versionId: 'v-existing' };
      }
      fs.writeFileSync(s.env.WORLD, JSON.stringify(world));
      const requests = [];
      s.deps.ui.approve = approvePlan(s, requests);
      s.deps.infrastructure = { observer: () => assert.fail('R8 must not observe or change Cloudflare infrastructure') };
      const status = await runLocalBootstrap({ command: 'run', deps: s.deps });
      assert.equal(status, EXIT.OK, s.notices.join('\n'));
      assert.deepEqual(
        s.calls().map(call => call.stage),
        backend ? ['deploy'] : [],
      );
      assert.deepEqual(
        requests.map(request => request.id),
        ['r8'],
      );
      assert.equal(s.uploads.length, frontend ? 1 : 0);
      if (frontend) {
        const certified = await readArtifactFiles(s.archive);
        assert.deepEqual([...s.uploads[0].assets.keys()].sort(), [...certified.keys()].sort());
        for (const [name, bytes] of s.uploads[0].assets) assert.ok(bytes.equals(certified.get(name)), name);
      }
      const after = s.readWorld();
      assert.deepEqual(after.edge.frontend, candidateFrontend);
      assert.equal(after.host.backend.writer.image, candidateBackend.image);
      assert.deepEqual(after.host.backend.writer.identity, candidateBackend.identity);
      assert.deepEqual(after.host.database, world.host.database);
      assert.equal(after.host.topology.systemUnits.gateState, 'open');
      if (!frontend) assert.deepEqual(after.edge.deployment, world.edge.deployment);
      assert.deepEqual(s.deps.revealed, []);
      assert.ok(hostLockFree(s.state));
      // Same certified state now has nothing to do; no second approval or mutation.
      const before = s.calls().length;
      s.uploads.length = 0;
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK);
      assert.equal(requests.length, 1);
      assert.equal(s.calls().length, before);
      assert.equal(s.uploads.length, 0);
      const summary = s.notices.join('\n');
      assert.match(summary, /状態: 完了: 通常 Backend が稼働しています/u);
      assert.doesNotMatch(summary, /通常利用は未開始/u);
    } finally {
      s.cleanup();
    }
  }
});

test('R8 refuses an immutable identity conflict before asking approval or applying work', async () => {
  for (const conflict of ['backend', 'frontend']) {
    const s = scenario('r8');
    try {
      const release = await s.deps.acquireRelease();
      const world = s.readWorld();
      if (conflict === 'backend') {
        // A changed digest for the same source is not a new Backend release.
        world.host.backend.writer.identity.sourceSha = release.admission.certificate.identity.sourceSha;
        s.deps.priorBackend.identity = world.host.backend.writer.identity;
      } else {
        // A version already served may never refer to a different Frontend source.
        world.edge.frontend.version = release.admission.frontend.identity.version;
      }
      fs.writeFileSync(s.env.WORLD, JSON.stringify(world));
      s.deps.ui.approve = () => assert.fail('an immutable identity conflict must not be approved');
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION, s.notices.join('\n'));
      assert.equal(s.calls().length, 0);
      assert.equal(s.uploads.length, 0);
      assert.deepEqual(s.readWorld(), world);
      assert.ok(hostLockFree(s.state));
    } finally {
      s.cleanup();
    }
  }
});

for (const previousFrontend of [false, true])
  test(`R3 restored publication with ${previousFrontend ? 'an independently certified prior' : 'the candidate'} Frontend uses the exact protected handoff and never repeats publication`, async () => {
    const s = scenario('r8', { frontendConfiguration: { deploymentConfigIdentity: h('8'), deploymentConfigMode: 'candidate' } });
    try {
      const release = await s.deps.acquireRelease();
      const { certificate, frontend } = release.admission;
      const worldPath = path.join(s.dir, 'world.json');
      const world = s.readWorld();
      const now = s.deps.clock();
      world.host.backend = { state: 'absent' };
      world.host.database = { ...world.host.database, databaseOid: '456', settingsSha256: h('d') };
      world.host.topology = {
        systemUnits: { gateState: 'closed' },
        containers: { 'codexia-api': false },
        secretHashes: { 'codexia-auth-secret': h('a') },
      };
      world.edge.backend = null;
      if (previousFrontend) s.deps.priorFrontend = { identity: { ...frontend.identity, version: '0.1.1' }, artifactDigest: h('6') };
      world.edge.frontend = s.deps.priorFrontend?.identity ?? frontend.identity;
      world.edge.routesReady = true;
      world.edge.recoveryFrontendArtifactSha256 = s.deps.priorFrontend?.artifactDigest ?? frontend.certifiedArchiveSha256;
      world.host.recovery = {
        operationId: 'restore-test',
        evidenceSha256: h('7'),
        release: {
          image: certificate.image,
          sourceSha: certificate.identity.sourceSha,
          frontendArtifactSha256: frontend.certifiedArchiveSha256,
        },
        window: {
          id: 'recovery',
          notBefore: new Date(now.getTime() - 60_000).toISOString(),
          notAfter: new Date(now.getTime() + 60_000).toISOString(),
        },
      };
      fs.rmSync(path.join(s.state, 'deployed-release.json'));
      fs.writeFileSync(worldPath, JSON.stringify(world));
      const requests = [];
      s.deps.ui.approve = approvePlan(s, requests);
      // Normal bootstrap never substitutes first-owner setup or R4 for an independent restore.
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
      assert.equal(s.calls().length, 0);
      s.deps.recoverRestored = true;
      // The real local port checks for retained State; in an ordinary R3 observation none is present.
      s.deps.recoverRetainedState = async () => false;
      const observeWorld = s.deps.observeWorld;
      for (const unrelated of [{ preparedCandidate: {} }, { probeRepair: {} }]) {
        s.deps.observeWorld = async options => ({ ...(await observeWorld(options)), ...unrelated });
        assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
        assert.equal(requests.length, 0);
        assert.equal(s.calls().length, 0);
      }
      s.deps.observeWorld = observeWorld;
      for (const mutate of [
        value => {
          delete value.host.recovery;
        },
        value => {
          value.host.recovery.release.image = 'wrong';
        },
        value => {
          value.host.recovery.release.frontendArtifactSha256 = h('9');
        },
        value => {
          value.host.recovery.window.notBefore = new Date(now.getTime() + 30_000).toISOString();
        },
        value => {
          value.host.recovery.window.notAfter = new Date(now.getTime() - 30_000).toISOString();
        },
        value => {
          value.host.topology.systemUnits.gateState = 'open';
        },
        value => {
          value.edge.backend = { version: '0.1.1' };
        },
        value => {
          value.host.transaction = { phase: 'pending', sha256: h('1') };
        },
      ]) {
        const invalid = structuredClone(world);
        mutate(invalid);
        fs.writeFileSync(worldPath, JSON.stringify(invalid));
        assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION, s.notices.join('\n'));
        assert.equal(s.calls().length, 0);
        assert.equal(requests.length, 0);
      }
      fs.writeFileSync(worldPath, JSON.stringify(world));
      s.deps.ui.approve = async () => false;
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
      assert.equal(s.calls().length, 0);
      s.deps.ui.approve = approvePlan(s, requests);
      assert.equal(await runLocalBootstrap({ command: 'plan', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
      assert.equal(s.calls().length, 0);
      assert.equal(requests.length, 0);
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
      assert.equal(requests.length, 1);
      assert.equal(requests[0].id, 'r3');
      assert.deepEqual(
        s.calls().map(call => call.stage),
        ['deploy'],
      );
      assert.equal(s.calls()[0].vars.codexia_expected_recovery_activation.operationId, 'restore-test');
      assert.equal(s.calls()[0].vars.codexia_expected_recovery_activation.evidenceSha256, h('7'));
      assert.equal(s.uploads.length, 0);
      // The publication is now committed. An expired window must never authorize another mutation.
      s.deps.clock = () => new Date(now.getTime() + 120_000);
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
      assert.equal(s.calls().length, 1);
      assert.equal(requests.length, 1);
    } finally {
      s.cleanup();
    }
  });

for (const steps of [1, 0]) {
  test(`an interrupted schema update passes the held release and approved residual plan for ${steps} remaining steps`, async () => {
    const s = scenario('r8');
    try {
      const release = await s.deps.acquireRelease();
      const candidate = release.admission.certificate;
      const prior = s.deps.priorBackend;
      candidate.identity.migrationFingerprint = `sha256:${h('9')}`;
      const held = {
        from: prior.identity.migrationFingerprint,
        target: candidate.identity.migrationFingerprint,
        image: candidate.image,
        priorImage: prior.image,
        backupRunId: '00000000-0000-4000-8000-000000000001',
      };
      let approved = false;
      const observeWorld = s.deps.observeWorld;
      const observe = async () => {
        const world = await observeWorld();
        if (!s.calls().length) {
          world.host.backend = { state: 'held', priorImage: prior.image };
          world.host.transaction = { format: 'codexia-deploy-transaction/v2', phase: 'pending', sha256: h('5'), schemaChange: held };
          world.host.topology.systemUnits.gateState = 'closed';
          if (steps === 0) world.host.database.schemaFingerprint = held.target;
          world.host.database.schemaPlan = {
            from: held.from,
            target: held.target,
            steps,
            digest: `sha256:${h('7')}`,
            stepsDigest: `sha256:${h('6')}`,
          };
          world.edge.backend = null;
        } else {
          world.host.database.schemaFingerprint = held.target;
        }
        world.edge.frontend = release.admission.frontend.identity;
        return world;
      };
      s.deps.observeWorld = observe;
      s.deps.ports.observe = observe;
      s.deps.ui.approve = async request => {
        assert.equal(request.id, 'r8');
        return approved;
      };
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
      assert.equal(s.calls().length, 0);
      approved = true;
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
      assert.equal(s.calls().length, 1);
      assert.deepEqual(s.calls()[0].vars.codexia_expected_held_schema_change, {
        from: held.from,
        target: held.target,
        prior: held.priorImage,
        backupRunId: held.backupRunId,
      });
      assert.equal(s.calls()[0].vars.codexia_expected_schema_change.steps, steps);
      assert.equal(s.calls()[0].vars.codexia_database_schema_change_approved, steps > 0);
      assert.equal(s.uploads.length, 0);
    } finally {
      s.cleanup();
    }
  });
}

test('R8: an unobservable state at any observation is UNKNOWN, keeps verified work and never redeploys a converged Frontend', async () => {
  for (const [failing, uploads, verified, deploys] of [
    [1, 0, false, 0],
    [2, 0, false, 0],
    [3, 0, false, 0],
    [4, 1, false, 0],
    [5, 1, true, 0],
    [6, 1, true, 0],
    [7, 1, true, 1],
  ]) {
    const s = scenario('r8');
    try {
      s.deps.ui.approve = approvePlan(s, []);
      const observe = s.deps.ports.observe;
      let observations = 0;
      s.deps.ports.observe = async options => {
        if (++observations === failing) throw new StateUnknown();
        return observe(options);
      };
      const label = `observation ${failing}: ${s.notices.join('\n')}`;
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.UNKNOWN, label);
      assert.equal(s.uploads.length, uploads, label);
      assert.equal(s.calls().length, deploys, label);
      const output = s.notices.join('\n');
      assert.equal(output.includes('✓ Frontend 公開'), verified, output);
      // Backend observations 5 and 6 precede deploy; observation 7 follows it.
      assert.match(
        output,
        failing < 5 ? /Backend 有効化（未実行）/u : deploys ? /Backend 有効化（適用を開始、結果不明）/u : /Backend 有効化（結果不明）/u,
      );
      // Even an unverified publication may actually have succeeded. Reobserve, never replay it blindly.
      s.uploads.length = 0;
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
      assert.equal(s.uploads.length, uploads ? 0 : 1, 'a converged Frontend is not published again');
      assert.deepEqual(
        s.calls().map(call => call.stage),
        ['deploy'],
      );
    } finally {
      s.cleanup();
    }
  }
});

test('an interrupted update invalidates the earlier ACTIVE observation', async () => {
  const s = scenario('r8');
  try {
    s.deps.ui.approve = async () => true;
    const diagnostics = createDiagnostics({ command: 'run' });
    s.deps.diagnostics = diagnostics;
    const observe = s.deps.ports.observe;
    let observations = 0;
    s.deps.ports.observe = async options => {
      if (++observations === 4) throw new StateUnknown();
      return observe(options);
    };
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.UNKNOWN);
    assert.equal(s.uploads.length, 1);
    assert.equal(diagnostics.report({ exit: EXIT.UNKNOWN }).activation, 'UNKNOWN');
  } finally {
    s.cleanup();
  }
});

test('a blocked or interrupted normal deployment does not claim ACTIVE or ask for unsafe recovery approval', async () => {
  for (const kind of ['missing-frontend', 'unknown-frontend', 'journal', 'backend-fault', 'closed-gate']) {
    const s = scenario('r8');
    try {
      s.deps.ui.approve = async () => true;
      const initial = createDiagnostics({ command: 'run' });
      s.deps.diagnostics = initial;
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
      assert.equal(initial.report({ exit: EXIT.OK }).activation, 'ACTIVE');
      const world = s.readWorld();
      if (kind === 'missing-frontend') Object.assign(world.edge, { frontendState: 'absent', frontend: null, deployment: null });
      if (kind === 'unknown-frontend') Object.assign(world.edge, { frontendState: 'unknown', frontend: null });
      if (kind === 'journal') world.host.transaction = { phase: 'pending' };
      if (kind === 'backend-fault') world.host.backend = { state: 'fault' };
      if (kind === 'closed-gate') world.host.topology.systemUnits.gateState = 'closed';
      fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(world));
      s.deps.ui.approve = async () => assert.fail('a blocked operation must not reach approval');
      const before = s.calls().length;
      s.notices.length = 0;
      const diagnostics = createDiagnostics({ command: 'run' });
      s.deps.diagnostics = diagnostics;
      const status = await runLocalBootstrap({ command: 'run', deps: s.deps });
      assert.notEqual(status, EXIT.OK, kind);
      assert.equal(diagnostics.report({ exit: status }).activation, 'UNKNOWN', kind);
      assert.equal(s.calls().length, before, kind);
      if (kind === 'journal' || kind === 'backend-fault') {
        const expected = kind === 'journal' ? 'HANDOFF_R1' : 'HANDOFF_R3';
        assert.ok(
          diagnostics.records().some(record => record.reason === expected),
          kind,
        );
        assert.match(s.notices.join('\n'), /PROTECTED-RECOVERY.sdoc/u);
        assert.doesNotMatch(s.notices.join('\n'), /下のコマンドをそのままコピーして実行/u);
      }
    } finally {
      s.cleanup();
    }
  }
});

test('R8: a failure after journal recovery started is never reported as not run', async () => {
  for (const [error, status, word] of [
    [new StateUnknown(), EXIT.UNKNOWN, '結果不明'],
    [new Error('the live release is unreadable'), EXIT.FAILED, '失敗'],
  ]) {
    const s = scenario('r8');
    try {
      s.deps.ui.approve = approvePlan(s, []);
      let recovered = 0;
      s.deps.ports.lifecycle = {
        journalPresent: async () => true,
        recover: async () => {
          recovered += 1;
        },
        observeRelease: async () => {
          throw error;
        },
      };
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), status, s.notices.join('\n'));
      assert.equal(recovered, 1);
      assert.ok(s.notices.join('\n').includes(`Backend 有効化（適用を開始、${word}）`), s.notices.join('\n'));
    } finally {
      s.cleanup();
    }
  }
});

test('R4 runs host configuration (connector deferred), then approved Cloudflare convergence and connector install, and stops before Frontend/activation', async () => {
  const s = scenario('r4');
  try {
    const approvals = [];
    s.deps.ui.approve = async request => {
      approvals.push(request.id);
      return true;
    };
    let animatedTask = false;
    s.deps.ui.task = async (_label, run) => {
      animatedTask = true;
      try {
        return await run(() => {});
      } finally {
        animatedTask = false;
      }
    };
    const ansible = s.deps.ports.ansible;
    const runAnsible = ansible.run;
    ansible.run = (...args) => {
      assert.equal(animatedTask, false, 'the supervisor approval owns the terminal during R4 and connector execution');
      return runAnsible(...args);
    };
    r4Infrastructure(s, { outputs: outputsOf });
    const status = await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.equal(status, EXIT.OK, s.notices.join('\n'));
    const calls = s.calls();
    assert.deepEqual(
      calls.map(call => call.stage),
      ['bootstrap', 'connector'],
    );
    assert.equal(calls[0].vars.codexia_connector_deferred, true, 'the host stage defers the connector (it needs the IaC credential)');
    assert.equal(calls[1].locked, true, 'the connector stage runs under the host lock');
    assert.equal(calls[1].vars.codexia_connector_approved, true);
    assert.equal(calls[1].vars.codexia_connector_token, 'tunnel-secret-token', 'the credential comes from the approved State output');
    assert.deepEqual(s.probe, { clientId: 'probe-id', clientSecret: 'probe-secret' }, 'the probe credential is handed over in memory');
    assert.deepEqual(approvals, ['r4', 'connector-install']);
    assert.equal(s.uploads.length, 0, 'no Frontend publication under the R4 approval');
    assert.equal(s.readWorld().host.backend.state, 'absent', 'no activation under the R4 approval');
    assert.equal(s.readWorld().host.H, 'ready');
    assert.ok(hostLockFree(s.state));
    assert.ok(s.notices.some(line => /次の段階は新しい実観測と別承認/u.test(line)));
  } finally {
    s.cleanup();
  }
});

test('the explicit old certified setup resumes R4 before, during, or after application DDL', async () => {
  for (const state of ['pristine', 'unconverged', 'initialized']) {
    const s = scenario('r4');
    try {
      const prior = s.priorRelease();
      const old = prior.admission.certificate;
      const world = s.readWorld();
      world.host.H = 'partial';
      world.host.topology = {
        hostReadyExceptConnector: true,
        systemUnits: { gateState: 'closed' },
        secrets: { 'codexia-postgres-admin-password': true, 'codexia-postgres-app-password': true },
      };
      world.host.database = {
        state,
        authState: 'absent',
        ...(state === 'initialized' ? { schemaFingerprint: old.identity.migrationFingerprint } : {}),
        clusterId: '123',
        databaseOid: '456',
        bootstrapIntent: { image: old.image, clusterId: '123', databaseOid: '456' },
      };
      fs.writeFileSync(s.env.WORLD, JSON.stringify(world));
      s.deps.acquireRelease = async () => prior;
      s.deps.completePriorSetup = true;
      const observe = s.deps.observeWorld;
      s.deps.preflightHost = async () => {
        const fresh = await observe();
        assertPriorSetupHost(fresh, old, s.deps.authSchemas);
        return fresh;
      };
      const approvals = [];
      s.deps.ui.approve = async request => {
        approvals.push(request.id);
        return true;
      };
      s.env.SETUP_IMAGE = old.image;
      r4Infrastructure(s, { outputs: outputsOf });
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
      assert.deepEqual(approvals, ['r4', 'connector-install']);
      assert.equal(s.calls()[0].vars.codexia_auth_bootstrap_image, old.image);
      assert.equal(s.calls()[0].vars.codexia_database_initialization_approved, state !== 'initialized');
      if (state === 'initialized') assert.equal(s.calls()[0].vars.codexia_auth_continuation_approved, true);
      assert.equal(s.readWorld().host.database.setupImage, old.image);
      assert.equal(s.readWorld().host.database.databaseOid, '456');
      assert.equal(s.readWorld().host.database.ownerSetupCheckpoint.grantBindingSha256, null);
      assert.equal(s.readWorld().host.backend.state, 'absent');
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
      assert.ok(approvals.includes('r5'));
      assert.equal(s.readWorld().host.database.setupImage, old.image);
      assert.ok(hostLockFree(s.state));
    } finally {
      s.cleanup();
    }
  }
});

test('R4 stays unknown when connector execution succeeds but protected publication is not verified', async () => {
  const s = scenario('r4');
  try {
    r4Infrastructure(s, { outputs: outputsOf });
    const diagnostics = createDiagnostics({ command: 'run' });
    s.deps.diagnostics = diagnostics;
    s.deps.ui.approve = async () => true;
    s.env.SETUP_IMAGE = (await s.deps.acquireRelease()).admission.certificate.image;
    const observe = s.deps.observeWorld;
    let failPublication = true;
    let openGate = false;
    s.deps.observeWorld = async () => {
      const observed = await observe();
      if (observed.host.H === 'ready' && failPublication) observed.edge.routesReady = false;
      if (openGate) observed.host.topology.systemUnits.gateState = 'open';
      return observed;
    };
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.UNKNOWN, s.notices.join('\n'));
    assert.deepEqual(
      s.calls().map(call => call.stage),
      ['bootstrap', 'connector'],
    );
    assert.ok(diagnostics.records().some(entry => entry.id === 'phase.cloudflare' && entry.status === 'VERIFIED'));
    assert.ok(!diagnostics.records().some(entry => entry.id === 'phase.connector' && entry.status === 'VERIFIED'));
    assert.ok(diagnostics.records().some(entry => entry.reason === 'CONNECTOR_UNVERIFIED'));

    // An open gate is not a safe R4 continuation, even if the connector itself is healthy.
    openGate = true;
    s.deps.ui.approve = async () => assert.fail('An open gate must not admit a stage');
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION, s.notices.join('\n'));
    assert.deepEqual(
      s.calls().map(call => call.stage),
      ['bootstrap', 'connector'],
    );
    openGate = false;

    // The same failed observation on a new run must re-enter R4, not publish the Frontend.
    const approvals = [];
    s.deps.ui.approve = async request => {
      approvals.push(request.id);
      if (request.id === 'connector-install') failPublication = false;
      return true;
    };
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(approvals, ['connector-install']);
    assert.deepEqual(
      s.calls().map(call => call.stage),
      ['bootstrap', 'connector', 'connector'],
    );
    assert.equal(s.uploads.length, 0);
  } finally {
    s.cleanup();
  }
});

test('R4 connector completion never advances on unknown or mismatched retained host evidence', async t => {
  for (const [name, invalidate] of [
    [
      'M unknown',
      ({ host }) => {
        host.M = 'unknown';
      },
    ],
    [
      'DB unknown',
      ({ host }) => {
        host.database.state = 'unknown';
      },
    ],
    [
      'Auth unknown',
      ({ host }) => {
        host.database.authState = 'unknown';
      },
    ],
    [
      'transaction unknown',
      ({ host }) => {
        host.transaction = { phase: 'unknown' };
      },
    ],
    [
      'wrong DB schema',
      ({ host }) => {
        host.database.schemaFingerprint = `sha256:${'f'.repeat(64)}`;
      },
    ],
    [
      'wrong Auth schema',
      ({ host }) => {
        host.database.authSchemaSha256 = 'f'.repeat(64);
      },
    ],
    [
      'wrong setup image',
      ({ host }) => {
        host.database.setupImage = 'unknown';
      },
    ],
  ]) {
    await t.test(name, async () => {
      const s = scenario('r4');
      try {
        r4Infrastructure(s, { outputs: outputsOf });
        const diagnostics = createDiagnostics({ command: 'run' });
        s.deps.diagnostics = diagnostics;
        s.deps.ui.approve = async () => true;
        s.env.SETUP_IMAGE = (await s.deps.acquireRelease()).admission.certificate.image;
        const observe = s.deps.observeWorld;
        s.deps.observeWorld = async () => {
          const result = await observe();
          if (s.calls().some(call => call.stage === 'connector')) invalidate(result);
          return result;
        };
        assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.UNKNOWN, s.notices.join('\n'));
        assert.deepEqual(
          s.calls().map(call => call.stage),
          ['bootstrap', 'connector'],
        );
        assert.ok(!diagnostics.records().some(entry => entry.id === 'phase.connector' && entry.status === 'VERIFIED'));
      } finally {
        s.cleanup();
      }
    });
  }
});

test('[TEST-OPS-001-004] guided runs stop at Owner handoff, then resume through independent preparation and activation approvals', async () => {
  const s = scenario('r4');
  try {
    const ids = [];
    let selections = 0;
    const select = s.deps.cloudflare.select;
    s.deps.cloudflare.select = () => {
      selections += 1;
      return select();
    };
    s.deps.multiStage = true;
    s.env.SETUP_IMAGE = (await s.deps.acquireRelease()).admission.certificate.image;
    s.deps.ui.approve = async request => {
      ids.push(request.id);
      return true;
    };
    r4Infrastructure(s, { outputs: outputsOf });
    s.deps.summaryFacts = () => ({ origin: 'https://example.test' });
    s.deps.protocol = { enabled: () => false };

    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(ids, ['r4', 'connector-install', 'r5', 'r5-owner-setup']);
    assert.doesNotMatch(s.notices.join('\n'), /執筆を始める|--enable-public-protocol/u);
    assert.equal(selections, 1);
    assert.equal(s.readWorld().host.database.ownerSetupCheckpoint.grantBindingSha256 !== null, true);
    assert.equal(s.readWorld().host.backend.state, 'setup');

    const registered = s.readWorld();
    registered.host.database.authState = 'unprepared';
    registered.host.database.ownerBindingSha256 = `sha256:${h('d')}`;
    fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(registered));
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(ids.slice(4), ['r5-prepare-activation', 'r6']);
    const summary = s.notices.join('\n');
    assert.match(summary, /執筆を始める: https:\/\/example\.test\/desktop\//u);
    assert.match(summary, /外部 MCP.*--enable-public-protocol/u);
    assert.equal(selections, 2);
    assert.equal(s.readWorld().host.backend.state, 'running');
    assert.ok(hostLockFree(s.state));
  } finally {
    s.cleanup();
  }
});

for (const authState of ['pending', 'pending-markerless', 'pending-issued', 'unprepared', 'ready']) {
  test(`same-schema ${authState} rebind preserves identity and resumes through R5 after a lost response`, async () => {
    const s = scenario('r5');
    try {
      const release = await s.deps.acquireRelease();
      const candidate = release.admission.certificate;
      const awaitedFrontend = release.admission.frontend.identity;
      const prior = structuredClone(candidate);
      prior.image = `ghcr.io/yohn-jp/codexia-backend@sha256:${h('a')}`;
      prior.verifiedMainSha =
        prior.verifyRun.headSha =
        prior.identity.sourceSha =
        prior.producer.sourceSha =
        prior.producer.receipt.sourceSha =
          release.admission.git('rev-parse', 'HEAD~2').trim();
      prior.identity.version = prior.producer.receipt.version = '0.1.1';
      const worldPath = path.join(s.dir, 'world.json');
      const edit = update => {
        const world = s.readWorld();
        update(world);
        fs.writeFileSync(worldPath, JSON.stringify(world));
      };
      edit(world => {
        world.host.backend = { state: 'absent' };
        world.host.topology.systemUnits.gateState = 'closed';
        world.host.topology.preparedSecrets = { base: true, auth: true };
        world.host.database.setupImage = world.host.database.bootstrapIntent.image = prior.image;
        world.host.database.authState = authState.startsWith('pending') ? 'pending' : authState;
        world.host.database.ownerBindingSha256 = authState.startsWith('pending') ? null : `sha256:${h('d')}`;
        if (authState === 'pending-markerless') world.host.database.ownerSetupCheckpoint.setupMarkerPresent = false;
        if (!['pending', 'pending-markerless'].includes(authState)) {
          world.host.database.ownerSetupCheckpoint.grantBindingSha256 = h('e');
          world.host.database.preparedOwnerSha256 = h('2');
          world.edge.frontendState = 'running';
          world.edge.frontend = { ...awaitedFrontend, sourceSha: prior.identity.sourceSha, version: prior.identity.version };
          world.edge.deployment = { versionId: 'v-old' };
        }
        if (authState === 'ready') world.host.database.settingsSha256 = h('a');
        world.host.database.authoringEmpty = true;
      });
      const observe = s.deps.observeWorld;
      const args = {
        stateDirectory: s.state,
        observe,
        ansible: s.deps.ports.ansible,
        target: s.deps.target,
        prior,
        candidate,
        authSchemas: s.deps.authSchemas,
      };
      s.deps.observeWorld = async () => {
        const observed = await observe();
        const binding = preparedCandidateBinding({ ...args, host: observed.host });
        return binding ? { ...observed, preparedCandidate: binding } : observed;
      };
      s.deps.rebindPreparedCandidate = binding => rebindPreparation({ ...args, binding });
      const ids = [];
      s.deps.ui.approve = async request => {
        ids.push(request.id);
        if (request.id === 'prepared-candidate')
          edit(world => {
            if (['pending', 'pending-markerless'].includes(authState)) world.host.topology.secretHashes['codexia-auth-secret'] = h('2');
            else world.host.database.preparedOwnerSha256 = h('3');
          });
        return true;
      };
      assert.notEqual(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK);
      assert.equal(s.calls().length, 0, 'changed secret or Owner proof must stop before the host operation');
      s.deps.ui.approve = async request => {
        ids.push(request.id);
        return true;
      };
      const before = structuredClone(s.readWorld().host.database);
      s.env.LOSE_REBIND_RESPONSE = '1';
      assert.notEqual(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK);
      assert.deepEqual(s.readWorld().host.database, {
        ...before,
        setupImage: candidate.image,
        bootstrapIntent: { ...before.bootstrapIntent, image: candidate.image },
      });
      assert.deepEqual(
        s.calls().map(call => call.stage),
        ['rebind-prepared-candidate.yml'],
      );
      assert.equal(s.calls()[0].locked, true);
      delete s.env.LOSE_REBIND_RESPONSE;
      if (authState === 'pending-markerless') s.deps.multiStage = true;
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
      assert.equal(s.calls().filter(call => call.stage === 'rebind-prepared-candidate.yml').length, 1);
      assert.ok(ids.includes('r5'), ids.join(','));
      assert.equal(s.uploads.length, 1);
      if (authState === 'pending-markerless') {
        assert.ok(ids.includes('r5-owner-setup'), ids.join(','));
        assert.equal(s.readWorld().host.database.ownerSetupCheckpoint.setupMarkerPresent, true);
        assert.equal(s.readWorld().host.backend.state, 'setup');
      } else assert.deepEqual(s.deps.revealed, []);
      assert.ok(hostLockFree(s.state));
    } finally {
      s.cleanup();
    }
  });
}

for (const emptyAuthSchema of [false, true]) {
  test(`markerless ${emptyAuthSchema ? 'empty Auth namespace' : 'absent Auth'} rebind resumes R4 and reaches R5`, async () => {
    const s = scenario('r4');
    try {
      const candidate = (await s.deps.acquireRelease()).admission.certificate;
      const prior = structuredClone(candidate);
      prior.image = `ghcr.io/yohn-jp/codexia-backend@sha256:${h('a')}`;
      prior.verifiedMainSha =
        prior.verifyRun.headSha =
        prior.identity.sourceSha =
        prior.producer.sourceSha =
        prior.producer.receipt.sourceSha =
          'a'.repeat(40);
      prior.identity.version = prior.producer.receipt.version = '0.1.1';
      const world = s.readWorld();
      world.host.H = 'partial';
      world.host.topology = {
        hostReadyExceptConnector: true,
        systemUnits: { gateState: 'closed' },
        preparedSecrets: { base: true, auth: false },
        secretHashes: { 'codexia-postgres-admin-password': h('1') },
      };
      world.host.database = {
        state: 'initialized',
        authState: 'absent',
        clusterId: '123',
        databaseOid: '456',
        schemaFingerprint: candidate.identity.migrationFingerprint,
        authoringEmpty: true,
        ...(emptyAuthSchema ? { emptyAuthSchema: true } : {}),
        bootstrapIntent: { image: prior.image, clusterId: '123', databaseOid: '456' },
      };
      fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(world));
      const observe = s.deps.observeWorld;
      const args = {
        stateDirectory: s.state,
        observe,
        ansible: s.deps.ports.ansible,
        target: s.deps.target,
        prior,
        candidate,
        authSchemas: s.deps.authSchemas,
      };
      s.deps.observeWorld = async () => {
        const observed = await observe();
        const binding = preparedCandidateBinding({ ...args, host: observed.host });
        return binding ? { ...observed, preparedCandidate: binding } : observed;
      };
      s.deps.rebindPreparedCandidate = binding => rebindPreparation({ ...args, binding });
      const ids = [];
      s.deps.ui.approve = async request => {
        ids.push(request.id);
        return true;
      };
      s.env.SETUP_IMAGE = candidate.image;
      s.deps.multiStage = true;
      r4Infrastructure(s, { outputs: outputsOf });
      assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
      assert.deepEqual(ids, ['prepared-candidate', 'r4', 'connector-install', 'r5', 'r5-owner-setup']);
      assert.equal(s.calls()[0].stage, 'rebind-prepared-candidate.yml');
      assert.equal(s.readWorld().host.database.setupImage, candidate.image);
      assert.equal(s.readWorld().host.backend.state, 'setup');
      assert.ok(hostLockFree(s.state));
    } finally {
      s.cleanup();
    }
  });
}

test('new-schema prepared migration uses the certified prefix and resumes a receipt written before the intent', async () => {
  const s = scenario('r5');
  try {
    const candidate = (await s.deps.acquireRelease()).admission.certificate;
    const certified = (character, version, fingerprint) => {
      const certificate = structuredClone(candidate);
      certificate.image = `ghcr.io/yohn-jp/codexia-backend@sha256:${h(character)}`;
      certificate.verifiedMainSha =
        certificate.verifyRun.headSha =
        certificate.identity.sourceSha =
        certificate.producer.sourceSha =
        certificate.producer.receipt.sourceSha =
          character.repeat(40);
      certificate.identity.version = certificate.producer.receipt.version = version;
      certificate.identity.migrationFingerprint = fingerprint;
      return certificate;
    };
    const prior = certified('a', '0.1.0', `sha256:${h('7')}`);
    const intermediate = certified('b', '0.1.1', `sha256:${h('8')}`);
    const known = new Map([prior, intermediate, candidate].map(c => [c.image, c]));
    const worldFile = path.join(s.dir, 'world.json');
    const edit = update => {
      const world = s.readWorld();
      update(world);
      fs.writeFileSync(worldFile, JSON.stringify(world));
    };
    edit(world => {
      world.host.backend = { state: 'absent' };
      world.host.topology.systemUnits.gateState = 'closed';
      world.host.topology.preparedSecrets = { base: true, auth: true };
      world.host.database.setupImage = world.host.database.bootstrapIntent.image = prior.image;
      world.host.database.ownerBindingSha256 = null;
      world.host.database.authoringEmpty = true;
      world.host.database.schemaFingerprint = prior.identity.migrationFingerprint;
    });
    const observe = s.deps.observeWorld;
    const plans = [];
    const plan = async ({ priorImage, candidateImage }) => {
      const from = known.get(priorImage).identity.migrationFingerprint;
      const target = known.get(candidateImage).identity.migrationFingerprint;
      const { schemaFingerprint, migrationStepsDigest } = s.readWorld().host.database;
      const steps =
        schemaFingerprint === target
          ? 0
          : schemaFingerprint === from || migrationStepsDigest === `sha256:${h('9')}`
            ? 1
            : assert.fail('unrecognized migration prefix');
      const result = { from, target, steps, digest: `sha256:${h(steps ? 'a' : 'b')}`, stepsDigest: `sha256:${h('9')}`, auth: false };
      plans.push({ priorImage, candidateImage, steps });
      return result;
    };
    let middle = null;
    const args = () => ({
      stateDirectory: s.state,
      observe,
      ansible: s.deps.ports.ansible,
      target: s.deps.target,
      prior,
      candidate,
      intermediate: middle,
      authSchemas: s.deps.authSchemas,
      plan,
    });
    s.deps.observeWorld = async () => {
      const observed = await observe();
      const binding = await resolvePreparedCandidate({ ...args(), host: observed.host });
      return binding ? { ...observed, preparedCandidate: binding } : observed;
    };
    s.deps.rebindPreparedCandidate = binding => rebindPreparation({ ...args(), binding });
    s.deps.ui.approve = async () => true;
    edit(world => {
      world.host.database.schemaFingerprint = null;
      world.host.database.migrationStepsDigest = `sha256:${h('0')}`;
    });
    assert.notEqual(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK);
    assert.equal(s.calls().length, 0, 'unknown prefix is never applied');
    edit(world => {
      world.host.database.migrationStepsDigest = `sha256:${h('9')}`;
    });
    s.env.LOSE_SCHEMA_RECEIPT = '1';
    assert.notEqual(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK);
    assert.equal(s.readWorld().host.database.schemaFingerprint, candidate.identity.migrationFingerprint);
    assert.equal(s.readWorld().host.database.setupImage, prior.image);
    assert.equal(s.calls()[0].vars.codexia_prepared_candidate.migration.steps, 1);
    delete s.env.LOSE_SCHEMA_RECEIPT;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.equal(s.calls()[1].vars.codexia_prepared_candidate.migration.steps, 0, 'a candidate receipt does not run DDL again');
    assert.equal(s.readWorld().host.database.setupImage, candidate.image);
    assert.ok(hostLockFree(s.state));
    // A still-old intent with a certified intermediate receipt can advance only after proving that signed release.
    edit(world => {
      world.host.database.setupImage = world.host.database.bootstrapIntent.image = prior.image;
      world.host.database.schemaFingerprint = intermediate.identity.migrationFingerprint;
    });
    const current = await observe();
    await assert.rejects(resolvePreparedCandidate({ ...args(), host: current.host }), /中間schema/u);
    middle = intermediate;
    const binding = await resolvePreparedCandidate({ ...args(), host: current.host });
    assert.equal(binding.migration.priorImage, intermediate.image);
    assert.equal(binding.migration.prefix.steps, 0);
    assert.equal(plans.at(-2).priorImage, prior.image);
    assert.equal(plans.at(-1).priorImage, intermediate.image);
  } finally {
    s.cleanup();
  }
});

test('an interrupted R4 (connector refused) resumes: the rerun converges the remaining stage without redoing approved work', async () => {
  const s = scenario('r4');
  try {
    r4Infrastructure(s, { outputs: outputsOf });
    s.deps.ui.approve = async request => request.id !== 'connector-install';
    const diagnostics = createDiagnostics({ command: 'run' });
    s.deps.diagnostics = diagnostics;
    s.deps.resumeCommand = ({ privileged }) => (privileged ? 'RESUME-VIA-OPERATOR-SUDO' : 'RESUME-VIA-SERVICE-ACCOUNT');
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION, s.notices.join('\n'));
    // R4 is unconverged: the resume line must use the operator's privileged entry, never the service account's.
    assert.ok(
      s.notices.some(line => line.includes('RESUME-VIA-OPERATOR-SUDO')) ||
        diagnostics.records().some(entry => String(entry.next ?? '').includes('RESUME-VIA-OPERATOR-SUDO')),
      s.notices.join('\n'),
    );
    assert.ok(!s.notices.some(line => line.includes('RESUME-VIA-SERVICE-ACCOUNT')));
    const records = diagnostics.records();
    assert.ok(records.some(entry => entry.id === 'phase.cloudflare' && entry.status === 'VERIFIED'));
    const stopped = records.find(entry => entry.id === 'session');
    assert.equal(stopped.reason, 'NOT_APPROVED');
    assert.match(stopped.impact, /ホスト設定, Cloudflare 収束/u);
    assert.doesNotMatch(stopped.impact, /変更は行っていない/u);
    assert.ok(s.notices.some(line => /部分完了: .*ホスト設定, Cloudflare 収束/u.test(line)));
    assert.deepEqual(
      s.calls().map(call => call.stage),
      ['bootstrap'],
    );
    assert.equal(s.readWorld().host.H, 'partial');
    assert.ok(hostLockFree(s.state));
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.equal(s.calls().at(-1).stage, 'connector');
    assert.equal(s.readWorld().host.H, 'ready');
  } finally {
    s.cleanup();
  }
});

test('a failed host preflight (before any Plan) still resumes through the operator sudo entry', async () => {
  const s = scenario('r4');
  try {
    s.deps.resumeCommand = ({ privileged }) => (privileged ? 'RESUME-VIA-OPERATOR-SUDO' : 'RESUME-VIA-SERVICE-ACCOUNT');
    s.deps.preflightHost = async () => {
      throw Object.assign(new Error('host unreachable'), { code: 'HOST_UNOBSERVABLE' });
    };
    s.deps.ui.approve = async () => true;
    const exit = await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.notEqual(exit, EXIT.OK, s.notices.join('\n'));
    const text = s.notices.join('\n');
    assert.match(text, /RESUME-VIA-OPERATOR-SUDO/u, text);
    assert.doesNotMatch(text, /RESUME-VIA-SERVICE-ACCOUNT/u);
  } finally {
    s.cleanup();
  }
});

test('a missing connector credential in the State stops without re-issuing anything', async () => {
  const s = scenario('r4');
  try {
    r4Infrastructure(s, { outputs: { tunnel_id: 'tunnel-1' } });
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.deepEqual(
      s.calls().map(call => call.stage),
      ['bootstrap'],
    );
    assert.ok(s.notices.some(line => /CONNECTOR_CREDENTIAL/u.test(line)));
  } finally {
    s.cleanup();
  }
});

test('a refused or mismatched approval changes nothing and leaves the host lock free', async () => {
  const s = scenario('r8');
  try {
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.equal(s.calls().length, 0);
    // a non-interactive grant for a different digest is refused as well
    s.deps.ui.approve = createGrantApprover([`r8@${'0'.repeat(64)}`], { notice: line => s.notices.push(line) });
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.ok(s.notices.some(line => line.includes('--approve r8@')));
    assert.equal(s.calls().length, 0);
    assert.equal(s.uploads.length, 0);
    assert.ok(hostLockFree(s.state));
  } finally {
    s.cleanup();
  }
});

test('the exact grant printed for the plan approves it non-interactively; a changed artifact invalidates it', async () => {
  const s = scenario('r8');
  try {
    let printed = null;
    s.deps.ui.approve = async request => {
      printed = `${request.id}@${approvalDigest(request.id, request.binding)}`;
      return false;
    };
    await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.match(printed, /^r8@[a-f0-9]{64}$/u);
    s.deps.ui.approve = createGrantApprover([printed]);
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
  } finally {
    s.cleanup();
  }
});

test('an unknown host observation is never approved or run', async () => {
  const s = scenario('r8');
  try {
    const value = s.readWorld();
    value.host.H = 'unknown';
    fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(value));
    s.deps.ui.approve = async () => assert.fail('an unknown state must not reach approval');
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.equal(s.calls().length, 0);
  } finally {
    s.cleanup();
  }
});

const fakeTofu = `#!${process.execPath}
const fs = require('node:fs');
const cwd = process.cwd(); const args = process.argv.slice(2);
const log = line => fs.appendFileSync(cwd + '/tofu.log', line + '\\n');
log(args.join(' '));
const applied = fs.existsSync(cwd + '/applied');
if (args[0] === 'init') process.exit(0);
if (args[0] === 'state' && args[1] === 'pull') { process.stdout.write(applied ? JSON.stringify({ serial: 1, lineage: 'l', resources: [{ mode: 'managed', type: 'terraform_data', name: 'a', instances: [{ attributes: { id: 'real-a' } }] }] }) : ''); process.exit(0); }
if (args[0] === 'plan') process.exit(applied ? 0 : 2);
if (args[0] === 'show') { process.stdout.write(JSON.stringify({ format_version: '1.2', variables: { account_id: { value: 'a'.repeat(32) }, zone_id: { value: 'b'.repeat(32) } },
  resource_changes: [{ address: 'terraform_data.a', mode: 'managed', change: { actions: ['create'], before: null, after: { v: fs.existsSync(cwd + '/variant') ? 2 : 1 } } }] })); process.exit(0); }
if (args[0] === 'apply') { fs.writeFileSync(cwd + '/applied', ''); process.exit(0); }
process.exit(1);
`;

test('Cloudflare convergence creates only what was observed absent, only after its own approval, under the host lock', async () => {
  const s = scenario('r8');
  try {
    const home = path.join(s.dir, 'home');
    const creds = path.join(home, '.config/codexia-opentofu');
    fs.mkdirSync(creds, { recursive: true, mode: 0o700 });
    for (const name of ['state.pgpass', 'state.passphrase']) fs.writeFileSync(path.join(creds, name), 'secret\n', { mode: 0o600 });
    const work = path.join(s.dir, 'hcl');
    fs.mkdirSync(work);
    const tofuBinary = path.join(work, 'tofu');
    fs.writeFileSync(tofuBinary, fakeTofu, { mode: 0o700 });
    const approvals = [];
    const { convergeCloudflare } = await import('./session.mjs');
    const t = { accountId: 'a'.repeat(32), zoneId: 'b'.repeat(32) };
    const observation = { target: t, existing: {}, absent: ['terraform_data.a'] };
    const deps = {
      ...s.deps,
      ui: {
        notice: s.deps.ui.notice,
        approve: async request => {
          approvals.push(request);
          return false;
        },
      },
      infrastructure: {
        variables: {},
        contract: { resources: { 'terraform_data.a': {} } },
        observer: () => ({ observe: async () => observation, plannedImports: () => [] }),
        prepare: async () => {},
        config: token => ({
          serviceHome: home,
          socketDirectory: '/run/pg',
          cliConfigFile: path.join(work, 'cli.tfrc'),
          tofuBinary,
          workingDirectory: work,
          token,
        }),
      },
    };
    await assert.rejects(convergeCloudflare({ deps, target: t }), /承認されなかった/u);
    assert.ok(!fs.existsSync(path.join(work, 'applied')), 'a refused approval never applies');
    assert.equal(approvals[0].id, 'cloudflare-change');
    assert.match(approvals[0].binding.planDigest, /^[a-f0-9]{64}$/u, 'the approval is bound to the saved Plan digest');
    assert.deepEqual(
      approvals[0].binding.authorPolicy,
      { id: '11111111-1111-4111-8111-111111111111', name: 'Shared author policy', conditionsSha256: 'c'.repeat(64) },
      'the existing exact Plan approval is also bound to the observed author-policy conditions',
    );
    assert.ok(approvals[0].details.some(line => line.includes('conditions sha256')));
    // an approval for one Plan never authorises a different one: the Plan changes after review and the digest differs
    const approvedDigest = approvals[0].binding.planDigest;
    fs.writeFileSync(path.join(work, 'variant'), '');
    deps.ui.approve = async request => request.binding.planDigest === approvedDigest;
    await assert.rejects(convergeCloudflare({ deps, target: t }), /承認されなかった/u);
    assert.ok(!fs.existsSync(path.join(work, 'applied')), 'a changed Plan is stopped under the lock and nothing is applied');
    fs.rmSync(path.join(work, 'variant'));
    deps.ui.approve = async request => request.binding.planDigest === approvedDigest;
    assert.equal(await convergeCloudflare({ deps, target: t }), 'APPLIED');
    assert.ok(fs.existsSync(path.join(work, 'applied')));
    assert.ok(hostLockFree(s.state));
    // The Frontend publication holds the host lock and declares the Worker routes under it: no second lock is taken (it would block).
    const { convergeCloudflareWith } = await import('./session.mjs');
    const underHeldLock = await deps.engine.withHostLock(deps.stateDirectory, lock => convergeCloudflareWith({ deps, target: t, lock }));
    assert.ok(['APPLIED', 'NOOP'].includes(underHeldLock));
    assert.ok(hostLockFree(s.state));
    const log = fs.readFileSync(path.join(work, 'tofu.log'), 'utf8');
    assert.ok(log.indexOf('plan') < log.indexOf('apply'), 'the saved plan is reviewed before apply');
    assert.doesNotMatch(log, /t{40}/u, 'the token is never an argument');
    fs.rmSync(path.join(work, 'applied'));
    let verification = 0;
    deps.cloudflare.verifyAuthorPolicy = async expected => {
      const observed = {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Shared author policy',
        conditionsSha256: verification++ === 0 ? 'c'.repeat(64) : 'd'.repeat(64),
      };
      if (expected && JSON.stringify(expected) !== JSON.stringify(observed)) throw new Error('author policy changed');
      return observed;
    };
    deps.ui.approve = async () => true;
    await assert.rejects(convergeCloudflare({ deps, target: t }), /author policy changed/u);
    assert.ok(!fs.existsSync(path.join(work, 'applied')), 'a policy change while approval was pending prevents apply');
    assert.ok(hostLockFree(s.state));
  } finally {
    s.cleanup();
  }
});

test('R5 end to end: initial Frontend publication, re-observation, separate grant approval, the existing owner-setup playbook, and handoff verification', async () => {
  const s = scenario('r5');
  try {
    // Operation 1: the Frontend is absent. Only the Frontend is published; no playbook runs and no owner grant is issued.
    const first = [];
    s.deps.ui.approve = async request => {
      first.push(request.id);
      return true;
    };
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(first, ['r5']);
    assert.equal(s.uploads.length, 1);
    assert.equal(s.calls().length, 0, 'the Frontend publication runs no owner-setup');
    assert.equal(s.readWorld().edge.frontendState, 'running');
    assert.equal(s.readWorld().host.database.ownerSetupCheckpoint.grantBindingSha256, null);

    s.deps.ui.approve = async () => false;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    s.deps.ui.approve = async () => true;
    s.deps.canRevealSecret = () => false;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.equal(s.calls().length, 0);
    s.deps.canRevealSecret = () => true;
    s.env.NO_HANDOFF = '1';
    assert.notEqual(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, 'no observed handoff must not be success');
    assert.equal(s.calls().length, 1);
    assert.ok(hostLockFree(s.state));
    delete s.env.NO_HANDOFF;

    assert.deepEqual(s.deps.revealed, []);
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    const calls = s.calls();
    assert.equal(calls.at(-1).stage, 'prepare-owner-activation.yml');
    assert.equal(calls.at(-1).locked, true);
    const [key] = s.deps.revealed;
    assert.match(key, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(
      calls.at(-1).vars.codexia_owner_setup_digest,
      (await import('node:crypto')).createHash('sha256').update(key).digest('hex'),
    );
    assert.ok(!JSON.stringify([calls, s.notices]).includes(key));
    await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.deepEqual(s.deps.revealed, [key]);
    assert.equal(calls.at(-1).vars.codexia_owner_setup_operation, 'owner-setup');
    assert.equal(s.readWorld().host.database.ownerSetupCheckpoint.grantBindingSha256 !== null, true);
    assert.ok(hostLockFree(s.state));
  } finally {
    s.cleanup();
  }
});

test('R5 only confirms the expected protected publication and the same installation and grant', async t => {
  const edgeFaults = {
    'ordinary backend appeared': world => {
      world.edge.backend = { name: 'codexia', version: '0.1.2', profile: 'full', apiEpoch: 1, standaloneOAuth: true };
    },
    'missing routes': world => {
      world.edge.routesReady = false;
    },
    'public protocol opened': world => {
      world.edge.publicProtocolEnabled = true;
    },
    'unconverged ingress': world => {
      world.edge.ingressConverged = false;
    },
  };
  const databaseFaults = {
    'different owner': world => {
      world.host.database.ownerBindingSha256 = `sha256:${h('f')}`;
    },
    'different Auth catalog under schema plan': world => {
      world.host.database.authSchemaSha256 = `sha256:${h('f')}`;
      world.host.database.schemaPlan = { auth: true, steps: 1 };
    },
    'different DB OID': world => {
      world.host.database.databaseOid = '789';
    },
    'different setup image': world => {
      world.host.database.setupImage = `ghcr.io/yohn-jp/codexia-backend@sha256:${h('b')}`;
    },
  };
  const grantFaults = {
    'grant replaced': world => {
      world.host.database.ownerSetupCheckpoint.grantBindingSha256 = h('f');
    },
    'grant missing': world => {
      delete world.host.database.ownerSetupCheckpoint.grantBindingSha256;
    },
    'marker missing': world => {
      world.host.database.ownerSetupCheckpoint.setupMarkerPresent = false;
    },
  };
  for (const phase of ['frontend', 'issue', 'resume', 'prepare']) {
    const faults = {
      ...edgeFaults,
      ...(phase !== 'frontend' ? databaseFaults : {}),
      ...(phase === 'resume' || phase === 'prepare' ? grantFaults : {}),
    };
    for (const [label, fault] of Object.entries(faults)) {
      await t.test(`${phase}: ${label}`, async () => {
        const s = scenario('r5');
        try {
          s.deps.ui.approve = async () => true;
          const release = await s.deps.acquireRelease();
          const world = s.readWorld();
          if (phase !== 'frontend')
            Object.assign(world.edge, {
              deployment: { versionId: 'v2' },
              frontendState: 'running',
              frontend: release.admission.frontend.identity,
            });
          if (phase === 'resume') {
            world.host.database.ownerSetupCheckpoint.grantBindingSha256 = h('a');
            world.host.backend = { state: 'absent' };
            world.host.topology.systemUnits.gateState = 'closed';
          }
          if (phase === 'prepare') {
            world.host.database.authState = 'unprepared';
            world.host.database.ownerSetupCheckpoint.grantBindingSha256 = h('a');
          }
          fs.writeFileSync(s.env.WORLD, JSON.stringify(world));
          const observe = s.deps.ports.observe;
          s.deps.ports.observe = async options => {
            const observed = await observe(options);
            if (phase === 'frontend' ? s.uploads.length : s.calls().length) fault(observed);
            return observed;
          };
          assert.notEqual(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
          assert.equal(s.uploads.length, phase === 'frontend' ? 1 : 0);
          assert.equal(s.calls().length, phase === 'frontend' ? 0 : 1);
          assert.deepEqual(s.deps.revealed, []);
          assert.ok(hostLockFree(s.state));
        } finally {
          s.cleanup();
        }
      });
    }
  }
});

test('R5 does not reuse an issued-grant publication when its protection or certified installation cannot be verified', async t => {
  const faults = {
    'missing routes': world => {
      world.edge.routesReady = false;
    },
    'public protocol opened': world => {
      world.edge.publicProtocolEnabled = true;
    },
    'malformed grant binding': world => {
      world.host.database.ownerSetupCheckpoint.grantBindingSha256 = 'unknown';
    },
    'missing marker': world => {
      world.host.database.ownerSetupCheckpoint.setupMarkerPresent = false;
    },
    'wrong setup image': world => {
      world.host.database.setupImage = `ghcr.io/yohn-jp/codexia-backend@sha256:${h('b')}`;
    },
    'unknown DB OID': world => {
      delete world.host.database.databaseOid;
    },
  };
  for (const [label, fault] of Object.entries(faults)) {
    await t.test(label, async () => {
      const s = scenario('r5');
      try {
        const release = await s.deps.acquireRelease();
        const world = s.readWorld();
        Object.assign(world.edge, {
          deployment: { versionId: 'v2' },
          frontendState: 'running',
          frontend: release.admission.frontend.identity,
        });
        world.host.database.ownerSetupCheckpoint.grantBindingSha256 = h('a');
        fault(world);
        fs.writeFileSync(s.env.WORLD, JSON.stringify(world));
        s.deps.ui.approve = () => assert.fail('unverified handoff needs reobservation, not a new grant approval');
        assert.notEqual(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
        assert.deepEqual(s.readWorld(), world);
        assert.equal(s.calls().length, 0);
        assert.equal(s.uploads.length, 0);
        assert.deepEqual(s.deps.revealed, []);
      } finally {
        s.cleanup();
      }
    });
  }
});

test('R5 resumes only the setup-only API publication after an interrupted issuance and never reveals the key again', async () => {
  const s = scenario('r5');
  try {
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    // The grant digest was stored, then the setup-only API failed to start or publish.
    const interrupted = s.readWorld();
    interrupted.host.database.ownerSetupCheckpoint = { setupMarkerPresent: true, grantBindingSha256: 'a'.repeat(64) };
    interrupted.host.backend = { state: 'absent' };
    interrupted.host.topology.systemUnits = { gateState: 'closed' };
    fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(interrupted));

    const requests = [];
    s.deps.multiStage = true;
    s.deps.ui.approve = async request => {
      requests.push(request);
      return true;
    };
    const withoutCheckpoint = s.readWorld();
    delete withoutCheckpoint.host.database.ownerSetupCheckpoint;
    fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(withoutCheckpoint));
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.UNKNOWN);
    assert.deepEqual(requests, []);
    assert.ok(s.notices.some(line => /OWNER_SETUP_CHECKPOINT_UNKNOWN/u.test(line)));
    fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(interrupted));
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(
      requests.map(request => request.id),
      ['r5-owner-publish'],
    );
    const details = requests[0].details.join('\n');
    assert.match(details, /発行済みの登録キーは再表示しません/u);
    assert.doesNotMatch(details, /grant を発行する|grant の発行|キーを一度だけ表示する/u);
    const { vars } = s.calls().at(-1);
    assert.equal(vars.codexia_owner_setup_operation, 'owner-setup-resume');
    assert.equal(vars.codexia_owner_setup_digest, undefined);
    assert.deepEqual(s.deps.revealed, []);
    assert.equal(s.readWorld().host.backend.state, 'setup');
    assert.ok(hostLockFree(s.state));
  } finally {
    s.cleanup();
  }
});

test('an expired enrollment grant stops with the separately approved reissue and never issues a key by itself', async () => {
  const s = scenario('r5');
  try {
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    const expired = s.readWorld();
    expired.host.database = { ...expired.host.database, authState: 'recovery', ownerGrant: 'expired' };
    fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(expired));
    const calls = s.calls().length;
    assert.notEqual(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK);
    const output = s.notices.join('\n');
    assert.match(output, /OWNER_GRANT_EXPIRED/u);
    assert.match(output, /--inspect ghcr\.io\/\S+@sha256:[a-f0-9]{64}/u);
    assert.match(output, /--replace-explicitly-approved/u);
    assert.equal(s.calls().length, calls);
    assert.deepEqual(s.deps.revealed, []);
  } finally {
    s.cleanup();
  }
});

test('an unrecoverable probe secret names the exact token and grant; a usable or unidentified one does not', async () => {
  const address = 'cloudflare_zero_trust_access_service_token.purpose["probe"]';
  for (const [secret, identified, probeObservationFailed] of [
    [undefined, true],
    [undefined, true, true],
    ['probe-secret', true],
    [undefined, false],
  ]) {
    const s = scenario('r4');
    try {
      r4Infrastructure(s, {
        outputs: { ...outputsOf, service_token_credentials: { probe: { client_id: 'probe-id', client_secret: secret } } },
      });
      const { observer } = s.deps.infrastructure;
      s.deps.infrastructure.observer = token => ({
        ...observer(token),
        observe: async target => {
          const observation = await observer(token).observe(target);
          if (identified) observation.existing[address] = 'token-1';
          return observation;
        },
      });
      s.deps.probeTokenAddress = address;
      s.deps.resumeCommand = ({ probeRepair } = {}) =>
        `sudo /usr/bin/codexia-bootstrap run${probeRepair ? ` --allow-rotate '${address}'` : ''}`;
      s.deps.ui.approve = async () => true;
      s.env.SETUP_IMAGE = (await s.deps.acquireRelease()).admission.certificate.image;
      const observe = s.deps.observeWorld;
      s.deps.observeWorld = async () => {
        const observed = await observe();
        if (observed.host.H === 'ready') {
          if (probeObservationFailed) throw new NeedsAction('PROBE_REPAIR_REQUIRED', 'probe secret unavailable', '資格を確認');
          observed.edge.routesReady = false;
        }
        return observed;
      };
      const status = await runLocalBootstrap({ command: 'run', deps: s.deps });
      const output = s.notices.join('\n');
      const unrecoverable = !secret && identified;
      assert.equal(status, unrecoverable ? EXIT.NEEDS_ACTION : EXIT.UNKNOWN, output);
      assert.equal(output.includes(`--allow-rotate '${address}'`), unrecoverable, output);
      assert.doesNotMatch(output, /新しい VM へ建て直してください/u);
      assert.doesNotMatch(output, /probe-secret|tunnel-secret-token/u);
    } finally {
      s.cleanup();
    }
  }
});

// ---- Adopting an existing Cloudflare Tunnel (R4): base → settle → import → connector, with the real engine functions ----
// Real: session, engine (Admission, Preflight, host lock, settle), Cloudflare observer, OpenTofu import/plan/output
// transactions and the connector installation. Substituted at the process boundary: `ansible-playbook`, `tofu` (a stateful
// stand-in keeping its State in the working directory) and the Cloudflare REST API (a fake `fetch`).
const adoptRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../');
const adoptJson = name => JSON.parse(fs.readFileSync(path.join(adoptRoot, 'deploy/cloudflare', `${name}.json`), 'utf8'));
const ADOPT = {
  account: 'a'.repeat(32),
  zone: 'b'.repeat(32),
  tunnel: '11111111-2222-4333-8444-555555555555',
  author: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  product: 'codexia.example.test',
  management: 'ssh.example.test',
  repo: 1450072993,
};

function existingCloudflareWorld() {
  const probes = adoptJson('identity-probes');
  const publics = adoptJson('public-protocol-paths');
  const ui = adoptJson('ui-routes');
  const cname = { type: 'CNAME', content: `${ADOPT.tunnel}.cfargotunnel.com`, proxied: true };
  const apps = [
    { id: 'app-product', domain: ADOPT.product, type: 'self_hosted' },
    { id: 'app-management', domain: ADOPT.management, type: 'self_hosted' },
    ...Object.keys(probes).map(key => ({ id: `app-probe-${key}`, domain: `${ADOPT.product}${probes[key].path}`, type: 'self_hosted' })),
    ...Object.keys(publics).map(key => ({
      id: `app-public-${key}`,
      domain: `${ADOPT.product}${publics[key].path}`,
      type: 'self_hosted',
      name: publics[key].name,
      tags: [`codexia-${ADOPT.repo}`],
      policies: [{ id: 'pol-public' }],
    })),
  ];
  const routes = [
    ...ui.routes.map(item => ({ script: 'codexia-frontend', pattern: `${ADOPT.product}${item}` })),
    ...ui.originRoutes.map(item => ({ script: null, pattern: `${ADOPT.product}${item}` })),
  ].map((route, index) => ({ id: `route-${index}`, ...route }));
  return {
    tunnels: [{ id: ADOPT.tunnel, name: 'codexia', config_src: 'cloudflare', deleted_at: null }],
    tags: [{ name: `codexia-${ADOPT.repo}` }],
    policies: [
      { id: 'pol-probe', name: `Codexia ${ADOPT.repo} identity-probe` },
      { id: 'pol-ssh', name: `Codexia SSH (${ADOPT.repo})` },
      { id: 'pol-public', name: `Codexia ${ADOPT.repo} public-protocol`, decision: 'bypass' },
      { id: ADOPT.author, name: 'Shared author policy' },
    ],
    apps,
    workers: [{ id: 'worker-1', name: 'codexia-frontend', subdomain: { enabled: false, previews_enabled: false } }],
    routes,
    tokens: [{ id: 'tok-probe', name: `codexia-${ADOPT.repo}-probe` }],
    dns: {
      [ADOPT.product]: [{ id: 'dns-product', name: ADOPT.product, ...cname }],
      [ADOPT.management]: [{ id: 'dns-management', name: ADOPT.management, ...cname }],
    },
  };
}

const adoptFetch = data => async url => {
  const u = new URL(url);
  const p = u.pathname.replace('/client/v4', '');
  const body = items =>
    new Response(JSON.stringify({ success: true, errors: [], messages: [], result: items, result_info: { page: 1, total_pages: 1 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const map = {
    [`/accounts/${ADOPT.account}/cfd_tunnel`]: data.tunnels,
    [`/accounts/${ADOPT.account}/access/tags`]: data.tags,
    [`/accounts/${ADOPT.account}/access/policies`]: data.policies,
    [`/accounts/${ADOPT.account}/access/apps`]: data.apps,
    [`/accounts/${ADOPT.account}/workers/workers`]: data.workers,
    [`/accounts/${ADOPT.account}/access/service_tokens`]: data.tokens,
    [`/zones/${ADOPT.zone}/workers/routes`]: data.routes,
  };
  if (p in map) return body(map[p]);
  if (p === `/zones/${ADOPT.zone}/dns_records`) return body(data.dns[u.searchParams.get('name')] ?? []);
  return new Response('{}', { status: 404 });
};

const statefulTofu = `#!${process.execPath}
const fs = require('node:fs');
const cwd = process.cwd(); const args = process.argv.slice(2); const file = cwd + '/fake-state.json';
const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { serial: 0, resources: [] });
fs.appendFileSync(cwd + '/tofu.log', args.join(' ') + '\\n');
if (args[0] === 'init') process.exit(0);
if (args[0] === 'state' && args[1] === 'pull') { const state = read(); process.stdout.write(state.resources.length ? JSON.stringify({ ...state, serial: state.serial || 1 }) : ''); process.exit(0); }
if (args[0] === 'import') {
  const [address, id] = args.slice(-2); const match = /^([a-z0-9_]+)\\.([A-Za-z0-9_-]+)(?:\\["(.*)"\\]|\\[(\\d+)\\])?$/.exec(address); const state = read();
  state.resources.push({ mode: 'managed', type: match[1], name: match[2], instances: [{ ...(match[3] !== undefined ? { index_key: match[3] } : match[4] !== undefined ? { index_key: Number(match[4]) } : {}), attributes: { id: id.split('/').at(-1) } }] });
  fs.writeFileSync(file, JSON.stringify(state)); process.exit(0);
}
if (args[0] === 'plan') process.exit(0);
if (args[0] === 'output') { process.stdout.write(fs.readFileSync(cwd + '/outputs.json', 'utf8')); process.exit(0); }
process.exit(1);
`;

test('adopting an existing Tunnel: base → settle → approved import of the observed resources → connector from the State credential, through the real engine', async () => {
  const s = scenario('r4');
  s.env.SETUP_IMAGE = `ghcr.io/yohn-jp/codexia-backend@sha256:${'f'.repeat(64)}`; // the converged base leaves the Owner-setup precondition for the next route
  try {
    const home = path.join(s.dir, 'home');
    const creds = path.join(home, '.config/codexia-opentofu');
    fs.mkdirSync(creds, { recursive: true, mode: 0o700 });
    for (const name of ['state.pgpass', 'state.passphrase']) fs.writeFileSync(path.join(creds, name), 'secret\n', { mode: 0o600 });
    const work = path.join(s.dir, 'hcl');
    fs.mkdirSync(work);
    const tofuBinary = path.join(work, 'tofu');
    fs.writeFileSync(tofuBinary, statefulTofu, { mode: 0o700 });
    fs.writeFileSync(
      path.join(work, 'outputs.json'),
      JSON.stringify({
        tunnel_id: { value: ADOPT.tunnel },
        tunnel_token: { value: 'tunnel-secret-token' },
        service_token_credentials: { value: { probe: { client_id: 'probe-id', client_secret: 'probe-secret' } } },
      }),
    );
    const world = existingCloudflareWorld();
    const variables = {
      repository_id: ADOPT.repo,
      author_policy_id: ADOPT.author,
      product_hostname: ADOPT.product,
      management_hostname: ADOPT.management,
      tunnel_name: 'codexia',
      worker_name: 'codexia-frontend',
      service_token_purposes: ['probe'],
    };
    const contract = loadContract();
    const config = {
      serviceHome: home,
      socketDirectory: '/run/pg',
      cliConfigFile: path.join(work, 'cli.tfrc'),
      tofuBinary,
      workingDirectory: work,
    };
    s.deps.cloudflare.select = async () => ({ accountId: ADOPT.account, zoneId: ADOPT.zone });
    s.deps.infrastructure = {
      variables: {},
      contract,
      prepare: async () => {},
      config: token => ({ ...config, token }),
      connectorPin: { version: '2026.11.0', sha256: h('1'), unitSha256: h('2') },
      observer: token => ({
        observe: createCloudflareObserver({
          token,
          fetch: adoptFetch(world),
          contract,
          hcl: { directory: path.join(adoptRoot, 'deploy/opentofu/cloudflare') },
          variables,
        }).observe,
        plannedImports: ({ observation, state }) => plannedImports({ observation, state, contract }),
      }),
    };
    s.deps.rememberProbe = probe => {
      s.probe = probe;
    };
    s.deps.engine = { ...s.deps.engine, readSensitiveOutputs };
    const approvals = [];
    s.deps.ui.approve = async request => {
      approvals.push(request);
      return true;
    };
    const status = await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.equal(status, EXIT.OK, s.notices.join('\n'));
    // base then connector, in order; the connector runs under the host lock with the State's credential, delivered by file
    assert.deepEqual(
      s.calls().map(call => call.stage),
      ['bootstrap', 'connector'],
    );
    assert.equal(s.calls()[1].locked, true);
    assert.equal(s.calls()[1].vars.codexia_connector_token, 'tunnel-secret-token');
    assert.deepEqual(s.probe, { clientId: 'probe-id', clientSecret: 'probe-secret' });
    // the import is its own approval, bound to exactly the observed resources, and every one was imported through `tofu import`
    assert.deepEqual(
      approvals.map(request => request.id),
      ['r4', 'cloudflare-adopt', 'connector-install'],
    );
    const adopt = approvals.find(request => request.id === 'cloudflare-adopt');
    assert.ok(adopt.binding.imports.some(item => item.includes(ADOPT.tunnel)));
    const log = fs.readFileSync(path.join(work, 'tofu.log'), 'utf8').split('\n').filter(Boolean);
    const imported = log.filter(line => line.startsWith('import'));
    assert.equal(imported.length, adopt.binding.imports.length);
    assert.ok(imported.some(line => line.endsWith(`${ADOPT.account}/${ADOPT.tunnel}`)));
    assert.ok(
      log.some(line => line.startsWith('plan')),
      'the residual difference is planned (and found converged)',
    );
    assert.ok(!log.some(line => line.startsWith('apply')), 'adopting existing resources applies nothing');
    assert.doesNotMatch(log.join('\n'), /tunnel-secret-token/u);
    assert.ok(hostLockFree(s.state));
    // Re-observe and re-run through the real session and engine, approving everything that is asked (no denial involved).
    // The adopted Cloudflare resources and the connector are already converged, so the next operation is the Owner route R5.
    const tofuLogBefore = fs.readFileSync(path.join(work, 'tofu.log'), 'utf8');
    const callsBefore = s.calls().length;
    const approvalsBefore = approvals.length;
    s.notices.length = 0;
    s.deps.ui.approve = async request => {
      approvals.push(request);
      return true;
    };
    const rerun = await runLocalBootstrap({ command: 'run', deps: s.deps });
    const rerunText = s.notices.join('\n');
    assert.equal(rerun, EXIT.OK, rerunText);
    assert.match(rerunText, /経路: R5 /u, 'the converged host moves on to the next route instead of repeating R4');
    assert.match(rerunText, /結果: VERIFIED/u);
    assert.match(rerunText, /次の段階は新しい実観測と別承認で開始する/u, 'the following operation stays separately approved');
    assert.deepEqual(
      approvals.slice(approvalsBefore).map(request => request.id),
      ['r5'],
      'only the R5 stage approval is requested: no R4, cloudflare-adopt or connector-install',
    );
    assert.equal(s.calls().length, callsBefore, 'no Ansible stage (base, connector) is placed again');
    assert.equal(
      fs.readFileSync(path.join(work, 'tofu.log'), 'utf8'),
      tofuLogBefore,
      'no re-import, plan or apply runs against the converged State',
    );
    assert.ok(hostLockFree(s.state));
  } finally {
    s.cleanup();
  }
});

test('R5 routes every owner, writer, Frontend and grant observation to an operation the engine accepts', async () => {
  // The Auth schema requires an issued grant ID for every consumed grant. A=unprepared with a missing binding is
  // inconsistent evidence: it must not authorize publication, preparation or activation.
  const idle = '0:::0';
  const publish = '0:r5::1';
  const unknownGrant = '3:::0';
  const registered = ['0:r5-prepare-activation:prepare-activation:0', '0:r6:deploy:0', idle];
  const owner = (B, grant) => {
    if (grant === 'none') return ['0:r5-owner-setup:owner-setup:0', idle, idle];
    if (grant === 'missing') return [unknownGrant, unknownGrant, unknownGrant];
    // An issued grant is republished, under its own approval, only while the setup-only API is down.
    return B === 'absent' ? ['0:r5-owner-publish:owner-setup-resume:0', idle, idle] : [idle, idle, idle];
  };
  for (const A of ['pending', 'unprepared'])
    for (const B of ['absent', 'setup'])
      for (const F of ['absent', 'older', 'certified'])
        for (const grant of ['none', 'issued', 'missing']) {
          const s = scenario('r5');
          try {
            const world = s.readWorld();
            const { identity } = (await s.deps.acquireRelease()).admission.frontend;
            world.host.database.authState = A;
            if (grant === 'issued') world.host.database.ownerSetupCheckpoint.grantBindingSha256 = 'a'.repeat(64);
            if (grant === 'missing') delete world.host.database.ownerSetupCheckpoint.grantBindingSha256;
            if (B === 'absent') {
              world.host.backend = { state: 'absent' };
              world.host.topology.systemUnits.gateState = 'closed';
            }
            if (F !== 'absent')
              Object.assign(world.edge, {
                deployment: { versionId: 'v1' },
                frontendState: 'running',
                frontend: F === 'older' ? { ...identity, version: '0.1.1' } : identity,
              });
            fs.writeFileSync(s.env.WORLD, JSON.stringify(world));
            const inconsistent = A === 'unprepared' && grant !== 'issued';
            const next = A === 'unprepared' ? registered : owner(B, grant);
            for (const expected of (inconsistent
              ? [unknownGrant, unknownGrant, unknownGrant]
              : F === 'certified'
                ? next
                : [publish, ...next]
            ).slice(0, 3)) {
              const approvals = [];
              s.deps.ui.approve = approvePlan(s, approvals);
              const calls = s.calls().length;
              const uploads = s.uploads.length;
              const status = await runLocalBootstrap({ command: 'run', deps: s.deps });
              const ran = s
                .calls()
                .slice(calls)
                .map(call => call.vars.codexia_owner_setup_operation ?? call.stage);
              assert.equal(
                `${status}:${approvals.map(request => request.id)}:${ran}:${s.uploads.length - uploads}`,
                expected,
                `${A} ${B} ${F} ${grant}: ${s.notices.join('\n')}`,
              );
            }
          } finally {
            s.cleanup();
          }
        }
});

test('R5 recovers a lost Frontend after registration and continues to activation in the same run', async () => {
  const s = scenario('r5');
  try {
    const world = s.readWorld();
    world.host.database.authState = 'unprepared';
    world.host.database.ownerSetupCheckpoint.grantBindingSha256 = 'a'.repeat(64);
    fs.writeFileSync(s.env.WORLD, JSON.stringify(world));
    const approvals = [];
    s.deps.ui.approve = approvePlan(s, approvals);
    s.deps.multiStage = true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(
      approvals.map(request => request.id),
      ['r5', 'r5-prepare-activation', 'r6'],
    );
    assert.deepEqual(s.deps.revealed, []);
  } finally {
    s.cleanup();
  }
});

test('an activation-ready owner with a clean Backend slot can republish the certified Frontend and enter R6', async t => {
  for (const frontend of ['absent', 'older']) {
    await t.test(frontend, async () => {
      const s = scenario('r5');
      try {
        const world = s.readWorld();
        const { identity } = (await s.deps.acquireRelease()).admission.frontend;
        world.host.database.authState = 'ready';
        world.host.database.settingsSha256 = 'd'.repeat(64);
        world.host.database.ownerSetupCheckpoint.grantBindingSha256 = 'a'.repeat(64);
        world.host.backend = { state: 'absent' };
        world.host.topology.systemUnits.gateState = 'closed';
        if (frontend === 'older')
          Object.assign(world.edge, {
            deployment: { versionId: 'v1' },
            frontendState: 'running',
            frontend: { ...identity, version: '0.1.1' },
          });
        const owner = JSON.stringify(world.host.database);
        fs.writeFileSync(s.env.WORLD, JSON.stringify(world));
        const approvals = [];
        s.deps.ui.approve = approvePlan(s, approvals);
        s.deps.multiStage = true;
        assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
        assert.deepEqual(
          approvals.map(request => request.id),
          ['r5', 'r6'],
        );
        assert.equal(s.uploads.length, 1);
        assert.deepEqual(s.deps.revealed, []);
        assert.deepEqual(
          s.calls().map(call => call.stage),
          ['deploy'],
        );
        assert.equal(JSON.stringify(s.readWorld().host.database), owner);
      } finally {
        s.cleanup();
      }
    });
  }
});

test('a registered owner with an empty work database recovers missing protected routes without repeating host or owner setup', async t => {
  for (const authState of ['ready', 'unprepared']) {
    for (const empty of [
      true,
      false,
      undefined,
      'changed-after-approval',
      'connector-absent',
      'grant-unknown',
      'owner-unknown',
      'connector-absent-nonempty',
      'open-gate',
      'setup-writer',
      'running-nonempty',
      'running-unknown',
    ]) {
      await t.test(`${authState}/${String(empty)}`, async () => {
        const s = scenario('r5');
        try {
          const world = s.readWorld();
          world.host.database.authState = authState;
          if (authState === 'ready') world.host.database.settingsSha256 = 'd'.repeat(64);
          world.host.database.ownerSetupCheckpoint.grantBindingSha256 = empty === 'grant-unknown' ? null : 'a'.repeat(64);
          world.host.database.authoringEmpty = [
            'changed-after-approval',
            'connector-absent',
            'grant-unknown',
            'owner-unknown',
            'open-gate',
            'setup-writer',
          ].includes(empty)
            ? true
            : ['connector-absent-nonempty', 'running-nonempty'].includes(empty)
              ? false
              : empty === 'running-unknown'
                ? undefined
                : empty;
          if (['connector-absent', 'connector-absent-nonempty', 'setup-writer', 'running-nonempty', 'running-unknown'].includes(empty))
            world.host.H = 'partial';
          if (empty === 'owner-unknown') world.host.database.ownerBindingSha256 = null;
          world.host.backend = empty === 'setup-writer' ? { state: 'setup', containerSha256: 'c'.repeat(64) } : { state: 'absent' };
          world.host.topology.hostReadyExceptConnector = true;
          world.host.topology.systemUnits.gateState = ['open-gate', 'setup-writer'].includes(empty) ? 'open' : 'closed';
          world.edge.routesReady = false;
          if (['running-nonempty', 'running-unknown'].includes(empty)) {
            world.edge.frontendState = 'running';
            world.edge.routesReady = empty === 'running-nonempty';
            world.edge.deployment = { versionId: 'retained' };
            world.edge.frontend = (await s.deps.acquireRelease()).admission.frontend.identity;
          }
          const database = structuredClone(world.host.database);
          fs.writeFileSync(s.env.WORLD, JSON.stringify(world));
          r4Infrastructure(s, { outputs: outputsOf });
          const approvals = [];
          let infrastructureCalls = 0;
          s.deps.engine.changeInfrastructure = async () => {
            infrastructureCalls++;
            return { status: 'NOOP' };
          };
          s.deps.ui.approve = async request => {
            approvals.push(request);
            if (request.id === 'r4' && empty === 'changed-after-approval') {
              const changed = s.readWorld();
              changed.host.database.authoringEmpty = false;
              fs.writeFileSync(s.env.WORLD, JSON.stringify(changed));
            }
            return true;
          };
          s.deps.multiStage = true;
          const result = await runLocalBootstrap({ command: 'run', deps: s.deps });
          if (empty === true || empty === 'connector-absent') {
            assert.equal(result, EXIT.OK, s.notices.join('\n'));
            assert.deepEqual(
              approvals.map(request => request.id),
              authState === 'ready'
                ? ['r4', 'connector-install', 'r5', 'r6']
                : ['r4', 'connector-install', 'r5', 'r5-prepare-activation', 'r6'],
            );
            assert.deepEqual(
              s.calls().map(call => call.stage),
              authState === 'ready' ? ['connector', 'deploy'] : ['connector', 'prepare-owner-activation.yml', 'deploy'],
            );
            assert.equal(s.uploads.length, 1);
            assert.deepEqual(s.deps.revealed, []);
            assert.deepEqual(
              s.readWorld().host.database,
              authState === 'ready' ? database : { ...database, authState: 'ready', settingsSha256: 'd'.repeat(64) },
            );
            assert.equal(infrastructureCalls, 1);
          } else {
            assert.notEqual(result, EXIT.OK, s.notices.join('\n'));
            if (['running-nonempty', 'running-unknown'].includes(empty)) assert.deepEqual(approvals, []);
            assert.equal(infrastructureCalls, 0);
            assert.deepEqual(s.calls(), []);
            assert.deepEqual(s.uploads, []);
            assert.deepEqual(s.deps.revealed, []);
          }
        } finally {
          s.cleanup();
        }
      });
    }
  }
});

test('R5 with the registration API already published asks nothing and says to register', async () => {
  const s = scenario('r5');
  try {
    s.deps.ui.approve = async () => true;
    // publish the Frontend, then issue the grant and open the setup-only API
    for (let run = 0; run < 2; run++) assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK);
    const calls = s.calls().length;
    s.deps.ui.approve = async () => assert.fail('a published registration API is not approved again');
    for (const command of ['plan', 'run']) {
      s.notices.length = 0;
      assert.equal(await runLocalBootstrap({ command, deps: s.deps }), EXIT.OK, s.notices.join('\n'));
      const output = s.notices.join('\n');
      assert.match(output, /登録専用 API は公開済み/u);
      assert.match(output, /console\/setup/u);
      assert.doesNotMatch(output, /再公開しました/u);
    }
    assert.equal(s.calls().length, calls);
    assert.equal(s.deps.revealed.length, 1, 'the key is neither issued nor shown again');
  } finally {
    s.cleanup();
  }
});

test('a refused update reports the service it observed running, not one that never started', async () => {
  const s = scenario('r8');
  try {
    s.deps.summaryFacts = () => ({ origin: 'https://example.test' });
    s.deps.ui.approve = async () => false;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    const output = s.notices.join('\n');
    assert.match(output, /利用 URL: https:\/\/example\.test（実行開始時の観測では通常 Backend が稼働中。この実行では変更していない）/u);
    assert.match(output, /通常 Backend の更新/u);
    assert.doesNotMatch(output, /通常利用は未開始|通常 Backend の有効化/u);
    assert.equal(s.calls().length, 0);

    // A change applied before the refusal (the staged Auth settings) is not reported as nothing changed.
    s.notices.length = 0;
    s.deps.stageAuthSettings = async () => 'staged';
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.match(s.notices.join('\n'), /通常 Backend が稼働中。現在の状態は再観測で確認する/u);
    assert.doesNotMatch(s.notices.join('\n'), /この実行では変更していない/u);

    // Nothing observed: neither running nor never started is claimed.
    s.notices.length = 0;
    delete s.deps.stageAuthSettings;
    s.deps.observeWorld = async () => {
      throw new Error('unobservable');
    };
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.FAILED);
    assert.match(s.notices.join('\n'), /稼働状態は未確認。再観測して確認する/u);
    assert.doesNotMatch(s.notices.join('\n'), /通常利用は未開始/u);
  } finally {
    s.cleanup();
  }
});

test('R5 preparation cannot verify an open gate or admit the next activation', async () => {
  const s = scenario('r5');
  try {
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    const registered = s.readWorld();
    registered.host.database.authState = 'unprepared';
    fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(registered));
    const observe = s.deps.observeWorld;
    s.deps.observeWorld = s.deps.ports.observe = async (...args) => {
      const observed = await observe(...args);
      if (observed.host.database.authState === 'ready') observed.host.topology.systemUnits.gateState = 'open';
      return observed;
    };
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.UNKNOWN, s.notices.join('\n'));
    assert.notEqual(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK);
    assert.deepEqual(
      s.calls().map(call => call.vars.codexia_owner_setup_operation),
      ['owner-setup', 'prepare-activation'],
    );
  } finally {
    s.cleanup();
  }
});

test('after the owner registers (A=unprepared) the same entry prepares activation under its own approval, never re-issues a grant, then reaches R6', async () => {
  const s = scenario('r5');
  try {
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n')); // Frontend publication
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n')); // owner-setup (grant handoff)
    assert.deepEqual(
      s.calls().map(call => call.vars.codexia_owner_setup_operation),
      ['owner-setup'],
    );

    // The Owner registers over the setup-only HTTPS route: the host now observes a consumed grant with exactly one owner (A=unprepared).
    const registered = s.readWorld();
    registered.host.database.authState = 'unprepared';
    fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(registered));
    const ids = [];
    let planned = null;
    s.deps.ui.approve = async request => {
      ids.push(request.id);
      planned ??= request;
      return false;
    };
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.deepEqual(ids, ['r5-prepare-activation'], 'a registered owner gets the preparation gate, not the grant issuing gate');
    assert.equal(s.calls().length, 1, 'declining runs nothing');
    assert.ok(
      !s.notices.some(line => /--owner-age-recipient/u.test(line) && /停止\[OWNER_RECIPIENT\]/u.test(line)),
      'no recipient is asked for',
    );

    // An approval of the owner-setup gate cannot be replayed for the preparation.
    s.deps.ui.approve = createGrantApprover([`r5-owner-setup@${approvalDigest('r5-owner-setup', planned.binding)}`], { notice: () => {} });
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.equal(s.calls().length, 1);

    // The approval of the preparation is bound to its issued R5 window: replayed after the window it is refused and nothing runs.
    const at = Date.now() + 61 * 60_000;
    s.deps.clock = () => new Date(at);
    s.deps.ui.approve = createGrantApprover([`r5-prepare-activation@${approvalDigest('r5-prepare-activation', planned.binding)}`], {
      notice: () => {},
    });
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.equal(s.calls().length, 1, 'an expired R5 approval changes nothing');
    assert.ok(fs.existsSync(path.join(s.state, 'r5-approval-window.json')), 'the renewed window is kept for the next approval');

    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.ok(!fs.existsSync(path.join(s.state, 'r5-approval-window.json')), 'a consumed R5 window is not kept');
    const calls = s.calls();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].vars.codexia_owner_setup_operation, 'prepare-activation');
    assert.equal(calls[1].vars.codexia_owner_setup_edge_approved, false);
    assert.equal(calls[1].vars.codexia_owner_setup_age_recipient, undefined, 'no grant recipient: nothing is issued');
    assert.equal(calls[1].locked, true);
    assert.equal(s.readWorld().host.database.authState, 'ready');
    assert.equal(s.readWorld().host.backend.state, 'absent');
    assert.ok(hostLockFree(s.state));

    // Re-run on the prepared host: observed A=ready/B=absent is R6, never R5 again, and a second prepare never runs.
    const ids2 = [];
    const requests = [];
    let now = at;
    s.deps.clock = () => new Date(now);
    s.deps.ui.approve = async request => {
      ids2.push(request.id);
      requests.push(request);
      return false;
    };
    s.notices.length = 0;
    await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.deepEqual(ids2, ['r6'], s.notices.join('\n'));
    assert.equal(s.calls().length, 2);

    // The approval is bound to the issued window: after it expires the old non-interactive grant is refused, nothing runs,
    // and the new window (a new digest) is reused rather than regenerated on the next run.
    const grant = request => createGrantApprover([`r6@${approvalDigest('r6', request.binding)}`], { notice: () => {} });
    now += 61 * 60_000;
    s.deps.ui.approve = grant(requests[0]);
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.equal(s.calls().length, 2, 'an expired approval changes nothing');
    s.deps.ui.approve = async request => {
      requests.push(request);
      return false;
    };
    await runLocalBootstrap({ command: 'run', deps: s.deps });
    now += 10 * 60_000;
    await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.notDeepEqual(requests[1].binding, requests[0].binding, 'a renewed window needs a new approval');
    assert.deepEqual(requests[2].binding, requests[1].binding, 'a live window is reused, not regenerated');

    // R6 under its own approval activates the certified Backend once; a re-run neither prepares, issues nor deploys again.
    s.deps.ui.approve = grant(requests[2]);
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(
      s.calls().map(call => call.stage),
      ['prepare-owner-activation.yml', 'prepare-owner-activation.yml', 'deploy'],
    );
    assert.equal(s.readWorld().host.backend.state, 'running');
    assert.ok(!fs.existsSync(path.join(s.state, 'r6-approval-window.json')), 'a consumed window is not kept');
    s.notices.length = 0;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.equal(s.calls().length, 3, 'the activated installation never returns to registration or activation');
    assert.ok(hostLockFree(s.state));
  } finally {
    s.cleanup();
  }
});

test('per-path Access resources are migrated only under the public-protocol approval, which lists every deletion', async () => {
  const retired = [
    'cloudflare_zero_trust_access_application.public_protocol["mcp"]',
    'cloudflare_zero_trust_access_policy.public_protocol[0]',
  ];
  const asked = [];
  const converged = [];
  const deps = {
    enablePublicProtocol: false,
    lifecycle: undefined,
    ui: {
      approve: async request => {
        asked.push(request);
        return false;
      },
    },
    protocol: { paths: () => ['/mcp'], request: () => converged.push('requested') },
  };
  const target = { accountId: 'a', zoneId: 'z' };
  for (const input of [
    { command: 'run', enablePublicProtocol: false },
    { command: 'plan', enablePublicProtocol: true },
  ]) {
    deps.enablePublicProtocol = input.enablePublicProtocol;
    await assert.rejects(migratePublicProtocol({ deps, target, command: input.command, retired }), { code: 'PUBLIC_PATH_MIGRATION' });
  }
  assert.equal(asked.length, 0);
  deps.enablePublicProtocol = true;
  await assert.rejects(migratePublicProtocol({ deps, target, command: 'run', retired }), { code: 'NOT_APPROVED' });
  assert.deepEqual(
    asked.map(request => request.id),
    ['public-protocol'],
  );
  for (const address of retired) assert.ok(asked[0].details.includes(`削除: ${address}`), address);
  assert.deepEqual(converged, []);

  // With a State too, the approval names real resources: the same name under another id stops before any import or plan.
  Object.assign(deps, {
    ui: { approve: async () => true, notice: () => {} },
    cloudflare: { token: async () => 'token' },
    infrastructure: {
      variables: {},
      prepare: async () => {},
      prepared: async () => {},
      observer: () => ({ observe: async () => ({ existing: { [retired[0]]: 'app-recreated' }, absent: [] }) }),
      config: () => ({}),
    },
    engine: {
      withHostLock: async (_directory, body) => body({}),
      importObservedResources: async () => assert.fail('nothing may be imported'),
      changeInfrastructure: async () => assert.fail('nothing may be deleted'),
    },
  });
  await assert.rejects(migratePublicProtocol({ deps, target, command: 'run', retired, retiredIds: { [retired[0]]: 'app' } }), /承認/u);

  // Approved: the plan may only delete the listed resources and close their paths, whatever the operator granted otherwise.
  const allowed = [];
  Object.assign(deps, {
    allow: { update: ['cloudflare_dns_record.product'], delete: ['cloudflare_dns_record.product'], rotate: ['rotated'] },
    ui: { approve: async () => true, notice: () => {} },
    cloudflare: { token: async () => 'token' },
    infrastructure: {
      variables: {},
      prepare: async () => {},
      prepared: async () => {},
      reconcileProbeRotation: async ({ rotate }) => assert.deepEqual(rotate, [], 'the migration never rotates'),
      observer: () => ({ observe: async () => ({ existing: {}, absent: ['cloudflare_dns_record.management'] }) }),
      config: () => ({}),
    },
    engine: {
      withHostLock: async (_directory, body) => body({}),
      importObservedResources: async () => ({ status: 'NOOP' }),
      changeInfrastructure: async (_lock, _config, input) => {
        allowed.push(input.allow.delete);
        assert.deepEqual([input.allow.create, input.allow.rotate], [[], []]);
        assert.ok(!input.allow.update.includes('cloudflare_dns_record.product'));
        assert.deepEqual(input.allow.attributes['cloudflare_zero_trust_access_application.product'], []);
        return { status: 'APPLIED' };
      },
    },
  });
  await migratePublicProtocol({ deps, target, command: 'run', retired });
  assert.deepEqual(allowed, [retired]);
  assert.deepEqual(converged, [], 'the migration never requests publication');
  // What an interrupted deletion left behind is removed the same way.
  await migratePublicProtocol({ deps, target, command: 'run', retired: retired.slice(1) });
  assert.deepEqual(allowed.at(-1), retired.slice(1));
  // Without the migration approval an ordinary convergence grants no deletion of what is retired.
  const { convergeCloudflare } = await import('./session.mjs');
  deps.infrastructure.observer = () => ({
    observe: async () => ({ existing: { [retired[0]]: 'app' }, absent: [] }),
    plannedImports: () => [],
  });
  deps.infrastructure.reconcileProbeRotation = async () => {};
  deps.engine.changeInfrastructure = async (_lock, _config, input) => {
    assert.deepEqual(input.allow.delete, ['cloudflare_dns_record.product']);
    return { status: 'APPLIED' };
  };
  await convergeCloudflare({ deps, target });
});

test('public protocol: only a converged runtime may take the approved transition; R5 and earlier never; the same OpenTofu transaction applies it and the edge is re-observed', async () => {
  const protocol = { enabled: false, requested: false };
  const deploy = s => {
    s.deps.infrastructure = {
      variables: {},
      contract: { resources: {} },
      config: () => ({}),
      prepare: async () => {},
      observer: () => ({ observe: async t => ({ target: t, existing: {}, absent: [] }), plannedImports: () => [] }),
    };
    s.deps.protocol = {
      enabled: () => protocol.enabled,
      request: () => {
        protocol.requested = true;
      },
      paths: () => ['/mcp'],
    };
    const converge = [];
    s.deps.engine = {
      ...s.deps.engine,
      importObservedResources: async () => ({ status: 'NOOP' }),
      changeInfrastructure: async (lock, _config, input) => {
        assert.ok(lock.held(), 'the transition runs under the engine host lock');
        converge.push({ update: [...input.allow.update] });
        assert.equal(protocol.requested, true, 'the desired value is requested before the plan');
        const world = s.readWorld();
        world.edge = { ...world.edge, publicProtocolEnabled: true };
        fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(world));
        protocol.enabled = true;
        return { status: 'APPLIED' };
      },
    };
    return converge;
  };

  // R5 (Owner registration pending): the transition is refused with no side effect and no approval.
  const early = scenario('r5');
  try {
    const converge = deploy(early);
    early.deps.enablePublicProtocol = true;
    early.deps.ui.approve = async () => assert.fail('R5 must not reach the public-protocol approval');
    for (const command of ['plan', 'run']) {
      early.notices.length = 0;
      assert.equal(await runLocalBootstrap({ command, deps: early.deps }), EXIT.NEEDS_ACTION);
      assert.ok(
        early.notices.some(line => /PROTOCOL_NOT_ADMITTED/u.test(line)),
        command,
      );
    }
    assert.equal(converge.length, 0);
    assert.equal(protocol.requested, false);
  } finally {
    early.cleanup();
  }

  // A converged runtime: refused approval changes nothing; the approval then applies exactly the ingress update.
  const s = scenario('r8');
  try {
    // converge the runtime first so that the plan is a no-op
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    const converge = deploy(s);
    s.deps.enablePublicProtocol = true;
    s.deps.ui.approve = async () => assert.fail('a plan must not request approval to change the edge');
    assert.equal(await runLocalBootstrap({ command: 'plan', deps: s.deps }), EXIT.OK);
    assert.equal(converge.length, 0);
    const asked = [];
    s.deps.ui.approve = async request => {
      asked.push(request);
      return false;
    };
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION, s.notices.join('\n'));
    assert.deepEqual(
      asked.map(request => request.id),
      ['public-protocol'],
    );
    assert.equal(converge.length, 0, 'a refused approval applies nothing');
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(converge, [
      {
        update: ['cloudflare_zero_trust_access_application.product', 'cloudflare_zero_trust_tunnel_cloudflared_config.codexia'],
      },
    ]);
    assert.equal(s.readWorld().edge.publicProtocolEnabled, true);
    // already enabled by observation: nothing is asked or applied again
    s.notices.length = 0;
    s.deps.ui.approve = async () => assert.fail('an enabled protocol is not re-approved');
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK);
    assert.doesNotMatch(s.notices.join('\n'), /✓ 公開プロトコル有効化/u, 'nothing changed in this run');
    assert.equal(converge.length, 1);
    assert.ok(hostLockFree(s.state));
  } finally {
    s.cleanup();
  }

  // Tunnel ingress that is not converged is no converged runtime: neither the plan nor the enablement may report success.
  const drifted = scenario('r8');
  try {
    drifted.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: drifted.deps }), EXIT.OK, drifted.notices.join('\n'));
    const world = drifted.readWorld();
    world.edge = { ...world.edge, ingressConverged: false };
    fs.writeFileSync(path.join(drifted.dir, 'world.json'), JSON.stringify(world));
    drifted.deps.ui.approve = async () => assert.fail('an unconverged ingress must not reach any approval');
    assert.equal(await runLocalBootstrap({ command: 'run', deps: drifted.deps }), EXIT.NEEDS_ACTION, drifted.notices.join('\n'));
    assert.ok(!drifted.notices.some(line => /変更なし: 収束済み/u.test(line)));
    drifted.deps.enablePublicProtocol = true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: drifted.deps }), EXIT.NEEDS_ACTION, drifted.notices.join('\n'));
  } finally {
    drifted.cleanup();
  }
});

test('a rebuild deletes only approved resources: a recreated or newly appeared one stops before any import', async () => {
  const { convergeCloudflareWith } = await import('./session.mjs');
  const app = 'cloudflare_zero_trust_access_application.public_protocol["mcp"]';
  const added = 'cloudflare_zero_trust_access_policy.public_protocol[0]';
  const record = 'cloudflare_dns_record.management';
  const adoption = { tunnel: 'tunnel-1', existing: { [app]: 'app-1' } };
  const run = (existing, engine, options = {}) => {
    const deps = {
      ui: { notice() {} },
      cloudflare: { token: async () => 'token' },
      infrastructure: {
        prepared: true,
        prepare: async () => {},
        variables: {},
        observer: () => ({
          observe: async () => ({ existing, absent: [] }),
          assertTunnelConnectors: async () => {},
          plannedImports: () => [],
        }),
        config: () => ({}),
      },
      engine,
    };
    return convergeCloudflareWith({ deps, target: {}, adoption, lock: {}, ...options });
  };
  const untouched = { importObservedResources: async () => assert.fail('nothing may be imported or deleted') };
  for (const existing of [{ [app]: 'app-recreated' }, { [app]: 'app-1', [added]: 'policy-1' }, { [app]: 'app-1', [record]: 'dns-1' }])
    await assert.rejects(run(existing, untouched), /承認/u);

  // A resume accepts what an approved plan set out to create only when the State recorded that very resource.
  const state = resources => ({ serial: 1, resources });
  const recorded = id => [{ mode: 'managed', type: 'cloudflare_dns_record', name: 'management', instances: [{ attributes: { id } }] }];
  const resume = resources =>
    run(
      { [app]: 'app-1', [record]: 'dns-1' },
      {
        importObservedResources: async (_lock, _config, input) => {
          input.imports(input.observation, state(resources));
          return { status: 'NOOP' };
        },
        changeInfrastructure: async () => ({ status: 'NOOP' }),
      },
      { resume: true, created: { [record]: null } },
    );
  await assert.rejects(resume([]), /承認していない資源/u);
  await assert.rejects(resume(recorded('dns-other')), /承認していない資源/u);
  assert.equal(await resume(recorded('dns-1')), 'NOOP');

  // A Service Token the approved plan replaced has a new id on resume; without that record the change is refused.
  const token = 'cloudflare_zero_trust_access_service_token.purpose["probe"]';
  const stateWith = id => {
    const resource = { mode: 'managed', type: 'cloudflare_zero_trust_access_service_token', name: 'purpose' };
    return id ? [{ ...resource, instances: [{ index_key: 'probe', attributes: { id } }] }] : [];
  };
  const reissued = (created, recordedId = 'token-new') =>
    run(
      { [app]: 'app-1', [token]: 'token-new' },
      {
        importObservedResources: async (_lock, _config, input) => {
          input.imports(input.observation, state(stateWith(recordedId)));
          return { status: 'NOOP' };
        },
        changeInfrastructure: async () => ({ status: 'NOOP' }),
      },
      { resume: true, created, adoption: { ...adoption, existing: { ...adoption.existing, [token]: 'token-old' } } },
    );
  await assert.rejects(reissued({}), /承認/u);
  // A same-named token that appeared after the deletion is not ours until the State recorded that id.
  await assert.rejects(reissued({ [token]: null }, null), /承認していない資源/u);
  await assert.rejects(reissued({ [token]: null }, 'token-other'), /承認していない資源/u);
  assert.equal(await reissued({ [token]: null }), 'NOOP');
});

test('an explicit older certified setup completes its existing issued grant and R6, then a separate R8 updates to the new set', async t => {
  for (const incompatible of [false, true])
    await t.test(incompatible ? 'new epoch and physical schema differ' : 'compatible new set', async () => {
      const s = scenario('r5', { candidateIdentity: incompatible ? { apiEpoch: 2, migrationFingerprint: `sha256:${h('9')}` } : {} });
      try {
        const current = await s.deps.acquireRelease();
        const prior = s.priorRelease();
        const old = prior.admission.certificate;
        if (incompatible) {
          assert.notEqual(current.admission.certificate.identity.apiEpoch, old.identity.apiEpoch);
          assert.notEqual(current.admission.certificate.identity.migrationFingerprint, old.identity.migrationFingerprint);
        }
        assert.notEqual(current.admission.certificate.image, old.image);
        assert.notEqual(current.admission.certificate.identity.sourceSha, old.identity.sourceSha);
        assert.notEqual(current.admission.frontend.certifiedArchiveSha256, prior.admission.frontend.certifiedArchiveSha256);
        const world = s.readWorld();
        world.host.database.setupImage = world.host.database.bootstrapIntent.image = old.image;
        world.host.database.ownerSetupCheckpoint.grantBindingSha256 = h('a');
        delete world.host.database.ownerBindingSha256;
        world.host.backend = { state: 'setup', unitSha256: h('c') };
        world.host.topology.systemUnits.gateState = 'closed';
        world.edge.frontend = prior.admission.frontend.identity;
        world.edge.frontendState = 'running';
        world.edge.deployment = { versionId: 'old-certified' };
        fs.writeFileSync(s.env.WORLD, JSON.stringify(world));
        s.deps.acquireRelease = async () => prior;
        s.deps.completePriorSetup = true;
        s.deps.priorBackend = old;
        const observe = s.deps.observeWorld;
        s.deps.preflightHost = async () => {
          const fresh = await observe();
          if (s.deps.completePriorSetup) assertPriorSetupHost(fresh, old, s.deps.authSchemas);
          return fresh;
        };
        const requests = [];
        s.deps.ui.approve = approvePlan(s, requests);
        s.deps.multiStage = true;
        assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
        assert.equal(s.calls().length, 1);
        assert.equal(s.calls()[0].vars.codexia_owner_setup_operation, 'owner-setup-resume');
        assert.equal(s.calls()[0].vars.codexia_auth_bootstrap_image, old.image);
        assert.deepEqual(s.deps.revealed, []);
        assert.equal(s.uploads.length, 0);
        const registered = s.readWorld();
        registered.host.database.authState = 'unprepared';
        registered.host.database.ownerBindingSha256 = `sha256:${h('d')}`;
        fs.writeFileSync(s.env.WORLD, JSON.stringify(registered));
        assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
        const active = s.readWorld();
        assert.deepEqual(
          requests.map(r => r.id),
          ['r5-owner-publish', 'r5-prepare-activation', 'r6'],
        );
        assert.deepEqual(
          s.calls().map(c => c.stage),
          ['prepare-owner-activation.yml', 'prepare-owner-activation.yml', 'deploy'],
        );
        assert.equal(active.host.backend.writer.image, old.image);
        assert.equal(active.host.database.ownerBindingSha256, registered.host.database.ownerBindingSha256);
        assert.deepEqual(active.host.database.ownerSetupCheckpoint, registered.host.database.ownerSetupCheckpoint);
        assert.equal(active.host.database.databaseOid, registered.host.database.databaseOid);
        assert.equal(active.host.topology.systemUnits.gateState, 'open');
        assert.equal(s.uploads.length, 0);
        assert.deepEqual(s.deps.revealed, []);
        // The old set must not run R8 implicitly; removing the explicit flag opts in to the new signed set with its own approval.
        assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
        assert.equal(s.calls().length, 3);
        s.deps.completePriorSetup = false;
        s.deps.acquireRelease = async () => current;
        const update = await runLocalBootstrap({ command: 'run', deps: s.deps });
        if (incompatible) {
          assert.equal(update, EXIT.NEEDS_ACTION, s.notices.join('\n'));
          assert.equal(requests.length, 3);
          assert.equal(s.calls().length, 3);
          assert.equal(s.uploads.length, 0);
          assert.deepEqual(s.readWorld(), active);
          return;
        }
        assert.equal(update, EXIT.OK, s.notices.join('\n'));
        assert.deepEqual(
          requests.map(r => r.id),
          ['r5-owner-publish', 'r5-prepare-activation', 'r6', 'r8'],
        );
        assert.equal(s.readWorld().host.backend.writer.image, current.admission.certificate.image);
        assert.deepEqual(s.readWorld().host.database, active.host.database);
        assert.equal(s.uploads.length, 1);
        assert.ok(hostLockFree(s.state));
      } finally {
        s.cleanup();
      }
    });
});
