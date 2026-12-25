import assert from 'node:assert/strict';
import test from 'node:test';
import { factFields, reviseFact } from './fact-fields';

const original = { kind: 'knowledge-statement/v1', nodeId: 'person', statement: '王都の出身', extra: true };

test('structure a free statement only on explicit edit, retaining identity and extension data', () => {
  assert.deepEqual(factFields(original), { name: '', value: '' });
  const changed = reviseFact(original, ' 出生地 ', ' 王都 ');
  assert.deepEqual(changed, { ...original, fieldName: '出生地', fieldValue: '王都', statement: '出生地：王都' });
  assert.equal(original.statement, '王都の出身');
  assert.equal(reviseFact(changed, '出生地', '王都'), null);
  assert.equal(reviseFact(changed, '出生地', '村')?.statement, '出生地：村');
});

test('reject incomplete, unknown or overlong facts without splitting surrogate pairs', () => {
  assert.equal(reviseFact(original, ' ', '王都'), null);
  assert.equal(factFields({ ...original, fieldName: '属性' }), null);
  assert.equal(factFields({ ...original, kind: 'other' }), null);
  assert.ok(reviseFact(original, '名', '😀'.repeat(3998)));
  assert.equal(reviseFact(original, '名', '😀'.repeat(3999)), null);
});
