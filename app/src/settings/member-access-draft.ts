import type { Member, MemberPermission } from './member-client';

export const PERMISSIONS: readonly { readonly value: MemberPermission; readonly label: string }[] = [
  { value: 'read', label: '閲覧' },
  { value: 'write', label: '執筆・編集' },
  { value: 'propose', label: '提案' },
  { value: 'approve', label: '提案の承認・適用' },
  { value: 'publish', label: '公開' },
  { value: 'manage', label: '作品の管理' },
];

/** The assignment being edited. Every project it holds includes read access. */
export interface AccessDraft {
  readonly createProjects: boolean;
  readonly projects: ReadonlyMap<string, ReadonlySet<MemberPermission>>;
}

export function permissionLabels(permissions: Iterable<MemberPermission>): string {
  const held = new Set(permissions);
  return PERMISSIONS.filter(({ value }) => held.has(value))
    .map(({ label }) => label)
    .join('、');
}

/** A deleted project cannot be assigned again, so it is left out of the draft and reported as removed. */
export function accessDraft(member: Member, projectIds: ReadonlySet<string>): AccessDraft {
  return {
    createProjects: member.createProjects,
    projects: new Map(
      member.projects
        .filter(project => projectIds.has(project.projectId))
        .map(project => [project.projectId, new Set(project.permissions)]),
    ),
  };
}

export function toggled(draft: AccessDraft, projectId: string, permission: MemberPermission, on: boolean): AccessDraft {
  const projects = new Map(draft.projects);
  const held = new Set(projects.get(projectId));
  if (on) held.add('read').add(permission);
  else if (permission === 'read') held.clear();
  else held.delete(permission);
  if (held.size === 0) projects.delete(projectId);
  else projects.set(projectId, held);
  return { ...draft, projects };
}

export interface ProjectChange {
  readonly projectId: string;
  readonly added: readonly MemberPermission[];
  readonly removed: readonly MemberPermission[];
}

/** What saving the draft changes compared with the assignment the server holds. */
export function accessChanges(member: Member, draft: AccessDraft): { createProjects: boolean; projects: ProjectChange[] } {
  const before = new Map(member.projects.map(project => [project.projectId, new Set(project.permissions)]));
  const projects = [...new Set([...before.keys(), ...draft.projects.keys()])]
    .map(projectId => {
      const held = before.get(projectId) ?? new Set<MemberPermission>();
      const next = draft.projects.get(projectId) ?? new Set<MemberPermission>();
      return {
        projectId,
        added: [...next].filter(permission => !held.has(permission)),
        removed: [...held].filter(permission => !next.has(permission)),
      };
    })
    .filter(change => change.added.length > 0 || change.removed.length > 0);
  return { createProjects: member.createProjects !== draft.createProjects, projects };
}

export function accessRequest(userId: string, draft: AccessDraft) {
  return {
    userId,
    createProjects: draft.createProjects,
    projects: [...draft.projects].map(([projectId, permissions]) => ({ projectId, permissions: [...permissions] })),
  };
}
