import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { guard } from '../../infrastructure/opentofu/plan-guard.mjs';

const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !/[\n\0]/u.test(value);

/** Owner-only State credentials created by Ansible (`state-backend.yml`); checked before any tofu start. */
export function assertStateCredentials(serviceHome) {
  assert.ok(absolute(serviceHome), 'Invalid service home');
  const directory = path.join(serviceHome, '.config/codexia-opentofu');
  const parent = fs.lstatSync(directory, { throwIfNoEntry: false });
  assert.ok(parent?.isDirectory() && parent.uid === process.getuid() && (parent.mode & 0o777) === 0o700,
    'State credential directory is missing or not owner-only');
  const files = { pgpassFile: path.join(directory, 'state.pgpass'), passphraseFile: path.join(directory, 'state.passphrase') };
  for (const file of Object.values(files)) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    assert.ok(stat?.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600 && stat.size > 0,
      'State credential file is missing or not an owner-only regular file');
  }
  return files;
}

/**
 * The complete OpenTofu child environment. Nothing is inherited: ambient CLOUDFLARE_*, TF_*, PG* and GitHub variables
 * never reach the child. The token is the only secret in it and exists nowhere else (HCL, State, argv, files).
 */
export function tofuEnvironment({ serviceHome, socketDirectory, cliConfigFile, dataDirectory, token }) {
  const { pgpassFile, passphraseFile } = assertStateCredentials(serviceHome);
  assert.ok([socketDirectory, cliConfigFile, dataDirectory].every(absolute) && /^[A-Za-z0-9_./-]+$/u.test(socketDirectory),
    'OpenTofu paths must be absolute and the socket directory must be URI-safe');
  assert.ok(typeof token === 'string' && token.length >= 20 && !/\s/u.test(token), 'A temporary Cloudflare API token is required');
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: dataDirectory,
    PG_CONN_STR: `postgres://codexia_state@/tofu_state?host=${socketDirectory}&sslmode=disable`,
    PGPASSFILE: pgpassFile,
    TF_VAR_state_passphrase_file: passphraseFile,
    TF_CLI_CONFIG_FILE: cliConfigFile,
    TF_DATA_DIR: dataDirectory,
    TF_IN_AUTOMATION: '1',
    CLOUDFLARE_API_TOKEN: token,
  };
}

export class ErroredStateRetained extends Error {
  constructor(file) { super('OpenTofu retained errored.tfstate; recovery needs the lineage/serial check'); this.file = file; }
}

/** errored.tfstate is secret material: owner-only, and further changes stop until it is resolved. */
export function assertNoErroredState(workingDirectory) {
  const file = path.join(workingDirectory, 'errored.tfstate');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  fs.chmodSync(file, 0o600);
  throw new ErroredStateRetained(file);
}

/**
 * Safe-push conditions for a retained State (doc: 技術成立性 実装条件). The caller pulled `remote` and `errored` in
 * separate empty directories; same lineage, strictly newer serial, same identity. Never forced.
 */
export function assertErroredStateRecoverable({ errored, remote, expectedIdentity, observedIdentity }) {
  assert.ok(errored && remote && typeof errored.lineage === 'string' && errored.lineage.length > 0,
    'Retained or remote State is unreadable');
  assert.equal(errored.lineage, remote.lineage, 'Retained State lineage differs from the remote State');
  assert.ok(Number.isSafeInteger(errored.serial) && Number.isSafeInteger(remote.serial) && errored.serial > remote.serial,
    'Retained State is not newer than the remote State');
  assert.deepEqual(observedIdentity, expectedIdentity, 'Retained State identity differs from the approved target');
  return true;
}

const nonEmpty = value => typeof value === 'string' && value.length > 0;

/**
 * Real-resource evidence the caller must supply from an independent observation of Cloudflare (the observer is
 * not part of the engine): `{ target: {accountId, zoneId}, existing: {address: id}, absent: [address] }`.
 * It is bound to the approved target and to the State content before anything is applied or pushed.
 */
export function assertObservationTarget({ approvedTarget, observation }) {
  assert.ok(nonEmpty(approvedTarget?.accountId) && nonEmpty(approvedTarget?.zoneId), 'The approved Account and Zone are required');
  assert.ok(observation && typeof observation.existing === 'object' && Array.isArray(observation.absent),
    'An independent observation of the real resources is required');
  assert.deepEqual({ accountId: observation.target?.accountId, zoneId: observation.target?.zoneId }, approvedTarget,
    'The observed Account/Zone differs from the approved target');
  const overlap = observation.absent.filter(address => address in observation.existing);
  assert.equal(overlap.length, 0, 'A resource is reported both existing and absent');
}

/** Managed resource instances of a State as `address → id`. */
export function stateResourceIds(state) {
  const ids = new Map();
  for (const resource of state?.resources ?? []) {
    if (resource.mode !== 'managed') continue;
    for (const instance of resource.instances ?? []) {
      const key = instance.index_key === undefined ? '' : `[${JSON.stringify(instance.index_key)}]`;
      ids.set(`${resource.type}.${resource.name}${key}`, instance.attributes?.id);
    }
  }
  return ids;
}

/**
 * The State must describe exactly the observed real resources: every recorded resource has the observed id (or is
 * observed absent, to be recreated only with an attested create), and no observed resource is missing from the State
 * (that needs an import first). Unobserved State content is never trusted.
 */
export function assertStateBoundToObservation({ state, observation }) {
  const recorded = stateResourceIds(state);
  for (const [address, id] of recorded) {
    if (address in observation.existing) assert.equal(observation.existing[address], id, `State resource ${address} is not the observed resource`);
    else assert.ok(observation.absent.includes(address), `State resource ${address} was not observed`);
  }
  for (const address of Object.keys(observation.existing)) {
    assert.ok(recorded.has(address), `Observed resource ${address} is not in the State: import it before any change`);
  }
}

/** Every create must be at an address whose absence was observed. */
export function assertCreatesObservedAbsent({ allowCreate, observation }) {
  for (const address of allowCreate) assert.ok(observation.absent.includes(address), `Create ${address} is not backed by an observation of its absence`);
}

/** State DB loss, key loss and an empty State all return to observation and import; apply is never a fallback. */
export function assertStateAvailableForApply({ stateExists, keyReadable, observation }) {
  assert.ok(keyReadable, 'State encryption key is unavailable');
  if (!stateExists) assert.equal(Object.keys(observation.existing).length, 0,
    'State is absent but resources exist: import the observed resources before any change');
}

export function redact(text, secrets) {
  return secrets.filter(Boolean).reduce((out, secret) => out.split(secret).join('[REDACTED]'), text);
}

/** Private, temporary directory for one operation (TF_DATA_DIR, saved Plan); always removed afterwards. */
export async function withPrivateDirectory(prefix, session) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return await session(directory); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

/** The shipped State/Plan encryption block of `versions.tf`, verbatim (the one source of the key provider). */
export function shippedEncryption(versionsTf) {
  const block = /  encryption \{[\s\S]*?\n  \}\n/.exec(versionsTf)?.[0];
  assert.ok(block, 'The shipped encryption block was not found');
  return block;
}

export class PlanStopped extends Error {
  constructor(result) { super('OpenTofu plan was stopped by the ownership guard: ' + result.violations.map(v => v.code).join(', ')); this.result = result; }
}

function execTofu({ lock, config, args, env }) {
  assert.ok(lock?.held?.(), 'OpenTofu may only run while the engine holds the host lock');
  return new Promise((resolve, reject) => {
    const child = spawn(config.tofuBinary, args, { cwd: config.workingDirectory, env, stdio: lock.stdio });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', part => { stdout += part; });
    child.stderr.setEncoding('utf8').on('data', part => { stderr += part; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code: code ?? -1, signal,
      stdout: redact(stdout, [config.token]), stderr: redact(stderr, [config.token]) }));
  });
}

const variableArguments = variables => Object.entries(variables ?? {}).flatMap(([name, value]) => {
  assert.ok(/^[a-z][a-z0-9_]*$/u.test(name) && typeof value === 'string' && !/[\n\0]/u.test(value), 'Invalid OpenTofu variable');
  return ['-var', `${name}=${value}`];
});

const openSession = (config, dataDirectory) => ({ env: tofuEnvironment({ ...config, dataDirectory }) });

const asSet = value => value instanceof Set ? value : new Set(value ?? []);

/**
 * The only mutation path to Cloudflare. One transaction under the caller's host lock:
 * credentials and State checks → init → saved Plan → ownership guard → the same Plan applied → re-observation.
 * Nothing is applied unless the Plan passed `plan-guard` with the caller's explicit per-address approvals, and a
 * State that is absent, undecryptable or retained as `errored.tfstate` stops before OpenTofu can change anything.
 */
export async function changeInfrastructure(lock, config, { variables = {}, allow = {}, approvedTarget, observe, contract } = {}) {
  assert.ok(lock?.held?.(), 'An infrastructure change requires the host lock');
  assert.equal(typeof observe, 'function', 'An observer of the real resources is required');
  // The HCL identity is derived from the approved target; a caller cannot name a different Account or Zone.
  for (const [name, expected] of [['account_id', approvedTarget?.accountId], ['zone_id', approvedTarget?.zoneId]]) {
    assert.ok(nonEmpty(expected), 'The approved Account and Zone are required');
    assert.ok(!(name in variables) || variables[name] === expected, `The ${name} variable differs from the approved target`);
  }
  const identityVariables = { account_id: approvedTarget.accountId, zone_id: approvedTarget.zoneId };
  // Observed under the host lock, then bound to the approved target, the State and every create.
  const observation = await observe();
  assertObservationTarget({ approvedTarget, observation });
  assertCreatesObservedAbsent({ allowCreate: asSet(allow.create), observation });
  assertStateCredentials(config.serviceHome);
  assertNoErroredState(config.workingDirectory);
  const rules = contract ?? JSON.parse(fs.readFileSync(path.join(config.workingDirectory, 'import-contract.json'), 'utf8'));
  return withPrivateDirectory('codexia-tofu-', async directory => {
    const { env } = openSession(config, path.join(directory, 'data'));
    const run = async (args, extra = []) => {
      const result = await execTofu({ lock, config, args: [...args, ...extra], env });
      assertNoErroredState(config.workingDirectory);
      return result;
    };
    const vars = variableArguments({ ...variables, ...identityVariables });
    const init = await run(['init', '-input=false', '-lockfile=readonly']);
    if (init.code !== 0) throw new Error('OpenTofu initialisation failed: ' + init.stderr.split('\n')[0]);
    const pulled = await run(['state', 'pull']);
    if (pulled.code !== 0) throw new Error('State is unreadable (missing database, key or credentials): no change was made');
    const state = pulled.stdout.trim() === '' ? null : JSON.parse(pulled.stdout);
    const stateExists = Boolean(state && state.serial > 0 && state.resources?.length > 0);
    assertStateAvailableForApply({ stateExists, keyReadable: true, observation });
    if (stateExists) assertStateBoundToObservation({ state, observation });
    const planFile = path.join(directory, 'change.plan');
    const planned = await run(['plan', '-input=false', '-detailed-exitcode', `-out=${planFile}`], vars);
    if (planned.code === 0) return { status: 'NOOP' };
    if (planned.code !== 2) throw new Error('OpenTofu plan failed');
    const shown = await run(['show', '-json', planFile]);
    if (shown.code !== 0) throw new Error('OpenTofu plan could not be reviewed');
    const plan = JSON.parse(shown.stdout);
    for (const [name, expected] of Object.entries(identityVariables)) {
      assert.equal(plan.variables?.[name]?.value, expected, `The plan was not made for the approved ${name}`);
    }
    const review = guard(plan, { contract: rules, allowCreate: asSet(allow.create), allowUpdate: asSet(allow.update),
      allowRotate: asSet(allow.rotate), allowDelete: asSet(allow.delete) });
    if (review.verdict !== 'PASS') throw new PlanStopped(review);
    const applied = await run(['apply', '-input=false', planFile]);
    if (applied.code !== 0) throw new Error('OpenTofu apply failed; observe before any retry');
    const after = await run(['plan', '-input=false', '-detailed-exitcode'], vars);
    if (after.code !== 0) throw new Error('Re-observation after apply is not converged');
    return { status: 'APPLIED', summary: review.summary };
  });
}

/**
 * Adopt observed real resources into the State with OpenTofu's own `import` (never a create). One transaction under
 * the caller's host lock: credentials and State checks → init → readable State → every import is for an address whose
 * existence and id were observed and whose import ID carries that exact id → `tofu import` → the State must now match
 * the observation. Nothing is planned or applied here: residual differences go through `changeInfrastructure`.
 */
export async function importObservedResources(lock, config, { variables = {}, approvedTarget, observation, imports } = {}) {
  assert.ok(lock?.held?.(), 'A State import requires the host lock');
  assertObservationTarget({ approvedTarget, observation });
  assert.ok(Array.isArray(imports) || typeof imports === 'function', 'Invalid import list');
  assertStateCredentials(config.serviceHome);
  assertNoErroredState(config.workingDirectory);
  const identityVariables = { account_id: approvedTarget.accountId, zone_id: approvedTarget.zoneId };
  for (const [name, expected] of Object.entries(identityVariables)) {
    assert.ok(!(name in variables) || variables[name] === expected, `The ${name} variable differs from the approved target`);
  }
  return withPrivateDirectory('codexia-tofu-', async directory => {
    const { env } = openSession(config, path.join(directory, 'data'));
    const run = async args => {
      const result = await execTofu({ lock, config, args, env });
      assertNoErroredState(config.workingDirectory);
      return result;
    };
    const vars = variableArguments({ ...variables, ...identityVariables });
    const init = await run(['init', '-input=false', '-lockfile=readonly']);
    if (init.code !== 0) throw new Error('OpenTofu initialisation failed: ' + init.stderr.split('\n')[0]);
    const read = async () => {
      const pulled = await run(['state', 'pull']);
      if (pulled.code !== 0) throw new Error('State is unreadable (missing database, key or credentials): nothing was imported');
      return pulled.stdout.trim() === '' ? null : JSON.parse(pulled.stdout);
    };
    const before = await read();
    const recorded = stateResourceIds(before);
    // A function derives the list from the observation and the State actually read under this lock.
    const list = typeof imports === 'function' ? imports(observation, before) : imports;
    assert.ok(Array.isArray(list) && list.every(item => nonEmpty(item?.address) && nonEmpty(item?.importId)), 'Invalid import list');
    assert.equal(new Set(list.map(item => item.address)).size, list.length, 'An address may be imported once');
    for (const { address, importId } of list) {
      assert.ok(address in observation.existing, `Import ${address} is not backed by an observation of the real resource`);
      assert.ok(importId.endsWith('/' + String(observation.existing[address])), `Import ID of ${address} does not carry the observed resource id`);
    }
    const pending = list.filter(({ address }) => !recorded.has(address));
    for (const { address, importId } of pending) {
      const imported = await run(['import', '-input=false', ...vars, address, importId]);
      if (imported.code !== 0) throw new Error(`OpenTofu import of ${address} failed; observe before any retry`);
    }
    assertStateBoundToObservation({ state: pending.length === 0 ? before : await read(), observation });
    return { status: pending.length === 0 ? 'NOOP' : 'IMPORTED', imported: pending.map(item => item.address) };
  });
}

/**
 * Re-adopt a retained `errored.tfstate`: the same lineage, a newer serial and the same State database / working
 * directory, otherwise nothing is pushed (never forced). The result still requires a reviewed
 * `changeInfrastructure` against real resources before anything is applied.
 */
export async function recoverErroredState(lock, config, { expectedIdentity, approvedTarget, observation }) {
  assert.ok(lock?.held?.(), 'State recovery requires the host lock');
  assertObservationTarget({ approvedTarget, observation });
  assertStateCredentials(config.serviceHome);
  const errored = path.join(config.workingDirectory, 'errored.tfstate');
  const stat = fs.lstatSync(errored, { throwIfNoEntry: false });
  assert.ok(stat?.isFile(), 'There is no retained State to recover');
  fs.chmodSync(errored, 0o600);
  const versions = fs.readFileSync(config.versionsFile ?? path.join(config.workingDirectory, 'versions.tf'), 'utf8');
  return withPrivateDirectory('codexia-tofu-', async directory => {
    const recoverDir = path.join(directory, 'recover');
    fs.mkdirSync(recoverDir, { mode: 0o700 });
    fs.copyFileSync(errored, path.join(recoverDir, 'terraform.tfstate'));
    fs.writeFileSync(path.join(recoverDir, 'main.tf'),
      `terraform {\n${shippedEncryption(versions)}}\nvariable "state_passphrase_file" { type = string }\n`, { mode: 0o600 });
    const { env } = openSession(config, path.join(directory, 'data'));
    const local = { ...config, workingDirectory: recoverDir };
    const localEnv = { ...env, TF_DATA_DIR: path.join(recoverDir, '.d') };
    const exec = (where, args, environment) => execTofu({ lock, config: where, args, env: environment });
    await exec(local, ['init', '-input=false'], localEnv);
    const pulledLocal = await exec(local, ['state', 'pull'], localEnv);
    const remoteInit = await exec(config, ['init', '-input=false', '-lockfile=readonly'], env);
    const pulledRemote = await exec(config, ['state', 'pull'], env);
    assert.ok(pulledLocal.code === 0 && remoteInit.code === 0 && pulledRemote.code === 0, 'Retained or remote State is unreadable');
    const observedIdentity = { stateDatabase: /\/([A-Za-z0-9_]+)\?/u.exec(env.PG_CONN_STR)?.[1],
      workingDirectory: fs.realpathSync(config.workingDirectory) };
    const erroredState = JSON.parse(pulledLocal.stdout);
    assertErroredStateRecoverable({ errored: erroredState, remote: JSON.parse(pulledRemote.stdout), expectedIdentity, observedIdentity });
    // The retained State is adopted only if it describes the observed real resources of the approved Account/Zone.
    assertStateBoundToObservation({ state: erroredState, observation });
    const plain = path.join(recoverDir, 'plain.json');
    fs.writeFileSync(plain, pulledLocal.stdout, { mode: 0o600 });
    const pushed = await exec(config, ['state', 'push', plain], env);
    if (pushed.code !== 0) throw new Error('State push was refused; the retained State is kept');
    fs.rmSync(errored, { force: true });
    return { status: 'RECOVERED_REVIEW_REQUIRED' };
  });
}
