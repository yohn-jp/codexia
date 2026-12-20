import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pgschemaContainer, pgschemaContainerSteps, pgschemaCreateArguments, runPgschemaInContainer } from './pgschema-container.js';

const configured = { CODEXIA_PGSCHEMA_ENGINE: 'podman', CODEXIA_PGSCHEMA_IMAGE: 'postgres:17', CODEXIA_PGSCHEMA_DATABASE_CONTAINER: 'db' };

test('the container route is explicit, never inferred from the platform alone', () => {
  assert.equal(pgschemaContainer({}, 'linux'), undefined);
  assert.equal(pgschemaContainer({}, 'darwin'), undefined);
  assert.throws(() => pgschemaContainer({}, 'win32'), /pnpm ui:preview/u);
  assert.throws(() => pgschemaContainer({ CODEXIA_PGSCHEMA_ENGINE: 'podman' }, 'linux'), /pnpm ui:preview/u);
  assert.deepEqual(pgschemaContainer(configured, 'win32'), { engine: 'podman', image: 'postgres:17', database: 'db' });
});

test('container commands join the database network, copy files and never carry credentials in arguments', () => {
  const create = pgschemaCreateArguments({ engine: 'podman', image: 'postgres:17', database: 'db' }, ['plan', '--db', 'x']);
  assert.deepEqual(create.slice(0, 8), ['create', '--network', 'container:db', '-e', 'PGPASSWORD', '-e', 'PGSCHEMA_PLAN_PASSWORD', '-e']);
  assert.deepEqual(create.slice(-4), ['sh', 'plan', '--db', 'x']);
  assert.equal(create.includes('--name'), false);
  const base = { binary: 'C:\\repo\\bin\\pgschema', directory: 'C:\\tmp\\schema', planFile: 'C:\\tmp\\plan.json', args: [] };
  const plan = pgschemaContainerSteps('abc', { ...base, plan: 'write' });
  assert.deepEqual(plan.copyIn, [
    ['cp', base.binary, 'abc:/pgschema'],
    ['cp', base.directory, 'abc:/work'],
  ]);
  assert.deepEqual(plan.copyOut, [['cp', 'abc:/plan.json', base.planFile]]);
  assert.deepEqual(plan.remove, ['rm', '--force', '--volumes', 'abc']);
  const apply = pgschemaContainerSteps('abc', { ...base, plan: 'read' });
  assert.deepEqual(apply.copyIn.at(-1), ['cp', base.planFile, 'abc:/plan.json']);
  assert.deepEqual(apply.copyOut, []);
});

const id = 'abcdef123456';
const run = { binary: 'b', directory: 'd', planFile: 'p', plan: 'write' as const, args: ['plan'] };
const container = { engine: 'podman', image: 'postgres:17', database: 'db' };

function engine(fail: (verb: string) => Error | undefined) {
  const verbs: string[] = [];
  const execute = async (_command: string, args: readonly string[]) => {
    const verb = args[0] as string;
    verbs.push(verb);
    const error = fail(verb);
    if (error) throw error;
    return { stdout: verb === 'create' ? `${id}\n` : '' };
  };
  return { verbs, execute };
}

test('the created container runs once and is always removed', async () => {
  const fake = engine(() => undefined);
  await runPgschemaInContainer(container, run, {}, fake.execute);
  assert.deepEqual(fake.verbs, ['create', 'cp', 'cp', 'start', 'cp', 'rm']);
});

test('a failed create removes nothing and keeps its error', async () => {
  const failure = new Error('create failed');
  const fake = engine(verb => (verb === 'create' ? failure : undefined));
  await assert.rejects(runPgschemaInContainer(container, run, {}, fake.execute), failure);
  assert.deepEqual(fake.verbs, ['create']);
});

test('cleanup failure is reported, with the run failure when both fail', async () => {
  const cleanup = new Error('rm failed');
  const alone = engine(verb => (verb === 'rm' ? cleanup : undefined));
  await assert.rejects(runPgschemaInContainer(container, run, {}, alone.execute), { cause: cleanup });
  const started = new Error('start failed');
  const both = engine(verb => (verb === 'start' ? started : verb === 'rm' ? cleanup : undefined));
  await assert.rejects(runPgschemaInContainer(container, run, {}, both.execute), (error: AggregateError) => {
    assert.deepEqual(error.errors, [started, cleanup]);
    return true;
  });
});
