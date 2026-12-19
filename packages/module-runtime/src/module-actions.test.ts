import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModuleActionContext } from '@codexia/contracts';
import { defineModuleAction } from './module-actions.js';

const context = { reader: { snapshot: { projectVersion: 1 } } } as unknown as ModuleActionContext;
const internal = () => {
  throw new TypeError('internal failure');
};

test('failureCodeなしの内部TypeErrorとinput TypeErrorは変換されない', async () => {
  const action = defineModuleAction('x.read', 'read', { parse: internal }, internal);
  assert.throws(
    () => action.inputSchema.parse({}),
    (error: Error & { code?: string }) => error.code === undefined,
  );
  await assert.rejects(
    async () => action.invoke({}, context),
    (error: Error & { code?: string }) => error.code === undefined,
  );
});

test('failureCodeありは元のfailure()と同じくTypeErrorをinvalid_inputにする', async () => {
  const action = defineModuleAction('x.read', 'read', { parse: value => value }, internal, { failureCode: 'x_failed' });
  const result = await action.invoke({}, context);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'invalid_input');
});
