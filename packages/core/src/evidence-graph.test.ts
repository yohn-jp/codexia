import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmMention, EvidenceGraphError, validateEvidenceGraph, validateKnowledgeEvidenceGraphs } from './evidence/index.js';
import type { EvidenceGraph, Mention } from './evidence/types.js';
import type { Assertion, KnowledgeGraph } from './knowledge/types.js';

const analysis = (sourceRevisionId = 'r2', confidence = 0.5) =>
  ({ kind: 'analysis', extractor: 'x', extractorVersion: '1', sourceRevisionId, confidence }) as const;

const assertion: Assertion = {
  id: 'as1',
  proposition: { subjectEntityId: 'n1', predicate: 'owns', object: { kind: 'entity', entityId: 'n2' } },
  modality: 'asserted',
  perspective: { kind: 'character', entityId: 'n1' },
  status: 'proposed',
  provenance: analysis(),
} as Assertion;

const mention: Mention = {
  id: 'm1',
  anchorId: 'a1',
  sourceRevisionId: 'r2',
  surface: 'x',
  candidateNodeIds: ['n1', 'n2'],
  status: 'ambiguous',
  source: 'lexical',
};

function node(id: string) {
  return {
    id,
    type: 'character',
    name: id,
    aliases: [],
    attributes: {},
    status: 'canonical',
    provenance: { kind: 'author', authorId: 'u' },
  } as const;
}

const knowledge: KnowledgeGraph = { projectId: 'p', nodes: [node('n1'), node('n2')], edges: [] } as KnowledgeGraph;

const graph: EvidenceGraph = {
  projectId: 'p',
  sourceRevisions: [
    { id: 'r1', documentId: 'd', parentRevisionId: null, contentHash: 'h1', lengthUtf16: 20 },
    { id: 'r2', documentId: 'd', parentRevisionId: 'r1', contentHash: 'h2', lengthUtf16: 20 },
  ],
  sourceHeads: { d: 'r2' },
  anchors: [
    {
      id: 'a1',
      documentId: 'd',
      currentRevisionId: 'r2',
      fromUtf16: 2,
      toUtf16: 5,
      quoteHash: 'q',
      status: 'current',
      history: [
        { revisionId: 'r1', fromUtf16: 2, toUtf16: 5, status: 'current' },
        { revisionId: 'r2', fromUtf16: 2, toUtf16: 5, status: 'current' },
      ],
    },
  ],
  mentions: [mention],
  assertions: [assertion],
  evidence: [
    {
      id: 'e1',
      assertionId: 'as1',
      anchorId: 'a1',
      sourceRevisionId: 'r2',
      role: 'supports',
      status: 'current',
      history: [{ revisionId: 'r2', role: 'supports' }],
    },
  ],
};

const withAnchor = (patch: object): EvidenceGraph => ({ ...graph, anchors: [{ ...graph.anchors[0]!, ...patch }] });
const withMention = (patch: object): EvidenceGraph => ({ ...graph, mentions: [{ ...mention, ...patch }] });
const withAssertion = (patch: object): EvidenceGraph => ({ ...graph, assertions: [{ ...assertion, ...patch } as Assertion] });
const withEvidence = (patch: object): EvidenceGraph => ({ ...graph, evidence: [{ ...graph.evidence[0]!, ...patch }] });
const withRevision = (index: number, patch: object): EvidenceGraph => ({
  ...graph,
  sourceRevisions: graph.sourceRevisions.map((item, at) => (at === index ? { ...item, ...patch } : item)),
});

function rejects(value: EvidenceGraph, message: string, graphKnowledge?: KnowledgeGraph): void {
  assert.throws(
    () => validateEvidenceGraph(value, graphKnowledge),
    (error: unknown) => {
      assert.ok(error instanceof EvidenceGraphError, String(error));
      assert.equal(error.message, message);
      return true;
    },
  );
}

test('a valid evidence graph is accepted with and without its knowledge graph', () => {
  validateEvidenceGraph(graph);
  validateEvidenceGraph(graph, knowledge);
  validateKnowledgeEvidenceGraphs(knowledge, graph);
});

test('identity, revision, head and anchor defects are each rejected with their own message', () => {
  rejects({ ...graph, projectId: ' ' }, 'Project id cannot be empty.');
  rejects(graph, 'Knowledge and evidence graphs must belong to the same project.', { ...knowledge, projectId: 'other' });
  rejects(withRevision(0, { id: ' ' }), 'source revision id cannot be empty.');
  rejects({ ...graph, sourceRevisions: [graph.sourceRevisions[0]!, graph.sourceRevisions[0]!] }, 'Duplicate source revision id: r1.');
  rejects({ ...graph, sourceHeads: { d: 'ghost' } }, 'Source head for d must name one of its revisions.');
  rejects({ ...graph, sourceHeads: { other: 'r2' } }, 'Source head for other must name one of its revisions.');
  for (const patch of [{ documentId: ' ' }, { contentHash: ' ' }, { lengthUtf16: -1 }, { lengthUtf16: 1.5 }]) {
    rejects(withRevision(0, patch), 'Source revision r1 is malformed.');
  }
  rejects(withRevision(1, { parentRevisionId: 'ghost' }), 'Parent revision for r2 must belong to the same document.');
  rejects(
    { ...withRevision(0, { documentId: 'other' }), sourceHeads: { d: 'r2', other: 'r1' } },
    'Parent revision for r2 must belong to the same document.',
  );

  rejects(withAnchor({ currentRevisionId: 'ghost' }), 'Anchor a1 must reference a revision of its document.');
  rejects(withAnchor({ documentId: 'other' }), 'Anchor a1 must reference a revision of its document.');
  for (const [from, to] of [
    [1.5, 5],
    [2, 4.5],
    [-1, 5],
    [6, 5],
    [2, 2],
    [2, 21],
  ] as const) {
    rejects(withAnchor({ fromUtf16: from, toUtf16: to }), 'Anchor a1 must be a valid UTF-16 range within its source revision.');
  }
  validateEvidenceGraph({ ...withAnchor({ status: 'orphaned', fromUtf16: 2, toUtf16: 2 }), evidence: [] });
  rejects(withAnchor({ currentRevisionId: 'r1' }), 'Current anchor a1 must point at the document head.');
  rejects(withAnchor({ quoteHash: ' ' }), 'Anchor a1 needs a quote hash.');
  rejects(
    withAnchor({ history: [{ revisionId: 'ghost', fromUtf16: 2, toUtf16: 5, status: 'current' }] }),
    "Anchor a1 history must reference its document's revisions.",
  );
  rejects(
    withAnchor({ history: [{ revisionId: 'r1', fromUtf16: 2, toUtf16: 99, status: 'current' }] }),
    'Anchor a1 history must be a valid UTF-16 range within its source revision.',
  );
  validateEvidenceGraph(withAnchor({ history: [{ revisionId: 'r1', fromUtf16: 3, toUtf16: 3, status: 'orphaned' }] }));
});

test('mention defects are each rejected with their own message and can only be resolved by the author', () => {
  rejects(withMention({ anchorId: 'ghost' }), 'Mention m1 must reference an anchor and its source revision.');
  rejects(withMention({ sourceRevisionId: 'ghost' }), 'Mention m1 must reference an anchor and its source revision.');
  rejects(withMention({ candidateNodeIds: ['n1', 'n1'] }), 'Mention m1 cannot repeat candidate nodes.');
  rejects(withMention({ candidateNodeIds: ['n1', 'ghost'] }), 'Mention m1 references a missing knowledge node.', knowledge);
  rejects(withMention({ resolvedNodeId: 'ghost' }), 'Mention m1 references a missing knowledge node.', knowledge);
  validateEvidenceGraph(withMention({ candidateNodeIds: ['n1', 'ghost'] }));
  rejects(withMention({ candidateNodeIds: ['n1'] }), 'Ambiguous mention m1 needs multiple candidates.');
  rejects(
    withMention({ status: 'confirmed', resolvedNodeId: undefined, confirmedBy: 'u' }),
    'Confirmed mention m1 needs an author-selected node.',
  );
  rejects(
    withMention({ status: 'confirmed', resolvedNodeId: 'n1', confirmedBy: ' ' }),
    'Confirmed mention m1 needs an author-selected node.',
  );
  rejects(
    withMention({ status: 'confirmed', source: 'analysis', resolvedNodeId: 'n1', confirmedBy: ' ' }),
    'Confirmed mention m1 needs an author-selected node.',
  );
  for (const confidence of [-0.1, 1.1, Number.NaN]) rejects(withMention({ confidence }), 'Mention m1 has an invalid confidence.');
  validateEvidenceGraph(withMention({ confidence: 1 }));

  const resolved = confirmMention(mention, 'n2', 'u');
  assert.deepEqual([resolved.status, resolved.source, resolved.resolvedNodeId, resolved.confirmedBy], ['confirmed', 'author', 'n2', 'u']);
  assert.throws(() => confirmMention(mention, 'n2', ' '), { message: 'Author id cannot be empty.' });
  assert.throws(() => confirmMention(resolved, 'n2', 'u'), { message: 'Mention m1 is not awaiting author resolution.' });
  assert.throws(() => confirmMention(mention, 'ghost', 'u'), { message: 'Node ghost is not a candidate for mention m1.' });
  assert.equal(confirmMention({ ...mention, status: 'candidate' }, 'n1', 'u').resolvedNodeId, 'n1');
});

test('assertion and evidence defects are each rejected with their own message', () => {
  const missingNode = 'Assertion as1 references a missing knowledge node.';
  const proposition = assertion.proposition;
  rejects(withAssertion({ proposition: { ...proposition, subjectEntityId: 'ghost' } }), missingNode, knowledge);
  rejects(withAssertion({ proposition: { ...proposition, object: { kind: 'entity', entityId: 'ghost' } } }), missingNode, knowledge);
  rejects(withAssertion({ perspective: { kind: 'character', entityId: 'ghost' } }), missingNode, knowledge);
  validateEvidenceGraph(withAssertion({ proposition: { ...proposition, subjectEntityId: 'ghost' } }));
  for (const confidence of [-0.5, 1.5, Number.POSITIVE_INFINITY]) {
    rejects(withAssertion({ provenance: analysis('r2', confidence) }), 'Assertion as1 has an invalid analysis confidence.');
  }
  rejects(withAssertion({ provenance: analysis('ghost') }), 'Assertion as1 references a missing source revision.');
  rejects(withAssertion({ status: 'confirmed', confirmedBy: ' ' }), 'Analysis assertion as1 needs author confirmation.');
  validateEvidenceGraph(withAssertion({ status: 'confirmed', confirmedBy: 'u' }));

  rejects(withEvidence({ assertionId: 'ghost' }), 'Evidence e1 must reference an assertion and an anchor in the same document revision.');
  rejects(withEvidence({ anchorId: 'ghost' }), 'Evidence e1 must reference an assertion and an anchor in the same document revision.');
  rejects(
    withEvidence({ sourceRevisionId: 'ghost' }),
    'Evidence e1 must reference an assertion and an anchor in the same document revision.',
  );
  rejects(
    {
      ...withRevision(1, { documentId: 'other' }),
      sourceHeads: { d: 'r1', other: 'r2' },
      anchors: [{ ...graph.anchors[0]!, currentRevisionId: 'r1' }],
    },
    'Parent revision for r2 must belong to the same document.',
  );
  rejects(
    withEvidence({ sourceRevisionId: 'r1', history: [{ revisionId: 'r1', role: 'supports' }] }),
    'Current evidence e1 must match a current anchor revision.',
  );
  rejects(
    { ...withAnchor({ status: 'needs_review' }), evidence: graph.evidence },
    'Current evidence e1 must match a current anchor revision.',
  );
  validateEvidenceGraph(withEvidence({ status: 'stale', sourceRevisionId: 'r1', history: [{ revisionId: 'r1', role: 'supports' }] }));
  rejects(withEvidence({ history: [{ revisionId: 'r1', role: 'supports' }] }), 'Evidence e1 history must include its source revision.');
});

test('analysis provenance on a knowledge record must name a known source revision', () => {
  const stale = {
    ...node('n3'),
    status: 'proposed',
    provenance: { kind: 'analysis', extractor: 'x', extractorVersion: '1', sourceRevisionId: 'ghost', confidence: 0.5 },
  };
  assert.throws(() => validateKnowledgeEvidenceGraphs({ ...knowledge, nodes: [...knowledge.nodes, stale] } as KnowledgeGraph, graph), {
    message: 'n3 references a missing source revision.',
  });
  const known = { ...stale, provenance: { ...stale.provenance, sourceRevisionId: 'r1' } };
  validateKnowledgeEvidenceGraphs({ ...knowledge, nodes: [...knowledge.nodes, known] } as KnowledgeGraph, graph);
});
