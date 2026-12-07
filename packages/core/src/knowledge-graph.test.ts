import assert from 'node:assert/strict';
import test from 'node:test';
import {
  confirmAssertion,
  confirmKnowledgeEdge,
  confirmKnowledgeNode,
  type KnowledgeEdge,
  KnowledgeGraphError,
  type KnowledgeNode,
  resolveKnowledgeNodeId,
  validateKnowledgeGraph,
} from './knowledge/index.js';
import type { Assertion, KnowledgeGraph } from './knowledge/types.js';

const author = { kind: 'author', authorId: 'u' } as const;
const analysis = (confidence = 0.5) =>
  ({ kind: 'analysis', extractor: 'x', extractorVersion: '1', sourceRevisionId: 'r', confidence }) as const;

const node = (id: string, overrides: Partial<KnowledgeNode> = {}): KnowledgeNode =>
  ({
    id,
    type: 'character',
    name: id,
    aliases: [],
    attributes: {},
    status: 'canonical',
    provenance: author,
    ...overrides,
  }) as KnowledgeNode;
const edge = (id: string, overrides: Partial<KnowledgeEdge> = {}): KnowledgeEdge =>
  ({
    id,
    sourceNodeId: 'n1',
    targetNodeId: 'n2',
    type: 'knows',
    attributes: {},
    status: 'canonical',
    provenance: author,
    ...overrides,
  }) as KnowledgeEdge;
const graph = (overrides: Partial<KnowledgeGraph> = {}): KnowledgeGraph => ({
  projectId: 'p',
  nodes: [node('n1'), node('n2')],
  edges: [edge('e1')],
  ...overrides,
});

function rejects(action: () => unknown, message: string): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof KnowledgeGraphError, String(error));
    assert.equal(error.message, message);
    return true;
  });
}

test('a knowledge graph is rejected for each distinct structural or review defect', () => {
  validateKnowledgeGraph(graph());
  rejects(() => validateKnowledgeGraph(graph({ projectId: ' ' })), 'Project id cannot be empty.');
  rejects(() => validateKnowledgeGraph(graph({ nodes: [node(' ')] })), 'knowledge node id cannot be empty.');
  rejects(() => validateKnowledgeGraph(graph({ nodes: [node('n1'), node('n1')] })), 'Duplicate knowledge node id: n1.');
  rejects(() => validateKnowledgeGraph(graph({ edges: [edge('e1'), edge('e1')] })), 'Duplicate knowledge edge id: e1.');
  rejects(() => validateKnowledgeGraph(graph({ nodes: [node('n1', { name: ' ' }), node('n2')] })), 'Knowledge node n1 needs a name.');
  for (const confidence of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY]) {
    rejects(
      () => validateKnowledgeGraph(graph({ nodes: [node('n1', { status: 'proposed', provenance: analysis(confidence) }), node('n2')] })),
      'Confidence must be a number between 0 and 1.',
    );
  }
  validateKnowledgeGraph(graph({ nodes: [node('n1', { status: 'proposed', provenance: analysis(1) }), node('n2')] }));
  const review = 'Analysis results require author confirmation before becoming canonical.';
  rejects(() => validateKnowledgeGraph(graph({ nodes: [node('n1', { provenance: analysis() }), node('n2')] })), review);
  rejects(() => validateKnowledgeGraph(graph({ edges: [edge('e1', { provenance: analysis(), confirmedBy: ' ' })] })), review);
  validateKnowledgeGraph(graph({ nodes: [node('n1', { provenance: analysis(), confirmedBy: 'u' }), node('n2')] }));

  const mergeTarget = 'Merged node n1 needs an author and another existing node as its target.';
  for (const patch of [
    { mergedIntoId: undefined, mergedBy: 'u' },
    { mergedIntoId: 'n2', mergedBy: ' ' },
    { mergedIntoId: 'ghost', mergedBy: 'u' },
    { mergedIntoId: 'n1', mergedBy: 'u' },
  ]) {
    rejects(() => validateKnowledgeGraph(graph({ nodes: [node('n1', { status: 'merged', ...patch }), node('n2')] })), mergeTarget);
  }
  validateKnowledgeGraph(graph({ nodes: [node('n1', { status: 'merged', mergedIntoId: 'n2', mergedBy: 'u' }), node('n2')] }));
  rejects(
    () => validateKnowledgeGraph(graph({ nodes: [node('n1', { mergedIntoId: 'n2' }), node('n2')] })),
    'Only merged nodes may have merge metadata (n1).',
  );
  rejects(
    () => validateKnowledgeGraph(graph({ nodes: [node('n1', { mergedBy: 'u' }), node('n2')] })),
    'Only merged nodes may have merge metadata (n1).',
  );
  rejects(
    () =>
      validateKnowledgeGraph(
        graph({
          nodes: [
            node('n1', { status: 'merged', mergedIntoId: 'n2', mergedBy: 'u' }),
            node('n2', { status: 'merged', mergedIntoId: 'n1', mergedBy: 'u' }),
          ],
        }),
      ),
    'Knowledge merge cycle at n1.',
  );
  rejects(
    () => validateKnowledgeGraph(graph({ edges: [edge('e1', { sourceNodeId: 'ghost' })] })),
    'Knowledge edge e1 references a missing node.',
  );
  rejects(
    () => validateKnowledgeGraph(graph({ edges: [edge('e1', { targetNodeId: 'ghost' })] })),
    'Knowledge edge e1 references a missing node.',
  );
  rejects(() => validateKnowledgeGraph(graph({ edges: [edge('e1', { type: ' ' })] })), 'Knowledge edge e1 needs a type.');
});

test('merged nodes resolve to their canonical target and unknown nodes are rejected', () => {
  const merged = graph({ nodes: [node('n1', { status: 'merged', mergedIntoId: 'n2', mergedBy: 'u' }), node('n2')] });
  assert.equal(resolveKnowledgeNodeId(merged, 'n1'), 'n2');
  assert.equal(resolveKnowledgeNodeId(merged, 'n2'), 'n2');
  rejects(() => resolveKnowledgeNodeId(merged, 'ghost'), 'Unknown knowledge node: ghost.');
});

test('author confirmation requires an author and only promotes proposals', () => {
  const proposed = graph({
    nodes: [node('n1', { status: 'proposed', provenance: analysis() }), node('n2')],
    edges: [edge('e1', { status: 'proposed', provenance: analysis() }), edge('e2')],
  });
  const confirmedNode = confirmKnowledgeNode(proposed, 'n1', 'u');
  assert.deepEqual(
    [confirmedNode.nodes[0]?.status, confirmedNode.nodes[0]?.confirmedBy, confirmedNode.nodes[1]?.status],
    ['canonical', 'u', 'canonical'],
  );
  assert.equal(confirmKnowledgeNode(proposed, 'n2', 'u').nodes[1]?.confirmedBy, undefined);
  rejects(() => confirmKnowledgeNode(proposed, 'n1', ' '), 'Author id cannot be empty.');
  rejects(() => confirmKnowledgeNode(proposed, 'ghost', 'u'), 'Unknown knowledge node: ghost.');

  const confirmedEdge = confirmKnowledgeEdge(proposed, 'e1', 'u');
  assert.deepEqual([confirmedEdge.edges[0]?.status, confirmedEdge.edges[0]?.confirmedBy], ['canonical', 'u']);
  rejects(() => confirmKnowledgeEdge(proposed, 'e1', ' '), 'Author id cannot be empty.');
  rejects(() => confirmKnowledgeEdge(proposed, 'e2', 'u'), 'Knowledge edge e2 is not a proposal.');
  rejects(() => confirmKnowledgeEdge(proposed, 'ghost', 'u'), 'Unknown knowledge edge: ghost.');

  const assertion = {
    id: 'as1',
    status: 'proposed',
    provenance: analysis(),
    proposition: { subjectEntityId: 'n1', predicate: 'p', object: { kind: 'value', value: 1 } },
    modality: 'asserted',
    perspective: { kind: 'author' },
  } as Assertion;
  assert.equal(confirmAssertion(assertion, 'u').confirmedBy, 'u');
  rejects(() => confirmAssertion(assertion, ' '), 'Author id cannot be empty.');
  rejects(() => confirmAssertion({ ...assertion, status: 'confirmed' }, 'u'), 'Assertion as1 is not a proposal.');
  rejects(() => confirmAssertion({ ...assertion, provenance: analysis(2) }, 'u'), 'Confidence must be a number between 0 and 1.');
});
