import assert from 'node:assert/strict';
import test from 'node:test';
import * as releaseRecord from './record-model.mjs';
import { readComponentVersion } from './version.mjs';
const context = { repository: 'yohn-jp/codexia', repositoryId: 100, ownerId: 50 };
const buildRecord = (component, source, identity, producer, tree) =>
  releaseRecord.buildComponentReleaseRecord(component, source, identity, producer, tree, context);


test('backend source proof uses the release publication time and the workflow windows', () => {
  const release = { created_at:'2026-11-15T16:24:04Z', published_at:'2026-11-15T16:33:36Z' };
  const run = { created_at:'2026-11-15T16:24:07Z', updated_at:'2026-11-15T16:33:40Z' };
  assert.equal(releaseRecord.publicationInWorkflowWindow(release, run), true);
  assert.equal(releaseRecord.publicationInWorkflowWindow({ ...release, published_at: null }, run), false);
  assert.equal(releaseRecord.publicationInWorkflowWindow({ ...release, published_at: '2026-11-15T16:33:41Z' }, run), false);
});

test('frontend release metadata separates the merge source from immutable promoted asset identity',()=>{
  assert.equal(typeof releaseRecord.buildComponentReleaseRecord,'function','frontend release record builder is missing');
  const mainSha='a'.repeat(40),producerSha='b'.repeat(40),digest='c'.repeat(64),tree='d'.repeat(40);
  const identity={format:'codexia-frontend-identity/v1',version:'0.1.77',sourceSha:producerSha,profile:'full',apiEpoch:1};
  const producer={event:'pull_request',sourceSha:producerSha,version:'0.1.77',workflowRunId:123,workflowAttempt:2,
    workflowId:72,artifactId:456,artifactDigest:digest,profile:'full',apiEpoch:1,prNumber:17,verifyRunId:789,proofRunId:790,verifyAttempt:1,planDigest:'e'.repeat(64),
    sourceTree:tree,mergeBaseSha:'f'.repeat(40)};
  const release=buildRecord('frontend',mainSha,identity,producer,tree);
  assert.equal(release.tag,'frontend-v0.1.77');
  assert.equal(release.targetSha,mainSha);
  assert.equal(release.metadata.sourceSha,mainSha);
  assert.equal(release.metadata.version,identity.version);
  assert.deepEqual(release.metadata.producer,{event:'pull_request',sourceSha:producerSha,version:'0.1.77',workflowRunId:123,workflowAttempt:2,
    artifactId:456,artifactDigest:'sha256:'+digest,profile:'full',apiEpoch:1,prNumber:17,workflowId:72,verifyRunId:789,proofRunId:790,
    verifyAttempt:1,planDigest:'e'.repeat(64),sourceTree:tree,mergeBaseSha:'f'.repeat(40)});
  assert.throws(()=>buildRecord('frontend',mainSha,identity,{...producer,sourceSha:'9'.repeat(40)}),/producer source/);
  assert.throws(()=>buildRecord('frontend',mainSha,identity,{...producer,version:'0.1.76'}),/producer version/);
});

test('main-built frontend release binds the target and keeps its lowercase release title',()=>{
  const sourceSha='9'.repeat(40),digest='8'.repeat(64);
  const identity={format:'codexia-frontend-identity/v1',version:'0.1.77',sourceSha,profile:'full',apiEpoch:1};
  const producer={event:'push',sourceSha,version:identity.version,workflowRunId:123,workflowAttempt:2,artifactId:456,
    artifactDigest:digest,profile:'full',apiEpoch:1};
  const release=buildRecord('frontend',sourceSha,identity,producer,'7'.repeat(40));
  const metadata={component:'frontend',version:identity.version,sourceSha,profile:'full',requiredApiEpoch:1,worker:'codexia-frontend',...context};
  assert.equal(release.title,'frontend v0.1.77');
  assert.deepEqual(release.metadata,metadata);
  assert.equal(release.body,'Certified component release.\n\n```json\n'+JSON.stringify(metadata,null,2)+'\n```');
});

test('backend promotion records main authority separately from both immutable image producers',()=>{
  const mainSha='1'.repeat(40),producerSha='2'.repeat(40),tree='3'.repeat(40),base='4'.repeat(40);
  const version=readComponentVersion('backend','450');
  const compatibility={apiEpoch:1,persistenceFormat:1};
  const image=char=>'ghcr.io/yohn-jp/codexia-backend@sha256:'+char.repeat(64);
  const identity=profile=>({format:'codexia-backend-identity/v1',version,sourceSha:producerSha,profile,platform:'linux/amd64',
    migrationFingerprint:'sha256:'+'5'.repeat(64),apiEpoch:1,persistenceFormat:1});
  const receipt={...context,format:'codexia-backend-promotion/v1',event:'pull_request',sourceSha:producerSha,version,workflowRunId:600,
    workflowRunNumber:450,workflowAttempt:2,workflowId:72,prNumber:23,verifyRunId:610,proofRunId:611,verifyAttempt:1,
    planDigest:'6'.repeat(64),sourceTree:tree,mergeBaseSha:base,mainSha,
    artifacts:{core:{id:701,digest:'sha256:'+'7'.repeat(64),producerAttempt:2,archiveSha256:'8'.repeat(64),identity:identity('core')},
      full:{id:702,digest:'sha256:'+'9'.repeat(64),producerAttempt:2,archiveSha256:'a'.repeat(64),identity:identity('full')}}};
  const release=buildRecord('backend',mainSha,null,{core:image('b'),full:image('c'),compatibility,event:'pull_request',receipt,mainTree:tree});
  assert.equal(release.targetSha,mainSha);
  assert.equal(release.tag,'backend-v'+version);
  assert.equal(release.metadata.sourceSha,mainSha);
  assert.deepEqual(release.metadata.images,{core:image('b'),full:image('c')});
  assert.deepEqual(release.metadata.producer,{event:'pull_request',sourceSha:producerSha,version,workflowRunId:600,workflowRunNumber:450,
    workflowAttempt:2,workflowId:72,prNumber:23,verifyRunId:610,proofRunId:611,verifyAttempt:1,planDigest:'6'.repeat(64),sourceTree:tree,
    mergeBaseSha:base,artifacts:{core:{id:701,digest:'sha256:'+'7'.repeat(64),producerAttempt:2,archiveSha256:'8'.repeat(64)},
      full:{id:702,digest:'sha256:'+'9'.repeat(64),producerAttempt:2,archiveSha256:'a'.repeat(64)}}});
  assert.throws(()=>buildRecord('backend',mainSha,null,{core:image('b'),full:image('c'),compatibility,event:'pull_request',
    receipt:{...receipt,sourceTree:'f'.repeat(40)},mainTree:tree}),/tree differs/);
});

test('main-built backend release binds the target and version',()=>{
  const sourceSha='a'.repeat(40),compatibility={apiEpoch:1,persistenceFormat:1};
  const version=readComponentVersion('backend');
  const image=char=>'ghcr.io/yohn-jp/codexia-backend@sha256:'+char.repeat(64);
  const release=buildRecord('backend',sourceSha,null,{core:image('b'),full:image('c'),compatibility});
  assert.equal(release.tag,'backend-v'+version);
  assert.equal(release.targetSha,sourceSha);
  assert.deepEqual(release.metadata,{component:'backend',version,sourceSha,providedApiEpoch:1,persistenceFormat:1,images:{core:image('b'),full:image('c')},...context});
});

test('main fallback release records the exact build artifacts separately from main authority',()=>{
  const sourceSha='b'.repeat(40),tree='c'.repeat(40),compatibility={apiEpoch:1,persistenceFormat:1};
  const version=readComponentVersion('backend','451'),image=char=>'ghcr.io/yohn-jp/codexia-backend@sha256:'+char.repeat(64);
  const receipt={...context,format:'codexia-backend-build/v1',event:'push',sourceSha,version,workflowRunId:700,workflowRunNumber:451,sourceTree:tree,
    artifacts:{core:{id:701,digest:'sha256:'+'1'.repeat(64),producerAttempt:2,archiveSha256:'2'.repeat(64)},
      full:{id:702,digest:'sha256:'+'3'.repeat(64),producerAttempt:2,archiveSha256:'4'.repeat(64)}}};
  const record=buildRecord('backend',sourceSha,null,{core:image('5'),full:image('6'),compatibility,event:'push',receipt,mainTree:tree});
  assert.equal(record.targetSha,sourceSha);
  assert.equal(record.metadata.sourceSha,sourceSha);
  assert.equal(record.metadata.version,version);
  assert.deepEqual(record.metadata.producer,{event:'push',sourceSha,version,workflowRunId:700,workflowRunNumber:451,sourceTree:tree,
    artifacts:{core:{id:701,digest:'sha256:'+'1'.repeat(64),producerAttempt:2,archiveSha256:'2'.repeat(64)},
      full:{id:702,digest:'sha256:'+'3'.repeat(64),producerAttempt:2,archiveSha256:'4'.repeat(64)}}});
  const completion=buildRecord('backend',sourceSha,null,{core:image('5'),full:image('6'),compatibility,event:'workflow_run',receipt:{...receipt,event:'workflow_run'},mainTree:tree});
  assert.equal(completion.metadata.producer.event,'workflow_run');
  const completionEnv={GITHUB_EVENT_NAME:'workflow_run',GITHUB_SHA:'d'.repeat(40),GITHUB_RUN_ID:'700',CODEXIA_VERIFY_RUN_ID:'702'};
  const publication=releaseRecord.backendPublicationFromEnvironment(completionEnv,sourceSha);
  const historicalProducer={core:image('5'),full:image('6'),compatibility,event:'workflow_run',receipt:{...receipt,event:'workflow_run'},mainTree:tree,publication};
  const historical=buildRecord('backend',sourceSha,null,historicalProducer);
  assert.equal(historical.targetSha,sourceSha);
  assert.deepEqual(historical.metadata.publication,{event:'workflow_run',workflowHeadSha:'d'.repeat(40),workflowRunId:700,verifyRunId:702});
  assert.throws(()=>buildRecord('backend',sourceSha,null,{
    ...historicalProducer,publication:{...publication,workflowRunId:703},
  }),/another publication workflow/);
  assert.equal(releaseRecord.backendPublicationFromEnvironment({...completionEnv,GITHUB_SHA:sourceSha},sourceSha),undefined);
  assert.throws(()=>buildRecord('backend',sourceSha,null,{core:image('5'),full:image('6'),compatibility,
    event:'push',receipt:{...receipt,artifacts:{...receipt.artifacts,core:{...receipt.artifacts.core,id:702}}},mainTree:tree}),/distinct/);
});

test('a fork publishes only Backend digests in its own owner namespace', () => {
  const fork = { repository: 'Fork-Owner/codexia', repositoryId: 200, ownerId: 60 };
  const producer = {
    core: 'ghcr.io/fork-owner/codexia-backend@sha256:' + 'a'.repeat(64),
    full: 'ghcr.io/fork-owner/codexia-backend@sha256:' + 'b'.repeat(64),
    compatibility: { apiEpoch: 1, persistenceFormat: 1 },
  };
  const source = 'a'.repeat(40);
  const release = releaseRecord.buildComponentReleaseRecord('backend', source, null, producer, undefined, fork);
  assert.equal(release.metadata.repositoryId, fork.repositoryId);
  assert.equal(release.metadata.images.full, producer.full);
  assert.throws(() => buildRecord('backend', source, null, producer), /deployment repository owner/);
});

test('a denied component tag or release operation identifies the failing step without logging provider data', async () => {
  const { recordComponentRelease } = await import('./record.mjs');
  const tag = 'backend-v0.1.3';
  const targetSha = 'a'.repeat(40);
  const release = { tag, targetSha, metadata: context, body: 'certified' };
  for (const [operation, description] of [
    ['getRef', 'read tag'], ['createRef', 'create tag'],
    ['getReleaseByTag', 'read release'], ['createRelease', 'create release'],
  ]) {
    const calls = [];
    const request = (method, data) => async () => {
      calls.push(method);
      if (method === operation) throw Object.assign(new Error('private provider detail'), { status: 403 });
      if (data === undefined) throw Object.assign(new Error('missing'), { status: 404 });
      return { data };
    };
    const github = { rest: {
      repos: {
        get: request('get', { full_name: context.repository, id: context.repositoryId, owner: { id: context.ownerId } }),
        getReleaseByTag: request('getReleaseByTag'), createRelease: request('createRelease'),
      },
      git: {
        getRef: request('getRef', operation === 'createRef' ? undefined : { object: { type: 'commit', sha: targetSha } }),
        createRef: request('createRef'),
      },
    } };
    await assert.rejects(recordComponentRelease(release, { github, context }), {
      message: 'Cannot ' + description + ' ' + tag + ': HTTP 403',
    });
    assert.equal(calls.at(-1), operation);
  }
});

const firstLine = error => String(error.message).split('\n')[0];
const rejects = (build, expected, label) => {
  assert.throws(build, error => {
    assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error));
    return true;
  }, label);
};

test('frontend release record rejects every producer/proof identity field that is missing or inconsistent', () => {
  const mainSha = 'a'.repeat(40), producerSha = 'b'.repeat(40), digest = 'c'.repeat(64), tree = 'd'.repeat(40);
  const identity = { format: 'codexia-frontend-identity/v1', version: '0.1.77', sourceSha: producerSha, profile: 'full', apiEpoch: 1 };
  const pr = { event: 'pull_request', sourceSha: producerSha, version: '0.1.77', workflowRunId: 123, workflowAttempt: 2,
    workflowId: 72, artifactId: 456, artifactDigest: digest, profile: 'full', apiEpoch: 1, prNumber: 17, verifyRunId: 789,
    proofRunId: 790, verifyAttempt: 1, planDigest: 'e'.repeat(64), sourceTree: tree, mergeBaseSha: 'f'.repeat(40) };
  assert.ok(buildRecord('frontend', mainSha, identity, pr, tree), 'control: unmodified promotion proof is accepted');
  const main = { ...pr, event: 'push', sourceSha: mainSha };
  const mainIdentity = { ...identity, sourceSha: mainSha };
  assert.ok(buildRecord('frontend', mainSha, mainIdentity, main), 'control: unmodified main producer is accepted');

  const promotion = [
    ['event', { event: 'schedule' }, /Unsupported frontend producer event/u],
    ['source SHA format', { sourceSha: 'B'.repeat(40) }, /Frontend producer source SHA is invalid/u],
    ['asset profile', { profile: 'core' }, /producer profile does not match/u],
    ['asset API epoch', { apiEpoch: 2 }, /producer API epoch does not match/u],
    ['run id', { workflowRunId: 0 }, /producer run identity is invalid/u],
    ['run attempt', { workflowAttempt: 1.5 }, /producer run identity is invalid/u],
    ['artifact id', { artifactId: -1 }, /producer artifact ID is invalid/u],
    ['artifact digest', { artifactDigest: 'sha256:' + digest }, /producer artifact digest is invalid/u],
    ['PR number', { prNumber: 0 }, /promotion proof identity is invalid/u],
    ['workflow id', { workflowId: null }, /promotion proof identity is invalid/u],
    ['Verify run', { verifyRunId: '1' }, /promotion proof identity is invalid/u],
    ['proof run', { proofRunId: undefined }, /promotion proof identity is invalid/u],
    ['Verify attempt', { verifyAttempt: 0 }, /promotion proof identity is invalid/u],
    ['plan digest', { planDigest: 'e'.repeat(63) }, /plan digest is invalid/u],
    ['source tree', { sourceTree: 'z'.repeat(40) }, /producer tree is invalid/u],
    ['merge base', { mergeBaseSha: undefined }, /merge base is invalid/u],
  ];
  for (const [name, change, expected] of promotion) {
    rejects(() => buildRecord('frontend', mainSha, identity, { ...pr, ...change }, tree), expected, 'promotion ' + name);
  }
  rejects(() => buildRecord('frontend', mainSha, identity, { ...pr, sourceTree: 'e'.repeat(40) }, tree), /tree differs from main source tree/u, 'promotion tree mismatch');
  rejects(() => buildRecord('frontend', mainSha, { ...identity, sourceSha: mainSha }, { ...pr, sourceSha: mainSha }, tree), /must remain distinct/u, 'promotion equals main');
  rejects(() => buildRecord('frontend', mainSha, identity, undefined, tree), /producer receipt is missing/u, 'missing producer');
  rejects(() => buildRecord('frontend', mainSha, identity, [pr], tree), /producer receipt is missing/u, 'array producer');
  rejects(() => buildRecord('frontend', mainSha, { ...identity, profile: 'core' }, pr, tree), /must be the Full profile|identity/u, 'core profile');
  rejects(() => buildRecord('frontend', 'x', identity, pr, tree), /Component source SHA is invalid/u, 'main SHA');
  rejects(() => buildRecord('mobile', mainSha, identity, pr, tree), /Unknown component/u, 'component');
  rejects(() => buildRecord('frontend', mainSha, mainIdentity, { ...main, sourceSha: producerSha }), /producer source does not match|Main frontend producer source mismatch/u, 'main producer source');
  rejects(() => buildRecord('frontend', mainSha, identity, { ...main, sourceSha: producerSha }), /Main frontend producer source mismatch/u, 'main producer is not the main source');
});

test('backend promotion and build receipts reject every identity, digest, run and artifact inconsistency', () => {
  const mainSha = '1'.repeat(40), producerSha = '2'.repeat(40), tree = '3'.repeat(40), base = '4'.repeat(40);
  const version = readComponentVersion('backend', '450');
  const compatibility = { apiEpoch: 1, persistenceFormat: 1 };
  const image = char => 'ghcr.io/yohn-jp/codexia-backend@sha256:' + char.repeat(64);
  const identity = profile => ({ format: 'codexia-backend-identity/v1', version, sourceSha: producerSha, profile, platform: 'linux/amd64',
    migrationFingerprint: 'sha256:' + '5'.repeat(64), apiEpoch: 1, persistenceFormat: 1 });
  const receipt = () => ({ ...context, format: 'codexia-backend-promotion/v1', event: 'pull_request', sourceSha: producerSha, version,
    workflowRunId: 600, workflowRunNumber: 450, workflowAttempt: 2, workflowId: 72, prNumber: 23, verifyRunId: 610, proofRunId: 611,
    verifyAttempt: 1, planDigest: '6'.repeat(64), sourceTree: tree, mergeBaseSha: base, mainSha,
    artifacts: { core: { id: 701, digest: 'sha256:' + '7'.repeat(64), producerAttempt: 2, archiveSha256: '8'.repeat(64), identity: identity('core') },
      full: { id: 702, digest: 'sha256:' + '9'.repeat(64), producerAttempt: 2, archiveSha256: 'a'.repeat(64), identity: identity('full') } } });
  const promote = (change, extra = {}) => () => buildRecord('backend', mainSha, null,
    { core: image('b'), full: image('c'), compatibility, event: 'pull_request', mainTree: tree, receipt: change(receipt()), ...extra });
  assert.ok(promote(r => r)(), 'control: unmodified promotion receipt is accepted');
  const withArtifact = (profile, patch) => r => ({ ...r, artifacts: { ...r.artifacts, [profile]: { ...r.artifacts[profile], ...patch } } });
  const withIdentity = (profile, patch) => r => withArtifact(profile, { identity: { ...r.artifacts[profile].identity, ...patch } })(r);
  const promotion = [
    ['missing receipt', () => undefined, /promotion receipt is missing/u],
    ['array receipt', () => [], /promotion receipt is missing/u],
    ['format', r => ({ ...r, format: 'codexia-backend-build/v1' }), /strictly equal/u],
    ['event', r => ({ ...r, event: 'push' }), /strictly equal/u],
    ['main authority', r => ({ ...r, mainSha: '9'.repeat(40) }), /main authority mismatch/u],
    ['producer SHA format', r => ({ ...r, sourceSha: 'G'.repeat(40) }), /producer source SHA is invalid/u],
    ['producer equals main', r => ({ ...r, sourceSha: mainSha }), /must remain distinct from main release authority/u],
    ['run number version', r => ({ ...r, workflowRunNumber: 451 }), /does not match its workflow run number/u],
    ['tree', r => ({ ...r, sourceTree: 'f'.repeat(40) }), /tree differs from exact main tree/u],
    ...['workflowRunId', 'workflowAttempt', 'workflowId', 'prNumber', 'verifyRunId', 'proofRunId', 'verifyAttempt']
      .map(key => ['run field ' + key, r => ({ ...r, [key]: 0 }), new RegExp('Backend producer ' + key + ' is invalid', 'u')]),
    ['plan digest', r => ({ ...r, planDigest: 'sha256:' + '6'.repeat(64) }), /producer planDigest is invalid/u],
    ['merge base', r => ({ ...r, mergeBaseSha: 'x' }), /producer mergeBaseSha is invalid/u],
    ['missing artifacts', r => ({ ...r, artifacts: undefined }), /producer artifacts are missing/u],
    ...['core', 'full'].flatMap(profile => [
      ['missing ' + profile, r => ({ ...r, artifacts: { ...r.artifacts, [profile]: null } }), new RegExp(profile + ' producer artifact is missing', 'u')],
      [profile + ' artifact id', withArtifact(profile, { id: 0 }), new RegExp(profile + ' producer artifact identity is invalid', 'u')],
      [profile + ' attempt', withArtifact(profile, { producerAttempt: 0 }), new RegExp(profile + ' producer artifact identity is invalid', 'u')],
      [profile + ' digest', withArtifact(profile, { digest: '7'.repeat(64) }), new RegExp(profile + ' producer artifact digest is invalid', 'u')],
      [profile + ' archive', withArtifact(profile, { archiveSha256: 'sha256:' + '8'.repeat(64) }), new RegExp(profile + ' handoff archive digest is invalid', 'u')],
      [profile + ' image source', withIdentity(profile, { sourceSha: '9'.repeat(40) }), new RegExp(profile + ' image producer SHA mismatch', 'u')],
      [profile + ' image version', withIdentity(profile, { version: readComponentVersion('backend', '449') }), new RegExp(profile + ' image version mismatch', 'u')],
      [profile + ' image profile', withIdentity(profile, { profile: profile === 'core' ? 'full' : 'core' }), new RegExp(profile + ' image profile mismatch', 'u')],
      [profile + ' image epoch', withIdentity(profile, { apiEpoch: 2 }), new RegExp(profile + ' API epoch mismatch', 'u')],
      [profile + ' image persistence', withIdentity(profile, { persistenceFormat: 2 }), new RegExp(profile + ' persistence format mismatch', 'u')],
    ]),
    ['same artifact id', withArtifact('full', { id: 701 }), /Core and Full artifacts must be distinct/u],
    ['same artifact digest', withArtifact('full', { digest: 'sha256:' + '7'.repeat(64) }), /artifact digests must be distinct/u],
    ['platform divergence', withIdentity('full', { platform: 'linux/arm64' }), /Invalid backend update identity|identity mismatch: platform/u],
    ['fingerprint divergence', withIdentity('full', { migrationFingerprint: 'sha256:' + '0'.repeat(64) }), /identity mismatch: migrationFingerprint/u],
  ];
  for (const [name, change, expected] of promotion) rejects(promote(change), expected, 'promotion ' + name);
  rejects(promote(r => r, { compatibility: { apiEpoch: 0, persistenceFormat: 1 } }), /./u, 'zero API epoch');
  rejects(promote(r => r, { compatibility: undefined }), /./u, 'missing compatibility');

  const build = () => ({ ...context, format: 'codexia-backend-build/v1', event: 'push', sourceSha: mainSha,
    version: readComponentVersion('backend', '451'), workflowRunId: 700, workflowRunNumber: 451, sourceTree: tree,
    artifacts: { core: { id: 701, digest: 'sha256:' + '1'.repeat(64), producerAttempt: 2, archiveSha256: '2'.repeat(64) },
      full: { id: 702, digest: 'sha256:' + '3'.repeat(64), producerAttempt: 2, archiveSha256: '4'.repeat(64) } } });
  const main = (change, event = 'push') => () => buildRecord('backend', mainSha, null,
    { core: image('b'), full: image('c'), compatibility, event, mainTree: tree, receipt: change({ ...build(), event }) });
  assert.ok(main(r => r)(), 'control: unmodified build receipt is accepted');
  const buildArtifact = (profile, patch) => r => ({ ...r, artifacts: { ...r.artifacts, [profile]: { ...r.artifacts[profile], ...patch } } });
  const builds = [
    ['format', r => ({ ...r, format: 'codexia-backend-promotion/v1' }), /strictly equal/u],
    ['event', r => ({ ...r, event: 'workflow_run' }), /strictly equal/u],
    ['source', r => ({ ...r, sourceSha: '9'.repeat(40) }), /build source differs from main release authority/u],
    ['version', r => ({ ...r, workflowRunNumber: 452 }), /build version differs from its workflow run number/u],
    ['tree', r => ({ ...r, sourceTree: 'f'.repeat(40) }), /build tree differs from exact main tree/u],
    ['run id', r => ({ ...r, workflowRunId: 0 }), /build run identity is invalid/u],
    ['run number', r => ({ ...r, workflowRunNumber: 0 }), /Invalid release workflow run number/u],
    ['missing artifacts', r => ({ ...r, artifacts: undefined }), /build artifact receipt is missing/u],
    ...['core', 'full'].flatMap(profile => [
      ['missing ' + profile, r => ({ ...r, artifacts: { ...r.artifacts, [profile]: null } }), new RegExp(profile + ' build artifact is missing', 'u')],
      [profile + ' id', buildArtifact(profile, { id: 0 }), new RegExp(profile + ' build artifact identity is invalid', 'u')],
      [profile + ' attempt', buildArtifact(profile, { producerAttempt: -1 }), new RegExp(profile + ' build artifact identity is invalid', 'u')],
      [profile + ' digest', buildArtifact(profile, { digest: '1'.repeat(64) }), new RegExp(profile + ' build artifact digest is invalid', 'u')],
      [profile + ' archive', buildArtifact(profile, { archiveSha256: undefined }), new RegExp(profile + ' build archive digest is invalid', 'u')],
    ]),
    ['same id', buildArtifact('full', { id: 701 }), /Core and Full artifacts must be distinct/u],
    ['same digest', buildArtifact('full', { digest: 'sha256:' + '1'.repeat(64) }), /artifact digests must be distinct/u],
  ];
  for (const [name, change, expected] of builds) rejects(main(change), expected, 'build ' + name);
  const completion = main(r => r, 'workflow_run');
  assert.ok(completion(), 'control: workflow_run build receipt is accepted');
  rejects(main(r => ({ ...r, event: 'push' }), 'workflow_run'), /./u, 'event must follow the producer event');
});

test('historical backend publication proof is closed over its fields, producer events and bound runs', () => {
  const sourceSha = 'b'.repeat(40), tree = 'c'.repeat(40), compatibility = { apiEpoch: 1, persistenceFormat: 1 };
  const image = char => 'ghcr.io/yohn-jp/codexia-backend@sha256:' + char.repeat(64);
  const receipt = { ...context, format: 'codexia-backend-build/v1', event: 'workflow_run', sourceSha, version: readComponentVersion('backend', '451'),
    workflowRunId: 700, workflowRunNumber: 451, sourceTree: tree,
    artifacts: { core: { id: 701, digest: 'sha256:' + '1'.repeat(64), producerAttempt: 2, archiveSha256: '2'.repeat(64) },
      full: { id: 702, digest: 'sha256:' + '3'.repeat(64), producerAttempt: 2, archiveSha256: '4'.repeat(64) } } };
  const publication = { event: 'workflow_run', workflowHeadSha: 'd'.repeat(40), workflowRunId: 700, verifyRunId: 702 };
  const record = (change, event = 'workflow_run') => () => buildRecord('backend', sourceSha, null,
    { core: image('5'), full: image('6'), compatibility, event, receipt: { ...receipt, event }, mainTree: tree, publication: change(publication) });
  assert.deepEqual(record(p => p)().metadata.publication, publication);
  assert.equal(releaseRecord.assertBackendPublication(publication), publication);
  const rejected = [
    ['missing', () => undefined, /./u],
    ['null', () => null, /publication proof is missing/u],
    ['array', () => [], /publication proof is missing/u],
    ['extra field', p => ({ ...p, extra: 1 }), /./u],
    ['missing field', p => ({ event: p.event, workflowHeadSha: p.workflowHeadSha, workflowRunId: p.workflowRunId }), /./u],
    ['event', p => ({ ...p, event: 'push' }), /./u],
    ['head SHA', p => ({ ...p, workflowHeadSha: 'D'.repeat(40) }), /publication workflow SHA is invalid/u],
    ['workflow run', p => ({ ...p, workflowRunId: 0 }), /publication run identity is invalid/u],
    ['Verify run', p => ({ ...p, verifyRunId: 1.5 }), /publication run identity is invalid/u],
    ['head equals source', p => ({ ...p, workflowHeadSha: sourceSha }), /no distinct workflow HEAD/u],
  ];
  for (const [name, change, expected] of rejected) {
    if (name === 'missing') continue; // an absent proof legitimately means a non-historical release
    rejects(record(change), expected, 'publication ' + name);
  }
  rejects(record(p => p, 'push'), /Historical backend release requires verified completion/u, 'historical push producer');
});

test('frontend publication proof environment is only produced by a distinct completed workflow', () => {
  const sourceSha = 'a'.repeat(40);
  const env = { GITHUB_EVENT_NAME: 'workflow_run', GITHUB_SHA: 'd'.repeat(40), GITHUB_RUN_ID: '700', CODEXIA_VERIFY_RUN_ID: '702' };
  assert.deepEqual(releaseRecord.backendPublicationFromEnvironment(env, sourceSha),
    { event: 'workflow_run', workflowHeadSha: 'd'.repeat(40), workflowRunId: 700, verifyRunId: 702 });
  assert.equal(releaseRecord.backendPublicationFromEnvironment({ ...env, GITHUB_EVENT_NAME: 'push' }, sourceSha), undefined);
  rejects(() => releaseRecord.backendPublicationFromEnvironment({ ...env, GITHUB_RUN_ID: 'abc' }, sourceSha), /publication run identity is invalid/u, 'run id');
  rejects(() => releaseRecord.backendPublicationFromEnvironment({ ...env, CODEXIA_VERIFY_RUN_ID: undefined }, sourceSha), /publication run identity is invalid/u, 'verify run');
  assert.equal(releaseRecord.publicationInWorkflowWindow({ published_at: '2026-01-01T00:00:00Z' }, { created_at: '2026-01-01T00:00:01Z', updated_at: '2026-01-01T00:00:02Z' }), false);
  assert.equal(releaseRecord.publicationInWorkflowWindow(undefined, undefined), false);
});

test('backend records require a positive API epoch, an object build receipt and a well-formed source tree', () => {
  const sourceSha = 'b'.repeat(40), image = char => 'ghcr.io/yohn-jp/codexia-backend@sha256:' + char.repeat(64);
  const base = { core: image('5'), full: image('6'), compatibility: { apiEpoch: 1, persistenceFormat: 1 } };
  assert.ok(buildRecord('backend', sourceSha, null, base), 'control');
  for (const apiEpoch of [0, -1, 1.5, '1', undefined]) {
    rejects(() => buildRecord('backend', sourceSha, null, { ...base, compatibility: { apiEpoch, persistenceFormat: 1 } }), /falsy value/u, 'epoch ' + String(apiEpoch));
  }
  rejects(() => buildRecord('backend', sourceSha, null, { ...base, event: 'push', receipt: [1], mainTree: undefined }), /build receipt is missing/u, 'array build receipt');
  rejects(() => buildRecord('backend', sourceSha, null, { ...base, event: 'push', receipt: 'x', mainTree: undefined }), /build receipt is missing/u, 'string build receipt');
  const receipt = { ...context, format: 'codexia-backend-build/v1', event: 'push', sourceSha, version: readComponentVersion('backend', '451'),
    workflowRunId: 700, workflowRunNumber: 451, sourceTree: undefined, artifacts: {} };
  rejects(() => buildRecord('backend', sourceSha, null, { ...base, event: 'push', receipt, mainTree: undefined }), /build source tree is invalid/u, 'missing source tree');
  const frontend = { format: 'codexia-frontend-identity/v1', version: '0.1.77', sourceSha, profile: 'core', apiEpoch: 1 };
  rejects(() => buildRecord('frontend', sourceSha, frontend, { event: 'push', sourceSha, version: '0.1.77', workflowRunId: 1, workflowAttempt: 1,
    artifactId: 1, artifactDigest: 'c'.repeat(64), profile: 'core', apiEpoch: 1 }), /./u, 'Core frontend release');
});
