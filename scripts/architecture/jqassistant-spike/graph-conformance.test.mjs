import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { projectNormativeGraph, observeCode, evaluateGraph, summaryOf } from './graph-conformance.mjs';

const owner = 'DOC-ARCHITECTURE-CORE-ownership-and-dependency-direction';
const makeRule = (uid, predicate, subject, object) => ({
  _NODE_TYPE: 'ARCH_CONSTRAINT',
  UID: uid, OWNER_UID: owner, DECISION_STATUS: 'ACCEPTED', APPLICABILITY: 'CURRENT',
  PREDICATE: predicate, RELATION: 'TS_STATIC_IMPORT', SUBJECT: 'likec4:' + subject,
  OBJECT: 'likec4:' + object, SCOPE: 'PRODUCTION', STATEMENT: 'Natural-language commentary',
});
const baseRules = () => [
  makeRule('ARCH-WEB-001', 'FORBID_DIRECT', 'web', 'codexia.fastify.persistence'),
  makeRule('ARCH-CORE-001', 'FORBID_DIRECT', 'codexia.fastify.core', 'codexia.fastify.modules'),
  makeRule('ARCH-API-001', 'REQUIRE_EDGE', 'codexia.fastify', 'codexia.fastify.core'),
];
const sd = (rules = baseRules()) => ({
  DOCUMENTS: [{
    _NODE_TYPE: 'DOCUMENT', UID: 'DOC-ARCHITECTURE-CORE', children: [
      { _NODE_TYPE: 'SECTION', UID: owner, nodes: rules },
    ],
  }],
});
const like = () => ({
  elements: Object.fromEntries([
    ['web', 'app'],
    ['codexia.fastify', 'packages/api'],
    ['codexia.fastify.core', 'packages/core'],
    ['codexia.fastify.modules', 'modules/*'],
    ['codexia.fastify.persistence', 'packages/persistence-postgres'],
  ].map(([id, sourceWorkspace]) => [id, { id, metadata: { sourceWorkspace } }])),
  relations: {},
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'codexia-graph-unit-'));
  const files = [
    ['app', '@codexia/app', 'export const client = 1;\n'],
    ['packages/api', '@codexia/api', "import { CoreStore } from '@codexia/core';\nexport const api = CoreStore;\n"],
    ['packages/core', '@codexia/core', 'export const CoreStore = 1;\n'],
    ['modules/story', '@codexia/module-story', 'export const story = 1;\n'],
    ['packages/persistence-postgres', '@codexia/persistence-postgres', 'export const postgres = 1;\n'],
  ];
  for (const [dir, name, source] of files) {
    await mkdir(join(root, dir, 'src'), { recursive: true });
    await writeFile(join(root, dir, 'package.json'), JSON.stringify({ name }));
    await writeFile(join(root, dir, 'src', 'index.ts'), source);
  }
  return root;
}

test('typed StrictDoc nodes and official LikeC4 bindings form a generic normative graph', () => {
  const graph = projectNormativeGraph(sd(), like());
  assert.equal(graph.constraints.length, 3);
  assert.equal(graph.edges.length, 6);
  assert.equal(graph.nodes.filter(n => n.type === 'ARCH_CONSTRAINT').length, 3);
  const rewritten = sd();
  rewritten.DOCUMENTS[0].children[0].nodes[0].STATEMENT = 'Entirely different human phrasing';
  assert.deepEqual(projectNormativeGraph(rewritten, like()), graph,
    'narrative wording must not influence machine semantics');
});

test('new typed constraints work without UID-specific branch or Cypher', () => {
  const rules = [...baseRules(), makeRule('ARCH-NEW-001', 'FORBID_DIRECT', 'codexia.fastify', 'web')];
  const graph = projectNormativeGraph(sd(rules), like());
  assert.equal(graph.constraints.length, 4);
  const observed = { edges: [], coverage: { unresolvedImports: 0 } };
  const results = evaluateGraph(graph, observed);
  assert.equal(results.find(r => r.uid === 'ARCH-NEW-001').status, 'CONFORMANT');
  assert.equal(results.find(r => r.uid === 'ARCH-API-001').status, 'MISSING');
});

test('invalid reference, owner, status, or duplicate UID fails closed', () => {
  const mutate = fn => { const rules = baseRules(); fn(rules); return sd(rules); };
  for (const bad of [
    mutate(r => { r[0].SUBJECT = 'likec4:unknown'; }),
    mutate(r => { r[0].OWNER_UID = 'DOES-NOT-EXIST'; }),
    mutate(r => { r[0].PREDICATE = 'MAGIC'; }),
    mutate(r => { r[0].UID = r[1].UID; }),
  ]) assert.throws(() => projectNormativeGraph(bad, like()), /BLOCKED/u);
  const inactive = mutate(r => { r[0].DECISION_STATUS = 'PROPOSED'; });
  const result = projectNormativeGraph(inactive, like());
  assert.equal(result.inactive.length, 1);
  assert.equal(result.constraints.length, 2);
});

test('AST observation detects direct forbidden imports and missing required edge', async () => {
  const root = await fixture();
  try {
    const normative = projectNormativeGraph(sd(), like());
    let observation = await observeCode(root, normative);
    let results = evaluateGraph(normative, observation);
    assert.deepEqual(summaryOf(results), { total: 3, conformant: 3, deviation: 0, missing: 0 });
    assert.equal(observation.coverage.sourceFiles, 5);

    await writeFile(join(root, 'app/src/negative.ts'),
      "import { postgres } from '../../packages/persistence-postgres/src/index.js';\nexport const bad = postgres;\n");
    observation = await observeCode(root, normative);
    results = evaluateGraph(normative, observation);
    const forbidden = results.find(x => x.uid === 'ARCH-WEB-001');
    assert.equal(forbidden.status, 'DEVIATION');
    assert.equal(forbidden.evidence[0].sourceFile, 'app/src/negative.ts');
    assert.equal(forbidden.evidence[0].line, 1);

    await writeFile(join(root, 'packages/api/src/index.ts'), 'export const api = 1;\n');
    observation = await observeCode(root, normative);
    results = evaluateGraph(normative, observation);
    assert.equal(results.find(x => x.uid === 'ARCH-API-001').status, 'MISSING');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unmapped Codexia dependency is not mistaken for success', async () => {
  const root = await fixture();
  try {
    const normative = projectNormativeGraph(sd(), like());
    await writeFile(join(root, 'packages/core/src/index.ts'),
      "import { unknown } from '@codexia/unmodeled';\nexport const core = unknown;\n");
    await assert.rejects(() => observeCode(root, normative), /BLOCKED: unresolved Codexia imports/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
