import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { THREAGILE_IMAGE } from '../../architecture/constants.mjs';
import { aquaToolArchives } from '../../shared/aqua.mjs';
import { parsePostgresImage } from '../../shared/postgres-image.mjs';
import { isTraceTestSource } from '../../strictdoc/test-source-path.mjs';
import { browserRuntimeRequirements, CHROMIUM_SQUASHFS } from '../browser/image-digests.mjs';
import {
  CONFORMANCE_TASKS,
  isFastifyGenerationInput,
  isOpenApiGenerationInput,
  PREBUILT_UNITS,
  requiredBuildProfile,
  testFilePattern,
  VERIFICATION_GROUPS,
  WORKSPACES,
} from '../impact/contract.mjs';
import { createWorkspaceGraph } from '../impact/workspace-graph.mjs';

const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const dependencyPath = file =>
  /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.node-version|\.nvmrc)$/u.test(file) ||
  file === 'tests/conformance/http/requirements.lock.txt' ||
  file === 'scripts/strictdoc/requirements.lock.txt';
export const ROOT_VERIFICATION_DOCUMENTS = Object.freeze([
  'docs/deployment/ANSIBLE-PUSH-DEPLOYMENT.sdoc',
  'docs/deployment/BACKUP.sdoc',
  'docs/deployment/IAC.sdoc',
  'docs/deployment/IOS-CLIENT.sdoc',
  'docs/deployment/PUSH-DEPLOYMENT.sdoc',
  'docs/deployment/PUSH-HOST-CI.sdoc',
  'docs/deployment/DEPLOYMENT-REFERENCE.sdoc',
]);
export function isNativeSpecification(file) {
  return /^docs\/.*\.(?:sdoc|sgra)$/u.test(file) || /^docs\/.*\/_assets\//u.test(file);
}
export function isDesignProjectionModel(file) {
  return /^docs\/(?:architecture\/diagrams\/[^/]+\.(?:mmd|json)|design\/screen-(?:catalog|journeys)\.json)$/u.test(file);
}
const rootVerificationDocuments = new Set(ROOT_VERIFICATION_DOCUMENTS);
// These native bootstrap sources select both root verification and the requirements trace.
export const BOOTSTRAP_TRACE_INPUTS = Object.freeze([
  'deploy/ansible/host-lock-held.py',
  'deploy/postgres/010-create-app-role.sh',
  'deploy/postgres/check-volume.mjs',
  'deploy/postgres/provision-state-database.sql',
  'deploy/postgres/recover-app-role.sql',
  'deploy/postgres/reset-absent-app-database.py',
  'deploy/postgres/state-backend-files.py',
  'deploy/postgres/verify-roles.sql',
  'deploy/product-contract.json',
  'deploy/tools/aqua.yaml',
  'deploy/tools/aqua-checksums.json',
  'deploy/tools/bootstrap-pin.json',
  'scripts/shared/aqua.mjs',
  'deploy/quadlet/codexia-db.container',
  'deploy/quadlet/codexia-postgres.volume',
  'deploy/quadlet/codexia.network',
  'deploy/quadlet/codexia-data.network',
  'deploy/quadlet/codexia-data.volume',
  'deploy/systemd/codexia-api-gate',
  'deploy/systemd/codexia-api-gate.service',
  'deploy/systemd/codexia-api.socket',
  'deploy/systemd/codexia-cloudflared.service',
  'scripts/deployment/engine/host-program.mjs',
  'scripts/deployment/engine/ports.mjs',
  'scripts/deployment/host/base-runtime.mjs',
  'scripts/deployment/host/backup-runtime.mjs',
  'scripts/deployment/host/backup-database.mjs',
  'scripts/deployment/engine/host-vars.mjs',
  'deploy/backup/database-clock.sql',
  'deploy/backup/database-login.sql',
  'deploy/backup/database-socket-policy.sql',
  'deploy/backup/database-state.sql',
  'deploy/backup/prepare-console-roles.sql',
  'deploy/backup/sealing-key-state.sql',
  'deploy/backup/verify-heartbeat.sql',
  'scripts/deployment/host/configure.mjs',
  'scripts/deployment/host/auth-runtime.mjs',
  'scripts/deployment/host/secrets.mjs',
  'scripts/deployment/host/state-backend.mjs',
  'scripts/deployment/host/db-container.mjs',
  'scripts/deployment/host/main.mjs',
  'scripts/deployment/host/observe.mjs',
  'scripts/deployment/local/bootstrap.mjs',
  'scripts/deployment/local/environment.mjs',
  'scripts/deployment/local/operator.mjs',
  'scripts/deployment/local/operator-protocol.mjs',
  'scripts/deployment/local/operator-uninstall.mjs',
  'scripts/deployment/host/root-operation.mjs',
  'scripts/deployment/package/build-deb.mjs',
]);
export const REQUIREMENTS_TRACE_SURFACE_FILES = Object.freeze([
  ...BOOTSTRAP_TRACE_INPUTS,
  '.github/workflows/backend-deployment-handoff.yml',
  '.github/workflows/backend-release.yml',
  '.github/workflows/push-backup.yml',
  'deploy/ansible/lifecycle.mjs',
  'scripts/deployment/recovery/restore-drill.mjs',
  'deploy/backup/backup.sh',
  'deploy/backup/backup-extract-runtime.sh',
  'deploy/backup/follow-release.sh',
  'deploy/cloudflare/public-protocol-paths.json',
  'deploy/cloudflare/ui-routes.json',
  'packages/http-contract/openapi/codexia.openapi.yaml',
  'packages/http-contract/scripts/generate-fastify.mjs',
  'packages/api/src/generated/http-contract.json',
  'packages/api/src/http-contributions.ts',
  'packages/api/package.json',
  'modules/mcp/package.json',
  'modules/publishing/package.json',
  'packages/http-contract/test/fixtures/admitted-routes.json',
]);
const requirementsTraceSurfaces = new Set(REQUIREMENTS_TRACE_SURFACE_FILES);

// Publication modules that scripts/strictdoc/verify.mjs runs to check the rendered links.
const requirementsTracePublicationModules = new Set([
  'scripts/audit/pages-links.mjs',
  'scripts/audit/pages-origin.mjs',
  'scripts/audit/specifications.mjs',
  'scripts/pages-ui/navigation.mjs',
  'scripts/shared/html-document.mjs',
]);

export function isRequirementsTraceInput(file) {
  return (
    isNativeSpecification(file) ||
    isDesignProjectionModel(file) ||
    file === 'app/DESIGN.md' ||
    requirementsTraceSurfaces.has(file) ||
    requirementsTracePublicationModules.has(file) ||
    isFastifyGenerationInput(file) ||
    isTraceTestSource(file) ||
    (file.startsWith('ios/') && /\.swift$/u.test(file)) ||
    (/^app\/src\/.*\.[jt]sx?$/u.test(file) && !/\.test\./u.test(file))
  );
}

export function isNonExecutableDocumentation(file) {
  if (rootVerificationDocuments.has(file)) return false;
  return (
    file === 'AGENTS.md' ||
    file === 'CONTRIBUTING.md' ||
    file === 'LICENSE' ||
    isNativeSpecification(file) ||
    isDesignProjectionModel(file) ||
    /^docs\/.*\.md$/u.test(file) ||
    /^README(?:\.[a-z-]+)?\.md$/iu.test(file)
  );
}
const documentInputs = new Map([
  ['requirements-trace', isRequirementsTraceInput],
  ['architecture-g5', file => file.startsWith('docs/architecture/') || isDesignProjectionModel(file)],
  ['unit-root', isDesignProjectionModel],
  ...Object.keys(CONFORMANCE_TASKS).map(task => [
    task,
    file =>
      file === 'AGENTS.md' ||
      file === 'docs/verification/SPECIFICATION-TOOLING-ACCEPTANCE.sdoc' ||
      file === (task === 'http-conformance' ? 'docs/architecture/HTTP-PLATFORM-MIGRATION.sdoc' : 'docs/architecture/MCP-V2-MIGRATION.sdoc'),
  ]),
]);
export function isTaskInputDocument(file, task) {
  return !isNonExecutableDocumentation(file) || (documentInputs.get(task)?.(file) ?? false);
}
const DB_CONTRACT_TOOLCHAIN = JSON.parse(
  readFileSync(new URL('../../../packages/persistence-postgres/tests/db-contract/toolchain.json', import.meta.url), 'utf8'),
);
export function taskUsesPostgresFixture(task) {
  return task.startsWith('unit-') || task.startsWith('browser-') || Object.hasOwn(CONFORMANCE_TASKS, task) || task === 'db-contract';
}
const SWIFT_LINUX_TOOLCHAIN_PATH = 'scripts/ios/swift-linux-toolchain.json';
const swiftTestPath = /^ios\/(?:CodexiaAppCore|CodexiaEditor|CodexiaFixtureTests|CodexiaTransport)\/Tests\//u;
const swiftDependencyPath = /^ios\/(?:CodexiaAppCore|CodexiaEditor|CodexiaFixtureTests|CodexiaTransport)\/Package\.(?:swift|resolved)$/u;

export function taskGroup(task) {
  const groups = Object.keys(VERIFICATION_GROUPS).filter(group => VERIFICATION_GROUPS[group].includes(task));
  assert.equal(groups.length, 1, `Task must belong to exactly one verification group: ${task}`);
  return groups[0];
}

export function taskWorkflowJob(task) {
  const group = taskGroup(task);
  if (group === 'biome') return 'biome';
  if (group.startsWith('unit-')) return 'unit';
  if (group.startsWith('types-')) return 'types';
  if (group.startsWith('browser-')) return 'browser';
  if (group.startsWith('build-')) return 'build';
  if (group.startsWith('oci-')) return 'oci';
  throw new Error(`No workflow job identity for ${task}`);
}

function taskOverrides(task) {
  if (task.startsWith('build-')) return { CODEXIA_PROFILE: task.slice('build-'.length) };
  if (task === 'audit-core') return {};
  if (task.startsWith('oci-'))
    return {
      OCI_ENGINE: 'podman',
      CODEXIA_PROFILE: task.slice('oci-'.length),
      CODEXIA_OCI_IMAGE: `codexia-verification:${task.slice('oci-'.length)}`,
    };
  if (task.startsWith('browser-')) {
    return {
      ...(task.endsWith('-passkey-bootstrap') ? { CODEXIA_PASSKEY_ACCEPTANCE: '1' } : {}),
      CODEXIA_E2E_ADMIN_DATABASE_URL: '<disposable-postgres-admin-url>',
      CODEXIA_E2E_DATABASE_URL: '<disposable-postgres-database-url>',
      CODEXIA_E2E_TEMPLATE_DATABASE: '<cloned-database-identity-or-empty>',
      CODEXIA_E2E_PORT: '<isolated-port>',
      CODEXIA_E2E_STATE_DIR: '<isolated-state-dir>',
      CODEXIA_E2E_OUTPUT_DIR: path.resolve('tests/e2e/test-results', task),
      CODEXIA_E2E_PROJECT_TITLE: '<disposable-fixture-title>',
      CODEXIA_CI_REPORT_DIR: '<task-report-dir>',
    };
  }
  if (task === 'architecture-g5') return { CODEXIA_ARCHITECTURE_EVIDENCE_DIR: '<CODEXIA_CI_REPORT_DIR>/architecture' };
  return {};
}

export function taskInvocation(task, executable = process.execPath) {
  assert.ok(typeof task === 'string' && task.length > 0, 'Task name is required');
  const overrides = taskOverrides(task);
  const environmentKeys = Object.keys(overrides).sort();
  if (task === 'biome-ci') return { executable, arguments: ['scripts/ci/biome/check.mjs'], environmentKeys: ['CODEXIA_CI_REPORT_DIR'] };
  if (task === 'swift-linux')
    return { executable: 'bash', arguments: ['scripts/ios/verify-linux-swift.sh', '--wait-for-workspace'], environmentKeys };
  if (task === 'db-contract')
    return {
      executable: 'pnpm',
      arguments: ['--filter', '@codexia/persistence-postgres', 'run', 'test:db-contract'],
      environmentKeys: ['CODEXIA_CI_REPORT_DIR'],
    };
  if (Object.hasOwn(CONFORMANCE_TASKS, task))
    return {
      executable,
      arguments: ['--import', 'tsx', CONFORMANCE_TASKS[task]],
      environmentKeys: ['CODEXIA_CI_REPORT_DIR'],
    };
  if (task === 'requirements-trace')
    return {
      executable,
      arguments: ['scripts/strictdoc/verify.mjs'],
      environmentKeys: ['CODEXIA_CI_REPORT_DIR', 'CODEXIA_CI_SOURCE_SHA', 'CODEXIA_CI_TASK', 'CODEXIA_STRICTDOC_PUBLIC', 'STRICTDOC_BIN'],
    };
  if (task.startsWith('unit-'))
    return {
      executable,
      arguments: ['scripts/ci/execution/workspace.mjs', PREBUILT_UNITS.has(task.slice(5)) ? 'unit-prebuilt' : 'unit', task.slice(5)],
      environmentKeys,
    };
  if (task.startsWith('typecheck-'))
    return { executable, arguments: ['scripts/ci/execution/workspace.mjs', 'typecheck', task.slice(10)], environmentKeys };
  if (task.startsWith('test-types-'))
    return { executable, arguments: ['scripts/ci/execution/workspace.mjs', 'test-types', task.slice(11)], environmentKeys };
  if (task === 'safety') return { executable: 'pnpm', arguments: ['typecheck:safety'], environmentKeys };
  if (task === 'coverage') return { executable, arguments: ['scripts/ci/execution/workspace.mjs', 'coverage'], environmentKeys };
  if (task.startsWith('build-')) return { executable: 'pnpm', arguments: ['build'], environmentKeys };
  if (task === 'audit-core') return { executable: 'pnpm', arguments: ['audit:core'], environmentKeys };
  if (task.startsWith('oci-')) return { executable: 'bash', arguments: ['scripts/verification/runtime/oci.sh'], environmentKeys };
  if (task.startsWith('browser-')) {
    const [, profile, ...suite] = task.split('-');
    return {
      executable,
      arguments: ['scripts/ci/browser/run-shard.mjs', '--profile', profile, '--suite', suite.join('-'), '--prebuilt'],
      environmentKeys,
    };
  }
  if (task === 'architecture-g5')
    return [
      {
        executable: 'pnpm',
        arguments: ['--dir', 'scripts/architecture', 'install', '--frozen-lockfile', '--ignore-scripts', '--prefer-offline'],
        environmentKeys: [],
      },
      { executable: 'docker', arguments: ['pull', THREAGILE_IMAGE], environmentKeys: [] },
      { executable, arguments: ['scripts/architecture/verify.mjs'], environmentKeys },
    ];
  throw new Error(`No canonical invocation for ${task}`);
}

function taskEnvironment(task, group, runtime) {
  const env = { CI: 'true', NODE_ENV: 'workflow-default', TZ: 'workflow-default', LANG: 'runner-default', LC_ALL: 'runner-default' };
  if (task === 'requirements-trace')
    Object.assign(env, {
      CODEXIA_CI_TASK: task,
      CODEXIA_STRICTDOC_PUBLIC: '1',
      PYTHON_VERSION: '3.12',
      PLAYWRIGHT_BROWSER: 'chromium',
      CODEXIA_PLAYWRIGHT_IMAGE_DIGEST: CHROMIUM_SQUASHFS.sourceImageDigest,
      PLAYWRIGHT_BROWSERS_PATH: '<verified-squashfs-mount>',
      CODEXIA_CHROMIUM_SQUASHFS_SHA256: CHROMIUM_SQUASHFS.sha256,
      CODEXIA_CHROMIUM_SQUASHFS_REFERENCE: CHROMIUM_SQUASHFS.reference,
    });
  if (group.startsWith('unit-'))
    Object.assign(env, {
      CODEXIA_TEST_DATABASE_URL: 'postgres://codexia:codexia@127.0.0.1:5432/codexia_test',
      CODEXIA_AUTH_TEST_DATABASE_URL: 'postgres://codexia:codexia@127.0.0.1:5432/codexia_auth_test',
      CODEXIA_AUTH_TEST_DISPOSABLE: '1',
    });
  if (task === 'biome-ci') env.CODEXIA_CI_REPORT_DIR = '<task-report-dir>';
  if (task === 'db-contract')
    Object.assign(env, {
      CODEXIA_CI_REPORT_DIR: '<task-report-dir>',
      CODEXIA_CI_DB_CONTRACT_IMAGE: 'success',
    });
  if (Object.hasOwn(CONFORMANCE_TASKS, task)) {
    env.CODEXIA_CI_REPORT_DIR = '<task-report-dir>';
    if (task === 'http-conformance') {
      env.CODEXIA_CI_HTTP_CONFORMANCE_SETUP = 'success';
      env.CODEXIA_HTTP_CONFORMANCE_DATABASE_URL = '<disposable-loopback-postgres-database-url>';
      env.PYTHON_VERSION = '3.12';
      env.SCHEMATHESIS_BIN = '<locked-python-environment>/bin/schemathesis';
    } else {
      env.CODEXIA_CI_MCP_CONFORMANCE_SETUP = 'success';
      env.CODEXIA_MCP_CONFORMANCE_DATABASE_URL = '<disposable-loopback-postgres-database-url>';
    }
  }
  if (task.startsWith('browser-')) {
    Object.assign(env, {
      CODEXIA_E2E_DATABASE_URL: 'postgres://codexia:codexia@postgres:5432/codexia_test',
      CODEXIA_PLAYWRIGHT_IMAGE_DIGEST: browserRuntimeRequirements(group).imageDigest,
      PLAYWRIGHT_BROWSERS_PATH: '<verified-squashfs-mount>',
      CODEXIA_CHROMIUM_SQUASHFS_SHA256: CHROMIUM_SQUASHFS.sha256,
      CODEXIA_CHROMIUM_SQUASHFS_REFERENCE: CHROMIUM_SQUASHFS.reference,
    });
    if (task.endsWith('-passkey-bootstrap')) env.CODEXIA_PASSKEY_ACCEPTANCE = '1';
  }
  for (const [key, value] of Object.entries(taskOverrides(task))) {
    env[key] = key === 'CODEXIA_E2E_OUTPUT_DIR' ? `tests/e2e/test-results/${task}` : value;
  }
  return {
    runtime: {
      platform: runtime.platform,
      arch: runtime.arch,
      imageOS: runtime.imageOS ?? null,
      imageVersion: runtime.imageVersion ?? null,
    },
    env,
  };
}

function taskProducerRecipe(task, swiftToolchain, postgresImage) {
  const group = taskGroup(task);
  const prerequisites = [];
  const profile = requiredBuildProfile(group);
  if (profile) prerequisites.push(`build-${profile}`);
  if (task === 'audit-core') prerequisites.push('build-core');
  if (
    task.startsWith('unit-') ||
    task.startsWith('typecheck-') ||
    task.startsWith('test-types-') ||
    task === 'safety' ||
    task === 'db-contract' ||
    Object.hasOwn(CONFORMANCE_TASKS, task)
  ) {
    prerequisites.push('workspace-build-prerequisites');
  }
  const external = [];
  if (taskUsesPostgresFixture(task)) external.push(postgresImage);
  if (task.startsWith('browser-'))
    external.push(browserRuntimeRequirements(group).imageDigest, `${CHROMIUM_SQUASHFS.reference}#sha256=${CHROMIUM_SQUASHFS.sha256}`);
  if (task === 'requirements-trace')
    external.push(CHROMIUM_SQUASHFS.sourceImageDigest, `${CHROMIUM_SQUASHFS.reference}#sha256=${CHROMIUM_SQUASHFS.sha256}`);
  if (task === 'http-conformance') external.push('python:3.12', 'tests/conformance/http/requirements.lock.txt');
  if (task === 'mcp-conformance') external.push('tests/conformance/mcp/pnpm-lock.yaml');
  if (task === 'biome-ci') external.push('@biomejs/biome@2.6.8');
  if (task === 'db-contract') {
    const toolchain = DB_CONTRACT_TOOLCHAIN;
    const archive = entry => `${entry.url}#sha256=${entry.archiveSha256}`;
    external.push(
      'podman:ubuntu-24.04-host',
      `${toolchain.pgtap.archiveUrl}#sha256=${toolchain.pgtap.archiveSha256}`,
      ...aquaToolArchives('tbls')
        .filter(entry => entry.platform === 'linux')
        .map(archive),
      ...aquaToolArchives('restic')
        .filter(entry => entry.platform === 'linux')
        .map(archive),
    );
  }
  if (task.startsWith('oci-')) external.push('podman:ubuntu-26.04-host');
  if (task === 'architecture-g5') external.push(THREAGILE_IMAGE);
  if (swiftToolchain) external.push(`${swiftToolchain.squashfs.reference}#sha256=${swiftToolchain.squashfs.sha256}`);
  return {
    group,
    task,
    prerequisites: [...new Set(prerequisites)].sort(),
    external,
    runnerClass: group.startsWith('browser-')
      ? 'ubuntu-24.04-pinned-chromium-squashfs'
      : group.startsWith('oci-')
        ? 'ubuntu-26.04'
        : 'ubuntu-24.04',
  };
}

function readGit(root, ...args) {
  return execFileSync('git', ['-c', `safe.directory=${root}`, ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

const MAX_GIT_OUTPUT = 64 * 1024 * 1024;

function treeEntries(root, sha) {
  const raw = readGit(root, 'ls-tree', '-r', '-z', '-l', '--full-tree', sha);
  return raw
    .split('\0')
    .filter(Boolean)
    .map(record => {
      const tab = record.indexOf('\t');
      assert.ok(tab > 0, 'Malformed Git tree record');
      const [mode, type, oid, size] = record.slice(0, tab).split(/ +/u);
      const file = record.slice(tab + 1);
      assert.equal(type, 'blob', `Unsupported task input object type for ${file}`);
      return { mode, oid, file, size: Number.isFinite(Number(size)) ? Number(size) : 0 };
    });
}

class BatchExecutionError extends Error {}
class BatchProtocolError extends Error {}
const protocol = (condition, message) => {
  if (!condition) throw new BatchProtocolError(message);
};

// Read immutable blobs with one `git cat-file --batch` per output-bounded chunk.
// A `missing`/`ambiguous` response is a per-object result; a malformed stream
// is a protocol failure and is never reinterpreted as an absent object.
function readBlobBatch(root, objects) {
  const results = new Map();
  const unique = [...new Map(objects.map(item => [item.oid, item])).values()];
  const chunks = [];
  let chunk = [];
  let bytes = 0;
  for (const item of unique) {
    const cost = item.size + 128;
    if (chunk.length && bytes + cost > MAX_GIT_OUTPUT) {
      chunks.push(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push(item);
    bytes += cost;
  }
  if (chunk.length) chunks.push(chunk);
  for (const group of chunks) {
    let output;
    try {
      output = execFileSync('git', ['-c', `safe.directory=${root}`, 'cat-file', '--batch'], {
        cwd: root,
        input: group.map(({ oid }) => `${oid}\n`).join(''),
        maxBuffer: MAX_GIT_OUTPUT,
      });
    } catch (error) {
      throw new BatchExecutionError(error.message, { cause: error });
    }
    let offset = 0;
    for (const { oid } of group) {
      const eol = output.indexOf(0x0a, offset);
      protocol(eol >= 0, 'Truncated Git batch response');
      const header = output.toString('latin1', offset, eol);
      offset = eol + 1;
      if (header === `${oid} missing` || header === `${oid} ambiguous`) {
        results.set(oid, null);
        continue;
      }
      const match = /^([0-9a-f]{40}) ([a-z]+) (0|[1-9][0-9]*)$/u.exec(header);
      protocol(match && match[1] === oid && match[2] === 'blob', 'Malformed Git batch response');
      const length = Number(match[3]);
      protocol(offset + length < output.length && output[offset + length] === 0x0a, 'Truncated Git batch response');
      results.set(oid, output.subarray(offset, offset + length));
      offset += length + 1;
    }
    protocol(offset === output.length, 'Unexpected Git batch response');
  }
  return results;
}

/**
 * Read the immutable Git objects shared by every task proof of one root and SHA:
 * the tree, the root manifest and the Workspace manifests. The result is not
 * cached across processes and never reads the worktree.
 */
export function readImmutableTaskSource({ root, sha }) {
  assert.match(sha ?? '', /^[a-f0-9]{40}$/u, 'Invalid task proof source SHA');
  const tree = treeEntries(root, sha);
  const manifestByPath = new Map(tree.map(entry => [entry.file, entry]));
  const manifest = manifestByPath.get('package.json');
  assert.ok(manifest?.mode === '100644' || manifest?.mode === '100755', 'Task proof requires a regular root package.json');
  const rootText = readBlobBatch(root, [manifest]).get(manifest.oid);
  assert.ok(rootText, `Missing root manifest object ${manifest.oid}`);
  const { packageManager } = JSON.parse(rootText.toString('utf8'));
  // Unknown Workspace graphs retain the conservative whole-source closure.
  let graphManifests;
  try {
    const entries = WORKSPACES.map(workspace => {
      const entry = manifestByPath.get(`${workspace.path}/package.json`);
      assert.ok(entry?.mode === '100644' || entry?.mode === '100755');
      return { workspace, entry };
    });
    const blobs = readBlobBatch(
      root,
      entries.map(({ entry }) => entry),
    );
    graphManifests = new Map(
      entries.map(({ workspace, entry }) => {
        const text = blobs.get(entry.oid);
        assert.ok(text);
        return [workspace.path, text.toString('utf8')];
      }),
    );
    for (const text of graphManifests.values()) JSON.parse(text);
  } catch (error) {
    if (error instanceof BatchProtocolError) throw error;
    graphManifests = undefined;
  }
  const readonlyTree = Object.freeze(tree.map(entry => Object.freeze(entry)));
  return Object.freeze({ root, sha, tree: readonlyTree, packageManager, workspaceManifestText: path => graphManifests?.get(path) });
}

/** Capture the immutable inputs shared by all task proofs for one source and runner. */
export function captureTaskInputSource({ root, sha, runtime, source = readImmutableTaskSource({ root, sha }) }) {
  assert.match(sha ?? '', /^[a-f0-9]{40}$/u, 'Invalid task proof source SHA');
  assert.ok(runtime && typeof runtime === 'object', 'Task proof runtime is required');
  assert.ok(source.root === root && source.sha === sha, 'Task input source belongs to another root or SHA');
  const { tree, packageManager } = source;
  const entries = rows => rows.map(({ mode, file, oid }) => [mode, file, oid]);
  let graph;
  try {
    graph = createWorkspaceGraph(
      new Map(
        WORKSPACES.map(workspace => {
          const text = source.workspaceManifestText(workspace.path);
          assert.ok(text !== undefined);
          return [workspace.id, JSON.parse(text)];
        }),
      ),
    );
  } catch {
    graph = undefined;
  }
  const toolchain = sha256({
    nodeVersion: runtime.nodeVersion,
    platform: runtime.platform,
    arch: runtime.arch,
    imageOS: runtime.imageOS ?? null,
    imageVersion: runtime.imageVersion ?? null,
    packageManager: packageManager ?? null,
  });

  // Only identical document selectors and language rules share digests within this immutable snapshot.
  const fingerprints = new Map();
  let postgresImage;
  return (task, invocations = taskInvocation(task, runtime.execPath)) => {
    if (taskUsesPostgresFixture(task) && postgresImage === undefined) {
      postgresImage = parsePostgresImage(readGit(root, 'show', `${sha}:deploy/quadlet/codexia-db.container`));
    }
    const group = taskGroup(task);
    const swift = task === 'swift-linux';
    const key = swift ? task : documentInputs.get(task);
    if (!fingerprints.has(key)) {
      const executable = tree.filter(({ file }) => isTaskInputDocument(file, task));
      fingerprints.set(key, {
        executable,
        source: sha256(entries(executable)),
        tests: sha256(entries(executable.filter(({ file }) => (swift ? swiftTestPath.test(file) : testFilePattern.test(file))))),
        dependencies: sha256(
          entries(
            executable.filter(({ file }) =>
              swift ? swiftDependencyPath.test(file) || (isOpenApiGenerationInput(file) && dependencyPath(file)) : dependencyPath(file),
            ),
          ),
        ),
      });
    }
    const { executable, source, tests, dependencies } = fingerprints.get(key);
    // Record the resolved workspace input closure using the exact same graph
    // as execution and impact. Keep the conservative source fingerprint for
    // now: scripts and raw cross-package imports may have undeclared inputs.
    let workspaceInputs = null;
    try {
      const ids = graph?.taskWorkspaceClosure(task);
      if (ids) {
        const owners = new Set(ids);
        workspaceInputs = { ids, inputs: entries(executable.filter(({ file }) => owners.has(graph.owner(file)))) };
      }
    } catch {
      workspaceInputs = null;
    }
    const swiftToolchain = swift ? JSON.parse(readGit(root, 'show', `${sha}:${SWIFT_LINUX_TOOLCHAIN_PATH}`)) : null;
    const normalizedInvocations = Array.isArray(invocations) ? invocations : [invocations];
    const canonicalInvocations = normalizedInvocations.map(invocation => ({
      ...invocation,
      executable: invocation.executable === runtime.execPath ? 'node' : invocation.executable,
    }));
    return {
      source,
      tests,
      dependencies,
      environment: sha256(taskEnvironment(task, group, runtime)),
      toolchain: swiftToolchain ? sha256({ toolchain, swift: swiftToolchain }) : toolchain,
      recipe: sha256({
        task,
        group,
        workflowJob: taskWorkflowJob(task),
        invocation: canonicalInvocations,
        groupPreparation: 'scripts/ci/execution/workspace.mjs prepare selected-group',
        concurrencyLimit: 2,
      }),
      producers: sha256({ ...taskProducerRecipe(task, swiftToolchain, postgresImage), ...(workspaceInputs ? { workspaceInputs } : {}) }),
    };
  };
}

export function taskInputProof({ task, closure, sourceSha, planDigest, workflowRunId, workflowAttempt, workflowJob, runtime }) {
  return {
    format: 'codexia-ci-task-input-proof/v2',
    task,
    mode: 'task-execution',
    status: 'passed',
    sourceSha,
    planDigest,
    workflowRunId,
    workflowAttempt,
    workflowJob,
    runtime,
    inputClosure: closure,
  };
}
