import type { MemberList } from './member-client';

/** Who an invitation names. The same email or subject under another issuer is another person. */
export interface InvitationTarget {
  readonly issuer: string;
  readonly kind: 'email' | 'subject';
  readonly value: string;
}

export function pendingInvitations(members: MemberList, { issuer, kind, value }: InvitationTarget) {
  return members.invitations.filter(
    invitation =>
      invitation.issuer === issuer && (kind === 'email' ? invitation.email === value.toLowerCase() : invitation.subject === value),
  );
}

/** Only a subject identifies a registered user; an email address is display data. */
export function isRegistered(members: MemberList, { issuer, kind, value }: InvitationTarget): boolean {
  return kind === 'subject' && members.members.some(member => member.issuer === issuer && member.subject === value);
}
