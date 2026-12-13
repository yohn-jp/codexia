import assert from 'node:assert/strict';
import test from 'node:test';
import { assertDeploymentPlanApproval, createDeploymentPlan, selectRoute } from './plan.mjs';

// These are contract examples, not snapshots or values computed from selectRoute.
// They verify only the deterministic L layer of the DLV-OBS cases. Host/edge,
// database and protected-queue proofs remain owned by their integration lanes.
const ready = Object.freeze({
  M: 'ready',
  H: 'ready',
  D: 'compatible',
  A: 'ready',
  B: 'compatible',
  F: 'compatible',
  T: 'none',
});
const empty = Object.freeze({
  H: 'absent',
  D: 'absent',
  A: 'absent',
  B: 'absent',
  F: 'absent',
});
const route = (state = {}, intent = 'update', admission = 'allowed', flags = {}) =>
  selectRoute({ ...ready, ...state }, intent, admission, flags.bootstrapResume ?? false, flags.restored ?? false);
const hex = digit => digit.repeat(64);
const instant = new Date('2026-11-24T04:00:00.000Z');

function activationInput() {
  return {
    observation: {
      state: { ...ready, B: 'absent' },
      observedAt: instant.toISOString(),
      binding: {
        environment: 'codexia-production',
        hostPinSha256: hex('a'),
        hostId: hex('b'),
        databaseSha256: hex('c'),
        authSha256: hex('d'),
        backendSha256: hex('e'),
        frontendSha256: hex('f'),
        ingressSha256: hex('1'),
        transactionSha256: hex('2'),
        infrastructureSha256: hex('3'),
        backupSha256: hex('4'),
      },
      frontendAdmission: 'denied',
      changeAxes: ['backend'],
    },
    target: {
      backendCertificateSha256: hex('5'),
      frontendArtifactSha256: hex('6'),
      identitySha256: hex('7'),
    },
    intent: 'install',
    window: {
      id: 'approved-window',
      notBefore: instant.toISOString(),
      notAfter: '2026-11-24T05:00:00.000Z',
    },
    now: instant,
  };
}

function approvalRequest() {
  const initial = activationInput();
  const { plan, planSha256 } = createDeploymentPlan(initial);
  const now = new Date('2026-11-24T04:01:00.000Z');
  return {
    plan,
    planSha256,
    approval: { planSha256, grants: ['first-install', 'database-use', 'publication'] },
    current: {
      ...initial,
      observation: {
        ...structuredClone(initial.observation),
        observedAt: now.toISOString(),
      },
    },
    now,
  };
}

test('[DLV-OBS-01] 管理接続が未確認なら先行する操作を選択しない（L層）', () => {
  for (const M of ['unprepared', 'unknown']) {
    for (const T of ['none', 'resume', 'recover']) {
      assert.equal(route({ M, T }), 'R0', JSON.stringify({ M, T }));
    }
  }
  assert.equal(route({ M: 'ready', T: 'resume' }), 'R1');
});

test('[DLV-OBS-02] 基盤の部分構築・管理不明を新規配備成功と混同しない（L層）', () => {
  const cases = [
    [empty, 'install', 'R4'],
    [{ ...empty, H: 'partial' }, 'install', 'R4'],
    [{ ...empty, M: 'unknown' }, 'install', 'R0'],
    [{ ...empty, H: 'unknown' }, 'install', 'R0'],
    [{ H: 'absent', D: 'compatible' }, 'install', 'R0'],
  ];
  for (const [state, intent, expected] of cases) assert.equal(route(state, intent), expected, JSON.stringify(state));
});

test('[DLV-OBS-03] 基盤の未構築・drift・非canonicalの経路を区別する（L層）', () => {
  const cases = [
    [{ H: 'ready' }, 'update', 'R8'],
    [{ H: 'drift' }, 'maintenance', 'R3'],
    [{ H: 'unknown' }, 'maintenance', 'R0'],
    [{ H: 'partial', B: 'absent' }, 'adopt', 'R4'],
    [{ H: 'absent', B: 'compatible' }, 'update', 'R0'],
    [{ H: 'partial', D: 'absent', A: 'absent', B: 'absent' }, 'install', 'R4'],
  ];
  for (const [state, intent, expected] of cases) assert.equal(route(state, intent), expected, JSON.stringify({ state, intent }));
});

test('[DLV-OBS-04] DBの不存在・pristine・既存互換・欠落・不明を区別する（L層）', () => {
  const cases = [
    [{ ...empty, H: 'ready' }, 'install', 'R4'],
    [{ ...empty, H: 'ready', D: 'pristine' }, 'install', 'R4'],
    [{ D: 'compatible' }, 'update', 'R8'],
    [{ D: 'incompatible' }, 'update', 'R0'],
    [{ D: 'unknown' }, 'install', 'R0'],
    [{ D: 'lost' }, 'restore', 'R2'],
    [{ D: 'lost' }, 'install', 'R0'],
    [{ D: 'pristine' }, 'install', 'R0'],
  ];
  for (const [state, intent, expected] of cases) assert.equal(route(state, intent), expected, JSON.stringify({ state, intent }));
});

test('[DLV-OBS-05] 認証のOwner登録待ち・回復必要・旧方式を識別する（L層）', () => {
  const cases = [
    [{ A: 'absent' }, 'update', 'R0'],
    [{ A: 'pending', B: 'setup' }, 'install', 'R5'],
    [{ A: 'unprepared', B: 'absent' }, 'install', 'R5'],
    [{ A: 'ready', B: 'absent' }, 'install', 'R6'],
    [{ A: 'recovery' }, 'maintenance', 'R3'],
    [{ A: 'legacy' }, 'maintenance', 'R0'],
    [{ A: 'incompatible' }, 'maintenance', 'R0'],
    [{ A: 'unknown' }, 'install', 'R0'],
    [{ ...empty, H: 'ready' }, 'install', 'R4'],
  ];
  for (const [state, intent, expected] of cases) assert.equal(route(state, intent), expected, JSON.stringify({ state, intent }));
});

test('[DLV-OBS-06] Backend・Frontendの組合せは正規の公開経路だけを選ぶ（L層）', () => {
  const cases = [
    [{ B: 'absent', F: 'absent' }, 'install', 'allowed', 'R0'],
    [{ B: 'absent', F: 'incompatible' }, 'install', 'allowed', 'R0'],
    [{ B: 'absent', F: 'compatible' }, 'install', 'allowed', 'R6'],
    [{ B: 'compatible', F: 'compatible' }, 'update', 'allowed', 'R8'],
    [{ B: 'compatible', F: 'compatible' }, 'update', 'denied', 'R0'],
    [{ B: 'compatible', F: 'incompatible' }, 'update', 'allowed', 'R8'],
    [{ B: 'compatible', F: 'incompatible' }, 'update', 'denied', 'R0'],
    [{ B: 'compatible', F: 'absent' }, 'update', 'allowed', 'R0'],
    [{ B: 'incompatible' }, 'update', 'allowed', 'R0'],
    [{ B: 'fault' }, 'update', 'allowed', 'R3'],
    [{ F: 'fault' }, 'update', 'allowed', 'R3'],
    [{ B: 'setup', A: 'pending' }, 'install', 'allowed', 'R5'],
    [{ B: 'setup', A: 'ready' }, 'install', 'allowed', 'R0'],
    [{ B: 'unknown' }, 'update', 'allowed', 'R0'],
  ];
  for (const [state, intent, admission, expected] of cases)
    assert.equal(route(state, intent, admission), expected, JSON.stringify({ state, intent, admission }));
});

test('[DLV-OBS-07] 既知pendingを最優先でR1に、未知操作はR0に送る（L層）', () => {
  for (const T of ['resume', 'recover']) {
    assert.equal(route({ T }), 'R1');
    assert.equal(route({ T, D: 'lost' }, 'restore'), 'R1');
    assert.equal(route({ T, H: 'drift' }, 'maintenance'), 'R1');
  }
  assert.equal(route({ T: 'unknown' }), 'R0');
  assert.equal(route({ T: 'recover', M: 'unknown' }), 'R0');
  assert.equal(route({ T: 'none' }), 'R8');
});

test('[DLV-OBS-08] 正本の各有効経路に独立した期待値を持つ（L層）', () => {
  // The existing plan.test.mjs separately enumerates the full finite state
  // product. This table supplies independent expected outcomes for each route.
  const cases = [
    ['R0', { M: 'unknown' }, 'update', 'allowed', {}],
    ['R1', { T: 'resume' }, 'update', 'denied', {}],
    ['R2', { D: 'lost' }, 'restore', 'unknown', {}],
    ['R3', { H: 'drift' }, 'maintenance', 'denied', {}],
    ['R4', empty, 'install', 'not-applicable', {}],
    ['R5', { A: 'pending', B: 'setup' }, 'install', 'not-applicable', {}],
    ['R6', { B: 'absent' }, 'install', 'allowed', {}],
    ['R8', {}, 'update', 'allowed', {}],
    ['R0', { D: 'incompatible' }, 'update', 'allowed', {}],
    ['R0', { T: 'unknown' }, 'restore', 'allowed', {}],
    ['R0', { B: 'compatible', F: 'incompatible' }, 'update', 'unknown', {}],
    ['R3', { B: 'absent' }, 'restore', 'allowed', { restored: true }],
  ];
  const reached = new Set();
  for (const [expected, state, intent, admission, flags] of cases) {
    assert.equal(route(state, intent, admission, flags), expected, JSON.stringify({ state, intent, admission, flags }));
    reached.add(expected);
  }
  assert.deepEqual([...reached].sort(), ['R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R8']);
});

test('[DLV-OBS-09] 操作意図を暗黙のinstall・restoreへ変換しない（L層）', () => {
  for (const [intent, expected] of [
    ['install', 'R6'],
    ['adopt', 'R6'],
    ['update', 'R0'],
    ['maintenance', 'R0'],
    ['restore', 'R0'],
  ])
    assert.equal(route({ B: 'absent' }, intent), expected, intent);
  for (const [intent, expected] of [
    ['install', 'R4'],
    ['adopt', 'R0'],
    ['update', 'R0'],
    ['restore', 'R0'],
  ])
    assert.equal(route(empty, intent), expected, intent);
  assert.equal(route({ D: 'lost' }, 'restore'), 'R2');
  assert.equal(route({ D: 'lost' }, 'install'), 'R0');
});

test('[DLV-OBS-10] 計画の対象・承認・構造・時刻を固定する（L層）', () => {
  const request = approvalRequest();
  assert.equal(assertDeploymentPlanApproval(request), request.planSha256);
  for (const [label, mutate] of [
    [
      'environment',
      r => {
        r.current.observation.binding.environment = 'another-environment';
      },
    ],
    [
      'host pin',
      r => {
        r.current.observation.binding.hostPinSha256 = hex('9');
      },
    ],
    [
      'host',
      r => {
        r.current.observation.binding.hostId = hex('9');
      },
    ],
    [
      'database',
      r => {
        r.current.observation.binding.databaseSha256 = hex('9');
      },
    ],
    [
      'auth',
      r => {
        r.current.observation.binding.authSha256 = hex('9');
      },
    ],
    [
      'backend',
      r => {
        r.current.observation.binding.backendSha256 = hex('9');
      },
    ],
    [
      'frontend',
      r => {
        r.current.observation.binding.frontendSha256 = hex('9');
      },
    ],
    [
      'ingress',
      r => {
        r.current.observation.binding.ingressSha256 = hex('9');
      },
    ],
    [
      'transaction',
      r => {
        r.current.observation.binding.transactionSha256 = hex('9');
      },
    ],
    [
      'infrastructure',
      r => {
        r.current.observation.binding.infrastructureSha256 = hex('9');
      },
    ],
    [
      'certificate',
      r => {
        r.current.target.backendCertificateSha256 = hex('9');
      },
    ],
    [
      'frontend artifact',
      r => {
        r.current.target.frontendArtifactSha256 = hex('9');
      },
    ],
    [
      'candidate identity',
      r => {
        r.current.target.identitySha256 = hex('9');
      },
    ],
    [
      'window identity',
      r => {
        r.current.window.id = 'other-window';
      },
    ],
    [
      'changed intent',
      r => {
        r.current.intent = 'update';
      },
    ],
    [
      'approval missing',
      r => {
        r.approval.grants.pop();
      },
    ],
    [
      'plan digest',
      r => {
        r.approval.planSha256 = hex('9');
      },
    ],
    [
      'expired',
      r => {
        r.now = new Date('2026-11-24T05:00:01.000Z');
      },
    ],
  ]) {
    const changed = approvalRequest();
    mutate(changed);
    assert.throws(() => assertDeploymentPlanApproval(changed), undefined, label);
  }
  const invalid = activationInput();
  invalid.observation.binding.credential = 'secret';
  assert.throws(() => createDeploymentPlan(invalid), /Invalid deployment evidence binding/u);
});

test('[DLV-OBS-11] queue後の別状態は再観測で拒否する（決定的L層のみ）', () => {
  for (const [label, mutate] of [
    [
      'operation',
      r => {
        r.current.observation.state.T = 'recover';
      },
    ],
    [
      'database state',
      r => {
        r.current.observation.state.D = 'lost';
      },
    ],
    [
      'frontend state',
      r => {
        r.current.observation.state.F = 'fault';
      },
    ],
    [
      'admission',
      r => {
        r.current.observation.frontendAdmission = 'unknown';
      },
    ],
    [
      'freshness',
      r => {
        r.current.observation.observedAt = '2026-11-24T03:00:00.000Z';
      },
    ],
    [
      'candidate',
      r => {
        r.current.target.backendCertificateSha256 = hex('9');
      },
    ],
  ]) {
    const changed = approvalRequest();
    mutate(changed);
    assert.throws(() => assertDeploymentPlanApproval(changed), undefined, label);
  }
});

test('[DLV-OBS-12] 未認定候補の各拒否理由がmutation admissionを阻止する（L層）', () => {
  const update = activationInput();
  update.intent = 'update';
  update.observation.state.B = 'compatible';
  update.observation.frontendAdmission = 'allowed';
  update.observation.changeAxes = ['backend'];
  for (const blocker of [
    'unverified-installed-backend-publication',
    'stale-backend-candidate',
    'stale-or-conflicting-frontend-candidate',
    'writer-ledger-identity-mismatch',
  ]) {
    const { plan, planSha256 } = createDeploymentPlan({
      ...update,
      evidenceBlockers: [blocker],
    });
    assert.equal(plan.candidateRoute, 'R8', blocker);
    assert.equal(plan.route, 'R0', blocker);
    assert.ok(plan.blockers.includes(blocker), blocker);
    assert.throws(
      () =>
        assertDeploymentPlanApproval({
          plan,
          planSha256,
          approval: { planSha256, grants: [] },
          current: update,
          now: instant,
        }),
      /blocked or altered/u,
    );
  }
  assert.throws(
    () =>
      createDeploymentPlan({
        ...update,
        evidenceBlockers: ['unknown-certificate-trust'],
      }),
    /Invalid external evidence blockers/u,
  );
});
