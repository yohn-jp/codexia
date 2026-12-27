import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectAuditEntry } from '@codexia/persistence-contracts';
import { auditSubject } from './audit-subject';

const entry = (documentId: string | null, targets: ProjectAuditEntry['targets']): ProjectAuditEntry => ({
  id: 'entry',
  source: 'owner-operation',
  operation: 'document.metadata',
  actorKind: 'owner',
  actorId: 'author',
  clientId: null,
  occurredAt: null,
  targets,
  beforeVersion: 1,
  afterVersion: 2,
  documentId,
  baseRevisionId: null,
  revisionId: null,
  changeSetId: null,
  proposalId: null,
});

const names = new Map([
  ['a', '序章（章）'],
  ['b', '駅（シーン） — 序章'],
]);

test('an audit entry names its documents by their current place', () => {
  assert.equal(auditSubject(entry('a', [{ resource: 'document', id: 'a' }]), names), '現在の文書名「序章（章）」');
  assert.equal(
    auditSubject(
      entry(null, [
        { resource: 'document', id: 'a' },
        { resource: 'document', id: 'b' },
      ]),
      names,
    ),
    '対象文書2件: 現在の文書名「序章（章）」、現在の文書名「駅（シーン） — 序章」',
  );
});

test('an unresolved document keeps its kind and identifier and other resources are not read as documents', () => {
  assert.equal(auditSubject(entry('gone', []), names), '現在の文書名を取得できません（document: gone）');
  assert.equal(auditSubject(entry(null, [{ resource: 'project', id: 'a' }]), names), 'project: a');
  assert.equal(auditSubject(entry(null, []), names), '対象の記録なし');
});
