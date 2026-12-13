import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';
import { readRegularFile } from '../shared/read-regular-file.mjs';
import { discoverAnsibleSourceGraph } from './ansible-source-graph.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '../..');
const SCREEN_CATALOG = 'docs/design/screen-catalog.json';
const traverse = typeof traverseModule === 'function' ? traverseModule : traverseModule.default;

async function walkFiles(root, relative, skipDirectory) {
  const absolute = path.join(root, relative);
  let entries;
  try {
    entries = await readdir(absolute, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      if (!skipDirectory?.(file, entry.name)) files.push(...(await walkFiles(root, file, skipDirectory)));
    } else if (entry.isFile()) files.push(file);
  }
  return files;
}

function operationSurfaces(admitted, file) {
  const surfaces = [];
  const entries = [...(admitted.current ?? []).map(id => [id, 'current']), ...(admitted.target ?? []).map(id => [id, 'target'])];
  for (const [id, classification] of entries) {
    surfaces.push({
      kind: 'httpOperation',
      id,
      classification,
      source: { path: file },
      provenance:
        'Operation from the admitted HTTP route inventory, checked against the TypeSpec/OpenAPI contract by the existing AST route test.',
    });
  }
  for (const pathname of admitted.betterAuthExternal?.metadataPaths ?? []) {
    surfaces.push({
      kind: 'httpExternalOperation',
      id: `GET ${pathname}`,
      classification: 'approved-external-exception',
      source: { path: 'packages/http-contract/test/fixtures/admitted-routes.json' },
      provenance: 'Explicit Better Auth external metadata route exception recorded in the existing HTTP route inventory.',
    });
  }
  return surfaces;
}

export function discoverMcpToolRegistrations(source) {
  const registrations = [];
  traverse(parse(source, { sourceType: 'unambiguous', plugins: ['typescript'] }), {
    CallExpression({
      node: {
        callee,
        arguments: [argument],
        loc,
      },
    }) {
      if (
        callee.type !== 'MemberExpression' ||
        callee.computed ||
        callee.object.type !== 'Identifier' ||
        callee.object.name !== 'server' ||
        !['tool', 'registerTool'].includes(callee.property.name)
      )
        return;
      const name = argument?.type === 'StringLiteral' && /^[A-Za-z][A-Za-z0-9_.-]*$/u.test(argument.value) ? argument.value : null;
      registrations.push({ name, line: loc.start.line });
    },
  });
  return registrations;
}

function mcpToolSurfaces(source, file) {
  const registrations = discoverMcpToolRegistrations(source);
  const surfaces = registrations
    .filter(({ name }) => name)
    .map(({ name, line }) => ({
      kind: 'mcpTool',
      id: name,
      source: { path: file, line },
      provenance: 'Literal server.tool or server.registerTool registration in MCP source; dynamic registrations are outside this scan.',
    }));
  if (registrations.some(({ name }) => !name)) {
    surfaces.push({
      kind: 'mcpRegistration',
      id: `dynamic:${file}`,
      source: { path: file },
      provenance: 'A non-literal tool registration was observed; name and effect require runtime/catalog resolution.',
    });
  }
  return surfaces;
}

function sqlObjects(source, file) {
  const out = [];
  const pattern =
    /^\s*(?:CREATE\s+(?:(?:OR\s+REPLACE)\s+)?(?:UNIQUE\s+)?(?:TABLE|FUNCTION|TRIGGER|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?|ALTER\s+TABLE\s+\S+\s+ADD\s+CONSTRAINT\s+)([A-Za-z_][A-Za-z0-9_$]*)/gimu;
  for (const match of source.matchAll(pattern))
    out.push({
      kind: 'databaseObject',
      id: match[1],
      source: { path: file, line: source.slice(0, match.index).split('\n').length },
      provenance: 'Named DDL declaration in a committed declarative schema; not a live pg_catalog observation.',
    });
  return out;
}

function implementationControlReferences(source, file) {
  return [...source.matchAll(/\b(?:CTRL-[A-Z0-9]+-[A-Z0-9-]+|[A-Z]{2,}-\d{2}\.[A-Z])\b/gu)].map(match => ({
    kind: 'uiControlBindingReference',
    id: match[0],
    source: { path: file, line: source.slice(0, match.index).split('\n').length },
    provenance:
      'Literal control identifier reference in application source; this is a code link only, not proof of rendered behavior or acceptance.',
  }));
}

function nativeIosViews(source, file) {
  const surfaces = [];
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, comment => comment.replace(/[^\r\n]/gu, ' ')).replace(/^[\t ]*\/\/.*$/gmu, '');
  const pattern =
    /^[\t ]*(?:public\s+|internal\s+|private\s+|fileprivate\s+)?(?:struct|class)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:[^\n{]*\bView\b/gmu;
  for (const match of code.matchAll(pattern)) {
    surfaces.push({
      kind: 'nativeIosView',
      id: match[1],
      source: { path: file, line: code.slice(0, match.index).split('\n').length },
      provenance: 'SwiftUI type declaration conforming to View; declaration presence is not physical-device or behavior acceptance.',
    });
  }
  return surfaces;
}

async function cloudflareContractSurfaces(root, directory) {
  const surfaces = [];
  const limitations = [];
  for (const [filename, pathGroups] of [
    [
      'ui-routes.json',
      input => [
        ['cloudflareRoute.static', input.routes],
        ['cloudflareRoute.origin', input.originRoutes],
      ],
    ],
    ['identity-probes.json', input => [['cloudflareAccess.probe', Object.values(input).map(entry => entry?.path)]]],
    ['public-protocol-paths.json', input => [['cloudflareAccess.protocol', Object.values(input).map(entry => entry?.path)]]],
  ]) {
    const file = path.join(directory, filename);
    let input;
    try {
      input = JSON.parse(await readRegularFile(path.join(root, file)));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      limitations.push({ area: 'iac', reason: `Canonical Cloudflare contract is missing: ${file}` });
      continue;
    }
    for (const [group, paths] of pathGroups(input)) {
      if (
        !Array.isArray(paths) ||
        paths.length === 0 ||
        new Set(paths).size !== paths.length ||
        paths.some(value => typeof value !== 'string' || !value.startsWith('/'))
      ) {
        throw new Error(`Invalid Cloudflare contract for ${group}: ${file}`);
      }
      for (const value of paths)
        surfaces.push({
          kind: 'iacResource',
          id: `${group}:${value}`,
          source: { path: file },
          provenance: 'Source declaration in the certified Cloudflare edge contract consumed by the local Bootstrap and OpenTofu.',
        });
    }
  }
  return { surfaces, limitations };
}

export async function discoverPlatformSurfaces({
  repositoryRoot = DEFAULT_ROOT,
  nativeIosRoot = 'ios',
  iacRoot = 'deploy/cloudflare',
  ansibleRoot = 'deploy/ansible',
  ansibleProjection,
} = {}) {
  const root = path.resolve(repositoryRoot);
  const surfaces = [];
  const limitations = [];
  const iosFiles = (
    await walkFiles(root, nativeIosRoot, (file, name) => name === '.build' || file.endsWith('/Sources/CodexiaAPI/Generated'))
  ).filter(file => file.includes('/Sources/') && file.endsWith('.swift'));
  for (const file of iosFiles) surfaces.push(...nativeIosViews(await readRegularFile(path.join(root, file)), file));
  if (iosFiles.length === 0)
    limitations.push({ area: 'native-ios', reason: `Canonical Native iOS source tree is empty: ${nativeIosRoot}` });
  limitations.push({
    area: 'native-ios-runtime',
    reason: 'SwiftUI source declarations do not prove iOS build, physical-device behavior, IME, or acceptance execution.',
  });

  const cloudflare = await cloudflareContractSurfaces(root, iacRoot);
  surfaces.push(...cloudflare.surfaces);
  limitations.push(...cloudflare.limitations);
  limitations.push({
    area: 'iac-runtime',
    reason: 'Cloudflare source contracts require independent evidence of convergence and live routing.',
  });
  const ansible = ansibleProjection ?? (await discoverAnsibleSourceGraph({ repositoryRoot: root, ansibleRoot }));
  surfaces.push(...ansible.surfaces);
  if (ansible.surfaces.length === 0)
    limitations.push({ area: 'ansible', reason: `Canonical Ansible source tree is empty: ${ansibleRoot}` });
  limitations.push({
    area: 'ansible-runtime',
    reason: 'Ansible playbook declarations do not prove execution against a host or resulting system state.',
  });
  return { surfaces, limitations };
}

/** Discover source-declared surfaces from domain authorities. The output is an inventory, never a certification. */
export async function discoverReverseSurfaces({ repositoryRoot = DEFAULT_ROOT, boundedDiscovery, ansibleProjection } = {}) {
  const root = path.resolve(repositoryRoot);
  const surfaces = [];
  const limitations = [];
  const openapiPath = 'packages/http-contract/openapi/codexia.openapi.yaml';
  const admittedPath = 'packages/http-contract/test/fixtures/admitted-routes.json';
  try {
    const admitted = JSON.parse(await readRegularFile(path.join(root, admittedPath)));
    await readRegularFile(path.join(root, openapiPath));
    surfaces.push(...operationSurfaces(admitted, admittedPath));
  } catch {
    limitations.push({ area: 'http', reason: 'Generated OpenAPI/admitted route inventory is missing; no contract operations inferred.' });
  }

  const generatedContractPath = 'packages/api/src/generated/http-contract.json';
  try {
    const generated = JSON.parse(await readRegularFile(path.join(root, generatedContractPath)));
    for (const route of generated.routes ?? []) {
      const id = `${route.method} ${route.url.replace(/:([A-Za-z][A-Za-z0-9_]*)/gu, '{$1}')}`;
      if (route.contractStatus === 'target') continue;
      const backupConsole = route.operationId.startsWith('backup_console_');
      surfaces.push({
        kind: 'httpRuntimeRoute',
        id,
        operationId: route.operationId,
        contractStatus: route.contractStatus,
        source: { path: backupConsole ? 'packages/api/src/backup-console-routes.ts' : 'packages/api/src/http-contract.ts' },
        provenance: backupConsole
          ? `Generated Fastify schema (${generatedContractPath}); the Backup Console plugin registers this operation under owner-session admission.`
          : `Generated Fastify registration (${generatedContractPath}) with operationId ${route.operationId}; server registration resolves handlers by operationId and fails closed when a handler is missing.`,
      });
    }
  } catch {
    limitations.push({ area: 'http', reason: `Generated Fastify HTTP contract is missing or invalid: ${generatedContractPath}` });
  }
  if (boundedDiscovery?.routes) {
    for (const id of boundedDiscovery.routes) {
      const deniedBoundary = id === 'ANY /api/auth/token';
      const delegatedMetadata = id === 'GET /.well-known/oauth-authorization-server/api/auth';
      const classification = deniedBoundary
        ? 'explicitly-rejected-boundary'
        : delegatedMetadata
          ? 'delegated-better-auth-metadata'
          : 'bounded-source-discovery';
      const reason = deniedBoundary
        ? 'Server explicitly rejects generic Better Auth token issuance at /api/auth/token.'
        : delegatedMetadata
          ? 'Route is listed under the admitted HTTP inventory Better Auth external metadata paths.'
          : 'Existing bounded StrictDoc source discovery; parser scope is partial and this is not a complete runtime route inventory.';
      surfaces.push({
        kind: 'httpBoundedRoute',
        id,
        classification,
        source: { path: 'scripts/strictdoc/surface-inventory.json' },
        provenance: reason,
      });
    }
    limitations.push({
      area: 'http-bounded',
      reason:
        'Existing bounded route scan includes static literal families only; dynamically supplied module contribution registrations remain unexpanded.',
    });
  }

  const mcpFiles = (await walkFiles(root, 'modules/mcp/src')).filter(file => /\.tsx?$/u.test(file));
  for (const file of mcpFiles) surfaces.push(...mcpToolSurfaces(await readRegularFile(path.join(root, file)), file));
  if (mcpFiles.length === 0) limitations.push({ area: 'mcp', reason: 'MCP source tree is unavailable.' });
  else
    limitations.push({
      area: 'mcp-effect',
      reason:
        'Per-tool effects and transport registration are not completely available as an authoritative static manifest; source tool names and existing effect tests do not certify the full action catalog.',
    });

  const schemaFiles = (await walkFiles(root, 'packages/persistence-postgres/schema')).filter(file => file.endsWith('.sql'));
  for (const file of schemaFiles) surfaces.push(...sqlObjects(await readRegularFile(path.join(root, file)), file));
  if (schemaFiles.length === 0) limitations.push({ area: 'database', reason: 'Declarative schema source directory is unavailable.' });
  try {
    const catalogPath = 'packages/persistence-postgres/tests/db-contract/catalog-contract.json';
    const catalog = JSON.parse(await readRegularFile(path.join(root, catalogPath)));
    for (const relation of catalog.relations ?? [])
      surfaces.push({
        kind: 'databaseCatalogObject',
        id: `${relation.schema}.${relation.name}`,
        source: { path: catalogPath },
        provenance:
          'Committed observed catalog contract consumed by database contract checks; not a live database observation in this run.',
      });
  } catch {
    limitations.push({ area: 'database', reason: 'Committed db-contract catalog snapshot is unavailable.' });
  }
  limitations.push({
    area: 'database-live',
    reason:
      'No live pg_catalog observation is available in this source-only trace; committed catalog contract is a comparison baseline, not runtime proof.',
  });

  try {
    const { controls } = JSON.parse(await readRegularFile(path.join(root, SCREEN_CATALOG)));
    for (const { id } of controls) {
      surfaces.push({
        kind: 'uiControl',
        id,
        source: { path: SCREEN_CATALOG },
        provenance: 'Control ID declared in the shared screen catalog. Runtime implementation binding requires separate evidence.',
      });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    limitations.push({ area: 'ui', reason: `${SCREEN_CATALOG} is missing.` });
  }
  const appFiles = (
    await walkFiles(root, 'app/src', file => file === 'app/src/generated/http' || file === 'app/src/generated/auth-methods')
  ).filter(file => /\.(tsx|jsx|ts|js)$/u.test(file) && !/\.test\./u.test(file));
  for (const file of appFiles) surfaces.push(...implementationControlReferences(await readRegularFile(path.join(root, file)), file));
  limitations.push({
    area: 'ui-runtime',
    reason:
      'A source control-ID reference does not prove rendered UI behavior; browser acceptance and explicit control bindings are required for runtime UI evidence.',
  });

  const workflowFiles = (await walkFiles(root, '.github/workflows')).filter(file => file.endsWith('.yml') || file.endsWith('.yaml'));
  for (const file of workflowFiles)
    surfaces.push({
      kind: 'ciWorkflow',
      id: file,
      source: { path: file },
      provenance:
        'Checked-in GitHub Actions workflow definition; source presence does not prove a job ran, passed, or certified an obligation.',
    });
  if (workflowFiles.length === 0) limitations.push({ area: 'ci', reason: 'GitHub Actions workflow directory is unavailable.' });
  else
    limitations.push({
      area: 'ci-runtime',
      reason:
        'Workflow source is not a run result. The exact-source task, job, attempt, and artifact certification remain in the existing execution evidence.',
    });

  const platform = await discoverPlatformSurfaces({ repositoryRoot: root, ansibleProjection });
  surfaces.push(...platform.surfaces);
  limitations.push(...platform.limitations);

  const operationalFiles = ['deploy/backup/backup.sh', 'deploy/backup/s3_transfer.py'];
  for (const file of operationalFiles) {
    try {
      await readRegularFile(path.join(root, file));
      surfaces.push({
        kind:
          file.startsWith('deploy/backup/') || file.includes('backup') || file.includes('restore')
            ? 'backupInterface'
            : 'deploymentInterface',
        id: file,
        source: { path: file },
        provenance:
          'Canonical protected deployment/backup entrypoint; file presence does not prove execution, host state, or restore evidence.',
      });
    } catch {
      limitations.push({ area: 'operations', reason: `Canonical operational entrypoint is missing: ${file}` });
    }
  }
  limitations.push({
    area: 'deployment-runtime',
    reason: 'Repository workflow/Ansible sources do not prove host execution, deployment state, OCI identity, or operator acceptance.',
  });
  limitations.push({
    area: 'backup-receipt',
    reason: 'S3 transfer sources do not provide a run-bound independent backup receipt or isolated restore result for this trace.',
  });
  if (operationalFiles.length === 0)
    limitations.push({ area: 'operations', reason: 'Deployment and backup entrypoint directories are unavailable.' });

  if (boundedDiscovery) {
    for (const [bucket, kind] of [
      ['tools', 'mcpRuntimeTool'],
      ['databaseObjects', 'databaseMigrationObject'],
    ]) {
      for (const id of boundedDiscovery[bucket] ?? [])
        surfaces.push({
          kind,
          id,
          source: { path: 'scripts/strictdoc/surface-inventory.json' },
          provenance: 'Existing bounded source discovery from StrictDoc verifier; its declared scope remains partial.',
        });
    }
  }
  const unique = new Map();
  for (const surface of surfaces)
    unique.set(`${surface.kind}\0${surface.id}\0${surface.source.path}\0${surface.source.line ?? ''}`, surface);
  return {
    surfaces: [...unique.values()].sort(
      (a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id) || a.source.path.localeCompare(b.source.path),
    ),
    limitations,
  };
}

function surfaceKindMatches(referenceKind, surfaceKind) {
  if (referenceKind === 'httpOperation') return surfaceKind === 'httpOperation';
  if (referenceKind === 'routeId') return ['httpOperation', 'httpRuntimeRoute', 'httpBoundedRoute'].includes(surfaceKind);
  if (referenceKind === 'toolName') return ['mcpTool', 'mcpRuntimeTool'].includes(surfaceKind);
  if (referenceKind === 'objectId') return ['databaseObject', 'databaseCatalogObject', 'databaseMigrationObject'].includes(surfaceKind);
  if (referenceKind === 'controlId') return ['uiControl', 'uiControlBindingReference'].includes(surfaceKind);
  if (referenceKind === 'nativeIosView') return surfaceKind === 'nativeIosView';
  if (referenceKind === 'iacResource') return surfaceKind === 'iacResource';
  if (referenceKind === 'ansibleSource') return surfaceKind === 'ansibleSource';
  if (referenceKind === 'ciWorkflow') return surfaceKind === 'ciWorkflow';
  if (referenceKind === 'surfaceId') return true;
  if (referenceKind === 'identifier') return true;
  return false;
}

function isExactSurfaceReference(value, surface) {
  if (typeof value === 'string') return value.trim() === surface.id;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.id === surface.id && surfaceKindMatches(value.kind, surface.kind)) return true;
  const surfaceIds = Array.isArray(value.surfaceIdentifiers) ? value.surfaceIdentifiers : [];
  if (surfaceIds.some(item => item && item.id === surface.id && surfaceKindMatches(item.kind, surface.kind))) return true;
  const typedKeys = [
    ['routeId', 'routeId'],
    ['toolName', 'toolName'],
    ['objectId', 'objectId'],
    ['controlId', 'controlId'],
    ['surfaceId', 'surfaceId'],
  ];
  return typedKeys.some(([key, kind]) => value[key] === surface.id && surfaceKindMatches(kind, surface.kind));
}

function inventoryKindMatches(surfaceKind, inventoryKind) {
  if (['httpOperation', 'httpRuntimeRoute', 'httpBoundedRoute', 'httpExternalOperation'].includes(surfaceKind))
    return inventoryKind === 'route';
  if (['mcpTool', 'mcpRuntimeTool'].includes(surfaceKind)) return inventoryKind === 'tool';
  if (['databaseObject', 'databaseCatalogObject', 'databaseMigrationObject'].includes(surfaceKind))
    return inventoryKind === 'databaseObject';
  if (surfaceKind === 'nativeIosView') return inventoryKind === 'nativeIosView';
  if (surfaceKind === 'iacResource') return inventoryKind === 'iacResource';
  return false;
}

export const DISPOSITIONS = new Set([
  'INTERNAL_AUXILIARY',
  'NOT_APPLICABLE',
  'FROZEN',
  'UNIMPLEMENTED',
  'EVIDENCE_INSUFFICIENT',
  'UNASSIGNED',
]);

function dispositionRuleMatches(rule, surface) {
  if (!rule.kinds.includes(surface.kind)) return false;
  if (Array.isArray(rule.ids)) return rule.ids.includes(surface.id);
  return new RegExp(rule.idPattern, 'u').test(surface.id);
}

/** Static checks of the disposition rules kept in the existing reverse-inventory manifest. */
export async function checkDispositionAuthorities(root, rules = []) {
  const violations = [];
  for (const rule of rules) {
    for (const authority of rule.authority ?? []) {
      const normalized = path.posix.normalize(String(authority));
      if (normalized.startsWith('..') || path.posix.isAbsolute(normalized) || !normalized.startsWith('docs/')) {
        violations.push(`Disposition rule ${rule.id} authority must be a repository docs file: ${authority}`);
        continue;
      }
      try {
        await readRegularFile(path.join(path.resolve(root), normalized));
      } catch {
        violations.push(`Disposition rule ${rule.id} authority is missing or not a regular file: ${authority}`);
      }
    }
  }
  return violations;
}

/** Relate discovered runtime/design surfaces to registered obligations without promoting conformance. */
export function buildReverseTrace({ discovered = [], inventory = [], obligations = [], limitations = [] } = {}) {
  const surfaces = Array.isArray(discovered) ? discovered : (discovered.surfaces ?? []);
  const reportedLimitations = Array.isArray(discovered) ? limitations : (discovered.limitations ?? limitations);
  const rows = [];
  const gaps = [];
  const violations = [];
  const inventoryEntries = Array.isArray(inventory) ? inventory : (inventory.classifications ?? []);
  const rules = Array.isArray(inventory) ? [] : (inventory.dispositions ?? []);
  const ruleIds = new Set();
  const usedRules = new Set();
  const usedIds = new Set();
  for (const rule of rules) {
    const valid =
      typeof rule?.id === 'string' &&
      rule.id !== '' &&
      Array.isArray(rule.kinds) &&
      rule.kinds.length > 0 &&
      (Array.isArray(rule.ids) ? rule.ids.length > 0 : typeof rule.idPattern === 'string') &&
      DISPOSITIONS.has(rule.disposition) &&
      rule.disposition !== 'UNASSIGNED' &&
      typeof rule.rationale === 'string' &&
      rule.rationale.trim() !== '' &&
      Array.isArray(rule.authority) &&
      rule.authority.length > 0;
    if (!valid) {
      violations.push(`Invalid disposition rule: ${rule?.id ?? JSON.stringify(rule)}`);
      continue;
    }
    if (ruleIds.has(rule.id)) violations.push(`Duplicate disposition rule ${rule.id}`);
    ruleIds.add(rule.id);
  }
  const controlLinks = new Set(surfaces.filter(surface => surface.kind === 'uiControlBindingReference').map(surface => surface.id));
  const dispositionFor = surface => {
    const matches = rules.filter(rule => ruleIds.has(rule.id) && dispositionRuleMatches(rule, surface));
    if (matches.length > 1)
      violations.push(
        `Surface matches several disposition rules: ${surface.kind} ${surface.id} (${matches.map(rule => rule.id).join(', ')})`,
      );
    if (matches.length > 0) {
      usedRules.add(matches[0].id);
      if (Array.isArray(matches[0].ids)) usedIds.add(`${matches[0].id}\0${surface.kind}\0${surface.id}`);
      const { id, disposition, rationale, authority, tracker } = matches[0];
      return { disposition, dispositionBasis: { ruleId: id, rationale, authority, ...(tracker ? { tracker } : {}) } };
    }
    if (surface.kind === 'uiControlBindingReference') {
      return {
        disposition: 'EVIDENCE_INSUFFICIENT',
        dispositionBasis: {
          ruleId: 'computed:ui-control-link',
          rationale:
            'A literal control ID in Desktop Web source is a code link only; rendered behavior and acceptance evidence are not connected.',
          authority: ['docs/design/screen-catalog.json'],
        },
      };
    }
    if (surface.kind === 'uiControl') {
      return controlLinks.has(surface.id)
        ? {
            disposition: 'EVIDENCE_INSUFFICIENT',
            dispositionBasis: {
              ruleId: 'computed:ui-control-link',
              rationale:
                'The control ID is referenced from Desktop Web source, but a code link is not rendered-behavior or acceptance evidence.',
              authority: ['docs/design/screen-catalog.json'],
            },
          }
        : {
            disposition: 'UNASSIGNED',
            dispositionBasis: {
              ruleId: 'computed:ui-control-unobserved',
              rationale:
                'No Desktop Web source reference to this control ID was observed. Native iOS source is not scanned for controls, so absence is not proof of non-implementation; classify UNIMPLEMENTED only through a rule backed by the owning screen contract.',
              authority: ['docs/design/screen-catalog.json'],
            },
          };
    }
    return {
      disposition: 'UNASSIGNED',
      dispositionBasis: {
        ruleId: 'computed:no-obligation-link',
        rationale:
          'No registered obligation references this surface and no disposition rule applies; the obligation decomposition is still open.',
        authority: ['docs/requirements/STRICTDOC-TRACEABILITY.sdoc'],
      },
    };
  };
  const registered = [...obligations];
  const admittedHttpOperations = new Set(
    surfaces
      .filter(
        surface => (surface.kind === 'httpOperation' && surface.classification === 'current') || surface.kind === 'httpExternalOperation',
      )
      .map(surface => surface.id),
  );

  for (const surface of surfaces) {
    const references = registered.filter(obligation => {
      // File paths/ranges are provenance, not semantic surface mappings.
      return [...(obligation.designRefs ?? []), ...(obligation.sourceRefs ?? []), ...(obligation.surfaceIdentifiers ?? [])].some(
        reference => isExactSurfaceReference(reference, surface),
      );
    });
    const kindMatches = inventoryEntries.filter(
      entry => inventoryKindMatches(surface.kind, entry.kind) && (entry.id === surface.id || entry.id === `${surface.kind} ${surface.id}`),
    );
    const inventoryClassification = surface.kind === 'ansibleSource' ? surface.inventoryClassification : kindMatches[0]?.classification;
    const candidateRequirementIds =
      surface.kind === 'ansibleSource'
        ? (surface.candidateRequirementIds ?? [])
        : [...new Set(inventoryClassification?.match(/REQ-[A-Z]+-\d{3}/gu) ?? [])];
    const classificationFields = {
      ...(inventoryClassification ? { inventoryClassification } : {}),
      ...(candidateRequirementIds.length ? { candidateRequirementIds } : {}),
      ...(surface.kind === 'ansibleSource'
        ? {
            inventoryGroups: surface.inventoryGroups ?? [],
            mappingBasis: surface.mappingBasis ?? 'unclassified',
          }
        : {}),
    };
    const provenance = surface.provenance ?? 'Source discovery provided without provenance.';
    if (surface.kind === 'httpRuntimeRoute' && (surface.classification === 'unadmitted' || !admittedHttpOperations.has(surface.id))) {
      violations.push(
        `Runtime HTTP operation is absent from the admitted HTTP inventory: ${surface.id} (${surface.source?.path ?? 'source unknown'})`,
      );
      gaps.push({
        kind: 'DEVIATION',
        surface: { kind: surface.kind, id: surface.id },
        provenance,
        source: surface.source,
        reason: 'Runtime HTTP operation is absent from the admitted HTTP inventory.',
      });
    }
    if (
      surface.kind === 'httpBoundedRoute' &&
      !admittedHttpOperations.has(surface.id) &&
      !['delegated-better-auth-metadata', 'explicitly-rejected-boundary'].includes(surface.classification)
    ) {
      gaps.push({
        kind: 'UNMAPPED',
        surface: { kind: surface.kind, id: surface.id },
        provenance,
        source: surface.source,
        reason: 'Bounded scan result lacks an exact admitted HTTP operation match; treated as partial discovery.',
      });
    }
    if (['unadmitted', 'missing-from-contract', 'missing-from-openapi'].includes(surface.classification)) {
      gaps.push({
        kind: 'DEVIATION',
        surface: { kind: surface.kind, id: surface.id },
        provenance,
        source: surface.source,
        reason: `Contract inventory classification is ${surface.classification}.`,
      });
    }
    if (references.length === 0) {
      const state = surface.classification === 'target' || surface.classification?.startsWith('missing-from-') ? 'BLOCKED' : 'UNMAPPED';
      const gap = {
        kind: state,
        surface: { kind: surface.kind, id: surface.id },
        provenance,
        source: surface.source,
        ...classificationFields,
        classification: surface.classification,
        ...dispositionFor(surface),
      };
      gaps.push(gap);
      rows.push({
        ...gap,
        ...classificationFields,
        ...(surface.operationId ? { operationId: surface.operationId } : {}),
        ...(surface.contractStatus ? { contractStatus: surface.contractStatus } : {}),
        obligationIds: [],
        status: state,
      });
      continue;
    }
    for (const rule of rules) {
      if (ruleIds.has(rule.id) && dispositionRuleMatches(rule, surface)) {
        violations.push(`Disposition rule ${rule.id} targets a surface already linked to an obligation: ${surface.kind} ${surface.id}`);
        usedRules.add(rule.id);
        if (Array.isArray(rule.ids)) usedIds.add(`${rule.id}\0${surface.kind}\0${surface.id}`);
      }
    }
    for (const obligation of references) {
      const ids = obligation.testIds ?? [];
      const exactRuns = obligation.exactRuns ?? [];
      const status = surface.classification === 'target' ? 'BLOCKED' : ids.length === 0 ? 'UNVERIFIED' : 'MAPPED_UNVERIFIED';
      rows.push({
        surface: { kind: surface.kind, id: surface.id },
        obligationId: obligation.obligationId,
        requirementId: obligation.requirementId,
        provenance,
        source: surface.source,
        ...classificationFields,
        ...(surface.operationId ? { operationId: surface.operationId } : {}),
        ...(surface.contractStatus ? { contractStatus: surface.contractStatus } : {}),
        testIds: ids,
        exactRuns,
        status,
      });
      if (surface.classification === 'target')
        gaps.push({
          kind: 'BLOCKED',
          surface: { kind: surface.kind, id: surface.id },
          obligationId: obligation.obligationId,
          provenance,
          source: surface.source,
          reason: 'Contract marks this operation as a target, not a current runtime obligation.',
        });
      if (ids.length === 0)
        gaps.push({
          kind: 'UNVERIFIED',
          surface: { kind: surface.kind, id: surface.id },
          obligationId: obligation.obligationId,
          provenance,
          source: surface.source,
          reason: 'No verification scenario is registered for this linked obligation.',
        });
      const inventoryGap = kindMatches.find(item => /\b(?:DEVIATION|UNMAPPED|BLOCKED)\b/iu.test(item.classification ?? ''));
      if (inventoryGap) {
        const classification = inventoryGap.classification;
        const kind = /\bDEVIATION\b/iu.test(classification) ? 'DEVIATION' : /\bBLOCKED\b/iu.test(classification) ? 'BLOCKED' : 'UNMAPPED';
        const reason =
          kind === 'DEVIATION'
            ? 'Source inventory explicitly classifies this relation as a specification deviation.'
            : kind === 'BLOCKED'
              ? 'Source inventory explicitly classifies this relation as blocked.'
              : 'Source inventory records that the detailed obligation mapping remains unassigned.';
        gaps.push({
          kind,
          surface: { kind: surface.kind, id: surface.id },
          obligationId: obligation.obligationId,
          provenance,
          classification,
          reason,
        });
      }
    }
  }
  for (const limitation of reportedLimitations) gaps.push({ kind: 'BLOCKED', provenance: 'Discovery limitation', ...limitation });
  for (const obligation of registered) {
    if (!obligation.requirementId || !obligation.obligationId)
      violations.push(`Obligation row lacks requirementId or obligationId: ${JSON.stringify(obligation)}`);
    for (const reference of obligation.surfaceIdentifiers ?? []) {
      if (!surfaces.some(surface => surface.id === reference.id && surfaceKindMatches(reference.kind, surface.kind))) {
        violations.push(`Obligation surface identifier has no discovered source: ${reference.kind} ${reference.id}`);
      }
    }
  }
  for (const rule of rules) {
    if (!ruleIds.has(rule.id)) continue;
    if (!usedRules.has(rule.id)) violations.push(`Stale disposition rule matches no discovered surface: ${rule.id}`);
    for (const id of Array.isArray(rule.ids) ? rule.ids : []) {
      if (!rule.kinds.some(kind => usedIds.has(`${rule.id}\0${kind}\0${id}`)))
        violations.push(`Stale disposition rule ${rule.id} lists an id with no discovered surface: ${id}`);
    }
  }
  const dispositionSummary = {};
  for (const row of rows) if (row.disposition) dispositionSummary[row.disposition] = (dispositionSummary[row.disposition] ?? 0) + 1;
  if (rows.some(row => row.status === 'VERIFIED'))
    violations.push('Reverse trace cannot certify VERIFIED; only the project certifier may assign that status.');
  return { rows, gaps, violations, dispositionSummary };
}
