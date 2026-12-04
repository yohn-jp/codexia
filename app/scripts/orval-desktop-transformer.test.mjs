import assert from 'node:assert/strict';
import test from 'node:test';
import transformDesktopResponses from './orval-desktop-transformer.mjs';

test('Desktop codegen projects validation-only NUL constraints without modifying published OpenAPI', () => {
  const originalBody = { $ref: '#/components/schemas/Request' };
  const publicSpec = {
    paths: {
      '/api/v1/persistence/projects': {
        post: {
          'x-codexia-postgres-nul-free-input': true,
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  allOf: [originalBody, { $ref: '#/components/schemas/CodexiaPostgresNulFreeJson' }],
                },
              },
            },
          },
        },
      },
    },
  };
  const codegen = transformDesktopResponses(publicSpec);
  assert.deepEqual(codegen.paths['/api/v1/persistence/projects'].post.requestBody.content['application/json'].schema, originalBody);
  assert.equal(publicSpec.paths['/api/v1/persistence/projects'].post.requestBody.content['application/json'].schema.allOf.length, 2);
});

test('Desktop projection rejects a missing or malformed generated NUL constraint', () => {
  const spec = {
    paths: {
      '/api/v1/persistence/projects': {
        post: {
          'x-codexia-postgres-nul-free-input': true,
          requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Request' } } } },
        },
      },
    },
  };
  assert.throws(() => transformDesktopResponses(spec), /missing the generated runtime constraint/u);
});
