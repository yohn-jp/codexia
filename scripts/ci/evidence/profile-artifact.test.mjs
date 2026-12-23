import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createVerificationPlan, planDigest } from '../impact/plan.mjs';
import { assertProfileArtifactEvidence, assertProfileReceipt, packProfile, restoreProfile, validateBundle } from './profile-artifact.mjs';

async function fixture(t, profile = 'core') {
  const root = await mkdtemp(path.join(tmpdir(), 'codexia-profile-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = path.join(root, 'producer');
  const consumer = path.join(root, 'consumer');
  const fullProfile = JSON.parse(await readFile(new URL('../../../profiles/full.json', import.meta.url), 'utf8'));
  const optionalOutputs = fullProfile.modules.map(module => `modules/${module}/dist/index.js`);
  const entries = [
    'packages/contracts/dist/index.js',
    'packages/persistence-contracts/dist/index.js',
    'packages/persistence-postgres/dist/index.js',
    'packages/module-runtime/dist/index.js',
    'packages/core/dist/index.js',
    'packages/migration/dist/index.js',
    'app/dist/index.html',
    'app/dist/desktop/index.html',
    'packages/api/src/generated/http-contract.json',
    ...['http', 'auth-methods'].flatMap(client =>
      ['client.ts', 'client.operations.ts', 'schemas/index.ts'].map(file => `app/src/generated/${client}/${file}`),
    ),
    'packages/api/dist/server.js',
    `profiles/${profile}/generated/server.mjs`,
    `profiles/${profile}/generated/browser.mjs`,
    `profiles/${profile}/generated/module-manifests.json`,
    ...optionalOutputs,
  ];
  for (const entry of entries) {
    await mkdir(path.dirname(path.join(output, entry)), { recursive: true });
    await writeFile(path.join(output, entry), `fixture ${entry}`);
  }
  await mkdir(consumer);
  const identity = { profile, sourceSha: 'a'.repeat(40), producerAttempt: 1 };
  return { output, consumer, identity, optionalOutputs, bundle: await packProfile(output, identity) };
}
test('exact profile output round trips, with no optional modules in core', async t => {
  for (const profile of ['core', 'full']) {
    const { consumer, identity, optionalOutputs, bundle } = await fixture(t, profile);
    assert.deepEqual(
      bundle.files
        .map(file => file.path)
        .filter(file => file.startsWith('modules/'))
        .sort(),
      profile === 'core' ? [] : optionalOutputs.sort(),
    );
    await restoreProfile(consumer, bundle, identity);
    assert.equal(await readFile(path.join(consumer, 'app/dist/desktop/index.html'), 'utf8'), 'fixture app/dist/desktop/index.html');
    for (const input of [
      'packages/api/src/generated/http-contract.json',
      'app/src/generated/http/client.ts',
      'app/src/generated/auth-methods/schemas/index.ts',
    ]) {
      assert.equal(await readFile(path.join(consumer, input), 'utf8'), `fixture ${input}`);
    }
    await assert.rejects(readFile(path.join(consumer, 'app/dist/mobile/index.html')), { code: 'ENOENT' });
    const migration = path.join(consumer, 'packages/migration/dist/index.js');
    await assert.rejects(readFile(migration), { code: 'ENOENT' });
    await assert.rejects(restoreProfile(consumer, bundle, identity), /already exists/);
  }
});
test('producer and consumer reject symlinked output paths', async t => {
  const { output, consumer, identity, bundle } = await fixture(t);
  await symlink(path.join(output, 'app/dist/index.html'), path.join(output, 'app/dist/alias'));
  await assert.rejects(packProfile(output, identity), /Nonregular/);
  await symlink(path.join(output, 'app'), path.join(consumer, 'app'));
  await assert.rejects(restoreProfile(consumer, bundle, identity), /Unsafe directory/);
});
test('certification rejects missing, failed, stale or wrong producer evidence', () => {
  const sourceSha = 'a'.repeat(40),
    runId = '123';
  const plan = createVerificationPlan({ files: ['modules/search/src/browser.ts'], event: 'pull_request', sha: sourceSha });
  const artifact = {
    id: 10,
    name: 'ci-profile-build-full',
    created_at: '2026-01-01T00:01:00Z',
    expired: false,
    digest: `sha256:${'a'.repeat(64)}`,
    workflow_run: { id: 123, head_sha: sourceSha },
  };
  const job = {
    name: 'build-full',
    head_sha: sourceSha,
    run_id: 123,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-01-01T00:00:00Z',
    completed_at: '2026-01-01T00:02:00Z',
  };
  const receipt = {
    profile: 'full',
    sourceSha,
    planDigest: planDigest(plan),
    runId,
    producerJob: 'build-full',
    producerAttempt: 1,
    artifactId: 10,
    artifactDigest: artifact.digest,
  };
  const reports = plan.groups.filter(g => g.startsWith('browser-')).map(group => ({ group, profileArtifact: { ...receipt } }));
  assert.ok(reports.length > 0);
  assert.doesNotThrow(() => assertProfileArtifactEvidence(plan, [job], reports, [artifact], runId));
  assert.throws(() => assertProfileArtifactEvidence(plan, [{ ...job, conclusion: 'failure' }], reports, [artifact], runId));
  assert.throws(() => assertProfileArtifactEvidence(plan, [job], reports, [{ ...artifact, id: 11 }], runId), /stale/);
  assert.throws(() => assertProfileArtifactEvidence(plan, [{ ...job, run_attempt: 2 }], reports, [artifact], runId), /attempt/);
  assert.throws(
    () => assertProfileArtifactEvidence(plan, [job], reports, [{ ...artifact, digest: `sha256:${'b'.repeat(64)}` }], runId),
    /digest/,
  );
});

test('each browser group requires evidence from the verified Full producer', () => {
  const sourceSha = 'a'.repeat(40),
    runId = '123';
  const plan = createVerificationPlan({ files: null, event: 'push', sha: sourceSha });
  const jobs = ['core', 'full'].map(profile => ({
    name: `build-${profile}`,
    head_sha: sourceSha,
    run_id: 123,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-01-01T00:00:00Z',
    completed_at: '2026-01-01T00:02:00Z',
  }));
  const artifacts = ['core', 'full'].map((profile, i) => ({
    id: 10 + i,
    name: `ci-profile-build-${profile}`,
    created_at: '2026-01-01T00:01:00Z',
    expired: false,
    digest: `sha256:${(i ? 'b' : 'a').repeat(64)}`,
    workflow_run: { id: 123, head_sha: sourceSha },
  }));
  const reports = plan.groups
    .filter(g => g.startsWith('browser-'))
    .map(group => {
      const profile = group.split('-')[1];
      const artifact = artifacts[profile === 'core' ? 0 : 1];
      return {
        group,
        profileArtifact: {
          profile,
          sourceSha,
          planDigest: planDigest(plan),
          runId,
          producerJob: `build-${profile}`,
          producerAttempt: 1,
          artifactId: artifact.id,
          artifactDigest: artifact.digest,
        },
      };
    });
  assert.equal(reports.length, 3);
  assert.doesNotThrow(() => assertProfileArtifactEvidence(plan, jobs, reports, artifacts, runId));
  for (const group of ['browser-full-writing', 'browser-full-reference', 'browser-full-ui-v1']) {
    assert.throws(() =>
      assertProfileArtifactEvidence(
        plan,
        jobs,
        reports.filter(r => r.group !== group),
        artifacts,
        runId,
      ),
    );
    const bad = structuredClone(reports);
    Object.assign(bad.find(r => r.group === group).profileArtifact, {
      profile: 'core',
      producerJob: 'build-core',
      artifactId: artifacts[0].id,
      artifactDigest: artifacts[0].digest,
    });
    assert.throws(() => assertProfileArtifactEvidence(plan, jobs, bad, artifacts, runId));
  }
});

// Every rejection is pinned to its own reason. assert.equal appends a value diff after the
// message, so a string expectation compares the first line only.
const rejectsWith = (fn, expected) =>
  assert.throws(fn, error => {
    assert.equal(error.code, 'ERR_ASSERTION');
    if (expected instanceof RegExp) assert.match(error.message, expected);
    else assert.equal(error.message.split('\n')[0], expected);
    return true;
  });
const withFile = (b, over, i = 0) => {
  b.files[i] = { ...b.files[i], ...over };
};
const EQUAL = /strictly equal/;

test('bundle validation names the exact reason for every single malformed field', async t => {
  const { consumer, identity, bundle } = await fixture(t);
  const index = bundle.files.findIndex(file => file.path === 'app/dist/index.html');
  const at = over => b => withFile(b, over, index);
  const cases = [
    [
      'Invalid profile artifact schema',
      b => {
        b.schemaVersion = 2;
      },
    ],
    [
      'Invalid profile artifact schema',
      b => {
        b.schemaVersion = undefined;
      },
    ],
    [
      'Profile artifact identity mismatch',
      b => {
        b.identity = { ...b.identity, producerAttempt: 2 };
      },
    ],
    [
      'Profile artifact identity mismatch',
      b => {
        b.identity = { ...b.identity, sourceSha: 'b'.repeat(40) };
      },
    ],
    [
      'Profile artifact identity mismatch',
      b => {
        b.identity = { ...b.identity, profile: 'full' };
      },
    ],
    [
      'Invalid profile file inventory',
      b => {
        b.files = [];
      },
    ],
    [
      'Invalid profile file inventory',
      b => {
        b.files = null;
      },
    ],
    ['Unsafe profile artifact path', at({ path: 'app/dist/bad name.js' })],
    ['Unsafe profile artifact path', at({ path: 'app/dist/../index.html' })],
    ['Unsafe profile artifact path', at({ path: 'app/dist//index.html' })],
    ['Unsafe profile artifact path', at({ path: 'docs/outside.js' })],
    ['Native binary cannot be shared', at({ path: 'app/dist/addon.node' })],
    ['Native binary cannot be shared', at({ path: 'app/dist/addon.DLL' })],
    ['Retired Mobile Web build output', at({ path: 'app/dist/mobile/index.html' })],
    [
      'Duplicate profile artifact path',
      b => {
        b.files.push({ ...b.files[index] });
      },
    ],
    ['Invalid profile file size', at({ size: -1 })],
    ['Invalid profile file size', at({ size: 1.5 })],
    ['Invalid profile file size', at({ size: 64 * 1024 * 1024 + 1 })],
    ['Invalid profile file size', at({ size: '3' })],
    ['Invalid profile file encoding', at({ data: 5 })],
    ['Invalid profile file encoding', at({ data: 'AAAA', size: 3, sha256: 'G'.repeat(64) })],
    ['Invalid profile file encoding', at({ data: 'AAAA', size: 3, sha256: '0'.repeat(63) })],
    ['Invalid profile file encoding', at({ data: 'AAAA', size: 5, sha256: '0'.repeat(64) })],
    ['Invalid profile base64', at({ data: 'AB==', size: 1, sha256: '0'.repeat(64) })],
    ['Profile file size mismatch', at({ data: 'AAAA', size: 2, sha256: '0'.repeat(64) })],
    ['Profile file digest mismatch', at({ sha256: '0'.repeat(64) })],
    [
      'Missing profile output: app/src/generated/auth-methods',
      b => {
        b.files = b.files.filter(f => !f.path.startsWith('app/src/generated/auth-methods/'));
      },
    ],
    [
      'Missing profile output: packages/core/dist',
      b => {
        b.files = b.files.filter(f => f.path !== 'packages/core/dist/index.js');
      },
    ],
    [
      'Missing profile entry: app/dist/desktop/index.html',
      b => {
        b.files = b.files.filter(f => f.path !== 'app/dist/desktop/index.html');
      },
    ],
    [
      'Missing profile entry: packages/api/src/generated/http-contract.json',
      b => {
        b.files = b.files.filter(f => f.path !== 'packages/api/src/generated/http-contract.json');
      },
    ],
    [
      'Missing profile entry: profiles/core/generated/server.mjs',
      b => {
        b.files = b.files.filter(f => f.path !== 'profiles/core/generated/server.mjs');
      },
    ],
    [
      'Conflicting artifact paths',
      b => {
        b.files.push({ ...b.files[index], path: 'app/dist/index.html/child.js' });
      },
    ],
  ];
  assert.equal(validateBundle(structuredClone(bundle), identity).files.length, bundle.files.length);
  for (const [message, mutate] of cases) {
    const invalid = structuredClone(bundle);
    mutate(invalid);
    rejectsWith(() => validateBundle(invalid, identity), message);
  }
  assert.throws(() => validateBundle(null, identity), /schema/);
  const corrupt = structuredClone(bundle);
  withFile(corrupt, { sha256: '0'.repeat(64) }, index);
  await assert.rejects(restoreProfile(consumer, corrupt, identity), /digest mismatch/);
  assert.deepEqual(await readdir(consumer), [], 'an invalid bundle is rejected before anything is written');
});

test('packing and restoring refuse unsafe producer output and existing consumer output', async t => {
  const { output, consumer, identity, bundle } = await fixture(t);
  await writeFile(path.join(output, 'app/dist/addon.node'), 'binary');
  await assert.rejects(packProfile(output, identity), { message: 'Native binary cannot be shared: app/dist/addon.node' });
  await rm(path.join(output, 'app/dist/addon.node'));
  await truncate(path.join(output, 'app/dist/index.html'), 64 * 1024 * 1024 + 1);
  await assert.rejects(packProfile(output, identity), { message: 'Profile build exceeds bounds' });
  await writeFile(path.join(output, 'app/dist/index.html'), 'fixture app/dist/index.html');
  await writeFile(path.join(output, 'app/dist/bad name.js'), 'x');
  await assert.rejects(packProfile(output, identity), { message: 'Unsafe artifact path: app/dist/bad name.js' });
  await mkdir(path.join(consumer, 'app/dist'), { recursive: true });
  await assert.rejects(restoreProfile(consumer, bundle, identity), /Profile output already exists: /);
  await assert.rejects(readFile(path.join(consumer, 'packages/core/dist/index.js')), { code: 'ENOENT' });
});

test('profile receipts name the exact reason for every single field', () => {
  const sha = 'a'.repeat(40);
  const plan = createVerificationPlan({ files: ['modules/search/src/browser.ts'], event: 'pull_request', sha });
  const receipt = {
    profile: 'full',
    sourceSha: sha,
    planDigest: planDigest(plan),
    runId: '123',
    producerJob: 'build-full',
    producerAttempt: 1,
    artifactId: 10,
    artifactDigest: `sha256:${'a'.repeat(64)}`,
  };
  assert.doesNotThrow(() => assertProfileReceipt(receipt, plan, 'full', 123));
  const cases = [
    [EQUAL, { profile: 'core' }],
    ['Profile receipt source mismatch', { sourceSha: 'b'.repeat(40) }],
    ['Profile receipt plan mismatch', { planDigest: '0'.repeat(64) }],
    ['Profile receipt run mismatch', { runId: '124' }],
    ['Invalid profile artifact ID', { artifactId: 0 }],
    ['Invalid profile artifact ID', { artifactId: 1.5 }],
    [/did not match/, { artifactDigest: `sha256:${'a'.repeat(63)}` }],
    [/did not match/, { artifactDigest: 'a'.repeat(64) }],
    ['Invalid producer attempt', { producerAttempt: 0 }],
    [EQUAL, { producerJob: 'build-core' }],
  ];
  for (const [expected, over] of cases) rejectsWith(() => assertProfileReceipt({ ...receipt, ...over }, plan, 'full', 123), expected);
  rejectsWith(() => assertProfileReceipt(undefined, plan, 'full', 123), EQUAL);
  assert.throws(() => assertProfileReceipt(receipt, plan, 'bogus', 123), /Unknown profile/);
});

test('profile artifact command refuses bad usage, run identity and plan before touching anything', async t => {
  const script = fileURLToPath(new URL('./profile-artifact.mjs', import.meta.url));
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const head = execFileSync('git', ['-c', `safe.directory=${root.replace(/\/$/u, '')}`, 'rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  const dir = await mkdtemp(path.join(tmpdir(), 'codexia-profile-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const write = async (name, plan) => {
    const file = path.join(dir, name);
    await writeFile(file, JSON.stringify(plan));
    return file;
  };
  const stalePlan = await write('stale.json', createVerificationPlan({ files: null, event: 'push', sha: 'c'.repeat(40) }));
  const docsPlan = await write('docs.json', createVerificationPlan({ files: ['README.md'], event: 'pull_request', sha: head }));
  const ok = { GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1' };
  const out = path.join(dir, 'out.json');
  const cases = [
    [['pack', 'core'], {}, /Usage: profile-artifact\.mjs/],
    [['bogus', 'core', out], {}, /Usage: profile-artifact\.mjs/],
    [['pack', 'core', out, 'extra'], {}, /Usage: profile-artifact\.mjs/],
    [['pack', 'bogus', out], ok, /Unknown profile/],
    [['pack', 'core', out], { GITHUB_RUN_ID: 'x1', GITHUB_RUN_ATTEMPT: '1' }, /did not match/],
    [['pack', 'core', out], { GITHUB_RUN_ID: '1' }, /did not match/],
    [['pack', 'core', out], { GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '0' }, /did not match/],
    [['pack', 'core', out], { ...ok, CODEXIA_CI_PLAN_PATH: stalePlan }, /strictly equal/],
    [['pack', 'core', out], { ...ok, CODEXIA_CI_PLAN_PATH: docsPlan }, /Profile build not selected/],
  ];
  for (const [args, env, expected] of cases) {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      cwd: root,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    });
    assert.notEqual(result.status, 0, args.join(' ') + JSON.stringify(env));
    assert.match(result.stderr, expected, args.join(' ') + JSON.stringify(env));
  }
  await assert.rejects(readFile(out), { code: 'ENOENT' });
});
