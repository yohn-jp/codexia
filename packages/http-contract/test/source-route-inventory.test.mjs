import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { toFastifyRoutes } from '../src/fastify-schema.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const inventory = JSON.parse(readFileSync(path.join(packageRoot, 'test', 'fixtures', 'admitted-routes.json'), 'utf8'));
const contract = parse(readFileSync(path.join(packageRoot, 'openapi', 'codexia.openapi.yaml'), 'utf8'));
for (const sourcePath of Object.values(inventory.sourceBasis)) {
  assert.ok(existsSync(path.resolve(packageRoot, '..', '..', sourcePath)), `inventory source must exist: ${sourcePath}`);
}

function openApiOperations(openapi) {
  const methods = new Set(['delete', 'get', 'head', 'options', 'patch', 'post', 'put', 'trace']);
  return Object.entries(openapi.paths ?? {}).flatMap(([pathname, pathItem]) =>
    Object.entries(pathItem)
      .filter(([method]) => methods.has(method.toLowerCase()))
      .map(([method, operation]) => ({ key: `${method.toUpperCase()} ${pathname}`, operation })),
  );
}

function assertAdmittedOperations(openapi) {
  const operations = openApiOperations(openapi);
  const actual = operations.map(({ key }) => key);
  const expected = [...inventory.current, ...inventory.target].sort();
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  assert.equal(expected.length, expectedSet.size, 'the admitted inventory contains duplicate method/path operations');
  const missing = expected.filter(operation => !actualSet.has(operation));
  const unexpected = actual.filter(operation => !expectedSet.has(operation));
  assert.equal(actual.length, actualSet.size, 'generated OpenAPI contains duplicate method/path operations');
  assert.deepEqual(
    { missing, unexpected },
    {
      missing: [],
      unexpected: [],
    },
    'generated OpenAPI must exactly match the independently admitted current and target operation inventory',
  );
  const target = new Set(inventory.target);
  for (const { key, operation } of operations) {
    const status = operation['x-codexia-contract-status'] ?? openapi['x-codexia-contract-status'];
    if (target.has(key)) assert.equal(status, 'target', `${key} must stay explicitly marked target`);
    else assert.notEqual(status, 'target', `${key} is current and cannot be marked target`);
  }
  return actual;
}

test('current and target OpenAPI operations match the independent inventory', () => {
  const actualSet = new Set(assertAdmittedOperations(contract));
  const openapi = contract;
  const betterAuth = openapi['x-codexia-external-contracts']?.betterAuth;
  assert.equal(betterAuth?.source, 'Better Auth official runtime OpenAPI generation');
  assert.equal(betterAuth?.pathPrefix, inventory.betterAuthExternal.pathPrefix);
  assert.equal(betterAuth?.libraryOperationsIncludedHere, false);
  assert.deepEqual(betterAuth?.applicationAdaptersHere, inventory.betterAuthAdapters);
  assert.deepEqual(openapi['x-codexia-external-contracts']?.betterAuthMetadataPaths, inventory.betterAuthExternal.metadataPaths);
  assert.deepEqual(betterAuth?.setupOnlyOfficialLibraryPaths, inventory.betterAuthExternal.excludedApplicationWrappers);
  for (const externalOperation of [
    ...inventory.betterAuthExternal.excludedLibraryOperations,
    ...inventory.betterAuthExternal.excludedApplicationWrappers,
  ]) {
    assert.ok(!actualSet.has(externalOperation), `${externalOperation} belongs to Better Auth's official external contract`);
  }
  for (const adapter of inventory.betterAuthAdapters) assert.ok(actualSet.has(adapter), `${adapter} is Codexia-owned`);
});

test('inventory mismatch gate detects missing, extra, and duplicate method/path operations', () => {
  const missing = structuredClone(contract);
  delete missing.paths['/api/auth/codexia/owner-session'].post;
  assert.throws(() => assertAdmittedOperations(missing), /generated OpenAPI must exactly match/u);

  const extra = structuredClone(contract);
  extra.paths['/api/unadmitted-probe'] = {
    get: {
      operationId: 'unadmitted_probe_get',
      responses: { 200: { description: 'ok' } },
      'x-codexia-contract-status': 'complete',
    },
  };
  assert.throws(() => assertAdmittedOperations(extra), /generated OpenAPI must exactly match/u);

  const duplicate = structuredClone(contract);
  const admittedPath = duplicate.paths['/api/auth/codexia/owner-session'];
  admittedPath.POST = { ...admittedPath.post, operationId: 'duplicate_owner_session' };
  assert.throws(() => assertAdmittedOperations(duplicate), /duplicate method\/path operations/u);

  const misclassifiedTarget = structuredClone(contract);
  misclassifiedTarget.paths['/api/projects/{projectId}/tree'].get['x-codexia-contract-status'] = 'target';
  assert.throws(() => assertAdmittedOperations(misclassifiedTarget), /is current and cannot be marked target/u);
});

test('owner identity and consent withdrawal declare their existing owner-cookie wire contract', () => {
  const identity = contract.paths['/api/auth/codexia/owner-security/identity']?.get;
  const withdraw = contract.paths['/api/auth/codexia/owner-security/revoke-consent']?.post;
  assert.ok(identity, 'the Codexia-owned identity route must appear in OpenAPI');
  assert.ok(withdraw, 'the Codexia-owned consent withdrawal route must appear in OpenAPI');
  for (const operation of [identity, withdraw]) {
    assert.deepEqual(operation.security, [{ ApiKeyAuth: [] }]);
    assert.equal(operation.responses['200'].headers['Cache-Control'].schema.enum[0], 'no-store');
    assert.ok(operation.responses['401']);
    assert.ok(operation.responses['403']);
  }
  assert.ok(withdraw.parameters.some(parameter => parameter.name === 'Origin' && parameter.in === 'header' && parameter.required));
  assert.ok(withdraw.responses['409']);
  const request = contract.components.schemas.OwnerConsentWithdrawalRequest;
  assert.deepEqual([...request.required].sort(), ['clientId', 'id', 'revision', 'scopes']);
  assert.deepEqual(request.unevaluatedProperties, { not: {} });
  const generated = toFastifyRoutes(contract);
  const requestSchema = generated.schemas.find(schema => schema.$id === 'urn:codexia:http-contract:OwnerConsentWithdrawalRequest');
  assert.equal(requestSchema?.additionalProperties, false);
  const receipt = contract.components.schemas.OwnerConsentWithdrawalReceipt;
  for (const key of ['consentRemoved', 'grantRevoked']) assert.deepEqual(receipt.properties[key].enum, [true]);
});

test('generated owner-session request, response, header, error and security semantics are retained', () => {
  const methods = toFastifyRoutes(contract);
  const authMethods = contract.paths['/api/auth/codexia/auth-methods'].get;
  assert.equal(authMethods.responses['200'].content['application/json'].schema.$ref, '#/components/schemas/AuthMethodsBody');
  assert.deepEqual(authMethods.security, [{}]);
  const ownerSession = contract.paths['/api/auth/codexia/owner-session'].post;
  assert.deepEqual(ownerSession.security, [{ ApiKeyAuth: [] }]);
  assert.ok(ownerSession.parameters.some(parameter => parameter.name === 'Origin' && parameter.in === 'header' && parameter.required));
  assert.equal(ownerSession.requestBody.required, true);
  assert.deepEqual(
    Object.keys(ownerSession.responses)
      .filter(status => status.startsWith('4'))
      .sort(),
    ['400', '401', '403'],
  );
  assert.equal(ownerSession.responses['403'].content['application/json'].schema.$ref, '#/components/schemas/ApiError');
  assert.equal(ownerSession.responses['200'].headers['Cache-Control'].schema.enum[0], 'no-store');
  const route = methods.routes.find(({ method, url }) => method === 'POST' && url === '/api/auth/codexia/owner-session');
  assert.deepEqual(route.contentTypes['403'], ['application/json']);
  assert.equal(route.responseHeaders['200']['cache-control'].schema.enum[0], 'no-store');
  const consentContext = contract.paths['/api/auth/oauth2/consent-context'].post;
  const consents = contract.paths['/api/auth/oauth2/get-consents'].get;
  assert.deepEqual(consentContext.security, [{ ApiKeyAuth: [] }]);
  assert.deepEqual(consents.security, [{ ApiKeyAuth: [] }]);
  assert.equal(contract.components.securitySchemes.ApiKeyAuth.name, '__Host-codexia.session_token');
  const sessionOperation = contract.paths['/api/session'].get;
  assert.deepEqual(sessionOperation.security ?? contract.security, [{ BearerAuth: [] }, { ApiKeyAuth: [] }]);
  assert.ok(['userId', 'principal'].every(field => contract.components.schemas.ApiSessionBody.required.includes(field)));
  assert.deepEqual(contract.paths['/mcp'].post.security, [{ BearerAuth: [] }]);
  assert.equal(consents['x-codexia-runtime-response-deviation'], undefined);
  assert.equal(consents['x-codexia-desktop-response-schema'], undefined);
  assert.equal(consents.responses['200'].content['application/json'].schema.$ref, '#/components/schemas/OAuthConsentRowList');
  const consentRow = contract.components.schemas.OAuthConsentRow;
  assert.deepEqual(consentRow.required.sort(), ['clientId', 'id', 'scopes']);
  assert.equal(consentRow.properties.id.type, 'string');
  assert.equal(consentRow.properties.clientId.type, 'string');
  assert.equal(consentRow.properties.scopes.type, 'array');
  assert.deepEqual(contract.components.schemas.OAuthConsentRowList.items.$ref, '#/components/schemas/OAuthConsentRow');
  assert.equal(
    contract.paths['/api/auth/codexia/setup/status'].get.responses['200'].content['application/json'].schema.$ref,
    '#/components/schemas/OwnerSetupStatusResponse',
  );
});

test('persistence document creation declares not-found for a missing parent document', () => {
  const operation = contract.paths['/api/v1/persistence/projects/{projectId}/documents'].post;
  assert.ok(operation.responses['404'], 'POST documents must declare the missing-parent response emitted by the live handler');
  assert.equal(operation.responses['404'].content['application/json'].schema.$ref, '#/components/schemas/ApiError');
});
