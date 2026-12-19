import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModuleActionContext } from '@codexia/contracts';
import { defineModuleAction, moduleActionInputError } from './module-actions.js';

const context = { reader: { snapshot: { projectVersion: 1 } } } as unknown as ModuleActionContext;
const internal = () => {
  throw new TypeError('internal failure');
};

test('入力検証のTypeErrorだけをinvalid_inputにする', async () => {
  const action = defineModuleAction('x.read', 'read', { parse: internal }, internal);
  assert.throws(
    () => action.inputSchema.parse({}),
    (error: Error & { code?: string }) => error.code === 'invalid_input',
  );
  await assert.rejects(
    async () => action.invoke({}, context),
    (error: Error & { code?: string }) => error.code === undefined,
  );
});

test('failureCodeありでも内部TypeErrorは入力エラーにしない', async () => {
  const action = defineModuleAction('x.read', 'read', { parse: value => value }, internal, { failureCode: 'x_failed' });
  const result = await action.invoke({}, context);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'x_failed');

  const invalid = defineModuleAction(
    'x.read',
    'read',
    value => value,
    () => {
      throw moduleActionInputError('Rejected by a domain input check');
    },
    { failureCode: 'x_failed' },
  );
  const rejected = await invalid.invoke({}, context);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.equal(rejected.error.code, 'invalid_input');
});
