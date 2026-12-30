import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DOCUMENT_TITLE_MAX_LENGTH, MAX_ACTIVE_DOCUMENTS_PER_PROJECT, NATIVE_CHANGE_SET_LIMITS } from '@codexia/contracts';
import { LITERAL_SEARCH_QUERY_MAX_LENGTH } from '@codexia/core';
import AjvCompiler from '@fastify/ajv-compiler';
import Fastify, { type FastifyServerOptions } from 'fastify';
import { httpContract, httpContractSchemaController, httpValidatorOptions } from './http-contract.js';

const dynamicController: FastifyServerOptions['schemaController'] = {
  compilersFactory: {
    buildValidator(schemas) {
      const build = AjvCompiler();
      const wire = build(schemas, { customOptions: httpValidatorOptions(false) });
      const query = build(schemas, { customOptions: httpValidatorOptions(true) });
      return route => (route.httpPart === 'querystring' ? query : wire)(route);
    },
  },
};

function contractApp(schemaController = httpContractSchemaController) {
  const app = Fastify({ exposeHeadRoutes: false, schemaController });
  for (const schema of httpContract.schemas) app.addSchema(structuredClone(schema));
  return app;
}

test('all generated HTTP route schemas resolve to compiled functions', async t => {
  const app = contractApp();
  t.after(() => app.close());
  for (const [index, route] of httpContract.routes.entries()) {
    app.route({
      method: route.method,
      url: `/contract-coverage/${index}`,
      schema: structuredClone(route.schema),
      handler: async () => ({}),
    });
  }
  await app.ready();
});

test('the HTTP search query limit equals the limit Core enforces', () => {
  const route = httpContract.routes.find(({ operationId }) => operationId === 'project_search_get');
  const query = route?.schema.querystring as { properties: { q: { maxLength: number } } };
  assert.equal(query.properties.q.maxLength, LITERAL_SEARCH_QUERY_MAX_LENGTH);
});

test('the HTTP document title limits equal the limit Core enforces', () => {
  const property = (model: string, name: string) => {
    const schema = httpContract.schemas.find(({ $id }) => $id === `urn:codexia:http-contract:${model}`);
    return (schema?.properties as Record<string, { maxLength?: number }> | undefined)?.[name]?.maxLength;
  };
  assert.equal(property('PersistenceDocumentCreateRequest', 'title'), DOCUMENT_TITLE_MAX_LENGTH);
  assert.equal(property('PersistenceDocumentMetadataRequest', 'title'), DOCUMENT_TITLE_MAX_LENGTH);
});

test('the portable work document bound equals the active document limit', () => {
  const schema = httpContract.schemas.find(({ $id }) => $id === 'urn:codexia:http-contract:WorkArchiveExport');
  const documents = (schema?.properties as { documents?: { maxItems?: number } } | undefined)?.documents;
  assert.equal(documents?.maxItems, MAX_ACTIVE_DOCUMENTS_PER_PROJECT);
});

test('the document list accepts the read that detects more than the active document limit', () => {
  const route = httpContract.routes.find(({ operationId }) => operationId === 'persistence_documents_get');
  const query = route?.schema.querystring as { properties: { limit: { maximum: number } } };
  assert.ok(query.properties.limit.maximum >= MAX_ACTIVE_DOCUMENTS_PER_PROJECT + 1);
});

test('native ChangeSet wire bounds agree with the shared operation limits', () => {
  const schema = httpContract.schemas.find(({ $id }) => $id === 'urn:codexia:http-contract:ProposeChangeSetRequest');
  const operations = (schema?.properties as { operations?: { maxItems?: number; description?: string } } | undefined)?.operations;
  assert.equal(operations?.maxItems, NATIVE_CHANGE_SET_LIMITS.operations);
  assert.ok(operations?.description?.includes(` ${NATIVE_CHANGE_SET_LIMITS.operationsJsonBytes.toLocaleString('en-US')} UTF-8 JSON bytes`));
});

test('standalone wire validation and serialization match the existing Fastify compiler semantics', async t => {
  const apps = [contractApp(), contractApp(dynamicController)];
  const createProject = httpContract.routes.find(route => route.method === 'POST' && route.url === '/api/v1/persistence/projects');
  const listDocuments = httpContract.routes.find(
    route => route.method === 'GET' && route.url === '/api/v1/persistence/projects/:projectId/documents',
  );
  assert.ok(createProject);
  assert.ok(listDocuments);
  const projectId = '00000000-0000-4000-8000-000000000001';
  const project = {
    id: projectId,
    title: 'A title',
    settings: {},
    version: 1,
    createdAt: '2026-11-23T00:00:00Z',
    updatedAt: '2026-11-23T00:00:00Z',
  };
  const queryValues: unknown[][] = [[], []];
  for (const [index, app] of apps.entries()) {
    t.after(() => app.close());
    app.route({
      method: createProject.method,
      url: createProject.url,
      schema: structuredClone(createProject.schema),
      handler: async (_request, reply) => reply.code(201).send({ project }),
    });
    app.route<{ Querystring: { limit?: number } }>({
      method: listDocuments.method,
      url: listDocuments.url,
      schema: structuredClone(listDocuments.schema),
      handler: async request => {
        queryValues[index]?.push(request.query.limit);
        return { documents: [], projectVersion: 1 };
      },
    });
  }
  const url = `/api/v1/persistence/projects/${projectId}/documents`;
  const cases = [
    { method: 'POST' as const, url: createProject.url, payload: { title: 'A title' }, expected: 201 },
    { method: 'POST' as const, url: createProject.url, payload: { title: 123 }, expected: 400 },
    { method: 'POST' as const, url: createProject.url, payload: {}, expected: 400 },
    { method: 'POST' as const, url: createProject.url, payload: { title: 'x'.repeat(257) }, expected: 400 },
    { method: 'GET' as const, url: `${url}?limit=1`, expected: 200 },
    { method: 'GET' as const, url: `${url}?limit=1001`, expected: 400 },
    { method: 'GET' as const, url, expected: 200 },
  ];
  for (const { expected, ...request } of cases) {
    const [compiled, dynamic] = await Promise.all(apps.map(app => app.inject(request)));
    assert.ok(compiled && dynamic);
    assert.equal(compiled.statusCode, expected, compiled.payload);
    assert.equal(compiled.statusCode, dynamic.statusCode);
    assert.equal(compiled.payload, dynamic.payload);
  }
  assert.deepEqual(queryValues, [
    [1, undefined],
    [1, undefined],
  ]);
});

test('uncompiled schemas and unexpected schema registries fail startup', async t => {
  for (const addUnexpectedComponent of [false, true]) {
    const app = contractApp();
    t.after(() => app.close());
    if (addUnexpectedComponent) app.addSchema({ $id: 'urn:codexia:unexpected', type: 'string' });
    app.post(
      '/unexpected',
      { schema: { body: { type: 'object', properties: { uncompiledProperty: { type: 'number' } } } } },
      async () => ({}),
    );
    await assert.rejects(
      async () => {
        await app.ready();
      },
      addUnexpectedComponent ? /does not match the registered schemas/u : /Cannot find module/u,
    );
  }
});
