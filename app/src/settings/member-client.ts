import {
  memberMcpClientsGet,
  memberMcpClientsRemovePost,
  memberMcpClientsSetPost,
  membersAccessPost,
  membersGet,
  membersInvitationRevokePost,
  membersInvitePost,
  membersSessionsRevokePost,
  membersStatusPost,
} from '../generated/http/client';
import { ownerSecurityOptions } from './owner-security-client';

export type MemberList = Awaited<ReturnType<typeof membersGet>>;
export type Member = MemberList['members'][number];
export type MemberPermission = Member['projects'][number]['permissions'][number];
export type MemberMcpList = Awaited<ReturnType<typeof memberMcpClientsGet>>;

const request = (signal = AbortSignal.timeout(10_000)) => ownerSecurityOptions(fetch, signal);

export const fetchMembers = () => membersGet(request());
export const inviteMember = (body: Parameters<typeof membersInvitePost>[0]) => membersInvitePost(body, request());
export const revokeInvitation = (invitationId: string) => membersInvitationRevokePost({ invitationId }, request());
export const saveMemberAccess = (body: Parameters<typeof membersAccessPost>[0]) => membersAccessPost(body, request());
export const setMemberActive = (userId: string, active: boolean) => membersStatusPost({ userId, active }, request());
export const revokeMemberSessions = (userId: string) => membersSessionsRevokePost({ userId }, request());

export const fetchMemberMcpClients = () => memberMcpClientsGet(request());
export const saveMemberMcpClient = (body: Parameters<typeof memberMcpClientsSetPost>[0]) => memberMcpClientsSetPost(body, request());
export const removeMemberMcpClient = (clientId: string) => memberMcpClientsRemovePost({ clientId }, request());
