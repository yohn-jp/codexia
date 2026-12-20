import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pgschemaContainer, pgschemaContainerSteps, pgschemaCreateArguments } from './pgschema-container.js';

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
