import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const DESIGN_UID = 'DOC-ARCHITECTURE-SYSTEM-DESIGN';
const LAYER_UID = DESIGN_UID + '-論理レイヤーと依存関係';
const REQUIREMENT_UID = 'REQ-DATA-001';
const NEGATIVE_FILE = '__codexia_jqa_negative_control__.ts';

function requireEvidence(value, message) {
  if (!value) throw new Error('UNVERIFIED: ' + message);
}

function section(document, uid) {
  const at = document.indexOf('UID: ' + uid + '\n');
  requireEvidence(at >= 0, 'missing StrictDoc section ' + uid);
  const end = document.indexOf('[[/SECTION]]', at);
  requireEvidence(end > at, 'unclosed StrictDoc section');
  const statement = /STATEMENT: >>>\s*([\s\S]*?)\s*<<</u.exec(document.slice(at, end));
  requireEvidence(statement, 'missing normative statement');
  return statement[1];
}

function layer(statement, name) {
  const row = statement.split('\n').find(line => line.startsWith('| ' + name + ' |'));
  requireEvidence(row, 'missing normative layer ' + name);
  const cells = row.split('|').slice(2, -1).map(s => s.trim());
  requireEvidence(cells.length === 2, 'invalid normative layer columns');
  return cells;
}

function assertAcceptedRequirement(register) {
  const entry = register.split('[REQUIREMENT]\n').slice(1).find(
    text => new RegExp('^UID: ' + REQUIREMENT_UID + '$', 'mu').test(text),
  );
  requireEvidence(entry, 'missing requirement ' + REQUIREMENT_UID);
  const own = entry.split(/\n\[(?:OBLIGATION|TEST|SECTION)\]/u, 1)[0];
  requireEvidence(/^DECISION_STATUS: ACCEPTED$/mu.test(own), 'requirement not ACCEPTED');
  requireEvidence(/^APPLICABILITY: CURRENT$/mu.test(own), 'requirement not CURRENT');
}

export function projectDesign({ systemDesign, requirementRegister, likeC4, root }) {
  requireEvidence(/^UID: DOC-ARCHITECTURE-SYSTEM-DESIGN$/mu.test(systemDesign), 'wrong StrictDoc design owner');
  assertAcceptedRequirement(requirementRegister);
  const statement = section(systemDesign, LAYER_UID);
  const [ui, responsibility] = layer(statement, '表示');
  const [storage] = layer(statement, '永続化');
  requireEvidence(ui.includes('\x60app\x60'), 'UI implementation binding missing');
  requireEvidence(storage.includes('\x60packages/persistence-postgres\x60'), 'PostgreSQL adapter binding missing');
  requireEvidence(/直接SQL/u.test(responsibility) && /行わない/u.test(responsibility),
    'UI SQL prohibition no longer projectable');
  requireEvidence(/\bweb\s*=\s*system\b/u.test(likeC4), 'LikeC4 web component missing');
  requireEvidence(/\bpersistence\s*=\s*component\b/u.test(likeC4), 'LikeC4 persistence component missing');
  const normalized = resolve(root).split(sep).join('/');
  return {
    authorityUid: DESIGN_UID,
    designSectionUid: LAYER_UID,
    requirementUid: REQUIREMENT_UID,
    model: 'docs/architecture/likec4/model.likec4',
    sourceRoot: normalized + '/app/src/',
    forbiddenTargetFragment: 'persistence-postgres',
    observation: 'TS_LCE_MODULE_DEPENDS_ON',
    completeness: 'PARTIAL',
  };
}

function quote(value) {
  return "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n') + "'";
}

export function renderRules(policy) {
  const concept = [
    'MERGE (policy:CodexiaPolicy {uid: ' + quote(policy.designSectionUid) + '})',
    'SET policy.requirementUid = ' + quote(policy.requirementUid) + ',',
    '  policy.sourceRoot = ' + quote(policy.sourceRoot) + ',',
    '  policy.forbiddenTargetFragment = ' + quote(policy.forbiddenTargetFragment),
    'RETURN policy AS Policy',
  ].join('\n');
  const constraint = [
    'MATCH (policy:CodexiaPolicy)',
    'MATCH (source:TS:Module)-[:DEPENDS_ON]->(target:TS)',
    'WHERE source.globalFqn STARTS WITH policy.sourceRoot',
    '  AND target.globalFqn CONTAINS policy.forbiddenTargetFragment',
    'RETURN DISTINCT policy.uid AS DesignUID, policy.requirementUid AS RequirementUID,',
    '  source.globalFqn AS SourceFile, target.globalFqn AS ForbiddenTarget',
  ].join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<jqassistant-rules xmlns="http://schema.jqassistant.org/rule/v2.9"',
    ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
    ' xsi:schemaLocation="http://schema.jqassistant.org/rule/v2.9 https://jqassistant.github.io/jqassistant/current/schema/jqassistant-rule-v2.9.xsd">',
    '  <group id="default"><includeConstraint refId="codexia:NoDirectPersistenceFromWeb"/></group>',
    '  <concept id="codexia:DesignBoundary">',
    '    <description>Project the accepted design boundary into the source graph.</description>',
    '    <cypher><![CDATA[' + concept + ']]></cypher>',
    '  </concept>',
    '  <constraint id="codexia:NoDirectPersistenceFromWeb">',
    '    <requiresConcept refId="codexia:DesignBoundary"/>',
    '    <description>Desktop Web sources must not directly depend on PostgreSQL implementation.</description>',
    '    <cypher><![CDATA[' + constraint + ']]></cypher>',
    '  </constraint>',
    '</jqassistant-rules>', '',
  ].join('\n');
}

export function validateLceReport(json, root, { negative = false } = {}) {
  requireEvidence(Array.isArray(json) && json.length > 0, 'TypeScript LCE returned no projects');
  const expectedConfig = resolve(root, 'app/tsconfig.json').split(sep).join('/');
  const project = json.find(p => p.configPath?.split('\\').join('/') === expectedConfig);
  requireEvidence(project, 'TypeScript LCE did not scan the actual app/tsconfig.json');
  const files = project.sourceFilePaths ?? [];
  const modules = project.concepts?.module ?? [];
  requireEvidence(files.length > 0, 'TypeScript LCE scanned zero source files');
  requireEvidence(Array.isArray(modules), 'TypeScript LCE produced no module array');
  const paths = new Set(modules.map(m => m.path?.split('\\').join('/')));
  const missing = files.filter(f => !paths.has(f.split('\\').join('/')));
  requireEvidence(missing.length === 0, 'TypeScript LCE silently skipped: ' + missing.slice(0, 6).join(', '));
  const facts = project.concepts?.dependency ?? [];
  requireEvidence(facts.length > 0, 'TypeScript LCE produced zero dependency facts');
  const forbidden = facts.filter(d => String(d.globalSourceFQN ?? '').includes(NEGATIVE_FILE) &&
    String(d.globalFqn ?? '').includes('persistence-postgres'));
  if (negative) requireEvidence(forbidden.length > 0, 'injected source dependency not resolved by TypeScript LCE');
  return {
    sourceFiles: files.length,
    modules: modules.length,
    dependencies: facts.length,
    injectedForbiddenDependencies: forbidden.length,
    completeness: 'PARTIAL',
  };
}

async function policyFor(root) {
  const read = file => readFile(join(root, file), 'utf8');
  const [systemDesign, requirementRegister, likeC4] = await Promise.all([
    read('docs/architecture/SYSTEM-DESIGN.sdoc'),
    read('docs/requirements/REQUIREMENT-REGISTER.sdoc'),
    read('docs/architecture/likec4/model.likec4'),
  ]);
  return projectDesign({ systemDesign, requirementRegister, likeC4, root });
}

async function main(args) {
  requireEvidence(args.length === 4 && args[0] === '--root' && ['--out', '--audit'].includes(args[2]),
    'usage: node project.mjs --root REPOSITORY (--out DIR | --audit JSON)');
  const root = resolve(args[1]);
  if (args[2] === '--out') {
    const policy = await policyFor(root);
    const out = resolve(args[3]);
    await mkdir(join(out, 'jqassistant/rules'), { recursive: true });
    await writeFile(join(out, 'jqassistant/rules/conformance.xml'), renderRules(policy));
    await writeFile(join(out, 'policy.json'), JSON.stringify(policy, null, 2) + '\n');
    console.log(JSON.stringify(policy, null, 2));
    return;
  }
  const report = JSON.parse(await readFile(resolve(args[3]), 'utf8'));
  const audit = validateLceReport(report, root, { negative: process.env.CODEXIA_JQA_CONTROL === 'negative' });
  console.log(JSON.stringify(audit, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1; });
}
