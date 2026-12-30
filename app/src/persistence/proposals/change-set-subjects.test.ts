import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import type { ChangeSet, ChangeSetOperation } from '@codexia/persistence-contracts';
import { decidableNearSubject, indexBySubject, otherOperationCount, pendingChangeSets, subjectKey } from './change-set-subjects';

const operation = (type: ChangeSetOperation['type'], command: Record<string, unknown>) =>
  ({ type, command }) as unknown as ChangeSetOperation;
const changeSet = (operations: ChangeSetOperation[], status: ChangeSet['status'] = 'proposed') =>
  ({ id: 'set', status, operations }) as unknown as ChangeSet;
const chapter = { kind: 'document', id: 'chapter' } as const;
const save = operation('document.save', { documentId: 'chapter' });

describe('対象近傍の提案投影', () => {
  test('未確認と承認済み・未適用だけを対象にする', () => {
    const sets = (['proposed', 'approved', 'applied', 'rejected'] as const).map(status => changeSet([save], status));
    assert.deepEqual(
      pendingChangeSets(sets).map(item => item.status),
      ['proposed', 'approved'],
    );
  });

  test('型付き操作の対象IDで該当提案を選び、作成予定は親に表示する', () => {
    const create = changeSet([operation('document.create', { parentId: 'chapter', title: '場面' })]);
    const alias = changeSet([operation('knowledge.alias.save', { nodeId: 'person' })]);
    assert.deepEqual(indexBySubject([create, alias]).get(subjectKey(chapter)), [create]);
    assert.deepEqual(indexBySubject([create, alias]).get(subjectKey({ kind: 'knowledge', id: 'person' })), [alias]);
  });

  test('全操作が一つの対象に閉じる場合だけ近傍で採否を決められる', () => {
    assert.equal(decidableNearSubject(changeSet([save]), chapter), true);
    const mixed = changeSet([save, operation('document.save', { documentId: 'other' })]);
    assert.equal(otherOperationCount(mixed, chapter), 1);
    assert.equal(decidableNearSubject(mixed, chapter), false);
  });

  test('対象を特定できない操作や二者にまたがる操作は全体確認へ回す', () => {
    const unknown = changeSet([save, operation('module.record.save', { moduleId: 'other', key: 'k' })]);
    assert.equal(decidableNearSubject(unknown, chapter), false);
    const relation = changeSet([operation('knowledge.relation.save', { sourceId: 'a', targetId: 'b' })]);
    assert.equal(decidableNearSubject(relation, { kind: 'knowledge', id: 'a' }), false);
  });

  test('変更前を示せない既存の値の置換は全体確認へ回し、新規登録は近傍で決められる', () => {
    const person = { kind: 'knowledge', id: 'person' } as const;
    const node = (expectedVersion: number | null) => changeSet([operation('knowledge.node.save', { id: 'person', expectedVersion })]);
    assert.equal(decidableNearSubject(node(2), person), false);
    assert.equal(decidableNearSubject(node(null), person), true);
  });
});
