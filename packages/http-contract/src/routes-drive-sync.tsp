import "@typespec/http";
import "@typespec/openapi";
using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace Codexia.Http;

// Google Drive Markdown sync (#2508). Every operation except the notification receiver belongs to the Owner:
// additional users and MCP clients are not admitted.

alias DriveSyncFailure =
  | { @statusCode _: 400; @body body: ApiError; }
  | { @statusCode _: 401; @body body: ApiError; }
  | { @statusCode _: 403; @body body: ApiError; }
  | { @statusCode _: 404; @body body: ApiError; }
  | { @statusCode _: 409; @body body: ApiError; }
  | { @statusCode _: 415; @body body: ApiError; }
  | { @statusCode _: 503; @body body: ApiError; };

@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/drive-sync/connection") @get @operationId("drive_sync_connection_get")
op getDriveSyncConnection(): DriveSyncConnectionResponse | DriveSyncFailure;

@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/drive-sync/connection/device") @post @operationId("drive_sync_device_post")
op startDriveSyncAuthorization(@body body: DriveSyncAuthorizationRequest): DriveSyncAuthorizationResponse | DriveSyncFailure;

@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/drive-sync/connection/device/{flowId}/poll") @post @operationId("drive_sync_device_poll_post")
op pollDriveSyncAuthorization(@path flowId: PersistenceId): DriveSyncAuthorizationPollResponse | DriveSyncFailure;

@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/drive-sync/connection/device/{flowId}") @delete @operationId("drive_sync_device_delete")
op cancelDriveSyncAuthorization(@path flowId: PersistenceId): { @statusCode _: 204; } | DriveSyncFailure;

@doc("Stop using the Google account. Files stay in Drive and unresolved external content stays in Codexia.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/drive-sync/connection") @delete @operationId("drive_sync_connection_delete")
op disconnectDriveSync(): { @statusCode _: 204; } | DriveSyncFailure;

@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/drive-sync/works") @get @operationId("drive_sync_works_get")
op listDriveSyncWorks(): DriveSyncWorkListResponse | DriveSyncFailure;

@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync") @get @operationId("drive_sync_work_get")
op getDriveSyncWork(@path projectId: PersistenceId): DriveSyncWorkResponse | DriveSyncFailure;

@doc("Link the work to a new Drive folder and queue the first upload of its manuscript documents.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync") @post @operationId("drive_sync_work_post")
op linkDriveSyncWork(@path projectId: PersistenceId, @body body: DriveSyncLinkRequest): DriveSyncWorkResponse | DriveSyncFailure;

@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync") @patch @operationId("drive_sync_work_patch")
op updateDriveSyncWork(@path projectId: PersistenceId, @body body: DriveSyncSettingsRequest): DriveSyncWorkResponse | DriveSyncFailure;

@doc("Remove the link. Drive files and Codexia documents are both kept.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync") @delete @operationId("drive_sync_work_delete")
op unlinkDriveSyncWork(@path projectId: PersistenceId): { @statusCode _: 204; } | DriveSyncFailure;

@doc("Ask the worker to read Drive changes and send pending Revisions now. Failed files are retried.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync/run") @post @operationId("drive_sync_run_post")
op runDriveSync(@path projectId: PersistenceId): { @statusCode _: 202; @body body: DriveSyncWorkResponse; } | DriveSyncFailure;

@doc("Decide what happens to a document whose Drive file was renamed, moved or deleted. Nothing is deleted without this request.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync/files/{documentId}/resolve") @post @operationId("drive_sync_file_resolve_post")
op resolveDriveSyncFile(@path projectId: PersistenceId, @path documentId: PersistenceId, @body body: DriveSyncFileResolveRequest): DriveSyncWorkResponse | DriveSyncFailure;

@doc("Import a new Markdown file of the work folder as a scene of the chosen chapter, or ignore it.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync/incoming/{fileId}/resolve") @post @operationId("drive_sync_incoming_resolve_post")
op resolveDriveSyncIncoming(@path projectId: PersistenceId, @path fileId: DriveFileId, @body body: DriveSyncIncomingResolveRequest): DriveSyncWorkResponse | DriveSyncFailure;

@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync/candidates/{candidateId}") @get @operationId("drive_sync_candidate_get")
op getDriveSyncCandidate(@path projectId: PersistenceId, @path candidateId: PersistenceId): DriveSyncCandidateResponse | DriveSyncFailure;

@doc("Commit external content as a new Revision. `markdown` is the reviewed result: the external text, or a manual merge of a conflict. Rejected with 409 when the document or the candidate changed since it was shown.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync/candidates/{candidateId}/apply") @post @operationId("drive_sync_candidate_apply_post")
op applyDriveSyncCandidate(@path projectId: PersistenceId, @path candidateId: PersistenceId, @body body: DriveSyncApplyRequest): DriveSyncWorkResponse | DriveSyncFailure;

@doc("Do not take the external content into the manuscript. The Drive file is not overwritten by this operation.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync/candidates/{candidateId}/reject") @post @operationId("drive_sync_candidate_reject_post")
op rejectDriveSyncCandidate(@path projectId: PersistenceId, @path candidateId: PersistenceId): DriveSyncWorkResponse | DriveSyncFailure;

@doc("Google Drive change notification. It carries no manuscript data and grants no authority: a valid channel only asks the worker to read the change feed.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "public" }) @useAuth(NoAuth)
@route("/api/drive-sync/google/notifications") @post @operationId("drive_sync_notification_post")
op receiveDriveNotification(
  @header("X-Goog-Channel-ID") channelId?: string,
  @header("X-Goog-Channel-Token") channelToken?: string,
  @header("X-Goog-Resource-ID") resourceId?: string,
): { @statusCode _: 204; } | { @statusCode _: 404; @body body: ApiError; } | { @statusCode _: 503; @body body: ApiError; };
