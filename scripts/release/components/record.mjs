#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { paginateGitHubArray } from '../../github/paginate-actions.mjs';
import {
  actionsRepository,
  assertBackendImageDigest,
  assertReleaseRepositoryBinding,
  deploymentRepository,
  matchesRepository,
} from '../../github/repository.mjs';
import { readBackendCompatibility } from '../../shared/api-epoch.mjs';
import {
  assertFrontendPublicationMetadata,
  backendPublicationFromEnvironment,
  buildComponentReleaseRecord,
  deploymentCertificateAssetName,
} from './record-model.mjs';

const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export function componentReleaseTagFromEnvironment(component, env = process.env) {
  assert.ok(['frontend', 'backend'].includes(component), 'Unknown component');
  const version = component === 'frontend' ? env.CODEXIA_FRONTEND_PRODUCER_VERSION : env.CODEXIA_BACKEND_PRODUCER_VERSION;
  assert.match(version ?? '', semver, 'Trusted component producer version is invalid');
  return `${component}-v${version}`;
}

export function frontendProducerFromEnvironment(env = process.env, identity) {
  const producer = {
    event: env.CODEXIA_FRONTEND_PRODUCER_EVENT,
    sourceSha: env.CODEXIA_FRONTEND_PRODUCER_SHA,
    version: env.CODEXIA_FRONTEND_PRODUCER_VERSION,
    workflowRunId: Number(env.CODEXIA_FRONTEND_PRODUCER_RUN_ID),
    workflowAttempt: Number(env.CODEXIA_FRONTEND_PRODUCER_ATTEMPT),
    artifactId: Number(env.CODEXIA_FRONTEND_ARTIFACT_ID),
    artifactDigest: env.CODEXIA_FRONTEND_ARTIFACT_DIGEST,
    profile: identity.profile,
    apiEpoch: identity.apiEpoch,
  };
  if (producer.event === 'pull_request')
    Object.assign(producer, {
      prNumber: Number(env.CODEXIA_FRONTEND_PRODUCER_PR_NUMBER),
      workflowId: Number(env.CODEXIA_FRONTEND_PRODUCER_WORKFLOW_ID),
      verifyRunId: Number(env.CODEXIA_FRONTEND_VERIFY_RUN_ID),
      proofRunId: Number(env.CODEXIA_FRONTEND_PR_VERIFY_RUN_ID),
      verifyAttempt: Number(env.CODEXIA_FRONTEND_VERIFY_ATTEMPT),
      planDigest: env.CODEXIA_FRONTEND_VERIFY_PLAN_DIGEST,
      sourceTree: env.CODEXIA_FRONTEND_PRODUCER_TREE,
      mergeBaseSha: env.CODEXIA_FRONTEND_PRODUCER_BASE_SHA,
    });
  return producer;
}

export function componentReleaseRecordFromEnvironment(env = process.env) {
  const context = actionsRepository(env);
  const sha = env.CODEXIA_SOURCE_SHA || env.GITHUB_SHA;
  assert.match(sha ?? '', /^[a-f0-9]{40}$/u, 'Component release source SHA is invalid');
  const component = process.argv[2];
  assert.ok(['frontend', 'backend'].includes(component));
  if (component === 'frontend') {
    const identity = JSON.parse(readFileSync(new URL('../../../app/dist/desktop/update-identity.json', import.meta.url), 'utf8'));
    const producer = frontendProducerFromEnvironment(env, identity);
    const mainTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    return buildComponentReleaseRecord(component, sha, identity, producer, mainTree, context);
  }
  const full = env.CODEXIA_CERTIFIED_FULL_IMAGE;
  const compatibility = readBackendCompatibility();
  const producer = {
    full,
    compatibility,
    event: env.CODEXIA_BACKEND_PRODUCER_EVENT,
    publication: backendPublicationFromEnvironment(env, sha),
  };
  if (producer.event === 'pull_request') {
    const directory = env.CODEXIA_BACKEND_PROMOTION_DIR;
    assert.ok(typeof directory === 'string' && path.isAbsolute(directory), 'Backend promotion receipt directory is invalid');
    producer.receipt = JSON.parse(readFileSync(path.join(directory, 'codexia-backend-promotion.json'), 'utf8'));
    producer.mainTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
  } else {
    assert.ok(['push', 'workflow_run'].includes(producer.event), 'Backend producer event is invalid');
    const manifest = env.CODEXIA_BACKEND_ARTIFACT_MANIFEST;
    assert.ok(typeof manifest === 'string' && path.isAbsolute(manifest), 'Backend build manifest path is invalid');
    producer.receipt = JSON.parse(readFileSync(manifest, 'utf8'));
    producer.mainTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
  }
  return buildComponentReleaseRecord(component, sha, null, producer, undefined, context);
}

async function main() {
  const env = process.env;
  const context = actionsRepository(env);
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.ok(['push', 'workflow_run'].includes(env.GITHUB_EVENT_NAME), 'Component release requires main or verified completion');
  const token = env.GH_TOKEN;
  assert.ok(token);
  const github = createGitHubOctokit({ token });
  const expectedTag = componentReleaseTagFromEnvironment(process.argv[2], env);
  const release = componentReleaseRecordFromEnvironment(env);
  assert.equal(release.tag, expectedTag, 'Component release metadata differs from the trusted producer version');
  const certificate = process.argv[2] === 'backend' ? deploymentCertificateFromEnvironment(release, env) : undefined;
  await recordComponentRelease(release, { github, context, certificate });
}

export function deploymentCertificateFromEnvironment(release, env) {
  const directory = env.CODEXIA_DEPLOYMENT_CERTIFICATE_DIR;
  assert.ok(typeof directory === 'string' && path.isAbsolute(directory), 'Deployment certificate directory is invalid');
  const bytes = readFileSync(path.join(directory, 'full.json'));
  // A published asset cannot be replaced, so a certificate of another image must not reach the Release.
  assert.equal(JSON.parse(bytes).image, release.metadata.images.full, 'Deployment certificate differs from the released image');
  return { name: deploymentCertificateAssetName(release.targetSha, Number(env.GITHUB_RUN_ID)), bytes };
}

// What makes a GitHub release a component publication record; shared by the publisher retry and the release source gate.
export function assertComponentReleaseBinding(release, tagRef, { component, version, sourceSha }, context) {
  assert.equal(release?.tag_name, `${component}-v${version}`, `Existing ${component} release tag mismatch`);
  assert.equal(release?.draft, false, `Existing ${component} release must be published`);
  assert.equal(release?.prerelease, false, `Existing ${component} release cannot be a prerelease`);
  assert.equal(tagRef?.object?.type, 'commit', `Existing ${component} tag must directly name its source`);
  assert.equal(tagRef.object.sha, sourceSha, `Existing ${component} tag/main source mismatch`);
  assert.equal(typeof release.body, 'string', `Existing ${component} release metadata is missing`);
  const blocks = [...release.body.matchAll(/```json\s*\n([\s\S]*?)\n```/gu)];
  assert.equal(blocks.length, 1, `Existing ${component} release metadata block is ambiguous`);
  const metadata = JSON.parse(blocks[0][1]);
  assertReleaseRepositoryBinding(metadata, context);
  assert.equal(metadata.component, component, `Existing release records another component than ${component}`);
  assert.equal(metadata.version, version, `Existing ${component} release records another version`);
  assert.equal(metadata.sourceSha, sourceSha, `Existing ${component} release records another source`);
  if (component === 'backend') {
    assertBackendImageDigest(metadata.images?.full, context.repository);
    // Releases published before Core distribution stopped also bind a Core image.
    if (metadata.images.core !== undefined) assertBackendImageDigest(metadata.images.core, context.repository);
  } else assertFrontendPublicationMetadata(metadata);
  return metadata;
}

export async function assertComponentReleaseRecorded(release, { github, context, certificate }) {
  assertReleaseRepositoryBinding(release.metadata, context);
  const { owner, repo } = deploymentRepository(context.repository);
  const { data: current } = await github.rest.repos.get({ owner, repo });
  assert.ok(matchesRepository(current, context), 'Component release target repository changed');
  const { data: ref } = await github.rest.git.getRef({ owner, repo, ref: `tags/${release.tag}` });
  assert.equal(ref?.object?.type, 'commit');
  assert.equal(ref.object.sha, release.targetSha, 'Component version already belongs to a different source');
  const { data: existing } = await github.rest.repos.getReleaseByTag({ owner, repo, tag: release.tag });
  assert.equal(existing.tag_name, release.tag);
  assert.equal(existing.body, release.body, 'Existing component release binds different metadata');
  assert.equal(existing.draft, false);
  if (certificate) assertReleasedCertificate(existing, certificate);
}

// The publication and every retry of it end in the same state: an immutable Release that holds exactly these certificate bytes.
function assertReleasedCertificate(release, { name, bytes }) {
  assert.equal(release.immutable, true, `Published ${release.tag_name} is not immutable`);
  const assets = release.assets ?? [];
  assert.ok(
    assets.some(asset => asset.name === name),
    `Published ${release.tag_name} has no deployment certificate of this publication run and cannot gain assets`,
  );
  assert.equal(assets.length, 1, `Published ${release.tag_name} must hold exactly the deployment certificate`);
  const [asset] = assets;
  assert.equal(asset.state, 'uploaded', 'Deployment certificate asset is incomplete');
  assert.equal(asset.digest, `sha256:${createHash('sha256').update(bytes).digest('hex')}`, 'Deployment certificate asset digest differs');
  assert.equal(asset.size, bytes.length, 'Deployment certificate asset size differs');
}

// A draft may be rebuilt only when it is what an interrupted attempt of this publication left behind.
function isInterruptedDraft(draft, release, certificate) {
  return (
    draft.target_commitish === release.targetSha &&
    draft.name === release.title &&
    draft.body === release.body &&
    draft.prerelease === false &&
    (draft.assets ?? []).every(asset => asset.name === certificate.name)
  );
}

// Shared immutable tag and release writer. The caller must first certify the
// producer and verify the deployed identity in its protected release lane.
// A published release is immutable, so an asset is attached to a draft before it is published.
export async function recordComponentRelease(release, { github, context, certificate }) {
  const expectedTag = release.tag;
  assert.match(expectedTag, /^(?:frontend|backend)-v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u);
  assert.match(release.targetSha, /^[a-f0-9]{40}$/u);
  assertReleaseRepositoryBinding(release.metadata, context);
  const { owner, repo } = deploymentRepository(context.repository);
  const { data: current } = await github.rest.repos.get({ owner, repo });
  assert.ok(matchesRepository(current, context), 'Component release target repository changed');
  const request = async (operation, call, allowMissing = false) => {
    try {
      return (await call()).data;
    } catch (error) {
      if (allowMissing && error?.status === 404) return null;
      const status = Number.isSafeInteger(error?.status) ? `: HTTP ${error.status}` : '';
      throw new Error(`Cannot ${operation} ${expectedTag}${status}`, { cause: error });
    }
  };
  const readTag = () => request('read tag', () => github.rest.git.getRef({ owner, repo, ref: `tags/${expectedTag}` }), true);
  let ref = await readTag();
  if (!ref) {
    await request('create tag', () => github.rest.git.createRef({ owner, repo, ref: `refs/tags/${expectedTag}`, sha: release.targetSha }));
    ref = await readTag();
  }
  assert.equal(ref?.object?.type, 'commit');
  assert.equal(ref.object.sha, release.targetSha, 'Component version already belongs to a different source');
  const existing = await request('read release', () => github.rest.repos.getReleaseByTag({ owner, repo, tag: expectedTag }), true);
  const fields = {
    owner,
    repo,
    tag_name: release.tag,
    target_commitish: release.targetSha,
    name: release.title,
    body: release.body,
    prerelease: false,
    make_latest: 'false',
  };
  if (existing) {
    assert.equal(existing.tag_name, release.tag);
    assert.equal(existing.body, release.body, 'Existing component release binds different metadata');
    assert.equal(existing.draft, false);
  } else if (certificate) {
    const releases = await request('list releases', async () => ({
      data: await paginateGitHubArray(github, github.rest.repos.listReleases, { owner, repo }),
    }));
    const drafts = releases.filter(item => item.draft && item.tag_name === release.tag);
    // Every draft is checked before any is deleted.
    assert.ok(
      drafts.every(item => isInterruptedDraft(item, release, certificate)),
      `A draft of ${expectedTag} differs from this publication; it is not deleted`,
    );
    for (const stale of drafts)
      await request('delete draft release', () => github.rest.repos.deleteRelease({ owner, repo, release_id: stale.id }));
    const draft = await request('create release', () => github.rest.repos.createRelease({ ...fields, draft: true }));
    await request('upload deployment certificate to', () =>
      github.rest.repos.uploadReleaseAsset({
        owner,
        repo,
        release_id: draft.id,
        name: certificate.name,
        data: certificate.bytes,
        headers: { 'content-type': 'application/json', 'content-length': certificate.bytes.length },
      }),
    );
    await request('publish release', () => github.rest.repos.updateRelease({ ...fields, release_id: draft.id, draft: false }));
  } else {
    await request('create release', () => github.rest.repos.createRelease({ ...fields, draft: false }));
  }
  await assertComponentReleaseRecorded(release, { github, context, certificate });
  console.log(`Recorded ${release.title} from ${release.targetSha}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Component release recording failed');
    process.exitCode = 1;
  });
}
