import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { type ChangeOperation, type ChangeProposal, MAX_PROPOSAL_EVIDENCE_BYTES, type ModuleId, type SnapshotId } from '@codexia/contracts';
import {
  assertPersistedProposal,
  assertUserOperationPaths,
  normalizedOperation,
  operationDigest,
  proposalDigest,
} from './operation-records.js';

const snapshot: SnapshotId = { projectId: 'project-golden', projectVersion: 7 };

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
  reordered.evidence![0]!.details = { a: true, z: ['last', { x: 1, y: 2 }] };
  assert.equal(proposalDigest(proposal), proposalDigest(reordered));
});

test('ranged manuscript writes are included in proposal approval digests', () => {
  const operation = goldenOperation();
  operation.writes[0]!.textChanges = [{ fromUtf16: 2, toUtf16: 4, insert: 'new' }];
  const normalized = normalizedOperation(operation);
  assert.deepEqual(normalized.writes[0]!.textChanges, [{ fromUtf16: 2, toUtf16: 4, insert: 'new' }]);
  assert.notEqual(
    operationDigest(operation),
    operationDigest({
      ...operation,
      writes: [{ ...operation.writes[0]!, textChanges: [{ fromUtf16: 3, toUtf16: 4, insert: 'new' }] }],
    }),
  );
  const legacy = goldenOperation();
  assert.equal(normalizedOperation(legacy).writes[0]!.textChanges, undefined);
  assert.doesNotThrow(() => assertPersistedProposal(goldenProposal()), 'old operation payloads remain valid');
});

test('persisted proposal validation enforces record binding and safe content', () => {
  const proposal = goldenProposal();
  assert.doesNotThrow(() => assertPersistedProposal(proposal));

  const duplicateOperation = goldenOperation();
  duplicateOperation.writes[0] = { ...duplicateOperation.writes[0]!, path: 'manuscript/other.md' };
  assert.throws(() => assertPersistedProposal({ ...proposal, operations: [goldenOperation(), duplicateOperation] }), /binding mismatch/);

  const missingEvidence = { ...proposal, evidence: [] };
  assert.throws(() => assertPersistedProposal(missingEvidence), /Missing proposal evidence reference/);

  const reservedPath = goldenOperation();
  reservedPath.writes[0] = { ...reservedPath.writes[0]!, path: 'meta/scriptorium/operations/v1/forged.json' };
  assert.throws(() => assertPersistedProposal({ ...proposal, operations: [reservedPath] }), /Core authority metadata/);
});

test('proposal evidence may be bound by a covering read scope', () => {
  const proposal = goldenProposal();
  proposal.operations[0]!.reads = [{ path: 'manuscript/chapter.md', revision: null }];
  proposal.operations[0]!.readScopes = [{ prefix: 'manuscript', revision: 'c'.repeat(64) }];

  assert.doesNotThrow(() => assertPersistedProposal(proposal));

  proposal.operations[0]!.readScopes = [{ prefix: 'bible', revision: 'c'.repeat(64) }];
  assert.throws(() => assertPersistedProposal(proposal), /exact operation read preconditions/);
});

test('persisted proposal evidence accepts the Full profile module identities', async () => {
  const { modules } = JSON.parse(await readFile(new URL('../../../profiles/full.json', import.meta.url), 'utf8')) as {
    modules: ModuleId[];
  };
  for (const module of modules) {
    const proposal = goldenProposal();
    proposal.evidence![0]!.module = module;
    assert.doesNotThrow(() => assertPersistedProposal(proposal), module);
  }
  const proposal = goldenProposal();
  assert.throws(
    () => assertPersistedProposal({ ...proposal, evidence: [{ ...proposal.evidence![0], module: 'unknown-module' }] }),
    /Invalid proposal evidence record/,
  );
});

test('persisted proposals are rejected for each distinct envelope, evidence, path and size defect', () => {
  const proposal = goldenProposal();
  const reject = (value: unknown, message: string) => assert.throws(() => assertPersistedProposal(value), { message });
  for (const bad of [
    null,
    [],
    { ...proposal, id: 'bad id' },
    { ...proposal, snapshot: { projectId: '', projectVersion: 7 } },
    { ...proposal, snapshot: { projectId: 'p', projectVersion: -1 } },
    { ...proposal, operations: [] },
    { ...proposal, operations: 'x' },
    { ...proposal, source: 'user' },
  ])
    reject(bad, 'Invalid proposal envelope');

  reject({ ...proposal, evidence: 'x' }, 'Invalid proposal evidence');
  reject({ ...proposal, evidence: [{ ...proposal.evidence![0]!, details: { value: Number.NaN } }] }, 'Invalid proposal evidence');
  reject(
    { ...proposal, evidence: [{ ...proposal.evidence![0]!, details: 'x'.repeat(MAX_PROPOSAL_EVIDENCE_BYTES) }] },
    'Invalid proposal evidence',
  );

  const item = proposal.evidence![0]!;
  for (const bad of [
    null,
    { ...item, id: 'bad id' },
    { ...item, module: 'ghost' },
    { ...item, kind: ' ' },
    { ...item, paths: 'x' },
    { ...item, snapshot: { projectId: 'other', projectVersion: 7 } },
  ])
    reject({ ...proposal, evidence: [bad] }, 'Invalid proposal evidence record');
  const { details: _details, ...withoutDetails } = item;
  reject({ ...proposal, evidence: [withoutDetails] }, 'Invalid proposal evidence record');
  reject({ ...proposal, evidence: [item, item] }, 'Invalid proposal evidence record');

  for (const bad of [
    null,
    { path: 5, revision: null },
    { path: 'manuscript/source.md', revision: 'short' },
    { path: 'manuscript/source.md', revision: 5 },
  ]) {
    reject({ ...proposal, evidence: [{ ...item, paths: [bad] }] }, 'Invalid proposal evidence path');
  }
  assert.throws(() => assertPersistedProposal({ ...proposal, evidence: [{ ...item, paths: [{ path: '../x', revision: null }] }] }));
  reject(
    { ...proposal, evidence: [{ ...item, paths: [{ path: 'manuscript/unbound.md', revision: null }] }] },
    'Proposal evidence must be bound by exact operation read preconditions',
  );

  const large = (id: string, path: string): ChangeOperation =>
    ({
      ...goldenOperation(),
      id,
      evidenceIds: undefined,
      readScopes: undefined,
      readDocumentSets: undefined,
      reads: [],
      writes: [{ path, revision: null, content: 'x'.repeat(5 * 1024 * 1024) }],
    }) as ChangeOperation;
  reject(
    { ...proposal, evidence: [], operations: [large('op-a', 'manuscript/a.md'), large('op-b', 'manuscript/b.md')] },
    'Persisted proposal exceeds its size limit',
  );
  assert.doesNotThrow(() => assertPersistedProposal({ ...proposal, evidence: [], operations: [large('op-a', 'manuscript/a.md')] }));
});

test('binary writes must use canonical base64', () => {
  const operation = (content: string) =>
    ({ ...goldenOperation(), writes: [{ path: 'manuscript/blob.bin', revision: null, content, encoding: 'base64' }] }) as ChangeOperation;
  assert.doesNotThrow(() => assertUserOperationPaths(operation('AAEC')));
  assert.throws(() => assertUserOperationPaths(operation('AAEC=')), {
    message: 'Binary change content must use canonical base64 encoding',
  });
  assert.throws(() => assertUserOperationPaths(operation('not base64!')), {
    message: 'Binary change content must use canonical base64 encoding',
  });
});
