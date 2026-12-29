import { createContext, useContext } from 'react';
import type { ApiSessionBody } from './generated/http/schemas/apiSessionBody.zod';

/** The authority `/api/session` confirmed. `undefined` means it has not been confirmed: it is never the owner. */
export type SessionPrincipal = ApiSessionBody['principal'];

export interface WorkAccess {
  readonly canWrite: boolean;
  readonly canPropose: boolean;
  readonly canApprove: boolean;
  readonly canPublish: boolean;
}

export const SessionPrincipalContext = createContext<SessionPrincipal | undefined>(undefined);

/** Only decides what the screen offers; the server checks every operation again. */
export function workAccess(principal: SessionPrincipal | undefined, projectId: string): WorkAccess {
  if (principal?.role === 'owner') return { canWrite: true, canPropose: true, canApprove: true, canPublish: true };
  const permissions = principal?.projects.find(project => project.projectId === projectId)?.permissions ?? [];
  return {
    canWrite: permissions.includes('write'),
    canPropose: permissions.includes('propose'),
    canApprove: permissions.includes('approve'),
    canPublish: permissions.includes('publish'),
  };
}

export function useSessionPrincipal(): SessionPrincipal | undefined {
  return useContext(SessionPrincipalContext);
}

export function useWorkAccess(projectId: string): WorkAccess {
  return workAccess(useContext(SessionPrincipalContext), projectId);
}

export function useCanCreateWork(): boolean {
  const principal = useContext(SessionPrincipalContext);
  return principal?.role === 'owner' || (principal?.role === 'member' && principal.createProjects);
}
