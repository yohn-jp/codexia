import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { parse } from 'yaml';
import { readApiEpoch } from '../../../scripts/shared/api-epoch.mjs';
import { generateOpenApi } from '../scripts/generate-openapi.mjs';
import { assertOpenApiContract, toFastifyRoutes } from '../src/fastify-schema.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The package's check-generated prerequisite materializes this contract. The
// determinism test independently compiles twice and compares these same bytes.
function readMaterializedContract() {
  return parse(readFileSync(path.join(packageRoot, 'openapi', 'codexia.openapi.yaml'), 'utf8'));
}

test('TypeSpec emits deterministic OpenAPI 3.1 and explicit operation IDs', () => {
  const firstBytes = generateOpenApi({ check: true });
  const openapi = parse(firstBytes.toString('utf8'));

  assert.deepEqual(generateOpenApi({ check: true }), firstBytes);
  assert.equal(openapi.openapi, '3.1.0');
  assert.equal(openapi['x-codexia-api-epoch'], readApiEpoch());
  assert.equal(openapi['x-codexia-cors'].credentials, false);
  assert.match(openapi['x-codexia-cors'].preflight.route, /explicit OPTIONS for registered API and MCP paths/u);
  assert.equal(openapi['x-codexia-cors'].preflight.successStatus, 204);
  assert.equal(openapi['x-codexia-cors'].preflight.deniedStatus, 403);
  assert.deepEqual(openapi['x-codexia-cors'].preflight.allowMethods, ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
  assert.match(openapi['x-codexia-cors'].originPolicy, /wildcard origins are forbidden/u);
  assert.deepEqual(openapi['x-codexia-cors'].mcpExposeHeaders, ['MCP-Protocol-Version', 'WWW-Authenticate']);
  assert.deepEqual(openapi['x-codexia-cors'].mcpRequestHeaders, ['MCP-Protocol-Version', 'Mcp-Method', 'Mcp-Name']);
  assert.equal(openapi.paths['/api/auth/codexia/auth-methods'].get.operationId, 'auth_methods_get');
  assert.equal(openapi.paths['/api/auth/codexia/owner-session'].post.operationId, 'owner_session_confirm_post');
  assert.ok(!openapi.paths['/api/auth/sign-in/email']);
  assert.ok(openapi.paths['/api/auth/oauth2/consent-context'].post);
  assert.ok(openapi.paths['/api/auth/oauth2/get-consents'].get);
  assert.equal(openapi.paths['/api/health'].get.operationId, 'api_health_get');
  assert.ok(openapi.paths['/api/health'].get.responses['200']);
  assert.ok(openapi.paths['/api/health'].get.responses['503']);
  for (const route of [
    '/api/health',
    '/api/ready',
    '/health/live',
    '/health/ready',
    '/health/startup',
    '/api/version',
    '/api/browser/version',
  ]) {
    assert.ok(openapi.paths[route].get, `${route} GET remains declared`);
    assert.ok(openapi.paths[route].head, `${route} HEAD is explicitly declared`);
    for (const response of Object.values(openapi.paths[route].head.responses)) {
      assert.equal(response.content, undefined, `${route} HEAD must not declare a response body`);
      assert.equal(response.headers?.['content-type']?.schema?.enum?.[0], 'application/json');
    }
  }
  for (const route of ['/api/ready', '/health/ready', '/health/startup']) {
    const unavailable = openapi.paths[route].get.responses['503'];
    assert.ok(unavailable, `${route} GET must document the runtime unavailable status`);
    assert.equal(unavailable.headers['Cache-Control'].schema.enum[0], 'no-store');
    const schema = unavailable.content['application/json'].schema;
    if (route === '/health/ready') {
      assert.deepEqual(schema.anyOf.map(({ $ref }) => $ref).sort(), [
        '#/components/schemas/OwnerSetupReadinessUnavailableBody',
        '#/components/schemas/ReadinessResponse',
      ]);
      assert.equal(openapi.components.schemas.OwnerSetupReadinessUnavailableBody.properties.code.enum[0], 'SETUP_UNAVAILABLE');
      assert.equal(
        openapi.paths[route].get.responses['200'].content['application/json'].schema.$ref,
        '#/components/schemas/ReadinessResponse',
      );
      assert.equal(openapi.paths[route].get['x-codexia-contract-status'], undefined);
      assert.equal(openapi.paths[route].get['x-codexia-runtime-response-deviation'], undefined);
    } else {
      assert.equal(schema.$ref, '#/components/schemas/ReadinessResponse');
    }
  }
});

test('the published contract has unique operation IDs and excludes retired Assistant stream routes', () => {
  const openapi = readMaterializedContract();
  assert.ok(!openapi.paths['/api/projects/{projectId}/modules/assistant/rewrite/stream']);
  assert.ok(!openapi.paths['/api/projects/{projectId}/modules/assistant/qa/stream']);
  const operations = Object.values(openapi.paths).flatMap(pathItem =>
    Object.entries(pathItem)
      .filter(([method]) => ['delete', 'get', 'head', 'options', 'patch', 'post', 'put', 'trace'].includes(method))
      .map(([, operation]) => operation),
  );
  const ids = operations.map(({ operationId }) => operationId);
  assert.ok(ids.every(id => typeof id === 'string' && id.length > 0));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(operations.every(operation => operation['x-codexia-contract-status'] === undefined));
});

test('the published contract keeps one response schema per operation and no runtime deviation projection', () => {
  const openapi = readMaterializedContract();
  const operations = Object.entries(openapi.paths).flatMap(([route, pathItem]) =>
    Object.entries(pathItem)
      .filter(([method]) => ['delete', 'get', 'head', 'patch', 'post', 'put'].includes(method))
      .map(([method, operation]) => ({ route, method, operation })),
  );
  for (const { route, method, operation } of operations) {
    assert.equal(operation['x-codexia-runtime-response-deviation'], undefined, `${method} ${route} keeps a response deviation`);
    assert.equal(operation['x-codexia-desktop-response-schema'], undefined, `${method} ${route} keeps a Desktop response projection`);
  }
  const mcpDenied = ['/mcp', '/api/projects/{projectId}/modules/mcp/streamable'].flatMap(route =>
    ['get', 'delete'].map(method => openapi.paths[route][method].responses['405']),
  );
  for (const response of mcpDenied) {
    assert.equal(response.headers.Allow.schema.enum[0], 'POST');
    assert.equal(response.content['application/json'].schema.$ref, '#/components/schemas/McpMethodDeniedError');
  }
  assert.equal(openapi.components.schemas.VersionResponse.properties.contractVersion.type, 'integer');
});

test('portable JSON export declares an API error for works exceeding export bounds', () => {
  const archive = readMaterializedContract().paths['/api/v1/persistence/projects/{projectId}/archive'].get;
  assert.equal(archive.responses['413']?.content['application/json'].schema.$ref, '#/components/schemas/ApiError');
});

test('document read and write responses use the PostgreSQL persistence DTOs', () => {
  const openapi = readMaterializedContract();
  const responseSchema = (method, route, status = '200') =>
    openapi.paths[route][method].responses[status].content['application/json'].schema;
  const expected = [
    ['get', '/api/v1/persistence/projects/{projectId}/documents', 'PersistenceDocumentListResponse'],
    ['patch', '/api/v1/persistence/projects/{projectId}/documents/{documentId}/metadata', 'PersistenceDocumentEnvelope'],
    ['delete', '/api/v1/persistence/projects/{projectId}/documents/{documentId}', 'PersistenceDocumentEnvelope'],
    ['get', '/api/v1/persistence/projects/{projectId}/documents/{documentId}', 'PersistenceDocumentGetResponse'],
    ['post', '/api/v1/persistence/projects/{projectId}/documents', 'SaveDocumentResponse', '201'],
    ['patch', '/api/v1/persistence/projects/{projectId}/documents/{documentId}', 'SaveDocumentResponse'],
    ['post', '/api/v1/persistence/projects/{projectId}/documents/{documentId}/restore', 'SaveDocumentResponse'],
    ['get', '/api/v1/persistence/projects/{projectId}/documents/{documentId}/revisions', 'DocumentRevisionPageResponse'],
    ['get', '/api/v1/persistence/projects/{projectId}/documents/{documentId}/revision-summaries', 'DocumentRevisionSummaryPageResponse'],
  ];

  for (const [method, route, model, status = '200'] of expected) {
    assert.equal(
      responseSchema(method, route, status).$ref,
      `#/components/schemas/${model}`,
      `${method.toUpperCase()} ${route} must use ${model}`,
    );
  }

  const schemas = openapi.components.schemas;
  assert.ok(schemas.PersistenceDocument.properties.headRevisionId.anyOf.some(({ type }) => type === 'string'));
  assert.ok(schemas.PersistenceDocument.properties.headRevisionId.anyOf.some(({ type }) => type === 'null'));
  assert.equal(schemas.PersistenceDocumentRevision.properties.sha256.pattern, '^[0-9a-f]{64}$');
  assert.deepEqual(schemas.PersistenceDocument.additionalProperties, {});
  assert.deepEqual(schemas.PersistenceDocumentGetResponse.additionalProperties, {});
  const conflictCurrent = schemas.SaveConflictResponse.properties.current.anyOf.find(({ type }) => type === 'object');
  assert.ok(schemas.SaveConflictResponse.properties.current.anyOf.some(({ type }) => type === 'null'));
  assert.deepEqual(Object.keys(conflictCurrent.properties).sort(), ['document', 'revision']);
  assert.equal(conflictCurrent.properties.document.$ref, '#/components/schemas/PersistenceDocument');
  assert.deepEqual(conflictCurrent.additionalProperties, {});
});

test('generated request and response schemas preserve null, oneOf, closed objects, and formats', () => {
  const openapi = readMaterializedContract();
  const schemas = openapi.components.schemas;
  const schemaNodes = [];
  const visitSchema = value => {
    if (Array.isArray(value)) return value.forEach(visitSchema);
    if (value === null || typeof value !== 'object') return;
    schemaNodes.push(value);
    Object.values(value).forEach(visitSchema);
  };
  visitSchema(schemas);

  assert.ok(schemaNodes.some(schema => Array.isArray(schema.anyOf) && schema.anyOf.some(branch => branch.type === 'null')));
  assert.ok(Object.values(schemas).some(schema => Array.isArray(schema.oneOf)));
  assert.ok(
    schemaNodes.some(
      schema => schema.type === 'object' && schema.unevaluatedProperties?.not && Object.keys(schema.unevaluatedProperties.not).length === 0,
    ),
  );
  assert.ok(schemaNodes.some(schema => schema.format === 'date-time'));
  const converted = toFastifyRoutes(openapi);
  assert.ok(converted.schemas.some(schema => schema.additionalProperties === false));
  const projectEvents = converted.routes.find(({ method, url }) => method === 'GET' && url === '/api/projects/events');
  const mcpPost = converted.routes.find(({ method, url }) => method === 'POST' && url === '/mcp');
  assert.deepEqual(projectEvents.contentTypes['200'], ['text/event-stream']);
  assert.deepEqual(mcpPost.requestContentTypes, ['application/json']);
  assert.deepEqual(mcpPost.contentTypes['200'].sort(), ['application/json', 'text/event-stream']);
  for (const path of ['/mcp', '/api/projects/{projectId}/modules/mcp/streamable']) {
    for (const method of ['get', 'post', 'delete']) {
      const { responses } = openapi.paths[path][method];
      for (const status of ['403', '404', '503', ...(method === 'post' ? [] : ['400'])]) {
        assert.equal(
          responses[status]?.content?.['application/json']?.schema?.$ref,
          '#/components/schemas/ApiError',
          `${method.toUpperCase()} ${path} must describe its ${status} admission failure`,
        );
      }
      assert.equal(responses['401'].headers?.['WWW-Authenticate']?.schema?.type, 'string');
    }
  }
  assert.equal(
    openapi.paths['/api/console/backups/config/draft'].put.responses['412'].content['application/json'].schema.$ref,
    '#/components/schemas/ApiError',
  );
  assert.equal(
    openapi.paths['/api/console/backups/config/probes'].post.responses['202'].content['application/json'].schema.$ref,
    '#/components/schemas/BackupProbeReceipt',
  );
  assert.equal(
    openapi.paths['/api/console/backups/runs'].post.responses['202'].content['application/json'].schema.$ref,
    '#/components/schemas/BackupRunReceipt',
  );
  const save = openapi.paths['/api/v1/persistence/projects/{projectId}/documents/{documentId}'].patch;
  assert.ok(save.parameters.some(parameter => parameter.name === 'Idempotency-Key' && parameter.in === 'header'));
  assert.ok(save.responses['409']);
  assert.ok(
    openapi.paths['/api/console/backups/config/draft'].put.parameters.some(
      parameter => parameter.name === 'If-Match' && parameter.in === 'header',
    ),
  );
  assert.ok(openapi.paths['/api/projects/events'].get.responses['200'].content['text/event-stream']);
});

test('generated same-path GET and HEAD routes preserve headers and HEAD has no body', async t => {
  const openapi = readMaterializedContract();
  const { routes, schemas } = toFastifyRoutes(openapi);
  const getRoute = routes.find(({ method, url }) => method === 'GET' && url === '/api/health');
  const headRoute = routes.find(({ method, url }) => method === 'HEAD' && url === '/api/health');
  assert.ok(getRoute);
  assert.ok(headRoute);
  assert.deepEqual(headRoute.contentTypes['200'], []);
  assert.equal(headRoute.responseHeaders['200']['content-type'].schema.enum[0], 'application/json');

  // Fastify otherwise synthesizes HEAD routes for GET routes, which would
  // collide with the explicit pair emitted by the contract.
  const app = Fastify({ exposeHeadRoutes: false, ajv: { customOptions: { removeAdditional: false } } });
  t.after(() => app.close());
  for (const schema of schemas) app.addSchema(schema);
  app.route({
    method: getRoute.method,
    url: getRoute.url,
    schema: getRoute.schema,
    handler: async (_request, reply) => reply.header('Content-Type', 'application/json; charset=utf-8').send({ status: 'ok' }),
  });
  app.route({
    method: headRoute.method,
    url: headRoute.url,
    schema: headRoute.schema,
    handler: async (_request, reply) => reply.header('Content-Type', 'application/json; charset=utf-8').send(),
  });
  const getResponse = await app.inject({ method: 'GET', url: '/api/health' });
  const headResponse = await app.inject({ method: 'HEAD', url: '/api/health' });
  assert.equal(getResponse.statusCode, 200, getResponse.payload);
  assert.equal(headResponse.statusCode, 200, headResponse.payload);
  assert.equal(getResponse.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(headResponse.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(headResponse.payload, '');
});

test('OpenAPI 3.1 routes convert to Fastify schemas without losing closed, nullable, union, or format constraints', async t => {
  const contract = {
    openapi: '3.1.0',
    info: { title: 'Schema conversion fixture', version: '1.0.0' },
    paths: {
      '/documents/{documentId}': {
        patch: {
          operationId: 'update_document',
          'x-codexia-contract-status': 'complete',
          parameters: [{ name: 'documentId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/SaveRequest' } } },
          },
          responses: {
            200: { description: 'Saved', content: { 'application/json': { schema: { $ref: '#/components/schemas/SaveReceipt' } } } },
            409: { description: 'Conflict', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
          },
        },
      },
    },
    components: {
      schemas: {
        SaveRequest: {
          oneOf: [
            {
              type: 'object',
              required: ['kind', 'body'],
              properties: {
                kind: { const: 'replace' },
                body: { type: 'string' },
                title: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              },
              unevaluatedProperties: { not: {} },
            },
            {
              type: 'object',
              required: ['kind', 'body'],
              properties: { kind: { const: 'patch' }, body: { type: 'string' } },
              unevaluatedProperties: { not: {} },
            },
          ],
        },
        SaveReceipt: {
          type: 'object',
          required: ['revisionId', 'createdAt'],
          properties: { revisionId: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' } },
          unevaluatedProperties: { not: {} },
        },
        ApiError: { type: 'object', properties: { code: { type: 'string' } } },
      },
    },
  };

  assertOpenApiContract(contract, { requiredOperations: ['PATCH /documents/{documentId}'] });
  const { routes, schemas } = toFastifyRoutes(contract);
  const route = routes[0];
  const requestSchema = schemas.find(({ $id }) => $id.endsWith(':SaveRequest'));
  const receiptSchema = schemas.find(({ $id }) => $id.endsWith(':SaveReceipt'));
  assert.equal(route.url, '/documents/:documentId');
  assert.equal(requestSchema.oneOf[0].additionalProperties, false);
  assert.equal(requestSchema.oneOf[0].properties.title.anyOf[1].type, 'null');
  assert.equal(requestSchema.oneOf.length, 2);
  assert.equal(receiptSchema.properties.createdAt.format, 'date-time');
  assert.equal(route.contentTypes['200'][0], 'application/json');

  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  t.after(() => app.close());
  for (const schema of schemas) app.addSchema(schema);
  app.route({
    method: route.method,
    url: route.url,
    schema: route.schema,
    handler: async () => ({ revisionId: 'revision-2', createdAt: '2026-11-23T12:00:00Z' }),
  });

  const valid = await app.inject({
    method: 'PATCH',
    url: '/documents/document-1',
    payload: { kind: 'replace', body: 'updated', title: null },
  });
  assert.equal(valid.statusCode, 200, valid.payload);
  assert.equal(valid.json().revisionId, 'revision-2');

  const extraProperty = await app.inject({
    method: 'PATCH',
    url: '/documents/document-1',
    payload: { kind: 'replace', body: 'updated', title: null, unexpected: true },
  });
  assert.equal(extraProperty.statusCode, 400);
});

test('contract validation rejects omitted routes and Fastify path collisions', () => {
  const contract = {
    openapi: '3.1.0',
    info: { title: 'Inventory fixture', version: '1.0.0' },
    paths: {
      '/resources/{resourceId}': {
        parameters: [{ name: 'resourceId', in: 'path', required: true, schema: { type: 'string' } }],
        get: { operationId: 'get_resource', 'x-codexia-contract-status': 'incomplete', responses: { 200: { description: 'ok' } } },
      },
      '/resources/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        get: { operationId: 'get_resource_alias', 'x-codexia-contract-status': 'incomplete', responses: { 200: { description: 'ok' } } },
      },
    },
  };

  assert.throws(
    () => assertOpenApiContract(contract, { requiredOperations: ['GET /resources/{resourceId}', 'DELETE /resources/{resourceId}'] }),
    /missing required operation DELETE \/resources/u,
  );
  assert.throws(() => toFastifyRoutes(contract), /Fastify route collision.*GET \/resources\/\{resourceId\}.*GET \/resources\/\{id\}/u);
});

test('Fastify conversion fails when a schema keyword cannot preserve OpenAPI 3.1 semantics', () => {
  const contract = {
    openapi: '3.1.0',
    info: { title: 'Unsupported schema fixture', version: '1.0.0' },
    paths: {
      '/example': {
        post: {
          operationId: 'create_example',
          'x-codexia-contract-status': 'complete',
          requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Unsupported' } } } },
          responses: { 204: { description: 'created' } },
        },
      },
    },
    components: {
      schemas: { Unsupported: { allOf: [{ type: 'object', properties: { known: { type: 'string' } } }], unevaluatedProperties: false } },
    },
  };

  assert.throws(() => toFastifyRoutes(contract), /unevaluatedProperties.*cannot be translated without changing schema semantics/u);
});

test('contract validation rejects duplicate operation IDs', () => {
  const contract = {
    openapi: '3.1.0',
    info: { title: 'Duplicate operation fixture', version: '1.0.0' },
    paths: {
      '/first': {
        get: { operationId: 'get_resource', 'x-codexia-contract-status': 'incomplete', responses: { 200: { description: 'ok' } } },
      },
      '/second': {
        get: { operationId: 'get_resource', 'x-codexia-contract-status': 'incomplete', responses: { 200: { description: 'ok' } } },
      },
    },
  };

  assert.throws(() => assertOpenApiContract(contract), /duplicate operationId get_resource/u);
});
