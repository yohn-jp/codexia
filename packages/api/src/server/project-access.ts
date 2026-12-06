import type { SnapshotId } from '@codexia/contracts';
import type { CoreStore, Project } from '@codexia/core';
import type { Persistence, ProjectId, ProjectPageCursor } from '@codexia/persistence-contracts';
import { OPEN_WORK_EXPORT_GENERATE_MS } from '../open-work-export.js';
import { compareProjectPageKeys } from '../project-pagination.js';
import { httpFailure } from './http-support.js';

// Project visibility and snapshot-reader access shared by admission, actions and handlers.
export interface ProjectAccess {
  listVisibleProjectsPage: (
    limit: number,
    cursor?: ProjectPageCursor,
    assignedIds?: readonly string[],
  ) => ReturnType<CoreStore['listProjectsPage']>;
  assertAssignedProject: (projectId: string, allowedProjectIds?: readonly string[]) => void;
  findAuthorizedProject: (
    projectId: string,
    allowedProjectIds?: readonly string[],
    readSignal?: AbortSignal,
  ) => Promise<Project | undefined>;
  freshReader: (projectId: string, pinned?: SnapshotId) => ReturnType<CoreStore['reader']>;
}

export function createProjectAccess(store: CoreStore, persistence: Persistence): ProjectAccess {
  const listVisibleProjectsPage = async (limit: number, cursor?: ProjectPageCursor, assignedIds?: readonly string[]) => {
    if (!assignedIds) return store.listProjectsPage(limit, cursor);

    const eligible = await persistence.read(async reader => {
      const projects: Project[] = [];
      for (const id of assignedIds) {
        const project = await reader.getProject(id as ProjectId);
        if (project?.id === id && (!cursor || compareProjectPageKeys(project, cursor) > 0)) projects.push(project);
      }
      return projects;
    });
    eligible.sort(compareProjectPageKeys);
    const projects = eligible.slice(0, limit);
    const last = projects.at(-1);
    return { projects, nextCursor: eligible.length > limit && last ? { updatedAt: last.updatedAt, id: last.id } : null };
  };
  const assertAssignedProject = (projectId: string, allowedProjectIds?: readonly string[]): void => {
    if (allowedProjectIds && !allowedProjectIds.includes(projectId)) {
      throw httpFailure(404, 'PROJECT_NOT_FOUND', 'Project was not found');
    }
  };
  const findAuthorizedProject = async (
    projectId: string,
    allowedProjectIds?: readonly string[],
    readSignal?: AbortSignal,
  ): Promise<Project | undefined> => {
    assertAssignedProject(projectId, allowedProjectIds);
    const project = await persistence.read(
      reader => reader.getProject(projectId as ProjectId),
      readSignal ? { signal: readSignal, statementTimeoutMs: OPEN_WORK_EXPORT_GENERATE_MS } : undefined,
    );
    return project?.id === projectId ? project : undefined;
  };
  const freshReader = async (projectId: string, pinned?: SnapshotId) => store.reader(projectId, pinned);
  return { listVisibleProjectsPage, assertAssignedProject, findAuthorizedProject, freshReader };
}
