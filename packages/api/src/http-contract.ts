import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { FastifySchema, FastifyServerOptions, HTTPMethods } from 'fastify';
import generated from './generated/http-contract.json' with { type: 'json' };
import type { MemberPermission } from './member-access.js';

export interface ContractAdmission {
  kind: 'api' | 'persistence' | 'public' | 'mcp' | 'mcp-module' | 'auth' | 'backup' | 'setup' | 'share' | 'unserved';
  exactOrigin?: boolean;
  reauth?: 'session' | 'fresh' | 'credentials';
  mcp?: 'deny' | 'read' | 'propose' | 'descriptor';
  /**
   * What an additional user needs: a permission on the routed work, `filtered` when the handler restricts results to
   * the assignment, `create`, or `read-then-effect` when the action decides. Absent means denied.
   */
  member?: MemberPermission | 'filtered' | 'create' | 'read-then-effect';
}

interface ContractRoute {
  method: HTTPMethods;
  url: string;
  operationId: string;
  contractStatus: 'complete' | 'incomplete' | 'target' | 'external';
  admission: ContractAdmission;
  requestContentTypes: string[];
  contentTypes: Record<string, string[]>;
  schema: FastifySchema;
}

export const httpContract = generated as unknown as {
  schemas: { $id: string; [key: string]: unknown }[];
  routes: ContractRoute[];
};

/** The admission declaration of one operation, for a handler that admits its own request again. */
export function httpContractAdmission(operationId: string): ContractAdmission {
  const route = httpContract.routes.find(candidate => candidate.operationId === operationId);
  if (!route) throw new Error(`HTTP contract operation ${operationId} is not declared`);
  return route.admission;
}

/** Query defaults are owned by the TypeSpec source. Validators do not apply them (`useDefaults: false`). */
export function httpContractQueryDefault(operationId: string, name: string): number {
  const route = httpContract.routes.find(candidate => candidate.operationId === operationId);
  const query = route?.schema.querystring as { properties?: Record<string, { default?: unknown }> } | undefined;
  const value = query?.properties?.[name]?.default;
  if (typeof value !== 'number') throw new Error(`HTTP contract operation ${operationId} must declare a numeric default for ${name}`);
  return value;
}

/** Request header names are owned by the TypeSpec source; read them from its generated operation schema. */
export function httpContractHeaderWireName(operationId: string): string {
  const route = httpContract.routes.find(candidate => candidate.operationId === operationId);
  const names = Object.keys((route?.schema.headers as { properties?: object } | undefined)?.properties ?? {});
  if (names.length !== 1) throw new Error(`HTTP contract operation ${operationId} must declare exactly one request header`);
  return names[0] as string;
}

/** Node.js IncomingMessage.headers uses lowercase keys even when OpenAPI preserves casing. */
export function httpContractHeaderName(operationId: string): string {
  return httpContractHeaderWireName(operationId).toLowerCase();
}

/** The one request header an operation pins to a single TypeSpec literal (Backup Console CSRF): Node lowercase name and required value. */
export function httpContractLiteralHeader(operationId: string): { name: string; value: string } {
  const route = httpContract.routes.find(candidate => candidate.operationId === operationId);
  const properties = (route?.schema.headers as { properties?: Record<string, { enum?: string[] }> } | undefined)?.properties ?? {};
  const literals = Object.entries(properties).filter(([, schema]) => schema.enum?.length === 1);
  if (literals.length !== 1) throw new Error(`HTTP contract operation ${operationId} must declare exactly one literal request header`);
  const [name, schema] = literals[0] as [string, { enum: string[] }];
  return { name: name.toLowerCase(), value: schema.enum[0] as string };
}

// Preserve the existing wire/query distinction in build-time Ajv compilation.
export function httpValidatorOptions(query: boolean) {
  return { removeAdditional: false, useDefaults: false, coerceTypes: query };
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function httpSchemaRegistryDigest(schemas: unknown): string {
  if (!schemas || typeof schemas !== 'object' || Array.isArray(schemas)) throw new Error('Invalid HTTP schema registry');
  return digest(Object.entries(schemas).sort(([left], [right]) => left.localeCompare(right)));
}

// Object member order is retained: serializers may emit properties in schema order.
export function httpCompilerKey(kind: 'validator' | 'serializer', schema: unknown, httpPart?: string): string {
  return digest([kind, kind === 'validator' ? httpValidatorOptions(httpPart === 'querystring') : null, schema]);
}

export const httpContractDigest = digest(httpContract);
export const httpCompilerDirectory = fileURLToPath(new URL('../dist/generated/http-compiled/', import.meta.url));
const load = createRequire(import.meta.url);

function assertCompiledContract(externalSchemas: unknown): void {
  const manifest = load(`${httpCompilerDirectory}manifest.json`) as { contractDigest: string; schemaDigest: string };
  if (manifest.contractDigest !== httpContractDigest || manifest.schemaDigest !== httpSchemaRegistryDigest(externalSchemas)) {
    throw new Error('Compiled HTTP contract does not match the registered schemas');
  }
}

function restore(kind: 'validator' | 'serializer', schema: unknown, httpPart?: string) {
  const compiled = load(`${httpCompilerDirectory}${httpCompilerKey(kind, schema, httpPart)}.cjs`);
  if (typeof compiled !== 'function') throw new Error('Invalid compiled HTTP contract function');
  return compiled;
}

// Fastify owns route admission and schema dispatch. Missing or stale artifacts
// fail startup; there is no runtime compilation fallback.
export const httpContractSchemaController: FastifyServerOptions['schemaController'] = {
  compilersFactory: {
    buildValidator(externalSchemas) {
      assertCompiledContract(externalSchemas);
      return route => restore('validator', route.schema, route.httpPart);
    },
    buildSerializer(externalSchemas) {
      assertCompiledContract(externalSchemas);
      return route => restore('serializer', route.schema);
    },
  },
};
