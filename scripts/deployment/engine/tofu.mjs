import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { guard } from '../../infrastructure/opentofu/plan-guard.mjs';

const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !/[\n\0]/u.test(value);

/** Owner-only State credentials created by Ansible (`state-backend.yml`); checked before any tofu start. */
export function assertStateCredentials(serviceHome, { allowMissingFiles = false } = {}) {
  assert.ok(absolute(serviceHome), 'Invalid service home');
  const directory = path.join(serviceHome, '.config/codexia-opentofu');
  const parent = fs.lstatSync(directory, { throwIfNoEntry: false });
  assert.ok(
    parent?.isDirectory() && parent.uid === process.getuid() && (parent.mode & 0o777) === 0o700,
    'State credential directory is missing or not owner-only',
  );
  const files = { pgpassFile: path.join(directory, 'state.pgpass'), passphraseFile: path.join(directory, 'state.passphrase') };
  let complete = true;
  for (const file of Object.values(files)) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat && allowMissingFiles) {
      complete = false;
      continue;
    }
    assert.ok(
      stat?.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600 && stat.size > 0,
      'State credential file is missing or not an owner-only regular file',
    );
  }
  return complete ? files : null;
}

/**
 * The complete OpenTofu child environment. Nothing is inherited: ambient CLOUDFLARE_*, TF_*, PG* and GitHub variables
 * never reach the child. The token is the only secret in it and exists nowhere else (HCL, State, argv, files).
 */
export function tofuEnvironment({ serviceHome, socketDirectory, cliConfigFile, dataDirectory, token }) {
  const { pgpassFile, passphraseFile } = assertStateCredentials(serviceHome);
  assert.ok(
    [socketDirectory, cliConfigFile, dataDirectory].every(absolute) && /^[A-Za-z0-9_./-]+$/u.test(socketDirectory),
    'OpenTofu paths must be absolute and the socket directory must be URI-safe',
  );
  // Only a State read passes `null`: it never calls Cloudflare, so the child gets no credential at all.
  assert.ok(
    token === null || (typeof token === 'string' && token.length >= 20 && !/\s/u.test(token)),
    'A temporary Cloudflare API token is required',
  );
  return {
    PATH: '/usr/lib/codexia-bootstrap/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: dataDirectory,
    PG_CONN_STR: `postgres://codexia_state@/tofu_state?host=${socketDirectory}&sslmode=disable`,
    PGPASSFILE: pgpassFile,
    TF_VAR_state_passphrase_file: passphraseFile,
    TF_CLI_CONFIG_FILE: cliConfigFile,
    TF_DATA_DIR: dataDirectory,
    TF_IN_AUTOMATION: '1',
    ...(token === null ? {} : { CLOUDFLARE_API_TOKEN: token }),
  };
}

export class ErroredStateRetained extends Error {
  constructor(file) {
    super('OpenTofu retained errored.tfstate; recovery needs the lineage/serial check');
    this.file = file;
  }
}

/** errored.tfstate is secret material: owner-only, and further changes stop until it is resolved. */
export function assertNoErroredState(workingDirectory) {
  const file = path.join(workingDirectory, 'errored.tfstate');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  assert.ok(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1, 'Retained State is not an owned regular file');
  fs.chmodSync(file, 0o600);
  throw new ErroredStateRetained(file);
}

/**
 * Safe-push conditions for a retained State (doc: 技術成立性 実装条件). The caller pulled `remote` and `errored` in
 * separate empty directories; same lineage, strictly newer serial, same identity. Never forced.
 */
export function assertErroredStateRecoverable({ errored, remote, expectedIdentity, observedIdentity }) {
  assert.ok(
    errored && remote && typeof errored.lineage === 'string' && errored.lineage.length > 0,
    'Retained or remote State is unreadable',
  );
  assert.equal(errored.lineage, remote.lineage, 'Retained State lineage differs from the remote State');
  assert.ok(
    [errored.serial, remote.serial].every(n => Number.isSafeInteger(n) && n >= 0),
    'Invalid State serial',
  );
  assert.deepEqual(observedIdentity, expectedIdentity, 'Retained State identity differs from the approved target');
  if (errored.serial > remote.serial) return 'push';
  // The pg backend may increment the imported serial once on PersistState. A later or different snapshot is never replaced.
  assert.ok(remote.serial <= errored.serial + 1, 'Remote State is newer than the retained push');
  assert.ok(isDeepStrictEqual({ ...errored, serial: remote.serial }, remote), 'Remote State content differs from the retained push');
  return 'already-stored';
}

const nonEmpty = value => typeof value === 'string' && value.length > 0;

/**
 * Real-resource evidence the caller must supply from an independent observation of Cloudflare (the observer is
 * not part of the engine): `{ target: {accountId, zoneId}, existing: {address: id}, absent: [address] }`.
 * It is bound to the approved target and to the State content before anything is applied or pushed.
 */
export function assertObservationTarget({ approvedTarget, observation }) {
  assert.ok(nonEmpty(approvedTarget?.accountId) && nonEmpty(approvedTarget?.zoneId), 'The approved Account and Zone are required');
  assert.ok(
    observation && typeof observation.existing === 'object' && Array.isArray(observation.absent),
    'An independent observation of the real resources is required',
  );
  assert.deepEqual(
    { accountId: observation.target?.accountId, zoneId: observation.target?.zoneId },
    approvedTarget,
    'The observed Account/Zone differs from the approved target',
  );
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
    if (address in observation.existing)
      assert.equal(observation.existing[address], id, `State resource ${address} is not the observed resource`);
    else assert.ok(observation.absent.includes(address), `State resource ${address} was not observed`);
  }
  for (const address of Object.keys(observation.existing)) {
    assert.ok(recorded.has(address), `Observed resource ${address} is not in the State: import it before any change`);
  }
}

/** Every create must be at an address whose absence was observed. */
export function assertCreatesObservedAbsent({ allowCreate, observation }) {
  for (const address of allowCreate)
    assert.ok(observation.absent.includes(address), `Create ${address} is not backed by an observation of its absence`);
}

/** State DB loss, key loss and an empty State all return to observation and import; apply is never a fallback. */
export function assertStateAvailableForApply({ stateExists, keyReadable, observation }) {
  assert.ok(keyReadable, 'State encryption key is unavailable');
  if (!stateExists)
    assert.equal(
      Object.keys(observation.existing).length,
      0,
      'State is absent but resources exist: import the observed resources before any change',
    );
}

export function redact(text, secrets) {
  return secrets.filter(Boolean).reduce((out, secret) => out.split(secret).join('[REDACTED]'), text);
}

/** Private, temporary directory for one operation (TF_DATA_DIR, saved Plan); always removed afterwards. */
export async function withPrivateDirectory(prefix, session) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await session(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** The shipped State/Plan encryption block of `versions.tf`, verbatim (the one source of the key provider). */
export function shippedEncryption(versionsTf) {
  const block = / {2}encryption \{[\s\S]*?\n {2}\}\n/.exec(versionsTf)?.[0];
  assert.ok(block, 'The shipped encryption block was not found');
  return block;
}

const SENSITIVE = '[sensitive]';
/** Replaces every value the plan marks sensitive (the mask mirrors the value's shape) so the digest never carries secrets. */
const redactBySensitive = (value, mask) => {
  if (mask === true) return SENSITIVE;
  if (!mask || typeof mask !== 'object' || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item, index) => redactBySensitive(item, mask[index]));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactBySensitive(item, mask[key])]));
};
const canonical = value =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map(key => [key, canonical(value[key])]),
        )
      : value;

/**
 * The reviewable identity of one saved Plan: the approved target, the observed real resources it was made against and
 * every concrete resource change (secrets redacted). An approval bound to this digest cannot authorise a different diff.
 */
export function planDigest({ plan, observation, approvedTarget }) {
  const changes = (plan.resource_changes ?? [])
    .filter(change => !(change.change?.actions ?? []).every(action => action === 'no-op'))
    .map(change => ({
      address: change.address,
      actions: change.change.actions,
      before: redactBySensitive(change.change.before, change.change.before_sensitive),
      after: redactBySensitive(change.change.after, change.change.after_sensitive),
      unknown: change.change.after_unknown ?? null,
    }))
    .sort((a, b) => (a.address < b.address ? -1 : 1));
  const body = canonical({ target: approvedTarget, existing: observation.existing, absent: [...observation.absent].sort(), changes });
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

const shown = value => {
  const text = JSON.stringify(value);
  return text === undefined ? 'null' : text.length > 120 ? `${text.slice(0, 117)}...` : text;
};
// Ingress rules decide what bypasses Access, so each removed or added rule is printed whole, with its position.
function describeIngress(before, after) {
  const shape = rule => JSON.stringify(canonical(rule));
  const only = (mark, rules, others) => {
    const rest = others.map(shape);
    return rules.flatMap((rule, index) => {
      const at = rest.indexOf(shape(rule));
      if (at < 0) return [`  ingress ${mark} ${index + 1}番目: ${shape(rule)}`];
      rest.splice(at, 1);
      return [];
    });
  };
  const changed = [...only('-', before, after), ...only('+', after, before)];
  if (changed.length) return changed;
  if (shape(before) === shape(after)) return [];
  return after.map((rule, index) => `  ingress 順序変更後 ${index + 1}番目: ${shape(rule)}`);
}

/**
 * The concrete, secret-redacted before/after of every non-no-op resource change of the saved Plan, as reviewable lines.
 * It is derived from the same redacted values the digest binds, so what the operator reads is what the approval authorises.
 */
export function describeChanges(plan) {
  const lines = [];
  for (const change of (plan.resource_changes ?? [])
    .filter(item => !(item.change?.actions ?? []).every(action => action === 'no-op'))
    .sort((a, b) => (a.address < b.address ? -1 : 1))) {
    const before = redactBySensitive(change.change.before, change.change.before_sensitive) ?? {};
    const after = redactBySensitive(change.change.after, change.change.after_sensitive) ?? {};
    const unknown = change.change.after_unknown && typeof change.change.after_unknown === 'object' ? change.change.after_unknown : {};
    lines.push(`変更: ${change.address} [${change.change.actions.join('+')}]`);
    for (const key of [...new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(unknown)])].sort()) {
      const rules = [before[key]?.ingress, after[key]?.ingress];
      if (rules.every(Array.isArray)) {
        lines.push(...describeIngress(...rules));
        continue;
      }
      const afterText = unknown[key] === true && !(key in after) ? '(適用後に決定)' : shown(after[key]);
      if (shown(before[key]) !== afterText) lines.push(`  ${key}: ${shown(before[key])} -> ${afterText}`);
    }
  }
  return lines;
}

/** Names (never values) of the top-level attributes that differ in one planned change; the secret-bearing values stay unread. */
export function changedAttributeNames(plan, address) {
  const change = plan?.resource_changes?.find(item => item.address === address)?.change;
  if (!change?.before || !change?.after) return [];
  const keys = new Set([...Object.keys(change.before), ...Object.keys(change.after)]);
  return [...keys].filter(key => JSON.stringify(change.before[key]) !== JSON.stringify(change.after[key])).sort();
}

export class PlanStopped extends Error {
  constructor(result, plan) {
    const detail = result.violations
      .map(v => {
        const names = v.code === 'unapproved-update' ? changedAttributeNames(plan, v.address) : [];
        return `${v.code} ${v.address}${names.length ? ` [${names.join(', ')}]` : ''}`;
      })
      .join('; ');
    super(`OpenTofu plan was stopped by the ownership guard: ${detail}`);
    this.result = result;
  }
}

// OpenTofu writes its sole emergency snapshot to cwd, not TF_DATA_DIR. The package stays read-only:
// execute its signed module through verified links in one private, stable directory under the host lock.
export function prepareStateWorkspace(lock, workingDirectory, moduleDirectory) {
  assert.ok(lock?.held?.(), 'State workspace requires the host lock');
  fs.mkdirSync(workingDirectory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(workingDirectory);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700, 'Unsafe State workspace');
  assertNoErroredState(moduleDirectory); // Never ignore a retained snapshot from a previously writable checkout.
  const signed = new Set(fs.readdirSync(moduleDirectory).filter(name => name.endsWith('.tf') || name === '.terraform.lock.hcl'));
  for (const name of fs.readdirSync(workingDirectory)) {
    if (name === 'errored.tfstate') continue;
    const file = path.join(workingDirectory, name);
    assert.ok(
      fs.lstatSync(file).isSymbolicLink() && fs.readlinkSync(file) === path.join(moduleDirectory, name),
      'Unexpected State workspace entry',
    );
    if (!signed.has(name)) fs.unlinkSync(file); // A removed package input, not State.
    signed.delete(name);
  }
  for (const name of signed) fs.symlinkSync(path.join(moduleDirectory, name), path.join(workingDirectory, name));
}

function execTofu({ lock, config, args, env, input }) {
  assert.ok(lock?.held?.(), 'OpenTofu may only run while the engine holds the host lock');
  if (config.moduleDirectory) prepareStateWorkspace(lock, config.workingDirectory, config.moduleDirectory);
  return new Promise((resolve, reject) => {
    const child = spawn(config.tofuBinary, args, {
      cwd: config.workingDirectory,
      env,
      stdio: input === undefined ? lock.stdio : ['pipe', ...lock.stdio.slice(1)],
    });
    if (input !== undefined) {
      child.stdin.on('error', reject);
      child.stdin.end(input);
    }
    let stdout = '',
      stderr = '';
    child.stdout.setEncoding('utf8').on('data', part => {
      stdout += part;
    });
    child.stderr.setEncoding('utf8').on('data', part => {
      stderr += part;
    });
    child.on('error', reject);
    child.on('close', (code, signal) =>
      resolve({ code: code ?? -1, signal, stdout: redact(stdout, [config.token]), stderr: redact(stderr, [config.token]) }),
    );
  });
}

const variableArguments = variables =>
  Object.entries(variables ?? {}).flatMap(([name, value]) => {
    assert.ok(/^[a-z][a-z0-9_]*$/u.test(name) && typeof value === 'string' && !/[\n\0]/u.test(value), 'Invalid OpenTofu variable');
    return ['-var', `${name}=${value}`];
  });

const openSession = (config, dataDirectory) => ({
  env: {
    ...tofuEnvironment({ ...config, dataDirectory }),
    ...(config.moduleDirectory ? { TF_VAR_contract_directory: path.resolve(config.moduleDirectory, '../../cloudflare') } : {}),
  },
});

const asSet = value => (value instanceof Set ? value : new Set(value ?? []));

/**
 * The only mutation path to Cloudflare. One transaction under the caller's host lock:
 * credentials and State checks → init → saved Plan → ownership guard → the same Plan applied → re-observation.
 * Nothing is applied unless the Plan passed `plan-guard` with the caller's explicit per-address approvals, and a
 * State that is absent, undecryptable or retained as `errored.tfstate` stops before OpenTofu can change anything.
 */
export async function changeInfrastructure(
  lock,
  config,
  { variables = {}, allow = {}, replace = [], approvedTarget, observe, contract, confirm } = {},
) {
  assert.ok(lock?.held?.(), 'An infrastructure change requires the host lock');
  assert.equal(typeof confirm, 'function', 'An approval of the reviewed Plan is required before apply');
  assert.equal(typeof observe, 'function', 'An observer of the real resources is required');
  // The HCL identity is derived from the approved target; a caller cannot name a different Account or Zone.
  for (const [name, expected] of [
    ['account_id', approvedTarget?.accountId],
    ['zone_id', approvedTarget?.zoneId],
  ]) {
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
  const rules =
    contract ?? JSON.parse(fs.readFileSync(path.join(config.moduleDirectory ?? config.workingDirectory, 'import-contract.json'), 'utf8'));
  return withPrivateDirectory('codexia-tofu-', async directory => {
    const { env } = openSession(config, path.join(directory, 'data'));
    const run = async (args, extra = []) => {
      const result = await execTofu({ lock, config, args: [...args, ...extra], env });
      assertNoErroredState(config.workingDirectory);
      return result;
    };
    const vars = variableArguments({ ...variables, ...identityVariables });
    const init = await run(['init', '-input=false', '-lockfile=readonly']);
    if (init.code !== 0) throw new Error(`OpenTofu initialisation failed: ${init.stderr.split('\n')[0]}`);
    const pulled = await run(['state', 'pull']);
    if (pulled.code !== 0) throw new Error('State is unreadable (missing database, key or credentials): no change was made');
    const state = pulled.stdout.trim() === '' ? null : JSON.parse(pulled.stdout);
    const stateExists = Boolean(state && state.serial > 0 && state.resources?.length > 0);
    assertStateAvailableForApply({ stateExists, keyReadable: true, observation });
    if (stateExists) assertStateBoundToObservation({ state, observation });
    const planFile = path.join(directory, 'change.plan');
    const replacements = replace.map(address => `-replace=${address}`);
    const planned = await run(['plan', '-input=false', '-detailed-exitcode', `-out=${planFile}`, ...replacements], vars);
    if (planned.code === 0) return { status: 'NOOP' };
    if (planned.code !== 2) throw new Error(`OpenTofu plan failed (${failureDetail(planned.stderr)})`);
    const shown = await run(['show', '-json', planFile]);
    if (shown.code !== 0) throw new Error('OpenTofu plan could not be reviewed');
    const plan = JSON.parse(shown.stdout);
    for (const [name, expected] of Object.entries(identityVariables)) {
      assert.equal(plan.variables?.[name]?.value, expected, `The plan was not made for the approved ${name}`);
    }
    const review = guard(plan, {
      contract: rules,
      allowCreate: asSet(allow.create),
      allowUpdate: asSet(allow.update),
      allowRotate: asSet(allow.rotate),
      allowDelete: asSet(allow.delete),
      limitUpdates: allow.attributes,
      removePublicIngressOnly: asSet(allow.removePublicIngressOnly),
    });
    if (review.verdict !== 'PASS') throw new PlanStopped(review, plan);
    // The approval is checked against the exact saved Plan about to be applied, under the same lock; a mismatch applies nothing.
    const digest = planDigest({ plan, observation, approvedTarget });
    if (!(await confirm({ digest, summary: review.summary, plan }))) return { status: 'NOT_APPROVED', digest, summary: review.summary };
    const applied = await run(['apply', '-input=false', planFile]);
    if (applied.code !== 0) throw new Error(`OpenTofu apply failed (${failureDetail(applied.stderr)}); observe before any retry`);
    const after = await run(['plan', '-input=false', '-detailed-exitcode'], vars);
    if (after.code !== 0) throw new Error('Re-observation after apply is not converged');
    return { status: 'APPLIED', digest, summary: review.summary };
  });
}

/**
 * Secret-free class of a failed `tofu import`, from a fixed set. Only the class is ever reported: the raw stderr can carry
 * identifiers and provider/backend detail and is never kept. Order matters: the first matching class wins.
 */
export function classifyImportFailure(stderr) {
  const text = String(stderr ?? '');
  const classes = [
    ['PERMISSION_DENIED', /\b(401|403)\b|unauthori[sz]ed|forbidden|authentication error|invalid api token|permission/iu],
    ['RESOURCE_CONFLICT', /already exists|conflict|duplicate|\b409\b/iu],
    ['RESOURCE_NOT_FOUND', /cannot import non-existent|not found|\b404\b|does not exist in the account/iu],
    [
      'CONFIGURATION_EVALUATION',
      /invalid index|invalid for_each|unsupported attribute|reference to undeclared|resource precondition failed|error: invalid /iu,
    ],
    ['STATE_BACKEND', /error acquiring the state lock|failed to (?:save|persist|get|load) state|backend|postgres|pq:|encryption|decrypt/iu],
    ['PROVIDER', /plugin|provider|rpc error|schema/iu],
  ];
  return classes.find(([, pattern]) => pattern.test(text))?.[0] ?? 'UNCLASSIFIED';
}

/**
 * Secret-free place of a failed OpenTofu command: the failing resource address and the Cloudflare numeric error code, when the
 * stderr carries them, plus Cloudflare's `access.api.error.*` reason key. No other part of the stderr is kept.
 */
export function failureDetail(stderr) {
  const text = String(stderr ?? '');
  const address = /\bwith ([a-z][a-z0-9_]*\.[A-Za-z0-9_-]+(?:\["[^"\n]{1,200}"\]|\[\d+\])?)\s*,/u.exec(text)?.[1];
  const code = /\b(?:code|error)[ =:"(]{1,4}(\d{4,6})\b|\((\d{4,6})\)/iu.exec(text);
  // The number alone (12130) covers every invalid request. Only the reason key is kept, never the message body around it.
  const reason = /access\.api\.error\.[a-z_]+/u.exec(text)?.[0];
  return `${classifyImportFailure(text)}${address ? ` at ${address}` : ''}${code ? ` cf=${code[1] ?? code[2]}` : ''}${reason ? ` (${reason})` : ''}`;
}

/**
 * Adopt observed real resources into the State with OpenTofu's own `import` (never a create). One transaction under
 * the caller's host lock: credentials and State checks → init → readable State → every import is for an address whose
 * existence and id were observed and whose import ID carries that exact id → `tofu import` → the State must now match
 * the observation. Nothing is planned or applied here: residual differences go through `changeInfrastructure`.
 */
export async function importObservedResources(lock, config, { variables = {}, approvedTarget, observation, imports, confirm } = {}) {
  assert.ok(lock?.held?.(), 'A State import requires the host lock');
  assert.equal(typeof confirm, 'function', 'An approval of the import list is required before any import');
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
    if (init.code !== 0) throw new Error(`OpenTofu initialisation failed: ${init.stderr.split('\n')[0]}`);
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
      assert.ok(
        importId.endsWith(`/${String(observation.existing[address])}`),
        `Import ID of ${address} does not carry the observed resource id`,
      );
    }
    const pending = list.filter(({ address }) => !recorded.has(address));
    // Approval of exactly the pending list, checked under the lock against the State just read; refusal imports nothing.
    if (pending.length > 0 && !(await confirm({ pending: pending.map(({ address, importId }) => ({ address, importId })), observation }))) {
      return { status: 'NOT_APPROVED', pending: pending.map(item => item.address) };
    }
    for (const { address, importId } of pending) {
      const imported = await run(['import', '-input=false', ...vars, address, importId]);
      if (imported.code !== 0) {
        throw new Error(`OpenTofu import of ${address} failed (${failureDetail(imported.stderr)}); observe before any retry`);
      }
    }
    assertStateBoundToObservation({ state: pending.length === 0 ? before : await read(), observation });
    return { status: pending.length === 0 ? 'NOOP' : 'IMPORTED', imported: pending.map(item => item.address) };
  });
}

const OUTPUT_NAMES = Object.freeze(['tunnel_token', 'service_token_credentials', 'access_aud', 'tunnel_id']);

/**
 * Read named outputs of the approved State (the only place the Tunnel credential and the probe Service Token secret
 * exist after creation). Under the host lock; the values are returned in memory and never logged or written here.
 * An output the State does not hold is absent from the result (never guessed or re-issued).
 */
export async function readSensitiveOutputs(lock, config, { names } = {}) {
  assert.ok(
    Array.isArray(names) && names.length > 0 && names.every(name => OUTPUT_NAMES.includes(name)),
    'Only the declared outputs may be read',
  );
  const stdout = await readState(lock, config, ['output', '-json'], 'State outputs are unreadable (missing database, key or credentials)');
  const all = JSON.parse(stdout.trim() || '{}');
  return Object.fromEntries(names.filter(name => all[name] && 'value' in all[name]).map(name => [name, all[name].value]));
}

/** The attributes the State records for one managed instance, or null. They can carry its Secret: never log or persist them. */
export async function readStateAttributes(lock, config, address) {
  const stdout = await readState(lock, config, ['state', 'pull'], 'State is unreadable (missing database, key or credentials)');
  for (const resource of stdout.trim() ? (JSON.parse(stdout).resources ?? []) : []) {
    if (resource.mode !== 'managed') continue;
    for (const instance of resource.instances ?? []) {
      const key = instance.index_key === undefined ? '' : `[${JSON.stringify(instance.index_key)}]`;
      if (`${resource.type}.${resource.name}${key}` === address) return instance.attributes ?? null;
    }
  }
  return null;
}

async function readState(lock, config, args, unreadable) {
  assert.ok(lock?.held?.(), 'Reading the State requires the host lock');
  assertStateCredentials(config.serviceHome);
  assertNoErroredState(config.workingDirectory);
  return withPrivateDirectory('codexia-tofu-', async directory => {
    const { env } = openSession(config, path.join(directory, 'data'));
    const run = async command => {
      const result = await execTofu({ lock, config, args: command, env });
      assertNoErroredState(config.workingDirectory);
      return result;
    };
    const init = await run(['init', '-input=false', '-lockfile=readonly']);
    if (init.code !== 0) throw new Error(`OpenTofu initialisation failed: ${init.stderr.split('\n')[0]}`);
    const read = await run(args);
    if (read.code !== 0) throw new Error(unreadable);
    return read.stdout;
  });
}

/**
 * Re-adopt a retained `errored.tfstate`: the same lineage, a newer serial and the same State database / working
 * directory, otherwise nothing is pushed (never forced). The result still requires a reviewed
 * `changeInfrastructure` against real resources before anything is applied.
 */
export async function recoverErroredState(lock, config, { expectedIdentity, approvedTarget, observation, confirm }) {
  assert.ok(lock?.held?.(), 'State recovery requires the host lock');
  assertObservationTarget({ approvedTarget, observation });
  assertStateCredentials(config.serviceHome);
  if (config.moduleDirectory) prepareStateWorkspace(lock, config.workingDirectory, config.moduleDirectory);
  const errored = path.join(config.workingDirectory, 'errored.tfstate');
  const stat = fs.lstatSync(errored, { throwIfNoEntry: false });
  assert.ok(stat?.isFile() && stat.uid === process.getuid() && stat.nlink === 1, 'There is no owned retained State to recover');
  fs.chmodSync(errored, 0o600);
  const versions = fs.readFileSync(
    config.versionsFile ?? path.join(config.moduleDirectory ?? config.workingDirectory, 'versions.tf'),
    'utf8',
  );
  return withPrivateDirectory('codexia-tofu-', async directory => {
    const recoverDir = path.join(directory, 'recover');
    fs.mkdirSync(recoverDir, { mode: 0o700 });
    fs.copyFileSync(errored, path.join(recoverDir, 'terraform.tfstate'));
    fs.writeFileSync(
      path.join(recoverDir, 'main.tf'),
      `terraform {\n${shippedEncryption(versions)}}\nvariable "state_passphrase_file" { type = string }\n`,
      { mode: 0o600 },
    );
    const { env } = openSession(config, path.join(directory, 'data'));
    const local = { ...config, workingDirectory: recoverDir, moduleDirectory: undefined };
    const localEnv = { ...env, TF_DATA_DIR: path.join(recoverDir, '.d') };
    const exec = (where, args, environment, input) => execTofu({ lock, config: where, args, env: environment, input });
    await exec(local, ['init', '-input=false'], localEnv);
    const pulledLocal = await exec(local, ['state', 'pull'], localEnv);
    const remoteInit = await exec(config, ['init', '-input=false', '-lockfile=readonly'], env);
    const pulledRemote = await exec(config, ['state', 'pull'], env);
    assert.ok(pulledLocal.code === 0 && remoteInit.code === 0 && pulledRemote.code === 0, 'Retained or remote State is unreadable');
    const observedIdentity = {
      stateDatabase: /\/([A-Za-z0-9_]+)\?/u.exec(env.PG_CONN_STR)?.[1],
      workingDirectory: fs.realpathSync(config.workingDirectory),
    };
    const parseState = text => {
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('State snapshot is unreadable');
      }
    };
    const erroredState = parseState(pulledLocal.stdout);
    const remote = parseState(pulledRemote.stdout);
    const decision = assertErroredStateRecoverable({ errored: erroredState, remote, expectedIdentity, observedIdentity });
    // The retained State is adopted only if it describes the observed real resources of the approved Account/Zone.
    assertStateBoundToObservation({ state: erroredState, observation });
    // Unlike a later ordinary plan, recovery may not adopt the ID of a recorded but now absent resource.
    for (const address of stateResourceIds(erroredState).keys())
      assert.ok(Object.hasOwn(observation.existing, address), 'A retained State resource no longer exists');
    const digest = snapshot =>
      createHash('sha256')
        .update(JSON.stringify(canonical(snapshot)))
        .digest('hex');
    const binding = {
      target: approvedTarget,
      ...expectedIdentity,
      lineage: remote.lineage,
      retainedSerial: erroredState.serial,
      remoteSerial: remote.serial,
      retainedSha256: digest(erroredState),
      remoteSha256: digest(remote),
      decision,
    };
    if (!(await confirm(binding))) return { status: 'NOT_APPROVED' };
    if (decision === 'push') {
      const current = await exec(config, ['state', 'pull'], env);
      assert.ok(
        current.code === 0 && isDeepStrictEqual(parseState(current.stdout), remote),
        'Remote State changed after the recovery approval',
      );
      // stdin only: SIGKILL must not strand a decrypted State file.
      await exec(config, ['state', 'push', '-'], env, pulledLocal.stdout);
    }
    // The command exit status is not proof of the effect. On uncertainty retain the encrypted file for the next invocation.
    const verified = await exec(config, ['state', 'pull'], env);
    assert.ok(verified.code === 0 && verified.stdout.trim(), 'Cannot verify pushed State; retained snapshot kept');
    assert.equal(
      assertErroredStateRecoverable({ errored: erroredState, remote: parseState(verified.stdout), expectedIdentity, observedIdentity }),
      'already-stored',
      'State push is not proven; retained snapshot kept',
    );
    fs.rmSync(errored, { force: true });
    return { status: 'RECOVERED_REVIEW_REQUIRED' };
  });
}

/**
 * A configuration with the shipped providers, encryption and backend but no resource at all: planning it destroys exactly
 * what the State records, in the State's own dependency order, and no deployment input or `prevent_destroy` applies.
 * A retained `errored.tfstate` is never touched here: it stops every step until the existing recovery resolves it.
 */
function prepareRemovalWorkspace(workingDirectory, moduleDirectory) {
  fs.mkdirSync(workingDirectory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(workingDirectory);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700, 'Unsafe State workspace');
  assertNoErroredState(workingDirectory);
  for (const name of ['versions.tf', '.terraform.lock.hcl'])
    fs.copyFileSync(path.join(moduleDirectory, name), path.join(workingDirectory, name));
  fs.writeFileSync(path.join(workingDirectory, 'variables.tf'), 'variable "state_passphrase_file" { type = string }\n');
}

async function removalSession(lock, config, moduleDirectory, operation) {
  assert.ok(lock?.held?.(), 'State removal requires the host lock');
  assertStateCredentials(config.serviceHome);
  prepareRemovalWorkspace(config.workingDirectory, moduleDirectory);
  return withPrivateDirectory('codexia-tofu-', async directory => {
    const env = tofuEnvironment({ ...config, dataDirectory: path.join(directory, 'data') });
    const run = async args => {
      const result = await execTofu({ lock, config, args, env });
      assertNoErroredState(config.workingDirectory);
      if (result.code !== 0) throw new Error(`OpenTofu ${args[0]} failed (${failureDetail(result.stderr)})`);
      return result;
    };
    await run(['init', '-input=false', '-lockfile=readonly']);
    const records = async () => {
      const text = (await run(['state', 'pull'])).stdout.trim();
      return (text ? (JSON.parse(text).resources ?? []) : [])
        .filter(resource => resource.mode === 'managed')
        .flatMap(resource =>
          (resource.instances ?? []).map(instance => ({
            address: `${resource.type}.${resource.name}${instance.index_key === undefined ? '' : `[${JSON.stringify(instance.index_key)}]`}`,
            attributes: instance.attributes ?? {},
          })),
        );
    };
    return operation({ run, records, directory });
  });
}

/** What the State records as this deployment's Cloudflare resources. Attributes can carry Secrets: never log or persist them. */
export function readDeploymentResources(lock, config, { moduleDirectory }) {
  return removalSession(lock, { ...config, token: null }, moduleDirectory, ({ records }) => records());
}

/**
 * Delete what the State records, under the caller's host lock. A resource is deleted only when the independent observation
 * identifies that very id as this deployment's own (import contract); one the observation calls absent must also be gone
 * on refresh. The operator approves the digest of the saved Plan, the observation is repeated, and that Plan is applied.
 */
export function destroyDeployment(lock, config, { moduleDirectory, contract, approvedTarget, observe, confirm }) {
  assert.equal(typeof confirm, 'function', 'An approval of the removal Plan is required before apply');
  return removalSession(lock, config, moduleDirectory, async ({ run, records, directory }) => {
    const recorded = await records();
    const observation = await observe();
    assertObservationTarget({ approvedTarget, observation });
    const owned = new Set();
    for (const { address, attributes } of recorded) {
      for (const [key, expected] of [
        ['account_id', approvedTarget.accountId],
        ['zone_id', approvedTarget.zoneId],
      ])
        assert.ok(!attributes[key] || attributes[key] === expected, `${address} belongs to another Account or Zone`);
      if (address in observation.existing) {
        assert.equal(observation.existing[address], attributes.id, `State resource ${address} is not the observed resource`);
        owned.add(address);
      } else assert.ok(observation.absent.includes(address), `State resource ${address} was not observed`);
    }
    const planFile = path.join(directory, 'remove.plan');
    await run(['plan', '-input=false', `-out=${planFile}`]);
    const plan = JSON.parse((await run(['show', '-json', planFile])).stdout);
    // A Plan with nothing to change omits `resource_changes`.
    const review = guard({ resource_changes: [], ...plan }, { contract, allowDelete: owned, removal: true });
    if (review.verdict !== 'PASS') throw new PlanStopped(review, plan);
    const digest = planDigest({ plan, observation, approvedTarget });
    const unrecorded = Object.keys(observation.existing).filter(address => !recorded.some(item => item.address === address));
    if (!(await confirm({ digest, plan, recorded, unrecorded }))) return { status: 'NOT_APPROVED' };
    const fresh = await observe();
    assert.deepEqual(fresh.existing, observation.existing, 'The observed resources changed after the approval');
    await run(['apply', '-input=false', planFile]);
    assert.equal((await records()).length, 0, 'The State still records resources after the removal');
    return { status: 'REMOVED', digest };
  });
}
