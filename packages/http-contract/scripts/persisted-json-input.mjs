import assert from 'node:assert/strict';

export const POSTGRES_NUL_FREE_MARKER = 'x-codexia-postgres-nul-free-input';
export const POSTGRES_NUL_FREE_COMPONENT = 'CodexiaPostgresNulFreeJson';
const NUL_FREE_PATTERN = '^[^\\u0000]*$';

/** Apply a TypeSpec-declared persistence input invariant to generated OpenAPI 3.1. */
export function applyPersistedJsonInputContract(openapi) {
  const marked = [];
  for (const [path, pathItem] of Object.entries(openapi.paths ?? {})) {
    for (const [method, operation] of Object.entries(pathItem ?? {})) {
      if (!operation || typeof operation !== 'object' || operation[POSTGRES_NUL_FREE_MARKER] !== true) continue;
      assert.match(path, /^\/api\/v1\/persistence(?:\/|$)/u, 'NUL-free persistence scope must remain narrow');
      assert.ok(['post', 'put', 'patch', 'delete'].includes(method.toLowerCase()), 'NUL-free persistence scope is write-only');
      const requestBody = operation.requestBody?.content?.['application/json'];
      assert.ok(requestBody?.schema, method.toUpperCase() + ' ' + path + ' must declare JSON request body');
      requestBody.schema = {
        allOf: [requestBody.schema, { $ref: '#/components/schemas/' + POSTGRES_NUL_FREE_COMPONENT }],
      };
      marked.push(method.toUpperCase() + ' ' + path);
    }
  }
  assert.ok(marked.length > 0, 'TypeSpec did not declare any NUL-free persistence inputs');
  const schemas = openapi.components?.schemas;
  assert.ok(schemas && !Object.hasOwn(schemas, POSTGRES_NUL_FREE_COMPONENT), 'NUL-free JSON component collides with generated schema');
  const ref = { $ref: '#/components/schemas/' + POSTGRES_NUL_FREE_COMPONENT };
  schemas[POSTGRES_NUL_FREE_COMPONENT] = {
    anyOf: [
      { type: 'null' },
      { type: 'boolean' },
      { type: 'number' },
      { type: 'string', pattern: NUL_FREE_PATTERN },
      { type: 'array', items: ref },
      { type: 'object', propertyNames: { type: 'string', pattern: NUL_FREE_PATTERN }, additionalProperties: ref },
    ],
  };
  return marked;
}
