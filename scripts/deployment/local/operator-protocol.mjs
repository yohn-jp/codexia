// The operator parent transports only the root subset of the already approved local Bootstrap transaction.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isDeepStrictEqual, promisify } from 'node:util';
import { HostProgramFailure } from '../engine/host-program.mjs';
import { deploymentTarget } from '../engine/target.mjs';
import { assertHeldSlot, checkedInode, rootOperation } from '../host/root-operation.mjs';

export { assertHeldSlot };

export const operatorSlots = Object.freeze({ 'host-config': 5, connector: 6 });
const rootOperations = Object.freeze({ 'host-config': ['configure-host', 'base-runtime'], connector: ['connector'] });

const record = (value, keys) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));

const targetOf = value => {
  assert.ok(record(value, ['repository', 'repositoryId', 'ownerId']));
  return deploymentTarget(value);
};

function rootPlan(message) {
  assert.ok(record(message, ['kind', 'stage', 'target', 'operations', 'tunnelId', 'planSha256']));
  const { stage } = message;
  assert.equal(typeof stage, 'string');
  assert.ok(Object.hasOwn(rootOperations, stage));
  const target = targetOf(message.target);
  assert.ok(typeof message.planSha256 === 'string' && /^[a-f0-9]{64}$/u.test(message.planSha256));
  const allowed = rootOperations[stage];
  assert.ok(Array.isArray(message.operations) && message.operations.length > 0 && message.operations.length <= allowed.length);
  const operations = message.operations.map(item => {
    assert.ok(record(item, ['operation', 'request']));
    return rootOperation(item.operation, item.request);
  });
  let prior = -1;
  for (const item of operations) {
    const index = allowed.indexOf(item.operation);
    assert.ok(index > prior);
    prior = index;
    if (item.request.target) assert.deepEqual(item.request.target, target);
  }
  if (stage === 'connector')
    assert.ok(typeof message.tunnelId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(message.tunnelId));
  else assert.equal(message.tunnelId, undefined);
  return { stage, target, planSha256: message.planSha256, operations, ...(message.tunnelId && { tunnelId: message.tunnelId }) };
}

/** One operator-approved fixed sequence, with no privilege granted to its caller. */
export function createOperatorSession({ approve, acquire, assertHeld, execute, release, running = () => true }) {
  let active;
  let failed = false;
  const refused = code => {
    failed = true;
    return { ok: false, code };
  };
  const used = new Set();
  const approvals = new Map();
  const close = () => {
    if (!active) return;
    try {
      release(active.plan.stage);
    } finally {
      active = undefined;
    }
  };
  return {
    close,
    get clean() {
      return !active && !failed && approvals.size === 0;
    },
    async handle(message) {
      if (!running()) return refused('INTERRUPTED');
      if (failed && message?.kind !== 'finish') return refused('INVALID_REQUEST');
      if (message?.kind === 'authorize' || message?.kind === 'begin') {
        let plan;
        try {
          plan = rootPlan(message);
        } catch {
          return refused('INVALID_REQUEST');
        }
        if (active) return refused('STAGE_ACTIVE');
        if (message.kind === 'authorize') {
          if (used.has(plan.stage)) return refused('SLOT_CONSUMED');
          used.add(plan.stage);
          if (!(await approve(structuredClone(plan))) || !running()) return refused('NOT_APPROVED');
          approvals.set(plan.stage, plan);
          return { ok: true };
        }
        if (!isDeepStrictEqual(approvals.get(plan.stage), plan)) return refused('NOT_APPROVED');
        approvals.delete(plan.stage);
        try {
          await acquire(plan.stage);
        } catch {
          release(plan.stage);
          return refused('LOCK_UNAVAILABLE');
        }
        active = { plan, next: 0, failed: false };
        return { ok: true, fd: operatorSlots[plan.stage] };
      }
      if (message?.kind === 'finish') {
        if (!record(message, ['kind', 'stage']) || active?.plan.stage !== message.stage) return refused('INVALID_REQUEST');
        const complete = !failed && !active.failed && active.next === active.plan.operations.length;
        close();
        return complete ? { ok: true } : refused('STAGE_INCOMPLETE');
      }
      if (!active || active.failed || message?.kind !== 'execute') return refused('INVALID_REQUEST');
      try {
        assert.ok(record(message, ['kind', 'operation', 'request']));
        const operation = rootOperation(message.operation, message.request);
        assert.ok(isDeepStrictEqual(operation, active.plan.operations[active.next]));
        assertHeld(active.plan.stage);
        if (!running()) throw new Error('Interrupted');
        const result = await execute(operation.operation, operation.request, active.plan.stage);
        active.next += 1;
        return { ok: true, result };
      } catch (error) {
        active.failed = true;
        if (error instanceof HostProgramFailure) return { ...refused(error.code), diagnostic: error.diagnostic };
        return refused('HOST_OPERATION_FAILED');
      }
    },
  };
}

/** No root creation or write: the service account has already created the canonical lock. */
export function openLockSlots(file, uid) {
  const slots = {};
  try {
    for (const stage of Object.keys(operatorSlots)) {
      const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      slots[stage] = fd;
      checkedInode(fd, file, uid);
    }
    const a = fs.fstatSync(slots['host-config'], { bigint: true });
    const b = fs.fstatSync(slots.connector, { bigint: true });
    assert.ok(a.dev === b.dev && a.ino === b.ino);
    return slots;
  } catch (error) {
    for (const fd of Object.values(slots)) fs.closeSync(fd);
    throw error;
  }
}

const read = promisify(fs.read);
const failure = code => Object.assign(new Error('Operator root operation stopped'), { code });
const channels = () => {
  const request = Number(process.env.CODEXIA_OPERATOR_REQUEST_FD);
  const response = Number(process.env.CODEXIA_OPERATOR_RESPONSE_FD);
  if (![request, response].every(fd => Number.isSafeInteger(fd) && fd >= 3) || request === response) throw failure('R4_OPERATOR_REQUIRED');
  return { request, response };
};

// The sole service-side client; callers await each response before sending another.
export async function operatorRequest(message) {
  const { request, response } = channels();
  const bytes = Buffer.from(`${JSON.stringify(message)}\n`);
  for (let offset = 0; offset < bytes.length; ) offset += fs.writeSync(request, bytes, offset, bytes.length - offset);
  let content = '';
  const byte = Buffer.alloc(1);
  for (;;) {
    const { bytesRead } = await read(response, byte, 0, 1, null);
    if (bytesRead !== 1) throw failure('OPERATOR_CHANNEL_CLOSED');
    if (byte[0] === 10) break;
    content += byte.toString('latin1');
  }
  const result = JSON.parse(Buffer.from(content, 'latin1').toString('utf8'));
  if (result?.ok !== true) {
    const error = failure(typeof result?.code === 'string' ? result.code : 'OPERATOR_REFUSED');
    if (result?.diagnostic) error.diagnostic = result.diagnostic;
    throw error;
  }
  return result;
}

export async function authorizeOperatorPlan(plan) {
  return (await operatorRequest({ kind: 'authorize', ...plan })).ok;
}

export async function withOperatorSlot(plan, body) {
  const result = await operatorRequest({ kind: 'begin', ...plan });
  if (result.fd !== operatorSlots[plan.stage]) throw failure('OPERATOR_LOCK_INVALID');
  let value;
  let failed = false;
  let failureCause;
  try {
    value = await body(result.fd);
  } catch (error) {
    failed = true;
    failureCause = error;
  }
  try {
    await operatorRequest({ kind: 'finish', stage: plan.stage });
  } catch (error) {
    // A failed or interrupted stage cannot report success; preserve its original diagnostic.
    if (!failed) throw error;
  }
  if (failed) throw failureCause;
  return value;
}

export async function executeOperatorRoot(operation, request) {
  return (await operatorRequest({ kind: 'execute', ...rootOperation(operation, request) })).result;
}
