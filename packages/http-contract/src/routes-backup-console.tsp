import "@typespec/http";
import "@typespec/openapi";
using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace Codexia.Http;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "session" })
@route("/api/console/backups/status") @get @operationId("backup_console_status_get")
op getBackupConsoleStatus(
  @doc("Original Idempotency-Key of a configuration operation or manual backup run. When supplied, include current matching results or return 404 if the ID is unknown. Omit it for the overall backup status.")
  @query @minLength(16) @maxLength(128) @pattern("^[A-Za-z0-9_-]+$") requestId?: string,
):
  | BackupStatusView
  | BackupConsoleAdmissionFailure
  | BackupConsoleNotFound
  | BackupConsoleInvalidInput;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "session" })
@route("/api/console/backups/config") @get @operationId("backup_console_config_get")
op getBackupConsoleConfig():
  | BackupConfigResponse
  | BackupConsoleAdmissionFailure;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "credentials" })
@route("/api/console/backups/config/draft") @put @operationId("backup_console_config_draft_put")
op putBackupConsoleConfigDraft(
  @body body: BackupConfigDraftRequest,
  @header("If-Match") ifMatch: string,
  @header(BACKUP_CSRF_HEADER) csrf: BackupCsrfValue,
):
  | BackupConfigResponse
  | BackupConsoleAdmissionFailure
  | { @statusCode _: 412; @body body: ApiError; }
  | JsonBodyRejected
  | BackupConsoleInvalidInput
  | BackupConsoleRateLimited;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "session" })
@route("/api/console/backups/config/sftp/host-key") @post @operationId("backup_console_sftp_host_key_post")
op observeBackupSftpHostKey(@body body: BackupSftpHostKeyRequest, @header(BACKUP_CSRF_HEADER) csrf: BackupCsrfValue):
  | BackupSftpHostKeyView
  | BackupConsoleAdmissionFailure
  | JsonBodyRejected
  | BackupConsoleInvalidInput
  | BackupConsoleRateLimited;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "fresh" })
@route("/api/console/backups/google/device") @post @operationId("backup_console_google_device_post")
op startBackupGoogleDeviceAuthorization(@body body: BackupGoogleDeviceStartRequest, @header(BACKUP_CSRF_HEADER) csrf: BackupCsrfValue):
  | { @statusCode _: 202; @body body: BackupGoogleDeviceResponse; }
  | BackupConsoleAdmissionFailure
  | BackupConsoleInvalidInput;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "session" })
@route("/api/console/backups/google/device/{flowId}/poll") @post @operationId("backup_console_google_device_poll_post")
op pollBackupGoogleDeviceAuthorization(@path flowId: BackupResourceId, @body body: BackupGoogleDeviceRequest, @header(BACKUP_CSRF_HEADER) csrf: BackupCsrfValue):
  | BackupGoogleDevicePollResponse
  | BackupConsoleAdmissionFailure
  | BackupConsoleInvalidInput;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "session" })
@route("/api/console/backups/google/device/{flowId}/cancel") @post @operationId("backup_console_google_device_cancel_post")
op cancelBackupGoogleDeviceAuthorization(@path flowId: BackupResourceId, @body body: BackupGoogleDeviceRequest, @header(BACKUP_CSRF_HEADER) csrf: BackupCsrfValue):
  | { @statusCode _: 204; }
  | BackupConsoleAdmissionFailure
  | { @statusCode _: 404; @body body: ApiError; }
  | BackupConsoleInvalidInput;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "session" })
@route("/api/console/backups/config/probes") @post @operationId("backup_console_config_probes_post")
op createBackupConsoleConfigProbe(@body body: BackupProbeRequest, @header("Idempotency-Key") idempotencyKey: BackupRequestId, @header(BACKUP_CSRF_HEADER) csrf: BackupCsrfValue):
  | { @statusCode _: 202; @body body: BackupProbeReceipt; }
  | BackupConsoleAdmissionFailure
  | { @statusCode _: 409; @body body: ApiError; }
  | { @statusCode _: 412; @body body: ApiError; }
  | JsonBodyRejected
  | BackupConsoleInvalidInput;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "session" })
@route("/api/console/backups/config/probes/{probeId}") @get @operationId("backup_console_config_probe_get")
op getBackupConsoleConfigProbe(@path probeId: BackupResourceId):
  | BackupProbeView
  | BackupConsoleAdmissionFailure
  | BackupConsoleNotFound;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "fresh" })
@route("/api/console/backups/config/activate") @post @operationId("backup_console_config_activate_post")
op activateBackupConsoleConfig(@body body: BackupActivateRequest, @header("Idempotency-Key") idempotencyKey: BackupRequestId, @header(BACKUP_CSRF_HEADER) csrf: BackupCsrfValue):
  | { @statusCode _: 202; @body body: BackupOperationReceipt; }
  | BackupConsoleAdmissionFailure
  | { @statusCode _: 409; @body body: ApiError; }
  | JsonBodyRejected
  | BackupConsoleInvalidInput;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "fresh" })
@route("/api/console/backups/config/disable") @post @operationId("backup_console_config_disable_post")
op disableBackupConsoleConfig(@body body: BackupDisableRequest, @header("Idempotency-Key") idempotencyKey: BackupRequestId, @header(BACKUP_CSRF_HEADER) csrf: BackupCsrfValue):
  | { @statusCode _: 202; @body body: BackupOperationReceipt; }
  | BackupConsoleAdmissionFailure
  | { @statusCode _: 409; @body body: ApiError; }
  | JsonBodyRejected
  | BackupConsoleInvalidInput;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "fresh" })
@route("/api/console/backups/runs") @post @operationId("backup_console_runs_post")
op createBackupConsoleRun(@body body: BackupRunRequest, @header("Idempotency-Key") idempotencyKey: BackupRequestId, @header(BACKUP_CSRF_HEADER) csrf: BackupCsrfValue):
  | { @statusCode _: 202; @body body: BackupRunReceipt; }
  | BackupConsoleAdmissionFailure
  | { @statusCode _: 409; @body body: ApiError; }
  | JsonBodyRejected
  | BackupConsoleInvalidInput;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "session" })
@route("/api/console/backups/runs") @get @operationId("backup_console_runs_get")
op listBackupConsoleRuns(@query cursor?: BackupResourceId, @query @minValue(1) @maxValue(100) limit?: int32):
  | BackupRunPage
  | BackupConsoleAdmissionFailure
  | BackupConsoleInvalidInput;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "session" })
@route("/api/console/backups/runs/{runId}") @get @operationId("backup_console_run_get")
op getBackupConsoleRun(@path runId: BackupResourceId):
  | BackupRunView
  | BackupConsoleAdmissionFailure
  | BackupConsoleNotFound;

@tag("backup-console") @useAuth(OwnerSessionCookie) @extension("x-codexia-admission", #{ kind: "backup", reauth: "session" })
@route("/api/console/backups/recovery") @get @operationId("backup_console_recovery_get")
op getBackupConsoleRecovery():
  | BackupRecoveryView
  | BackupConsoleAdmissionFailure;

alias BackupConsoleAdmissionFailure =
  { @statusCode _: 401; @body body: ApiError; } |
  { @statusCode _: 403; @body body: ApiError; } |
  { @statusCode _: 503; @body body: ApiError; };

alias BackupConsoleNotFound = { @statusCode _: 404; @body body: ApiError; };
alias BackupConsoleInvalidInput = { @statusCode _: 422; @body body: ApiError; };
alias BackupConsoleRateLimited = { @statusCode _: 429; @body body: ApiError; };
