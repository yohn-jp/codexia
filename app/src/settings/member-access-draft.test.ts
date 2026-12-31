import assert from 'node:assert/strict';
import test from 'node:test';
import { accessChanges, accessDraft, accessRequest, toggled } from './member-access-draft';
import type { Member } from './member-client';

const member: Member = {
  userId: 'user',
  name: '利用者',
  email: 'member@example.test',
  issuer: 'https://idp.example.test',
  subject: 'subject',
  active: true,
  createProjects: false,
  projects: [
    { projectId: 'kept', permissions: ['read', 'write'] },
    { projectId: 'deleted', permissions: ['read'] },
  ],
};

test('every grant keeps read and releasing it releases the dependent permissions', () => {
  const draft = accessDraft(member, new Set(['kept', 'added']));
  const granted = toggled(draft, 'added', 'publish', true);
  assert.deepEqual([...(granted.projects.get('added') ?? [])], ['read', 'publish']);
  assert.equal(toggled(granted, 'added', 'read', false).projects.has('added'), false);
});

test('only existing projects are saved and a deleted one is reported as removed', () => {
  const draft = toggled(accessDraft(member, new Set(['kept'])), 'kept', 'write', false);
  assert.deepEqual(accessRequest(member.userId, draft).projects, [{ projectId: 'kept', permissions: ['read'] }]);
  assert.deepEqual(accessChanges(member, draft), {
    createProjects: false,
    projects: [
      { projectId: 'kept', added: [], removed: ['write'] },
      { projectId: 'deleted', added: [], removed: ['read'] },
    ],
  });
});
