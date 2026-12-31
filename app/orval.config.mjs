import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Explicit Desktop Web operation surface. Better Auth protocol endpoints remain on their owner.
// `auth_consent_context_post` stays with the official Better Auth client: its
// oauth-provider plugin supplies the signed oauth_query continuation value.
const backupConsoleOperationIds = [
  'backup_console_config_activate_post',
  'backup_console_config_disable_post',
  'backup_console_config_draft_put',
  'backup_console_config_get',
  'backup_console_config_probe_get',
  'backup_console_config_probes_post',
  'backup_console_google_device_cancel_post',
  'backup_console_google_device_poll_post',
  'backup_console_google_device_post',
  'backup_console_recovery_get',
  'backup_console_run_get',
  'backup_console_runs_get',
  'backup_console_runs_post',
  'backup_console_status_get',
];

export const operationIds = [
  'api_browser_version_get',
  'api_session_get',
  'api_version_get',
  'auth_list_consents_get',
  'auth_methods_get',
  ...backupConsoleOperationIds,
  'drive_sync_candidate_apply_post',
  'drive_sync_candidate_get',
  'drive_sync_candidate_reject_post',
  'drive_sync_connection_delete',
  'drive_sync_connection_get',
  'drive_sync_device_delete',
  'drive_sync_file_resolve_post',
  'drive_sync_incoming_resolve_post',
  'drive_sync_device_poll_post',
  'drive_sync_device_post',
  'drive_sync_run_post',
  'drive_sync_work_delete',
  'drive_sync_work_get',
  'drive_sync_work_patch',
  'drive_sync_work_post',
  'drive_sync_works_get',
  'inbox_item_read_post',
  'inbox_list_get',
  'inbox_read_all_post',
  'job_events_get',
  'job_get',
  'jobs_list_get',
  'owner_oidc_activate_post',
  'owner_oidc_disable_post',
  'owner_oidc_get',
  'owner_oidc_link_start_post',
  'owner_oidc_remove_post',
  'owner_oidc_stage_post',
  'mcp_clients_get',
  'mcp_clients_set_post',
  'mcp_clients_remove_post',
  'members_get',
  'members_invite_post',
  'members_invitation_revoke_post',
  'members_access_post',
  'members_status_post',
  'members_sessions_revoke_post',
  'member_mcp_clients_get',
  'member_mcp_clients_set_post',
  'member_mcp_clients_remove_post',
  'member_invitation_start_post',
  'owner_security_identity_get',
  'owner_security_revoke_consent_post',
  'owner_session_confirm_post',
  'owner_setup_authorize_post',
  'owner_setup_complete_post',
  'owner_setup_profile_post',
  'owner_setup_status_get',
  'persistence_anchor_assertions_post',
  'persistence_anchor_mentions_post',
  'persistence_assertion_evidence_get',
  'persistence_assertion_evidence_post',
  'persistence_assertion_get',
  'persistence_assertion_put',
  'persistence_assertion_reviews_get',
  'persistence_assertion_reviews_post',
  'persistence_changeset_apply_post',
  'persistence_changeset_approve_post',
  'persistence_changeset_get',
  'persistence_changeset_reject_post',
  'persistence_changesets_get',
  'persistence_document_anchor_patch',
  'persistence_document_anchors_get',
  'persistence_document_anchors_post',
  'persistence_document_delete',
  'persistence_document_get',
  'persistence_document_metadata_patch',
  'persistence_document_patch',
  'persistence_document_restore_post',
  'persistence_document_revisions_get',
  'persistence_documents_get',
  'persistence_documents_post',
  'persistence_import_post',
  'persistence_node_evidence_get',
  'persistence_node_get',
  'persistence_node_merge_post',
  'persistence_node_merge_preview_post',
  'persistence_node_put',
  'persistence_node_relations_post',
  'persistence_node_aliases_post',
  'persistence_nodes_get',
  'persistence_project_archive_get',
  'persistence_project_audit_get',
  'persistence_project_get',
  'persistence_project_open_export_get',
  'persistence_projects_get',
  'persistence_projects_post',
  'persistence_review_feed_get',
  'persistence_status_get',
  'project_action_post',
  'project_actions_get',
  'project_contributions_get',
  'project_modules_get',
  'project_recent_activity_get',
  'project_recent_activity_put',
  'project_snapshot_get',
  'public_share_get',
  'public_share_scene_get',
];

// Auth capabilities are generated separately so the OAuth Web entrypoint
// never imports the author API client or its bearer/native transport state.
export const authMethodsOperationIds = ['auth_methods_get', 'member_invitation_start_post'];
export const mainOperationIds = operationIds.filter(id => !authMethodsOperationIds.includes(id));

const generatedHttpMutator = {
  path: fileURLToPath(new URL('./src/generated-http-fetch.ts', import.meta.url)),
  name: 'generatedHttpFetch',
};

export function httpClientConfig(input, outputDirectory) {
  return {
    input: {
      target: input,
      filters: { operationIds: mainOperationIds },
      override: {
        transformer: fileURLToPath(new URL('./scripts/orval-desktop-transformer.mjs', import.meta.url)),
      },
    },
    output: {
      client: 'fetch',
      urlEncodeParameters: true,
      target: path.join(outputDirectory, 'client.ts'),
      schemas: { type: 'zod', path: path.join(outputDirectory, 'schemas') },
      operationManifest: { types: false },
      override: {
        mutator: generatedHttpMutator,
        operations: {
          job_events_get: {
            // Keep Codexia's bounded SSE reader and reconnect policy as the only consumer of the raw Response.
            mutator: { ...generatedHttpMutator, inferred: true },
            fetch: { asyncInferredMutator: true },
          },
        },
        fetch: { includeHttpResponseReturnType: false, runtimeValidation: true },
        includeSchemaInArguments: true,
        zod: { version: 4 },
      },
    },
  };
}

export function authMethodsClientConfig(input, outputDirectory) {
  return {
    input: {
      target: input,
      filters: { operationIds: authMethodsOperationIds },
    },
    output: {
      client: 'fetch',
      urlEncodeParameters: true,
      target: path.join(outputDirectory, 'client.ts'),
      schemas: { type: 'zod', path: path.join(outputDirectory, 'schemas') },
      operationManifest: { types: false },
      override: {
        mutator: {
          path: fileURLToPath(new URL('./src/generated-auth-methods-fetch.ts', import.meta.url)),
          name: 'generatedAuthMethodsFetch',
        },
        fetch: { includeHttpResponseReturnType: false, runtimeValidation: true },
        includeSchemaInArguments: true,
        zod: { version: 4 },
      },
    },
  };
}
