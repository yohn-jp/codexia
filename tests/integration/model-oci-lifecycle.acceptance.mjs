import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parsePostgresImage } from '../../scripts/shared/postgres-image.mjs';
import { isRealDirectory, validateImageReference, validateModelCachePath, validateOciEngine } from './model-oci-lifecycle-arguments.mjs';

const execFile = promisify(execFileCallback);
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const helperDirectory = dirname(fileURLToPath(import.meta.url));
const helperFilename = join(helperDirectory, 'model-oci-lifecycle.container.mjs');
const defaultModelCache = '/tmp/codexia-model-runtime-edc033c/home/.arcadia/models';
const modelCache = validateModelCachePath(process.env.CODEXIA_P13_MODEL_CACHE, defaultModelCache);
const modelRefs = {
  embedding: { id: 'Xenova/multilingual-e5-small', revision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78' },
  reranker: { id: 'mogolloni/bge-reranker-v2-m3-onnx', revision: 'e5023553f6c47f09057da7a19cdd79ef850a4985' },
};
// The production image runs as UID/GID 1000 (`node`). Map the rootless
// runner's owned private bind mounts to that identity while preserving the
// image's configured user; bare keep-id maps the runner to its own UID instead.
const nodeUserNamespace = '--userns=keep-id:uid=1000,gid=1000';

async function run(command, args, options = {}) {
  const result = await execFile(command, args, {
    cwd: options.cwd ?? root,
    encoding: 'utf8',
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    timeout: options.timeout ?? 120_000,
  });
  return result.stdout.trim();
}

async function git(cwd, ...args) {
  return run('git', args, { cwd, timeout: 60_000 });
}

function writeText(files, path, content) {
  files[path] = content;
}
function writeYaml(files, path, value) {
  writeText(files, path, JSON.stringify(value) + '\n');
}

async function choosePort() {
  const server = await import('node:net').then(({ createServer }) => createServer());
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise((resolveClose, reject) => server.close(error => (error ? reject(error) : resolveClose())));
  return address.port;
}

async function createFixture(sceneCount = 240) {
  const seed = {};
  const projectTitle = 'Synthetic OCI model lifecycle work';
  await writeYaml(seed, 'plot/volumes/v1/volume.yaml', { id: 'vol-one', type: 'volume', name: '第一巻', order: 1 });
  await writeYaml(seed, 'plot/volumes/v1/chapters/c1/chapter.yaml', {
    id: 'ch-one',
    type: 'chapter',
    title: '第一章',
    volume: 'vol-one',
    order: 1,
  });
  await writeText(
    seed,
    'bible/characters/hero/profile.yaml',
    ['id: char-hero', 'type: character', 'name: 星野', 'aliases: [星野]', 'voicePatterns:', '  firstPerson: [僕]', ''].join('\n'),
  );

  for (let index = 0; index < sceneCount; index += 1) {
    const suffix = String(index + 1).padStart(2, '0');
    const sceneId = 'sc-synthetic-' + suffix;
    const manuscriptPath = 'manuscript/v1/' + sceneId + '.md';
    await writeYaml(seed, 'plot/volumes/v1/chapters/c1/scenes/' + sceneId + '.yaml', {
      id: sceneId,
      type: 'scene',
      name: '合成場面 ' + suffix,
      chapter: 'ch-one',
      volume: 'vol-one',
      order: index + 1,
      appears: ['char-hero'],
      speakerCount: 1,
      manuscript: manuscriptPath,
    });
    const contrast = index % 2 === 0 ? '雨上がりの路地に白い花が咲いた。' : '朝の市場で赤い林檎を買った。';
    const dialogue = index === 0 ? '星野は灯りを見た。『俺が行く。』' : '星野は灯りを見た。『僕が行く。』';
    await writeText(
      seed,
      manuscriptPath,
      [
        '---',
        'title: ' + sceneId,
        '---',
        '夜遅く駅に着き、青い切符を握りしめた。静かなホームで遠い汽笛を聞いた。',
        contrast,
        dialogue,
        '',
      ].join('\n'),
    );
  }

  const nlpSettings = { externalEnabled: { 'setting-qa': false, rewrite: false } };
  const semanticSettings = JSON.stringify({ schemaVersion: 1, rerankerEnabled: false }, null, 2) + '\n';
  const dismissals = JSON.stringify({ candidateId: 'author-dismissed-p13-oci-fixture', timestamp: '2026-10-17T00:00:00.000Z' }) + '\n';
  await writeText(seed, 'meta/scriptorium/modules/semantic/settings.json', semanticSettings);
  await writeText(seed, 'meta/scriptorium/modules/semantic/contradiction-dismissals.jsonl', dismissals);

  return { projectTitle, files: seed, nlpSettings, semanticSettings, dismissals };
}

function safeBuildEnvironment() {
  const names = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'TZ',
    'XDG_RUNTIME_DIR',
    'TMPDIR',
    'SSL_CERT_FILE',
    'NIX_SSL_CERT_FILE',
    'NIX_PATH',
    'NIX_PROFILES',
    'DBUS_SESSION_BUS_ADDRESS',
  ];
  return Object.fromEntries(names.flatMap(name => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
}

async function waitForReplacementReady(podman, name) {
  const script =
    'fetch("http://127.0.0.1:3000/health/live").then(async (response) => { await response.arrayBuffer(); if (!response.ok) process.exit(1); }).catch(() => process.exit(1));';
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      await run(podman, ['exec', name, 'node', '-e', script], { timeout: 5_000, maxBuffer: 256_000 });
      return;
    } catch {
      await delay(250);
    }
  }
  throw new Error('replacement full-profile OCI server did not become live');
}

test('full OCI runs actual tokenizer, speaker, E5 and BGE lifecycle and survives replacement', { timeout: 2_700_000 }, async () => {
  const podman = validateOciEngine(process.env.OCI_ENGINE);
  const configuredImage = process.env.CODEXIA_P13_IMAGE;
  const commit = await git(root, 'rev-parse', 'HEAD');
  const tree = await git(root, 'rev-parse', 'HEAD^{tree}');
  const image = validateImageReference(configuredImage, 'localhost/codexia:p13-full-' + commit.slice(0, 7));
  const port = await choosePort();
  const verifyEnvironment = {
    ...safeBuildEnvironment(),
    OCI_ENGINE: podman,
    CODEXIA_PROFILE: 'full',
    CODEXIA_OCI_IMAGE: image,
    CODEXIA_OCI_PORT: String(port),
  };
  const { stdout: verifyOutput } = await execFile('bash', ['scripts/verification/runtime/oci.sh'], {
    cwd: root,
    env: verifyEnvironment,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 600_000,
  });
  const verificationLines = verifyOutput
    .trim()
    .split('\n')
    .filter(
      line =>
        line.startsWith('OCI startup checks passed:') ||
        line.startsWith('Image ID:') ||
        line.startsWith('Startup cgroup measurement:') ||
        line.startsWith('Startup process measurement:') ||
        line.startsWith('OCI shutdown check passed:'),
    );
  assert.ok(
    verificationLines.some(line => line.startsWith('OCI startup checks passed:')),
    'the existing full-profile OCI verifier must pass',
  );
  assert.ok(
    verificationLines.some(line => line.startsWith('OCI shutdown check passed:')),
    'the production launcher must drain on SIGTERM',
  );
  const imageInspection = await run(podman, [
    'image',
    'inspect',
    '--format',
    '{{.Id}} {{.Digest}} {{.Os}}/{{.Architecture}} {{.Size}}',
    image,
  ]);
  const [imageId, imageDigest, platform, imageBytes] = imageInspection.split(' ');
  assert.match(imageId, /^(?:sha256:)?[a-f0-9]{64}$/u);
  assert.match(imageDigest, /^sha256:[a-f0-9]{64}$/u);
  assert.equal(platform, 'linux/amd64');

  assert.equal(await isRealDirectory(modelCache), true, 'model cache must be a real directory');
  for (const model of Object.values(modelRefs)) {
    const modelDir = join(modelCache, model.id, model.revision, 'onnx');
    assert.equal(await isRealDirectory(modelDir), true, 'pinned model cache entry must be a real directory: ' + model.id);
  }

  const temporaryRoot = await mkdtemp(join(tmpdir(), 'codexia-p13-full-oci-'));
  const dataDirectory = join(temporaryRoot, 'data');
  const outputDirectory = join(temporaryRoot, 'output');
  const envFilename = join(temporaryRoot, 'container.env');
  const authDirectory = join(temporaryRoot, 'auth');
  const customName = 'codexia-p13-lifecycle-' + process.pid + '-' + randomBytes(4).toString('hex');
  const replacementName = 'codexia-p13-replacement-' + process.pid + '-' + randomBytes(4).toString('hex');
  const projectId = randomUUID();
  const network = customName + '-net';
  const databaseName = customName + '-db';
  const bootstrapName = customName + '-auth-bootstrap';
  const oidcName = customName + '-oidc';
  const databasePassword = randomBytes(24).toString('hex');
  let networkCreated = false;
  let databaseStarted = false;
  let customStarted = false;
  let replacementStarted = false;
  let candidatePassed = false;

  try {
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
    await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
    await mkdir(authDirectory, { mode: 0o700 });
    const fixture = await createFixture();
    await writeFile(
      join(outputDirectory, 'fixture.json'),
      JSON.stringify({
        projectTitle: fixture.projectTitle,
        files: fixture.files,
        nlpSettings: fixture.nlpSettings,
      }),
      { mode: 0o600 },
    );
    // Private disposable DB; neither inference container nor database has public network egress.
    await run(podman, ['network', 'create', '--internal', network]);
    networkCreated = true;
    await run(
      podman,
      [
        'run',
        '--detach',
        '--name',
        databaseName,
        '--network',
        network,
        '--env',
        'POSTGRES_USER=codexia',
        '--env',
        'POSTGRES_DB=codexia_test',
        '--env',
        'POSTGRES_PASSWORD=' + databasePassword,
        parsePostgresImage(await readFile(join(root, 'deploy/quadlet/codexia-db.container'), 'utf8')),
      ],
      { timeout: 120_000 },
    );
    databaseStarted = true;
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        await run(podman, ['exec', databaseName, 'pg_isready', '-h', '127.0.0.1', '-U', 'codexia', '-d', 'codexia_test'], {
          timeout: 5000,
        });
        ready = true;
        break;
      } catch {
        await delay(500);
      }
    }
    assert.ok(ready, 'disposable PostgreSQL did not become ready');
    const authIdentity = await run(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
      umask 077
      source "$1"
      shift
      setup_oci_better_auth "$@"
      printf '%s\n%s\n' "$oci_owner_subject" "$OCI_AUTH_IOS_CLIENT"
    `,
        'setup-model-oci-auth',
        join(root, 'scripts/verification/runtime/better-auth-fixture.sh'),
        podman,
        image,
        network,
        databaseName,
        authDirectory,
        bootstrapName,
        oidcName,
        'codexia_test',
        nodeUserNamespace,
      ],
      { timeout: 180_000 },
    );
    const [ownerSubject, iosClientId] = authIdentity.split('\n');
    assert.match(ownerSubject, /^[a-zA-Z0-9._@:/|+-]+$/u);
    assert.match(iosClientId, /^[a-zA-Z0-9_-]+$/u);
    const modelLink = join(dataDirectory, 'module-cache', 'semantic', 'semantic', 'models');
    await mkdir(dirname(modelLink), { recursive: true });
    await symlink('/models', modelLink);

    await writeFile(
      envFilename,
      [
        'CODEXIA_OAUTH_OWNER_SUBJECT=' + ownerSubject,
        'P13_OAUTH_IOS_CLIENT=' + iosClientId,
        'P13_PROJECT_ID=' + projectId,
        'CODEXIA_DATABASE_URL=postgres://codexia:' + databasePassword + '@' + databaseName + ':5432/codexia_test',
        'CODEXIA_DATABASE_MIGRATE_ON_START=1',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    const outputVolume = outputDirectory + ':/p13-output:rw';
    const commonMounts = [
      '--volume',
      dataDirectory + ':/data:rw',
      '--volume',
      modelCache + ':/models:ro',
      '--volume',
      helperDirectory + ':/app/p13-harness:ro',
      '--volume',
      join(authDirectory, 'oidc/fixture.mjs') + ':/fixture/fixture.mjs:ro',
      '--volume',
      join(authDirectory, 'oidc/tls.crt') + ':/fixture/tls.crt:ro',
      '--volume',
      outputVolume,
    ];
    const commonEnv = [
      '--env-file',
      envFilename,
      '--env-file',
      join(authDirectory, 'auth.env'),
      '--env',
      'NODE_EXTRA_CA_CERTS=/fixture/tls.crt',
      '--env',
      'HOST=0.0.0.0',
      '--env',
      'PORT=3000',
      '--env',
      'CODEXIA_PROFILE=full',
      '--env',
      'CODEXIA_DATA_DIR=/data',
      '--env',
      'CODEXIA_MODEL_ACCEPTANCE_DIAGNOSTICS=1',
      '--env',
      'ARCADIA_TOKENIZER_BACKEND=auto',
      '--env',
      'HF_HUB_OFFLINE=1',
    ];

    await run(
      podman,
      [
        'run',
        '--detach',
        '--name',
        customName,
        '--log-driver',
        'k8s-file',
        nodeUserNamespace,
        '--network',
        network,
        '--network-alias',
        'codexia-api',
        ...commonEnv,
        ...commonMounts,
        image,
        'node',
        '/app/p13-harness/model-oci-lifecycle.container.mjs',
        'lifecycle',
      ],
      { timeout: 30_000 },
    );
    customStarted = true;
    const customExit = await run(podman, ['wait', customName], { timeout: 720_000, maxBuffer: 256_000 });
    if (customExit !== '0') {
      const diagnostic = async (command, args) => {
        try {
          return await run(command, args, { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
        } catch (error) {
          return 'unavailable (' + (error?.code ?? 'command-failed') + ')';
        }
      };
      const state = await diagnostic(podman, ['inspect', '--format', '{{json .State}}', customName]);
      const runtime = await diagnostic(podman, [
        'inspect',
        '--format',
        '{{.Config.User}}|{{.HostConfig.UsernsMode}}|{{json .HostConfig.LogConfig}}',
        customName,
      ]);
      const ownership = await diagnostic('stat', ['-c', '%u:%g %a %n', dataDirectory, outputDirectory]);
      // podman replays the container stderr on its own stderr; the failure message lives there.
      const logs = await diagnostic('sh', ['-c', 'exec "$0" logs "$1" 2>&1', podman, customName]);
      let failure;
      try {
        failure = await readFile(join(outputDirectory, 'failure.json'), 'utf8');
      } catch (error) {
        failure = 'unavailable (' + (error?.code ?? 'read-failed') + ')';
      }
      const redacted = value =>
        value.replaceAll(databasePassword, '[redacted]').replace(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu, '[redacted]');
      throw new Error(
        'in-container lifecycle acceptance exited with ' +
          customExit +
          '\ncontainer state: ' +
          redacted(state) +
          '\ncontainer runtime: ' +
          redacted(runtime) +
          '\nhost bind-mount ownership: ' +
          redacted(ownership) +
          '\nfailure file: ' +
          redacted(failure.slice(-12_000)) +
          '\ncontainer logs: ' +
          redacted(logs.slice(-12_000)),
      );
    }

    const lifecycle = JSON.parse(await readFile(join(outputDirectory, 'lifecycle.json'), 'utf8'));
    assert.equal(lifecycle.profile, 'full');
    assert.deepEqual(lifecycle.installedModules, [
      'story',
      'nlp',
      'diagnostics',
      'semantic',
      'speaker',
      'assistant',
      'publishing',
      'mcp',
      'search',
    ]);
    assert.equal(lifecycle.assertions.noWorkerAtEnabledIdle, true);
    assert.equal(lifecycle.assertions.disableOneConsumerPreservesOther, true);
    assert.equal(lifecycle.assertions.lastLeaseStopsWorker, true);
    assert.equal(lifecycle.assertions.diagnosticsCancellation.semanticJobActiveAtDisableRequest, true);
    assert.equal(lifecycle.assertions.diagnosticsCancellation.rebuildCompletedAfterDisableRequest, true);
    const sharedProviderUse = lifecycle.assertions.sharedProviderActualUse;
    assert.ok(sharedProviderUse);
    assert.equal(sharedProviderUse.diagnosticsModel.model, modelRefs.embedding.id);
    assert.equal(sharedProviderUse.diagnosticsModel.modelVersion, modelRefs.embedding.revision);
    assert.equal(sharedProviderUse.semanticModel.id, modelRefs.embedding.id);
    assert.equal(sharedProviderUse.semanticModel.revision, modelRefs.embedding.revision);
    assert.ok(sharedProviderUse.semanticResults > 0);
    assert.ok(sharedProviderUse.calls.some(call => call.module === 'diagnostics' && call.method === 'index'));
    assert.ok(sharedProviderUse.calls.some(call => call.module === 'diagnostics' && call.method === 'nearest'));
    assert.ok(sharedProviderUse.calls.some(call => call.module === 'semantic' && call.method === 'nearest'));
    assert.equal(lifecycle.assertions.derivedCacheDeletionAndRebuild.recovered, true);
    assert.equal(lifecycle.assertions.replacementSearch.reranker.revision, modelRefs.reranker.revision);
    assert.ok(lifecycle.resourceMeasurements.healthProbe.successfulRequests > 0);
    assert.equal(lifecycle.resourceMeasurements.healthProbe.failures, 0);
    const lifecyclePhases = new Map(lifecycle.phases.map(phase => [phase.name, phase]));
    for (const phase of [
      'actual-nlp-tokenizer-child',
      'actual-nlp-token-counter-child',
      'actual-speaker-and-lindera-children',
      'gated-diagnostics-semantic-lease-cancellation',
      'shared-diagnostics-semantic-real-inference',
      'replacement-e5-bge-search',
    ]) {
      assert.ok(lifecyclePhases.has(phase), 'missing lifecycle resource phase ' + phase);
      assert.ok(lifecyclePhases.get(phase).peakCompiled.compiledWorkerCount > 0, 'no compiled child was measured during ' + phase);
    }
    assert.equal(lifecyclePhases.get('after-disable-before-replacement').last.compiledWorkerCount, 0);
    assert.ok(lifecyclePhases.get('replacement-e5-bge-search').peakSemantic.semanticWorkerCount > 0);
    assert.equal(lifecyclePhases.get('shared-diagnostics-semantic-real-inference').peakSemantic.semanticWorkerCount, 1);

    const preserved = {
      'meta/scriptorium/modules/semantic/settings.json': fixture.semanticSettings,
      'meta/scriptorium/modules/semantic/contradiction-dismissals.jsonl': fixture.dismissals,
    };
    const expectedHashes = Object.entries(preserved).map(([path, content]) => ({
      path,
      sha256: createHash('sha256').update(content).digest('hex'),
    }));
    assert.deepEqual(lifecycle.preservedFiles, expectedHashes, 'model lifecycle must preserve canonical author records');
    assert.deepEqual(lifecycle.nlpConsent.value, fixture.nlpSettings);
    assert.ok(Number.isSafeInteger(lifecycle.nlpConsent.version) && lifecycle.nlpConsent.version > 0);

    // Remove the first API's network endpoint before the canonical launcher takes over its exact origin.
    await run(podman, ['rm', '--volumes', customName], { timeout: 30_000 });
    customStarted = false;

    await run(
      podman,
      [
        'run',
        '--detach',
        '--read-only',
        '--name',
        replacementName,
        nodeUserNamespace,
        '--network',
        network,
        '--network-alias',
        'codexia-api',
        ...commonEnv,
        ...commonMounts,
        image,
      ],
      { timeout: 30_000 },
    );
    replacementStarted = true;
    await waitForReplacementReady(podman, replacementName);
    await run(podman, ['exec', replacementName, 'node', '/app/p13-harness/model-oci-lifecycle.container.mjs', 'replacement-probe'], {
      timeout: 360_000,
      maxBuffer: 2 * 1024 * 1024,
    });

    const replacement = JSON.parse(await readFile(join(outputDirectory, 'replacement.json'), 'utf8'));
    assert.equal(replacement.mode, 'production-launcher-replacement');
    assert.equal(replacement.assertions.allInstalledModulesEnabled, true);
    assert.equal(replacement.assertions.noWorkerAtReplacementIdle, true);
    assert.equal(replacement.assertions.persistedDerivedIndex, true);
    assert.deepEqual(replacement.preservedFiles, expectedHashes, 'replacement must read the same canonical author records');
    assert.deepEqual(replacement.nlpConsent, lifecycle.nlpConsent, 'replacement must read the same applied NLP consent record');
    assert.equal(replacement.snapshot.projectId, projectId);
    assert.deepEqual(replacement.snapshot, lifecycle.snapshot);
    assert.equal(replacement.assertions.realReplacementInference.reranker.revision, modelRefs.reranker.revision);
    assert.ok(replacement.resourceMeasurements.healthProbe.successfulRequests > 0);
    assert.equal(replacement.resourceMeasurements.healthProbe.failures, 0);

    await run(podman, ['kill', '--signal', 'TERM', replacementName], { timeout: 20_000 });
    const replacementExit = await run(podman, ['wait', replacementName], { timeout: 45_000 });
    assert.equal(replacementExit, '0');
    const replacementLogs = await run(podman, ['logs', replacementName], { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
    assert.ok(replacementLogs.includes('Codexia shutdown complete'), 'production replacement must finish its SIGTERM drain');

    const candidateEvidence = {
      sourceCommit: commit,
      sourceTree: tree,
      image: {
        tag: image,
        id: imageId,
        digest: imageDigest,
        platform,
        sizeBytes: Number(imageBytes),
        sizeField: 'Podman image inspect .Size',
      },
      verificationLines,
      modelCache,
      modelRefs,
      lifecycle,
      replacement,
    };
    console.log('P13 full OCI candidate evidence: ' + JSON.stringify(candidateEvidence));
    candidatePassed = true;
  } finally {
    if (customStarted) await run(podman, ['rm', '--volumes', '--force', customName], { timeout: 30_000 }).catch(() => {});
    if (replacementStarted) await run(podman, ['rm', '--volumes', '--force', replacementName], { timeout: 30_000 }).catch(() => {});
    if (networkCreated)
      await run(podman, ['rm', '--volumes', '--force', '--ignore', bootstrapName, oidcName], { timeout: 30_000 }).catch(() => {});
    if (databaseStarted) await run(podman, ['rm', '--volumes', '--force', databaseName], { timeout: 30_000 }).catch(() => {});
    if (networkCreated) await run(podman, ['network', 'rm', network], { timeout: 30_000 }).catch(() => {});
    await rm(envFilename, { force: true });
    await rm(authDirectory, { recursive: true, force: true });
    if (candidatePassed || process.env.CODEXIA_P13_KEEP_FAILED !== '1') {
      await rm(temporaryRoot, { recursive: true, force: true });
    } else {
      console.error('P13 synthetic acceptance data retained for diagnosis at ' + temporaryRoot);
    }
  }
});
