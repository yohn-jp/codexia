import { CHANGE_OPERATION_EFFECTS, COAUTHOR_PERMISSIONS, type ProjectDelegations } from '@codexia/contracts';
import { runClientTransaction } from '@codexia/persistence-postgres';
import type { Pool, PoolClient } from 'pg';

// Business authorization of additional users (docs/architecture/API-AUTHN-AUTHZ.sdoc). The application database is
// the only authority and every request reads it again; nothing here is cached. The owner never has a row.

export const MEMBER_PERMISSIONS = ['read', 'write', 'propose', 'approve', 'publish', 'manage'] as const;
export type MemberPermission = (typeof MEMBER_PERMISSIONS)[number];

export interface MemberProjectGrant {
  readonly projectId: string;
  readonly permissions: readonly MemberPermission[];
}

export interface MemberAccess {
  readonly userId: string;
  readonly active: boolean;
  readonly createProjects: boolean;
  readonly projects: ReadonlyMap<string, ReadonlySet<MemberPermission>>;
}

export interface MemberAccessStore {
  /** Undefined means no permission has ever been assigned. */
  read(userId: string): Promise<MemberAccess | undefined>;
  list(): Promise<MemberAccess[]>;
  /** Replace the whole assignment. Activation state is changed only by `setActive`. */
  assign(userId: string, createProjects: boolean, projects: readonly MemberProjectGrant[]): Promise<void>;
  setActive(userId: string, active: boolean): Promise<void>;
}

export function hasPermission(access: MemberAccess, projectId: string, permission: MemberPermission): boolean {
  return access.active && (access.projects.get(projectId)?.has(permission) ?? false);
}

/** A settings change changes the work itself, which approving a proposal alone does not grant. */
export function mayApplyOperations(access: MemberAccess, projectId: string, operations: readonly { readonly effect: string }[]): boolean {
  return hasPermission(access, projectId, 'manage') || operations.every(({ effect }) => effect !== 'project-settings');
}

/** A member's client applies directly only while the member may both write and approve that work. */
export function mayCoauthor(access: MemberAccess, projectId: string): boolean {
  return COAUTHOR_PERMISSIONS.every(permission => hasPermission(access, projectId, permission));
}

/**
 * The member assignment bounds both the delegation accepted at registration and its current effective permissions.
 * Assignment loss removes unreadable works, denies proposals without propose, and demotes apply without coauthor
 * authority (or manage for project settings). Token scope is applied separately by the OAuth admission.
 */
export function boundedMemberDelegations(access: MemberAccess, delegations: ProjectDelegations): ProjectDelegations {
  return Object.fromEntries(
    Object.entries(delegations)
      .filter(([id]) => hasPermission(access, id, 'read'))
      .map(([id, value]) => {
        const propose = hasPermission(access, id, 'propose');
        const coauthor = mayCoauthor(access, id);
        const manage = hasPermission(access, id, 'manage');
        return [
          id,
          {
            compute: value.compute,
            effects: Object.fromEntries(
              CHANGE_OPERATION_EFFECTS.map(effect => [
                effect,
                !propose
                  ? 'deny'
                  : value.effects[effect] === 'apply' && (!coauthor || (effect === 'project-settings' && !manage))
                    ? 'propose'
                    : value.effects[effect],
              ]),
            ) as typeof value.effects,
          },
        ];
      }),
  );
}

export function permittedProjectIds(access: MemberAccess, permission: MemberPermission = 'read'): string[] {
  return access.active ? [...access.projects].filter(([, held]) => held.has(permission)).map(([id]) => id) : [];
}

interface MemberRow {
  user_id: string;
  active: boolean;
  create_projects: boolean;
  project_id: string | null;
  permissions: MemberPermission[] | null;
}

const SELECT_MEMBERS = `SELECT m.user_id, m.active, m.create_projects, p.project_id::text AS project_id, p.permissions
  FROM public.member m LEFT JOIN public.project_member p ON p.user_id = m.user_id`;

function collect(rows: readonly MemberRow[]): MemberAccess[] {
  const members = new Map<string, MemberAccess & { projects: Map<string, ReadonlySet<MemberPermission>> }>();
  for (const row of rows) {
    let member = members.get(row.user_id);
    if (!member) {
      member = { userId: row.user_id, active: row.active, createProjects: row.create_projects, projects: new Map() };
      members.set(row.user_id, member);
    }
    if (row.project_id && row.permissions) member.projects.set(row.project_id, new Set(row.permissions));
  }
  return [...members.values()];
}

export class PostgresMemberAccessStore implements MemberAccessStore {
  /** The application pool is opened after the authentication runtime, so it is resolved per operation. */
  constructor(private readonly pool: () => Pool) {}

  async read(userId: string): Promise<MemberAccess | undefined> {
    const result = await this.pool().query<MemberRow>(`${SELECT_MEMBERS} WHERE m.user_id = $1`, [userId]);
    return collect(result.rows)[0];
  }

  async list(): Promise<MemberAccess[]> {
    const result = await this.pool().query<MemberRow>(`${SELECT_MEMBERS} ORDER BY m.user_id, p.project_id`);
    return collect(result.rows);
  }

  async assign(userId: string, createProjects: boolean, projects: readonly MemberProjectGrant[]): Promise<void> {
    await this.transaction(async client => {
      await client.query(
        `INSERT INTO public.member(user_id, create_projects) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET create_projects = EXCLUDED.create_projects, updated_at = clock_timestamp()`,
        [userId, createProjects],
      );
      await client.query('DELETE FROM public.project_member WHERE user_id = $1', [userId]);
      for (const { projectId, permissions } of projects) {
        await client.query('INSERT INTO public.project_member(project_id, user_id, permissions) VALUES ($1, $2, $3::text[])', [
          projectId,
          userId,
          permissions,
        ]);
      }
    });
  }

  async setActive(userId: string, active: boolean): Promise<void> {
    await this.pool().query(
      `INSERT INTO public.member(user_id, active) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active = EXCLUDED.active, updated_at = clock_timestamp()`,
      [userId, active],
    );
  }

  private async transaction(work: (client: PoolClient) => Promise<void>): Promise<void> {
    const client = await this.pool().connect();
    await runClientTransaction(client, () => work(client));
  }
}
