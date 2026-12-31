import assert from 'node:assert/strict';
import test from 'node:test';
import type { MemberList } from './member-client';
import { isRegistered, pendingInvitations } from './member-invitation';

const issuer = 'https://idp.example.test';
const other = 'https://other.example.test';
const members: MemberList = {
  members: [
    {
      userId: 'user',
      name: '利用者',
      email: 'member@example.test',
      issuer: other,
      subject: 'subject',
      active: true,
      createProjects: false,
      projects: [],
    },
  ],
  invitations: [
    { invitationId: 'invitation', issuer: other, email: 'member@example.test', subject: null, expiresAt: '2027-01-01T00:00:00Z' },
  ],
};

test('the same email or subject under another issuer is another person', () => {
  const email = { kind: 'email', value: 'Member@example.test' } as const;
  const subject = { kind: 'subject', value: 'subject' } as const;
  assert.deepEqual(pendingInvitations(members, { issuer, ...email }), []);
  assert.equal(isRegistered(members, { issuer, ...subject }), false);
  assert.equal(pendingInvitations(members, { issuer: other, ...email }).length, 1);
  assert.equal(isRegistered(members, { issuer: other, ...subject }), true);
});
