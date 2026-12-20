import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pgschemaContainer, pgschemaContainerSteps } from './pgschema-container.js';

test('only Windows runs pgschema in a container, configured by its caller', () => {
  assert.equal(pgschemaContainer({}, 'linux'), undefined);
  assert.equal(pgschemaContainer({}, 'darwin'), undefined);
  assert.throws(() => pgschemaContainer({}, 'win32'), /pnpm ui:preview/u);
  assert.deepEqual(pgschemaContainer({ CODEXIA_PGSCHEMA_ENGINE: 'podman', CODEXIA_PGSCHEMA_IMAGE: 'postgres:17' }, 'win32'), {
    engine: 'podman',
    image: 'postgres:17',
  });
});

test('container steps copy files in and out and never put credentials in arguments', () => {
  const container = { engine: 'podman', image: 'postgres:17' };
  const base = {
    binary: 'C:\\repo\\bin\\pgschema',
    directory: 'C:\\tmp\\schema',
    planFile: 'C:\\tmp\\plan.json',
    args: ['plan', '--db', 'x'],
  };
  const plan = pgschemaContainerSteps(container, 'n', { ...base, plan: 'write' });
  assert.deepEqual(plan.copyIn, [
    ['podman', 'cp', base.binary, 'n:/pgschema'],
    ['podman', 'cp', base.directory, 'n:/work'],
  ]);
  assert.deepEqual(plan.copyOut, [['podman', 'cp', 'n:/plan.json', base.planFile]]);
  assert.deepEqual(plan.create.slice(0, 8), ['create', '--name', 'n', '--network', 'host', '-e', 'PGPASSWORD', '-e']);
  assert.deepEqual(plan.create.slice(-4), ['sh', 'plan', '--db', 'x']);
  assert.deepEqual(plan.start, ['start', '--attach', 'n']);
  const apply = pgschemaContainerSteps(container, 'n', { ...base, plan: 'read' });
  assert.deepEqual(apply.copyIn.at(-1), ['podman', 'cp', base.planFile, 'n:/plan.json']);
  assert.deepEqual(apply.copyOut, []);
});
