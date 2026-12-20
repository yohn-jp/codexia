import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pgschemaContainer, pgschemaContainerSteps, runPgschemaInContainer } from './pgschema-container.js';

test('the container route is explicit and needs both names', () => {
  assert.equal(pgschemaContainer({}), undefined);
  assert.throws(() => pgschemaContainer({ CODEXIA_PGSCHEMA_ENGINE: 'podman' }), /set together/u);
  assert.throws(() => pgschemaContainer({ CODEXIA_PGSCHEMA_DATABASE_CONTAINER: 'db' }), /set together/u);
  assert.deepEqual(pgschemaContainer({ CODEXIA_PGSCHEMA_ENGINE: 'podman', CODEXIA_PGSCHEMA_DATABASE_CONTAINER: 'db' }), {
    engine: 'podman',
    database: 'db',
  });
});

const args = ({ sqlFile, planPath }: { sqlFile: string; planPath: string }) => ['plan', '--file', sqlFile, '--output-json', planPath];
const base = { directory: 'C:\\tmp\\schema', schema: 'public', planFile: 'C:\\tmp\\plan.json', args };

test('steps copy files into one work directory, run inside the database container and never carry credentials', () => {
  const plan = pgschemaContainerSteps('db', '/tmp/w', { ...base, plan: 'write' }, 'BIN');
  assert.deepEqual(plan.prepare, [
    ['exec', '--user', 'root', 'db', 'mkdir', '/tmp/w'],
    ['cp', 'BIN', 'db:/tmp/w/pgschema'],
    ['cp', base.directory, 'db:/tmp/w/schema'],
  ]);
  assert.deepEqual(plan.run.slice(-6, -1), ['sh', 'plan', '--file', '/tmp/w/schema/public.sql', '--output-json']);
  assert.equal(plan.run.at(-1), '/tmp/w/plan.json');
  assert.deepEqual(plan.run.slice(3, 9), ['-e', 'PGPASSWORD', '-e', 'PGSCHEMA_PLAN_PASSWORD', '-e', 'PGOPTIONS']);
  assert.deepEqual(plan.collect, [['cp', 'db:/tmp/w/plan.json', base.planFile]]);
  assert.deepEqual(plan.remove, ['exec', '--user', 'root', 'db', 'rm', '-rf', '/tmp/w']);
  const apply = pgschemaContainerSteps('db', '/tmp/w', { ...base, plan: 'read' }, 'BIN');
  assert.deepEqual(apply.prepare.at(-1), ['cp', base.planFile, 'db:/tmp/w/plan.json']);
  assert.deepEqual(apply.collect, []);
});

const container = { engine: 'podman', database: 'db' };

function engine(fail: (verb: string, args: readonly string[]) => Error | undefined) {
  const calls: (readonly string[])[] = [];
  const execute = async (_command: string, args: readonly string[]) => {
    calls.push(args);
    const error = fail(args[0] as string, args);
    if (error) throw error;
    return { stdout: '' };
  };
  return { calls, execute };
}

test('the work directory is prepared, run, collected and always removed', async () => {
  const fake = engine(() => undefined);
  await runPgschemaInContainer(container, { ...base, plan: 'write' }, {}, fake.execute);
  assert.deepEqual(
    fake.calls.map(call => (call[0] === 'exec' && call.includes('rm') ? 'rm' : call[0])),
    ['exec', 'cp', 'cp', 'exec', 'cp', 'rm'],
  );
});

test('cleanup failure is reported, with the run failure when both fail', async () => {
  const cleanup = new Error('rm failed');
  const removal = (_verb: string, args: readonly string[]) => (args.includes('rm') ? cleanup : undefined);
  await assert.rejects(runPgschemaInContainer(container, { ...base, plan: 'write' }, {}, engine(removal).execute), { cause: cleanup });
  const failed = new Error('run failed');
  const both = engine((verb, args) => (args.includes('rm') ? cleanup : verb === 'exec' && args.includes('sh') ? failed : undefined));
  await assert.rejects(runPgschemaInContainer(container, { ...base, plan: 'write' }, {}, both.execute), (error: AggregateError) => {
    assert.deepEqual(error.errors, [failed, cleanup]);
    return true;
  });
});
