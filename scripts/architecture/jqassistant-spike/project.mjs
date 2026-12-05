import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const OWNER = 'DOC-ARCHITECTURE-SYSTEM-DESIGN';
const SECTION = OWNER + '-論理レイヤーと依存関係';
const REQUIREMENT = 'REQ-DATA-001';

function expect(condition, message) {
  if (!condition) throw new Error('Conformance projection unavailable: ' + message);
}

function strictDocSection(document, uid) {
  const start = document.indexOf('UID: ' + uid + '\n');
  expect(start >= 0, 'missing StrictDoc section ' + uid);
  const end = document.indexOf('[[/SECTION]]', start);
  expect(end > start, 'unclosed section ' + uid);
  const body = document.slice(start, end);
  const match = /STATEMENT: >>>\s*([\s\S]*?)\s*<<</u.exec(body);
  expect(match, 'no statement in ' + uid);
  return match[1];
}

function tableRow(markdown, layer) {
  const rows = markdown.split('\n').map(line => line.trim()).filter(line => line.startsWith('|'));
  const match = rows.find(line => line.split('|')[1]?.trim() === layer);
  expect(match, 'missing layer ' + layer);
  return match.split('|').slice(2, -1).map(value => value.trim());
}

function embeddedPackageNames(row) {
  return [...row.matchAll(/\x60((?:app|packages\/[a-z-]+))\x60/gu)].map(match => match[1]);
}

function acceptedRequirement(register) {
  const start = register.indexOf('[REQUIREMENT]\n');
  expect(start >= 0, 'no StrictDoc requirements');
  const blocks = register.split('[REQUIREMENT]\n').slice(1);
  const block = blocks.find(value => new RegExp('^UID: ' + REQUIREMENT + '$', 'mu').test(value));
  expect(block, 'missing requirement ' + REQUIREMENT);
  const own = block.split(/\n\[(?:REQUIREMENT|OBLIGATION|TEST)\]/u, 1)[0];
  expect(/^DECISION_STATUS: ACCEPTED$/mu.test(own), REQUIREMENT + ' is not accepted');
  expect(/^APPLICABILITY: CURRENT$/mu.test(own), REQUIREMENT + ' is not current');
}

function readManifest(manifest, expectedPath) {
  expect(manifest && typeof manifest === 'object', expectedPath + ' manifest is not an object');
  expect(typeof manifest.name === 'string' && manifest.name.startsWith('@codexia/'), expectedPath + ' has no workspace package name');
  expect(manifest.dependencies && typeof manifest.dependencies === 'object', expectedPath + ' has no production dependency inventory');
  return manifest;
}

/**
 * Conservative, manifest-only observation. It does not infer actual SQL calls
 * or claim to have scanned TypeScript ASTs; unresolved sources are not PASS.
 */
export function buildProjection({ systemDesign, requirementRegister, likeC4, app, persistence }) {
  expect(/^UID: DOC-ARCHITECTURE-SYSTEM-DESIGN$/mu.test(systemDesign), 'incorrect StrictDoc design owner');
  acceptedRequirement(requirementRegister);
  expect(/\bweb\s*=\s*system\b/u.test(likeC4), 'LikeC4 web element absent');
  expect(/\bpersistence\s*=\s*component\b/u.test(likeC4), 'LikeC4 persistence element absent');

  const statement = strictDocSection(systemDesign, SECTION);
  const display = tableRow(statement, '表示');
  const storage = tableRow(statement, '永続化');
  expect(display.length >= 2 && storage.length >= 2, 'invalid StrictDoc logical-layer table');
  const uiPackages = embeddedPackageNames(display[0]);
  const storagePackages = embeddedPackageNames(storage[0]);
  expect(uiPackages.includes('app'), 'UI package binding not observed in the owning design');
  expect(storagePackages.includes('packages/persistence-postgres'), 'persistence package binding not observed in the owning design');
  expect(/直接SQL/u.test(display[1]) && /行わない/u.test(display[1]),
    'UI direct-SQL prohibition cannot be projected without interpretation');

  const source = readManifest(app, 'app');
  const target = readManifest(persistence, 'packages/persistence-postgres');
  expect(source.name === '@codexia/app', 'app package identity changed');
  expect(target.name === '@codexia/persistence-postgres', 'persistence package identity changed');

  const observed = [];
  for (const field of ['dependencies', 'devDependencies']) {
    if (Object.hasOwn(source[field] ?? {}, target.name)) {
      observed.push({ sourcePath: 'app', targetPath: 'packages/persistence-postgres', manifest: 'app/package.json', field });
    }
  }
  return {
    authorityUid: OWNER,
    requirementUid: REQUIREMENT,
    designSectionUid: SECTION,
    model: 'docs/architecture/likec4/model.likec4',
    policy: { sourcePath: 'app', targetPath: 'packages/persistence-postgres', kind: 'FORBID_DECLARED_DIRECT_DEPENDENCY' },
    observation: { kind: 'PACKAGE_MANIFEST', completeness: 'PARTIAL', observed },
  };
}

function cypherString(value) {
  expect(typeof value === 'string' && !value.includes(']]>'), 'unsafe graph literal');
  return "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n') + "'";
}

export function renderRules(projection) {
  const { authorityUid, requirementUid, policy, observation } = projection;
  const rows = observation.observed.map(row => '{field: ' + cypherString(row.field) + ', manifest: ' + cypherString(row.manifest) + '}').join(', ');
  const concept = [
    'MERGE (policy:CodexiaPolicy {uid: ' + cypherString(authorityUid) + '})',
    'SET policy.requirementUid = ' + cypherString(requirementUid) + ', policy.kind = ' + cypherString(policy.kind),
    'SET policy.targetPath = ' + cypherString(policy.targetPath),
    'WITH policy',
    'MERGE (ui:CodexiaComponent {path: ' + cypherString(policy.sourcePath) + '})',
    'MERGE (db:CodexiaComponent {path: ' + cypherString(policy.targetPath) + '})',
    'MERGE (policy)-[:RESTRICTS]->(ui)',
    'WITH policy, ui, db',
    'FOREACH (row IN [' + rows + '] |',
    '  MERGE (ui)-[dependency:COD_DEPENDS_ON]->(db)',
    '  SET dependency.field = row.field, dependency.manifest = row.manifest',
    ')',
    'RETURN policy AS Policy',
  ].join('\n');
  const constraint = [
    'MATCH (policy:CodexiaPolicy)-[:RESTRICTS]->(ui:CodexiaComponent)-[dependency:COD_DEPENDS_ON]->(db:CodexiaComponent)',
    'WHERE db.path = policy.targetPath',
    'RETURN policy.uid AS DesignUID, policy.requirementUid AS RequirementUID,',
    '  ui.path AS Source, db.path AS ForbiddenTarget, dependency.manifest AS EvidenceFile, dependency.field AS DependencyClass',
  ].join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<jqassistant-rules xmlns="http://schema.jqassistant.org/rule/v2.9">',
    '  <group id="default"><includeConstraint refId="codexia:DirectPersistenceDependency"/></group>',
    '  <concept id="codexia:StrictDocManifestProjection">',
    '    <description>Project the accepted StrictDoc design and actual workspace package manifest into the graph.</description>',
    '    <cypher><![CDATA[' + concept + ']]></cypher>',
    '  </concept>',
    '  <constraint id="codexia:DirectPersistenceDependency">',
    '    <requiresConcept refId="codexia:StrictDocManifestProjection"/>',
    '    <description>Display must not declare a direct dependency on the PostgreSQL implementation.</description>',
    '    <cypher><![CDATA[' + constraint + ']]></cypher>',
    '  </constraint>',
    '</jqassistant-rules>',
    '',
  ].join('\n');
}

export async function projectRepository(root) {
  const load = async file => readFile(join(root, file), 'utf8');
  const [systemDesign, requirementRegister, likeC4, app, persistence] = await Promise.all([
    load('docs/architecture/SYSTEM-DESIGN.sdoc'),
    load('docs/requirements/REQUIREMENT-REGISTER.sdoc'),
    load('docs/architecture/likec4/model.likec4'),
    load('app/package.json').then(JSON.parse),
    load('packages/persistence-postgres/package.json').then(JSON.parse),
  ]);
  return buildProjection({ systemDesign, requirementRegister, likeC4, app, persistence });
}

async function main() {
  const options = process.argv.slice(2);
  expect(options.length === 4 && options[0] === '--root' && options[2] === '--out',
    'usage: node project.mjs --root REPOSITORY --out TEMP_DIR');
  const root = resolve(options[1]);
  const out = resolve(options[3]);
  const projection = await projectRepository(root);
  await mkdir(join(out, 'jqassistant'), { recursive: true });
  await writeFile(join(out, 'jqassistant', 'conformance.xml'), renderRules(projection));
  await writeFile(join(out, 'projection.json'), JSON.stringify(projection, null, 2) + '\n');
  console.log(JSON.stringify({
    design: projection.authorityUid,
    requirement: projection.requirementUid,
    observedManifestDependencies: projection.observation.observed.length,
    coverage: projection.observation.completeness,
    rules: join(out, 'jqassistant', 'conformance.xml'),
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
