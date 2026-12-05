import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProjection, renderRules, projectRepository } from './project.mjs';

const design = [
  '[DOCUMENT]', 'UID: DOC-ARCHITECTURE-SYSTEM-DESIGN', '[[SECTION]]',
  'UID: DOC-ARCHITECTURE-SYSTEM-DESIGN-論理レイヤーと依存関係', '[TEXT]',
  'STATEMENT: >>>',
  '| レイヤー | 主なパッケージ・構成 | 責務 |',
  '| --- | --- | --- |',
  '| 表示 | Desktop React（現行 \x60app\x60） | 直接SQLを行わない |',
  '| 永続化 | \x60packages/persistence-postgres\x60 | PostgreSQL |',
  '<<<', '[[/SECTION]]',
].join('\n');
const register = [
  '[REQUIREMENT]', 'UID: REQ-DATA-001', 'DECISION_STATUS: ACCEPTED',
  'APPLICABILITY: CURRENT', 'STATEMENT: PostgreSQLのみ', '[OBLIGATION]',
].join('\n');
const model = 'web = system "Web"\npersistence = component "Persistence"';
const clean = { name: '@codexia/app', dependencies: { '@codexia/contracts': 'workspace:*' }, devDependencies: {} };
const persistence = { name: '@codexia/persistence-postgres', dependencies: { pg: '8.0.0' } };
const source = (overrides = {}) => ({
  systemDesign: design, requirementRegister: register, likeC4: model, app: clean, persistence, ...overrides,
});

test('clean manifest generates a graph constraint with incomplete coverage, not a product PASS', () => {
  const p = buildProjection(source());
  assert.equal(p.observation.completeness, 'PARTIAL');
  assert.equal(p.observation.observed.length, 0);
  const xml = renderRules(p);
  assert.match(xml, /<requiresConcept refId="codexia:StrictDocManifestProjection"\/>/u);
  assert.match(xml, /FOREACH \(row IN \[\] \|/u);
  assert.match(xml, /RETURN policy AS Policy/u);
  assert.match(xml, /RequirementUID/u);
});

test('an injected UI dependency becomes an observed edge for the jQAssistant constraint', () => {
  const p = buildProjection(source({
    app: { ...clean, dependencies: { ...clean.dependencies, '@codexia/persistence-postgres': 'workspace:*' } },
  }));
  assert.equal(p.observation.observed.length, 1);
  const xml = renderRules(p);
  assert.match(xml, /FOREACH \(row IN \[\{field: 'dependencies', manifest: 'app\/package.json'\}\] \|/u);
  assert.match(xml, /COD_DEPENDS_ON/u);
  assert.match(xml, /policy.uid AS DesignUID/u);
});

test('a dev dependency remains visible rather than silently excluded', () => {
  const p = buildProjection(source({
    app: { ...clean, devDependencies: { '@codexia/persistence-postgres': 'workspace:*' } },
  }));
  assert.equal(p.observation.observed[0].field, 'devDependencies');
});

test('unrecognized authority or amended normative language is not treated as conformant', () => {
  for (const modified of [
    { systemDesign: design.replace('直接SQLを行わない', 'SQLの扱いは別途検討する') },
    { systemDesign: design.replace('UID: DOC-ARCHITECTURE-SYSTEM-DESIGN', 'UID: OTHER') },
    { requirementRegister: register.replace('ACCEPTED', 'PROPOSED') },
    { likeC4: model.replace('persistence = component', 'storage = component') },
    { app: { name: '@codexia/app', devDependencies: {} } },
  ]) {
    assert.throws(() => buildProjection(source(modified)), /Conformance projection unavailable/u);
  }
});

test('real repository projection extracts the current approved owner and current packages', async () => {
  const root = new URL('../../../', import.meta.url).pathname;
  const p = await projectRepository(root);
  assert.equal(p.authorityUid, 'DOC-ARCHITECTURE-SYSTEM-DESIGN');
  assert.equal(p.requirementUid, 'REQ-DATA-001');
  assert.equal(p.observation.completeness, 'PARTIAL');
  assert.equal(p.policy.targetPath, 'packages/persistence-postgres');
});
