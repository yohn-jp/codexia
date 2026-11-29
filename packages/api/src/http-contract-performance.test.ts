import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import Fastify from 'fastify';
import SerializerCompiler from '@fastify/fast-json-stringify-compiler';
import { httpContract, httpContractSchemaController } from './http-contract.js';

test('attribute generated HTTP contract compiler cost', async () => {
  const results = [];
  for (let iteration = 0; iteration < 3; iteration++) {
    let validatorMs = 0;
    let serializerMs = 0;
    let validators = 0;
    let serializers = 0;
    const app = Fastify({
      exposeHeadRoutes: false,
      schemaController: {
        compilersFactory: {
          buildValidator(schemas, options) {
            const start = performance.now();
            const compile = httpContractSchemaController!.compilersFactory!.buildValidator!(schemas, options);
            validatorMs += performance.now() - start;
            return route => {
              const begin = performance.now();
              try { return compile(route); }
              finally { validators++; validatorMs += performance.now() - begin; }
            };
          },
          buildSerializer(schemas, options) {
            const start = performance.now();
            const compile = SerializerCompiler()(schemas, options);
            serializerMs += performance.now() - start;
            return route => {
              const begin = performance.now();
              try { return compile(route); }
              finally { serializers++; serializerMs += performance.now() - begin; }
            };
          },
        },
      },
    });
    try {
      for (const schema of httpContract.schemas) app.addSchema(schema);
      // Synthetic unique URLs isolate schema compilation from application hooks.
      for (const [index, route] of httpContract.routes.entries()) {
        app.route({ method: route.method, url: '/contract-benchmark/' + index, schema: structuredClone(route.schema), handler: async () => ({}) });
      }
      const start = performance.now();
      await app.ready();
      const readyMs = performance.now() - start;
      assert.ok(validators > 0 && serializers > 0);
      results.push({ iteration, readyMs, validatorMs, serializerMs, validators, serializers });
    } finally {
      await app.close();
    }
  }
  console.log('FASTIFY_COMPILER_PROFILE ' + JSON.stringify(results));
});
