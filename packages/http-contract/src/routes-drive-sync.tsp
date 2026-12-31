import "@typespec/http";
import "@typespec/openapi";
using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace Codexia.Http;

// One-way publication of manuscripts to native Google Docs (#2521). Every operation belongs to the Owner:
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

@doc("Stop using the Google account. Files stay in Drive.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/drive-sync/connection") @delete @operationId("drive_sync_connection_delete")
op disconnectDriveSync(): { @statusCode _: 204; } | DriveSyncFailure;

@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/drive-sync/works") @get @operationId("drive_sync_works_get")
op listDriveSyncWorks(): DriveSyncWorkListResponse | DriveSyncFailure;

@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync") @get @operationId("drive_sync_work_get")
op getDriveSyncWork(@path projectId: PersistenceId): DriveSyncWorkResponse | DriveSyncFailure;

@doc("Link the work to a new Drive folder and queue the first publication of its manuscript documents.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync") @post @operationId("drive_sync_work_post")
op linkDriveSyncWork(@path projectId: PersistenceId): DriveSyncWorkResponse | DriveSyncFailure;

@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync") @patch @operationId("drive_sync_work_patch")
op updateDriveSyncWork(@path projectId: PersistenceId, @body body: DriveSyncSettingsRequest): DriveSyncWorkResponse | DriveSyncFailure;

@doc("Remove the link. Drive files and Codexia documents are both kept.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync") @delete @operationId("drive_sync_work_delete")
op unlinkDriveSyncWork(@path projectId: PersistenceId): { @statusCode _: 204; } | DriveSyncFailure;

@doc("Ask the worker to compare every published document with its manuscript now.")
@tag("drive-sync") @extension("x-codexia-admission", #{ kind: "api", mcp: "deny" })
@route("/api/projects/{projectId}/drive-sync/run") @post @operationId("drive_sync_run_post")
op runDriveSync(@path projectId: PersistenceId): { @statusCode _: 202; @body body: DriveSyncWorkResponse; } | DriveSyncFailure;
