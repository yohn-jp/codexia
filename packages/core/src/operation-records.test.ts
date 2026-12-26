import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type ChangeOperation,
  type ChangeProposal,
  canonicalJsonText,
  MAX_PROPOSAL_BYTES,
  normalizedOperation,
  normalizedProposal,
  type SnapshotId,
} from '@codexia/contracts';
import { assertPersistedProposal, isPersistedProposalWithinSizeLimit, operationDigest, proposalDigest } from './operation-records.js';

const snapshot: SnapshotId = { projectId: 'project-golden', projectVersion: 7 };

function at<T>(items: readonly T[] | undefined, index = 0): T {
  const item = items?.[index];
  assert.ok(item !== undefined);
  return item;
}

function goldenOperation(): ChangeOperation {
  return {
    evidenceIds: ['evidence-one'],
    message: 'Golden operation',
    writes: [
      {
        encoding: 'utf8',
        content: 'A line.\n',
        revision: null,
        path: 'manuscript/chapter.md',
      },
    ],
    reads: [
      { revision: null, path: 'manuscript/chapter.md' },
      { revision: null, path: 'manuscript/source.md' },
    ],
    readScopes: [{ revision: 'b'.repeat(64), prefix: 'bible/characters' }],
    readDocumentSets: [{ kind: 'scene', parentId: 'chapter-id', documentIds: ['scene-a', 'scene-b'] }],
    effect: 'manuscript',
    baseProjectVersion: snapshot.projectVersion,
    projectId: snapshot.projectId,
    generation: 7,
    id: 'operation-golden',
  } as ChangeOperation;
}

function goldenProposal(): ChangeProposal {
  return {
    source: 'module',
    operations: [goldenOperation()],
    snapshot,
    id: 'proposal-golden',
    evidence: [
      {
        details: { z: ['last', { y: 2, x: 1 }], a: true },
        paths: [{ revision: null, path: 'manuscript/source.md' }],
        kind: 'source_note',
        module: 'story',
        snapshot,
        id: 'evidence-one',
      },
    ],
  } as ChangeProposal;
}

test('operation and proposal digests retain their persisted identities and canonical evidence', () => {
  const operation = goldenOperation();
  const proposal = goldenProposal();
  assert.equal(
    canonicalJsonText({ z: '末', a: [undefined, { z: '日本語', a: '𠮷', omitted: undefined }], 10: '十', 2: '二' }),
    '{"2":"二","10":"十","a":[null,{"a":"𠮷","z":"日本語"}],"z":"末"}',
  );
  // These hashes pin the persisted format using independently authored UTF-8 JSON bytes.
  assert.equal(operationDigest(operation), '64373fa868c9dad0e599e1023c2c64895e71a68b7c8b167b1b72d72545775de9');
  assert.equal(proposalDigest(proposal), 'c6e068fcc3debe871f3c352e48490d1a3925e8404a11a6289ab40c322c164d17');

  assert.notEqual(operationDigest(operation), operationDigest({ ...operation, baseProjectVersion: 8 }));
  assert.equal(
    operationDigest(operation),
    operationDigest({
      ...operation,
      readDocumentSets: [{ kind: 'scene', parentId: 'chapter-id', documentIds: ['scene-b', 'scene-a'] }],
    }),
  );
  assert.notEqual(
    operationDigest(operation),
    operationDigest({
      ...operation,
      readDocumentSets: [{ kind: 'scene', parentId: 'chapter-id', documentIds: ['scene-a'] }],
    }),
  );
  const reordered = goldenProposal();
  at(reordered.evidence).details = { a: true, z: ['last', { x: 1, y: 2 }] };
  assert.equal(proposalDigest(proposal), proposalDigest(reordered));
});

test('ranged manuscript writes are included in proposal approval digests', () => {
  const operation = goldenOperation();
  at(operation.writes).textChanges = [{ fromUtf16: 2, toUtf16: 4, insert: 'new' }];
  const normalized = normalizedOperation(operation);
  assert.deepEqual(at(normalized.writes).textChanges, [{ fromUtf16: 2, toUtf16: 4, insert: 'new' }]);
  assert.notEqual(
    operationDigest(operation),
    operationDigest({
      ...operation,
      writes: [{ ...at(operation.writes), textChanges: [{ fromUtf16: 3, toUtf16: 4, insert: 'new' }] }],
    }),
  );
  const legacy = goldenOperation();
  assert.equal(at(normalizedOperation(legacy).writes).textChanges, undefined);
  assert.doesNotThrow(() => assertPersistedProposal(goldenProposal()), 'old operation payloads remain valid');
});

test('persisted proposal validation enforces record binding and safe content', () => {
  const proposal = goldenProposal();
  assert.doesNotThrow(() => assertPersistedProposal(proposal));

  const duplicateOperation = goldenOperation();
  duplicateOperation.writes[0] = { ...at(duplicateOperation.writes), path: 'manuscript/other.md' };
  assert.throws(() => assertPersistedProposal({ ...proposal, operations: [goldenOperation(), duplicateOperation] }), /binding mismatch/);

  const missingEvidence = { ...proposal, evidence: [] };
  assert.throws(() => assertPersistedProposal(missingEvidence), /Missing proposal evidence reference/);

  const reservedPath = goldenOperation();
  reservedPath.writes[0] = { ...at(reservedPath.writes), path: 'meta/scriptorium/operations/v1/forged.json' };
  assert.throws(() => assertPersistedProposal({ ...proposal, operations: [reservedPath] }), /Core authority metadata/);
});

test('proposal evidence may be bound by a covering read scope', () => {
  const proposal = goldenProposal();
  at(proposal.operations).reads = [{ path: 'manuscript/chapter.md', revision: null }];
  at(proposal.operations).readScopes = [{ prefix: 'manuscript', revision: 'c'.repeat(64) }];

  assert.doesNotThrow(() => assertPersistedProposal(proposal));

  at(proposal.operations).readScopes = [{ prefix: 'bible', revision: 'c'.repeat(64) }];
  assert.throws(() => assertPersistedProposal(proposal), /exact operation read preconditions/);
});

test('persisted proposal evidence rejects an unknown module identity', () => {
  const proposal = goldenProposal();
  assert.throws(
    () => assertPersistedProposal({ ...proposal, evidence: [{ ...at(proposal.evidence), module: 'unknown-module' }] }),
    /Invalid proposal evidence record/,
  );
});

test('the persisted size limit counts normalized UTF-8 JSON bytes across writes and metadata', () => {
  const proposal = goldenProposal();
  const write = at(at(proposal.operations).writes);
  // Japanese, supplementary-plane and JSON-escaped text have different byte and UTF-16 lengths.
  at(proposal.operations).writes = [
    { ...write, content: 'あ𠮷"\\\n' },
    { ...write, path: 'manuscript/second.md', content: '' },
  ];
  const used = Buffer.byteLength(JSON.stringify(normalizedProposal(proposal)), 'utf8');
  at(at(proposal.operations).writes, 1).content = 'a'.repeat(MAX_PROPOSAL_BYTES - used);
  assert.equal(isPersistedProposalWithinSizeLimit(proposal), true);
  at(at(proposal.operations).writes, 1).content += 'a';
  assert.equal(isPersistedProposalWithinSizeLimit(proposal), false);
  assert.throws(() => assertPersistedProposal(proposal), /size limit/);
});
