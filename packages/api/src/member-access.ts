import type { GenericEndpointContext } from '@better-auth/core';
import { CHANGE_OPERATION_EFFECTS, COAUTHOR_PERMISSIONS, type ProjectDelegations } from '@codexia/contracts';
import { runClientTransaction } from '@codexia/persistence-postgres';
import type { Pool, PoolClient } from 'pg';
import { readQueryAsset } from './query-assets.js';

const READ_MEMBER_SQL = readQueryAsset('member-access/read-member');
const LIST_MEMBERS_SQL = readQueryAsset('member-access/list-members');

const SQL_ASSIGN_INSERT_MEMBER = readQueryAsset('member-access/assign-insert-member');
const SQL_ASSIGN_DELETE_PROJECT_MEMBER = readQueryAsset('member-access/assign-delete-project-member');
const SQL_ASSIGN_INSERT_PROJECT_MEMBER = readQueryAsset('member-access/assign-insert-project-member');
const SQL_SET_ACTIVE_INSERT_MEMBER = readQueryAsset('member-access/set-active-insert-member');

// Business authorization of additional users (docs/architecture/API-AUTHN-AUTHZ.sdoc). The application database is
// the only authority and every request reads it again; nothing here is cached. The owner never has a row.

export const MEMBER_MODEL = 'member';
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

export interface MemberRecord {
  readonly id: string;
  readonly issuer: string;
  readonly subject: string;
  readonly createdAt: Date;
}

type AuthAdapter = GenericEndpointContext['context']['adapter'];
type AuthReader = Pick<AuthAdapter, 'findOne'>;

export async function findMember(adapter: unknown, userId: string): Promise<MemberRecord | null> {
  return (adapter as AuthReader).findOne<MemberRecord>({ model: MEMBER_MODEL, where: [{ field: 'id', value: userId }] });
}

/** The identity is in the authentication database; suspension is owned by the application database. */
export async function isActiveMember(adapter: unknown, access: MemberAccessStore, userId: string): Promise<boolean> {
  return (await findMember(adapter, userId)) !== null && (await access.read(userId))?.active !== false;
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
    const result = await this.pool().query<MemberRow>(READ_MEMBER_SQL, [userId]);
    return collect(result.rows)[0];
  }

  async list(): Promise<MemberAccess[]> {
    const result = await this.pool().query<MemberRow>(LIST_MEMBERS_SQL);
    return collect(result.rows);
  }

  async assign(userId: string, createProjects: boolean, projects: readonly MemberProjectGrant[]): Promise<void> {
    await this.transaction(async client => {
      await client.query(SQL_ASSIGN_INSERT_MEMBER, [userId, createProjects]);
      await client.query(SQL_ASSIGN_DELETE_PROJECT_MEMBER, [userId]);
      for (const { projectId, permissions } of projects) {
        await client.query(SQL_ASSIGN_INSERT_PROJECT_MEMBER, [projectId, userId, permissions]);
      }
    });
  }

  async setActive(userId: string, active: boolean): Promise<void> {
    await this.pool().query(SQL_SET_ACTIVE_INSERT_MEMBER, [userId, active]);
  }

  private async transaction(work: (client: PoolClient) => Promise<void>): Promise<void> {
    const client = await this.pool().connect();
    await runClientTransaction(client, () => work(client));
  }
}
