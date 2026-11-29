import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StandaloneValidator } from '@fastify/ajv-compiler';
import { StandaloneSerializer } from '@fastify/fast-json-stringify-compiler';
import Fastify from 'fastify';
import {
  httpCompilerDirectory,
  httpCompilerKey,
  httpContract,
  httpContractDigest,
  httpSchemaRegistryDigest,
  httpValidatorOptions,
} from '../dist/http-contract.js';

// Generated code is a disposable package build product, never a second contract.
rmSync(httpCompilerDirectory, { recursive: true, force: true });
mkdirSync(httpCompilerDirectory, { recursive: true });
const keys = new Set();
let schemaDigest;
function observeRegistry(schemas) {
  const digest = httpSchemaRegistryDigest(schemas);
  if (schemaDigest !== undefined && schemaDigest !== digest) throw new Error('Inconsistent HTTP schema registry');
  schemaDigest = digest;
}
function writer(kind) {
  return (route, code) => {
    const key = httpCompilerKey(kind, route.schema, route.httpPart);
    writeFileSync(join(httpCompilerDirectory, `${key}.cjs`), code);
    keys.add(key);
  };
}
const validator = StandaloneValidator({ readMode: false, storeFunction: writer('validator') });
const serializer = StandaloneSerializer({ readMode: false, storeFunction: writer('serializer') });
const app = Fastify({
  exposeHeadRoutes: false,
  schemaController: {
    compilersFactory: {
      buildValidator(schemas) {
        observeRegistry(schemas);
        const wire = validator(schemas, { customOptions: httpValidatorOptions(false) });
        const query = validator(schemas, { customOptions: httpValidatorOptions(true) });
        return route => (route.httpPart === 'querystring' ? query : wire)(route);
      },
      buildSerializer(schemas, options) {
        observeRegistry(schemas);
        return serializer(schemas, options);
      },
    },
  },
});
try {
  for (const schema of httpContract.schemas) app.addSchema(structuredClone(schema));
  // Use Fastify itself to normalize and dispatch every generated schema,
  // including setup, module and status/media-specific response schemas.
  for (const [index, route] of httpContract.routes.entries()) {
    app.route({
      method: route.method,
      url: `/contract-compile/${index}`,
      schema: structuredClone(route.schema),
      handler: async () => ({}),
    });
  }
  await app.ready();
  if (!schemaDigest || keys.size === 0) throw new Error('No HTTP contract functions compiled');
  writeFileSync(join(httpCompilerDirectory, 'manifest.json'), JSON.stringify({ contractDigest: httpContractDigest, schemaDigest }));
  console.log(`Compiled ${keys.size} unique HTTP contract functions`);
} finally {
  await app.close();
}
