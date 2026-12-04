import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyPersistedJsonInputContract,
  POSTGRES_NUL_FREE_COMPONENT,
  POSTGRES_NUL_FREE_MARKER,
} from '../scripts/persisted-json-input.mjs';

test('only annotated persistence writes acquire recursive PostgreSQL NUL-free input contract', () => {
  const put = {
    [POSTGRES_NUL_FREE_MARKER]: true,
    requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/UpdateNode' } } } },
  };
  const preview = { requestBody: { content: { 'application/json': { schema: { type: 'object' } } } } };
  const doc = {
    components: { schemas: { UpdateNode: { type: 'object' } } },
    paths: {
      '/api/v1/persistence/projects/{id}/nodes/{id}': { put },
      '/api/v1/persistence/projects/{id}/nodes/{id}/merge-preview': { post: preview },
    },
  };
  assert.deepEqual(applyPersistedJsonInputContract(doc), ['PUT /api/v1/persistence/projects/{id}/nodes/{id}']);
  assert.deepEqual(put.requestBody.content['application/json'].schema.allOf, [
    { $ref: '#/components/schemas/UpdateNode' },
    { $ref: '#/components/schemas/' + POSTGRES_NUL_FREE_COMPONENT },
  ]);
  assert.deepEqual(preview.requestBody.content['application/json'].schema, { type: 'object' });
  const schema = doc.components.schemas[POSTGRES_NUL_FREE_COMPONENT];
  assert.equal(schema.anyOf[3].type, 'string');
  assert.equal(new RegExp(schema.anyOf[3].pattern).test('\0'), false);
  assert.equal(new RegExp(schema.anyOf[3].pattern).test('日本語\n🎉'), true);
  const recursive = schema.anyOf[5];
  assert.equal(new RegExp(recursive.propertyNames.pattern).test('bad\0key'), false);
  assert.equal(recursive.additionalProperties.$ref, '#/components/schemas/' + POSTGRES_NUL_FREE_COMPONENT);
  assert.equal(schema.anyOf[4].items.$ref, recursive.additionalProperties.$ref);
});

test('mismarked non-persistence operations are rejected rather than broadened', () => {
  const op = { [POSTGRES_NUL_FREE_MARKER]: true, requestBody: { content: { 'application/json': { schema: { type: 'object' } } } } };
  assert.throws(
    () => applyPersistedJsonInputContract({ components: { schemas: {} }, paths: { '/api/auth/login': { post: op } } }),
    /persistence scope/u,
  );
});
