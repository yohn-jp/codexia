import test from 'node:test';
import assert from 'node:assert/strict';
import { projectDesign, renderRules, validateLceReport } from './project.mjs';

const systemDesign = [
  '[DOCUMENT]',
  'UID: DOC-ARCHITECTURE-SYSTEM-DESIGN',
  '[[SECTION]]',
  'UID: DOC-ARCHITECTURE-SYSTEM-DESIGN-論理レイヤーと依存関係',
  '[TEXT]',
  'STATEMENT: >>>',
  '| レイヤー | 主なパッケージ・構成 | 責務 |',
  '| --- | --- | --- |',
  '| 表示 | Desktop Web（現行 \x60app\x60） | 直接SQLを行わない |',
  '| 永続化 | \x60packages/persistence-postgres\x60 | PostgreSQL |',
  '<<<',
  '[[/SECTION]]',
].join('\n');
const requirementRegister = [
  '[REQUIREMENT]', 'UID: REQ-DATA-001',
  'DECISION_STATUS: ACCEPTED', 'APPLICABILITY: CURRENT',
  'STATEMENT: PostgreSQLのみ', '[OBLIGATION]',
].join('\n');
const likeC4 = 'web = system "Web"\npersistence = component "Storage"';
const args = { systemDesign, requirementRegister, likeC4, root: '/repo' };

test('accepted StrictDoc source produces jQAssistant source-graph Constraint', () => {
  const result = projectDesign(args);
  assert.equal(result.completeness, 'PARTIAL');
  assert.equal(result.requirementUid, 'REQ-DATA-001');
  const xml = renderRules(result);
  assert.match(xml, /<requiresConcept refId="codexia:DesignBoundary"\/>/u);
  assert.match(xml, /MATCH \(source:TS:Module\)-\[:DEPENDS_ON\]->\(target:TS\)/u);
  assert.match(xml, /source\.globalFqn STARTS WITH policy\.sourceRoot/u);
  assert.match(xml, /RETURN policy AS Policy/u);
});

test('changed, unapproved, or missing authority fails closed', () => {
  for (const mutation of [
    { systemDesign: systemDesign.replace('直接SQLを行わない', 'SQL利用は自由') },
    { systemDesign: systemDesign.replace('\x60app\x60', '\x60other\x60') },
    { requirementRegister: requirementRegister.replace('ACCEPTED', 'PROPOSED') },
    { likeC4: likeC4.replace('persistence = component', 'db = component') },
  ]) {
    assert.throws(() => projectDesign({ ...args, ...mutation }), /UNVERIFIED/u);
  }
});

test('TypeScript LCE must create one module per discovered file', () => {
  const report = [{
    configPath: '/repo/app/tsconfig.json',
    sourceFilePaths: ['/repo/app/src/a.ts', '/repo/app/src/b.ts'],
    concepts: {
      module: [{ path: '/repo/app/src/a.ts' }, { path: '/repo/app/src/b.ts' }],
      dependency: [{ globalSourceFQN: '/repo/app/src/a.ts', globalFqn: '/repo/app/src/b.ts' }],
    },
  }];
  assert.equal(validateLceReport(report, '/repo').sourceFiles, 2);
  assert.throws(() => validateLceReport([{
    ...report[0],
    concepts: { ...report[0].concepts, module: [{ path: '/repo/app/src/a.ts' }] },
  }], '/repo'), /UNVERIFIED/u);
});

test('negative control must appear as an extracted source dependency', () => {
  const badSource = '/repo/app/src/__codexia_jqa_negative_control__.ts';
  const report = [{
    configPath: '/repo/app/tsconfig.json',
    sourceFilePaths: [badSource],
    concepts: {
      module: [{ path: badSource }],
      dependency: [{
        globalSourceFQN: badSource + '.use',
        globalFqn: '/repo/packages/persistence-postgres/src/index.ts.createPostgresPersistence',
      }],
    },
  }];
  assert.equal(validateLceReport(report, '/repo', { negative: true }).injectedForbiddenDependencies, 1);
  report[0].concepts.dependency[0].globalFqn = 'unknown';
  assert.throws(() => validateLceReport(report, '/repo', { negative: true }), /UNVERIFIED/u);
});
