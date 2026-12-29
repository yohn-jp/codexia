import type { MemberPermission } from '../member-access.js';

/**
 * What an additional user needs for each contract operation. An operation absent here is denied to members, so a new
 * route stays owner-only until it is deliberately classified.
 */
export type MemberRequirement =
  /** Permission on the project selected by the route. */
  | MemberPermission
  /** The handler itself restricts results to the member's assignment. */
  | 'filtered'
  /** Creating a new work, which then belongs to the creator. */
  | 'create'
  /** The effect is only known after the action descriptor or request body is read; `read` is required first. */
  | 'read-then-effect';

const requirements: Record<MemberRequirement, readonly string[]> = {
  filtered: [
    'api_session_get',
    'projects_list_get',
    'persistence_projects_get',
    'persistence_status_get',
    'review_queue_get',
    'project_events_get',
    'jobs_list_get',
    'job_get',
    'job_events_get',
    'inbox_list_get',
    'inbox_item_read_post',
    'inbox_read_all_post',
    'mcp_root_get',
    'mcp_root_post',
    'mcp_root_delete',
  ],
  create: ['projects_create_post', 'persistence_projects_post', 'persistence_import_post'],
  read: [
    'project_get',
    'project_actions_get',
    'project_contributions_get',
    'project_history_get',
    'manuscript_snapshots_get',
    'manuscript_snapshot_get',
    'project_modules_get',
    'project_observation_get',
    'project_proposals_list_get',
    'project_proposal_get',
    'project_recent_activity_get',
    // The reading position is the caller's own.
    'project_recent_activity_put',
    'project_review_queue_get',
    'project_scene_get',
    'project_search_get',
    'project_snapshot_get',
    'project_status_get',
    'project_tree_get',
    'project_writing_stats_get',
    'project_mcp_stream_get',
    'project_mcp_stream_post',
    'project_mcp_stream_delete',
    'persistence_project_get',
    'persistence_assertion_get',
    'persistence_assertion_evidence_get',
    'persistence_assertion_reviews_get',
    'persistence_project_audit_get',
    'persistence_changesets_get',
    'persistence_changeset_get',
    'persistence_documents_get',
    'persistence_document_get',
    'persistence_document_anchors_get',
    'persistence_document_revisions_get',
    'persistence_nodes_get',
    'persistence_node_get',
    'persistence_node_evidence_get',
    'persistence_node_merge_preview_post',
    'persistence_review_feed_get',
  ],
  write: [
    // Stores and applies in one call.
    'project_scratch_post',
    'persistence_documents_post',
    'persistence_document_patch',
    'persistence_document_delete',
    'persistence_document_metadata_patch',
    'persistence_document_restore_post',
    'persistence_document_anchors_post',
    'persistence_document_anchor_patch',
    'persistence_anchor_assertions_post',
    'persistence_anchor_mentions_post',
    'persistence_assertion_put',
    'persistence_assertion_evidence_post',
    'persistence_assertion_reviews_post',
    'persistence_node_put',
    'persistence_node_aliases_post',
    'persistence_node_relations_post',
    'persistence_node_merge_post',
  ],
  propose: ['project_proposals_create_post', 'persistence_changesets_post'],
  approve: [
    'project_approvals_post',
    'project_apply_post',
    'persistence_changeset_approve_post',
    'persistence_changeset_reject_post',
    'persistence_changeset_apply_post',
  ],
  // A whole-work export carries publishing records.
  publish: ['persistence_project_archive_get', 'persistence_project_open_export_get'],
  manage: ['persistence_project_patch'],
  'read-then-effect': ['project_action_post'],
};

const byOperation = new Map<string, MemberRequirement>(
  (Object.entries(requirements) as [MemberRequirement, readonly string[]][]).flatMap(([requirement, operations]) =>
    operations.map(operation => [operation, requirement] as const),
  ),
);

export function memberRequirement(operationId: string): MemberRequirement | undefined {
  return byOperation.get(operationId);
}
