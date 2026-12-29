import { createContext, useContext } from 'react';

/** What `/api/session` reports about an additional user. The owner has no such record and is unrestricted. */
export interface SessionMember {
  readonly userId: string;
  readonly createProjects: boolean;
  readonly projects: readonly { readonly projectId: string; readonly permissions: readonly string[] }[];
}

export interface WorkAccess {
  readonly canWrite: boolean;
  readonly canPropose: boolean;
  readonly canApprove: boolean;
  readonly canPublish: boolean;
}

export const SessionMemberContext = createContext<SessionMember | undefined>(undefined);

/** Only decides what the screen offers; the server checks every operation again. */
export function workAccess(member: SessionMember | undefined, projectId: string): WorkAccess {
  if (!member) return { canWrite: true, canPropose: true, canApprove: true, canPublish: true };
  const permissions = member.projects.find(project => project.projectId === projectId)?.permissions ?? [];
  return {
    canWrite: permissions.includes('write'),
    canPropose: permissions.includes('propose'),
    canApprove: permissions.includes('approve'),
    canPublish: permissions.includes('publish'),
  };
}

export function useSessionMember(): SessionMember | undefined {
  return useContext(SessionMemberContext);
}

export function useWorkAccess(projectId: string): WorkAccess {
  return workAccess(useContext(SessionMemberContext), projectId);
}
