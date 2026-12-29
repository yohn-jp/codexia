import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertProjectPath, type ModuleActionContext } from '@codexia/contracts';
import { z } from 'zod';
import { declaredInput, defineModuleAction, moduleActionInputError } from './module-actions.js';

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

test('宣言schemaの入力違反はinvalid_inputとし、同じ説明を繰り返さない', () => {
  const kind = z.string().max(1, 'too long').max(2, 'too long');
  assert.throws(
    () => declaredInput(z.object({ kind })).parse({ kind: 'abc' }),
    (error: Error & { code?: string }) => error.code === 'invalid_input' && error.message === 'kind: too long',
  );
  const path = z.string().transform(value => {
    assertProjectPath(value);
    return value;
  });
  assert.throws(
    () => declaredInput(z.object({ path })).parse({ path: 'a\u0000b' }),
    (error: Error & { code?: string }) => error.code === 'invalid_input',
  );
});
