#!/usr/bin/env python3
"""Supplement the canonical Ansible inspect and writer observations.

Only existing files, containers, systemd state and read-only SQL are queried.
No Podman storage initialization, image pull, owner operation or backup creation.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
from contextlib import ExitStack
from datetime import datetime, timezone
from functools import lru_cache

def full_image_pattern():
    repository = os.environ.get("CODEXIA_IMAGE_REPOSITORY", "")
    if not re.fullmatch(r"ghcr[.]io/[a-z0-9-]+/codexia-backend", repository):
        raise ValueError("A reviewed image repository is required")
    return re.escape(repository) + r"@sha256:[a-f0-9]{64}"

RAW_HASH = r"[a-f0-9]{64}"
RECORD_ID = r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}"


def require(ok):
    if not ok:
        raise ValueError("Unverified host evidence")


def digest(value):
    return hashlib.sha256(json.dumps(value, separators=(",", ":"), sort_keys=True,
                                     ensure_ascii=False).encode()).hexdigest()


def command(args, allowed=(0,), stdin=None, env=None):
    result = subprocess.run(args, input=stdin, text=True, capture_output=True,
                            timeout=30, check=False, env=env)
    require(result.returncode in allowed)
    return result.returncode, result.stdout.strip()


# The read-only observer and the locked owner and activation operations bind Podman IDs.
# Lookup metadata only. Never request secret contents.
BASE_SECRETS = ("codexia-postgres-admin-password", "codexia-postgres-app-password")
AUTH_SECRETS = ("codexia-auth-database-url", "codexia-auth-secret", "codexia-oauth-introspection-client-secret")
OPTIONAL_SECRET = "codexia-oidc-client-secret"
LEGACY_TUNNEL_SECRET = "codexia-tunnel-token"
LEGACY_TUNNEL_CONTAINER = "codexia-tunnel"
GATE_UNITS = {
    "codexia-api.socket": Path("/usr/local/lib/systemd/system/codexia-api.socket"),
    "codexia-api-gate.service": Path("/usr/local/lib/systemd/system/codexia-api-gate.service"),
}
SYSTEM_UNITS = {
    **GATE_UNITS,
    "codexia-cloudflared.service": Path("/etc/systemd/system/codexia-cloudflared.service"),
}


def secret_identities():
    # A single metadata-only snapshot replaces one exists and inspect process
    # per credential. The host-lock verifier still binds every required ID and
    # the optional OIDC secret to its exact digest, rejecting any drift.
    rows = command(["podman", "secret", "ls", "--format", "{{.Name}} {{.ID}}"])[1]
    allowed = set((*BASE_SECRETS, *AUTH_SECRETS, OPTIONAL_SECRET))
    hashes = {}
    for row in rows.splitlines():
        fields = row.split()
        require(len(fields) == 2)
        name, identity = fields
        if name in allowed:
            require(name not in hashes and bool(identity))
            hashes[name] = digest(identity)
    return hashes


def engine_holds_lock(lock_path):
    # The common engine owns the host lock through its own open file description; a second flock from here would always
    # conflict with it. Verify that declared holder (ancestor, descriptor on this inode, exclusive lock) instead.
    holder = os.environ.get("CODEXIA_HOST_LOCK_HOLDER_PID", "")
    if not holder:
        return False
    verifier = os.environ.get("CODEXIA_HOST_LOCK_VERIFIER", "")
    require(verifier.startswith("/") and holder.isdigit())
    require(subprocess.run([sys.executable, verifier, str(lock_path), holder], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, check=False).returncode == 0)
    return True


def verify_host_lock(state_dir, lock_fd):
    lock = state_dir / "host.lock"
    actual = os.fstat(lock_fd)
    require(stat.S_ISREG(actual.st_mode) and actual.st_uid == os.getuid() and
            os.path.samestat(actual, lock.stat(follow_symlinks=False)))
    if not engine_holds_lock(lock):
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def verify_secret_identities(expected, lock_fd):
    require(re.fullmatch(RAW_HASH, expected))
    verify_host_lock(Path.home() / ".local/state/codexia-deploy", lock_fd)
    hashes = secret_identities()
    require(set(BASE_SECRETS + AUTH_SECRETS).issubset(hashes) and digest(hashes) == expected)


def metadata(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    require(not stat.S_ISLNK(info.st_mode))
    return info


def private_text(path):
    info = metadata(path)
    require(info is not None and stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid())
    require(info.st_size <= 1024 * 1024)
    return path.read_text(encoding="utf-8")


def publication_gate_state():
    try:
        result = subprocess.run(["sudo", "-n", "/usr/local/sbin/codexia-api-gate", "status"],
                                text=True, capture_output=True, timeout=30, check=False)
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    if result.returncode == 0 and result.stdout.strip() in ("open", "closed"):
        return result.stdout.strip()
    return "unknown"


def publication_gate_closed():
    require(publication_gate_state() == "closed")


def system_unit_evidence(expected):
    require(isinstance(expected, dict) and set(expected) == set(SYSTEM_UNITS))
    require(all(isinstance(value, str) and re.fullmatch(RAW_HASH, value) for value in expected.values()))
    hashes = {}
    matches = True
    drift = False
    for name, path in SYSTEM_UNITS.items():
        info = metadata(path)
        if info is None:
            matches = False
            continue
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_gid == 0 and
                stat.S_IMODE(info.st_mode) == 0o644)
        observed = hashlib.sha256(path.read_bytes()).hexdigest()
        hashes[name] = observed
        mismatch = observed != expected[name]
        drift |= mismatch
        matches &= not mismatch
    try:
        connector_status = subprocess.run(["systemctl", "is-active", "codexia-cloudflared.service"],
                                          text=True, capture_output=True, timeout=30, check=False)
        connector_active = connector_status.returncode == 0 and connector_status.stdout.strip() == "active"
    except (OSError, subprocess.SubprocessError):
        connector_active = False
    try:
        ready = subprocess.run(["curl", "--noproxy", "*", "--silent", "--show-error", "--max-time", "3",
                                "--output", "/dev/null", "--write-out", "%{http_code}",
                                "http://127.0.0.1:2000/ready"], text=True, capture_output=True,
                               timeout=10, check=False)
    except (OSError, subprocess.SubprocessError):
        ready = None
    connector_ready = connector_active and ready is not None and ready.returncode == 0 and ready.stdout.strip() == "200"
    # R4 verifies the closed gate before it can provision the separate management connector.
    gate = publication_gate_state() if all(hashes.get(name) == expected[name] for name in GATE_UNITS) else "unknown"
    return {"unitHashes": hashes, "unitsMatch": matches and set(hashes) == set(SYSTEM_UNITS),
            "unitsDrift": drift,
            "gateState": gate, "connectorActive": connector_active, "connectorReady": connector_ready}


def legacy_tunnel_present(units):
    unit = units / "codexia-tunnel.container"
    user_unit_state = subprocess.run(["systemctl", "--user", "show", "--property=LoadState", "--value",
                                      "codexia-tunnel.service"], text=True, capture_output=True,
                                     timeout=30, check=False)
    container = subprocess.run(["podman", "container", "exists", LEGACY_TUNNEL_CONTAINER],
                               capture_output=True, timeout=30, check=False)
    secret = subprocess.run(["podman", "secret", "exists", LEGACY_TUNNEL_SECRET],
                            capture_output=True, timeout=30, check=False)
    require(container.returncode in (0, 1) and secret.returncode in (0, 1) and
            user_unit_state.returncode in (0, 4))
    return (metadata(unit) is not None or container.returncode == 0 or secret.returncode == 0 or
            (user_unit_state.returncode == 0 and user_unit_state.stdout.strip() != "not-found"))


def no_duplicate_keys(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def require_fields(value, fields):
    require(isinstance(value, dict) and value.keys() == fields.keys())
    require(all(isinstance(value[key], str) and re.fullmatch(pattern, value[key])
                for key, pattern in fields.items()))


def read_protected_record(path):
    """A host-local record only the deployment account can have written, with the digest of its bytes."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        parent = path.parent.stat(follow_symlinks=False)
        require(stat.S_ISDIR(parent.st_mode) and parent.st_uid == os.getuid() and
                stat.S_IMODE(parent.st_mode) == 0o700)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid())
        require(stat.S_IMODE(info.st_mode) == 0o600)
        require(info.st_nlink == 1)
        require(0 < info.st_size <= 16 * 1024)
        raw = stream.read(16 * 1024 + 1)
        require(len(raw) == info.st_size and
                os.path.samestat(info, path.stat(follow_symlinks=False)) and
                os.path.samestat(parent, path.parent.stat(follow_symlinks=False)))
    return json.loads(raw, object_pairs_hook=no_duplicate_keys), hashlib.sha256(raw).hexdigest()


def read_recovery_handoff(state_dir):
    record = read_protected_record(state_dir / "recovery-handoff.json")
    if record is None:
        return None
    value, evidence_digest = record
    require(isinstance(value, dict) and set(value) == {
        "format", "operationId", "environment", "repository", "repositoryId", "ownerId", "backup", "target", "release",
        "window", "writerFence", "executorFenceSha256", "credentialsRecordSha256",
        "postBackupWritesRecordSha256",
    })
    require(matches_repository(value))
    require_fields({key: value[key] for key in
                    ("format", "operationId", "environment", "executorFenceSha256", "credentialsRecordSha256",
                     "postBackupWritesRecordSha256")}, {
        "format": r"codexia-recovery-handoff/v1", "operationId": RECORD_ID,
        "environment": "codexia-production", "executorFenceSha256": RAW_HASH,
        "credentialsRecordSha256": RAW_HASH, "postBackupWritesRecordSha256": RAW_HASH,
    })
    point = {
        "id": r"codexia-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}",
        "sourceHostId": RAW_HASH, "manifestSha256": RAW_HASH, "transferReceiptSha256": RAW_HASH,
        "restoreReceiptSha256": RAW_HASH, "databaseFingerprint": RAW_HASH,
    }
    if isinstance(value["backup"], dict) and ("sourceClusterId" in value["backup"] or "sourceDatabaseOid" in value["backup"]):
        point.update({"sourceClusterId": r"[1-9][0-9]{0,19}", "sourceDatabaseOid": r"[1-9][0-9]{0,9}"})
    require_fields(value["backup"], point)
    require_fields(value["target"], {
        "hostId": RAW_HASH, "clusterId": r"[1-9][0-9]{0,19}", "databaseOid": r"[1-9][0-9]{0,9}",
        "ledgerSha256": RAW_HASH, "authSchemaSha256": "sha256:" + RAW_HASH,
        "ownerBindingSha256": "sha256:" + RAW_HASH, "settingsSha256": RAW_HASH, "secretSetSha256": RAW_HASH,
    })
    source, target = value["backup"], value["target"]
    require(not (source["sourceHostId"] == target["hostId"] and
                 source.get("sourceClusterId") == target["clusterId"] and
                 source.get("sourceDatabaseOid") == target["databaseOid"]))
    require_fields(value["release"], {
        "image": full_image_pattern(), "sourceSha": r"[a-f0-9]{40}", "frontendArtifactSha256": RAW_HASH,
    })
    timestamp = r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z"
    require_fields(value["window"], {"id": RECORD_ID, "notBefore": timestamp, "notAfter": timestamp})
    start, end = (datetime.fromisoformat(value["window"][key]) for key in ("notBefore", "notAfter"))
    backup_time = datetime.strptime(source["id"].split("-")[1], "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
    require(backup_time <= start < end)
    require_fields(value["writerFence"], {
        "kind": r"(?:decommissioned|write-access-revoked)", "recordSha256": RAW_HASH,
    })
    return value, evidence_digest


@lru_cache(maxsize=1)
def postgres_admin_password():
    # Cache only for this read-only observer process, never on disk or in output.
    password = command(["podman", "secret", "inspect", "--showsecret", "--format",
                        "{{.SecretData}}", "codexia-postgres-admin-password"])[1]
    require(re.fullmatch(r"[a-fA-F0-9]{64}", password) is not None)
    return password


def sql(database, query):
    # Reviewed SQL only. The protected host socket is the sole management transport.
    require(database in ("postgres", "codexia"))
    env = os.environ.copy()
    env["PGPASSWORD"] = postgres_admin_password()
    env["PGOPTIONS"] = "-c default_transaction_read_only=on -c statement_timeout=10000"
    return command(["psql", "-X", "-qAtw", "-v", "ON_ERROR_STOP=1",
                    "-h", str(Path.home() / ".local/share/codexia-backup-postgres/socket"),
                    "-U", "codexia_admin", "-d", database],
                   stdin=query + "\n", env=env)[1]


def json_sql(database, query):
    return json.loads(sql(database, query))


def read_schema_fingerprint():
    fingerprint = json_sql("codexia", """SELECT to_json(COALESCE(substring(
        obj_description('public'::regnamespace, 'pg_namespace')
        from '^codexia-schema:(sha256:[a-f0-9]{64})$'), ''));""")
    require(isinstance(fingerprint, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", fingerprint))
    return fingerprint


def read_auth_schema_fingerprint(auth_query):
    definitions = sql("codexia", "BEGIN READ ONLY; SET LOCAL search_path TO codexia_auth; " + auth_query + "; COMMIT;").splitlines()
    return "sha256:" + hashlib.sha256(json.dumps(definitions, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def restored_owner_settings(auth_dir):
    owner = sql("codexia", """SELECT 'sha256:' || encode(sha256(convert_to(setup.owner_id::text,'UTF8')),'hex')
        FROM codexia_auth.owner_setup setup
        WHERE setup.id='first-owner' AND setup.consumed_at IS NOT NULL
          AND (SELECT count(*) FROM codexia_auth."user") = 1
          AND EXISTS (SELECT FROM codexia_auth."user" u JOIN codexia_auth."passkey" p ON p."userId"=u.id
            WHERE u.id=setup.owner_id);""")
    return read_staged_owner_settings(auth_dir, owner)


def read_staged_owner_settings(auth_dir, owner):
    require(re.fullmatch("sha256:" + RAW_HASH, owner))
    runtime_path = auth_dir / "runtime.env"
    runtime_info = metadata(runtime_path)
    require(runtime_info is not None and stat.S_IMODE(runtime_info.st_mode) == 0o600)
    runtime = private_text(runtime_path)
    subjects = [line.split("=", 1)[1] for line in runtime.splitlines()
                if line.startswith("CODEXIA_OAUTH_OWNER_SUBJECT=")]
    require(len(subjects) == 1 and "sha256:" + hashlib.sha256(subjects[0].encode()).hexdigest() == owner)
    return {"ownerBindingSha256": owner, "settingsSha256": hashlib.sha256(runtime.encode()).hexdigest()}


def machine_identity():
    machine = Path("/etc/machine-id").read_text().strip()
    require(re.fullmatch(r"[a-f0-9]{32}", machine))
    return hashlib.sha256(machine.encode()).hexdigest()


def assert_restored_target(record, database, host_id):
    target = record["target"]
    require(target["hostId"] == host_id and target["ledgerSha256"] == digest(database["schemaFingerprint"]))
    require(all(target[key] == database[key]
                for key in ("clusterId", "databaseOid", "ownerBindingSha256", "settingsSha256")))
    require(target["authSchemaSha256"] == database["authSchemaSha256"])


def assert_published_recovery(state_dir, record, evidence_digest, backend, system_evidence):
    """An already committed recovery is read-only evidence, not another clean restore."""
    published = read_protected_record(state_dir / "deployed-release.json")
    require(published is not None and backend["state"] == "running" and system_evidence["gateState"] == "open")
    value = published[0]
    writer = backend["writer"]
    require(matches_repository(value) and value["format"] == "codexia-push-deployment/v1" and
            value["recoveryOperationId"] == record["operationId"] and
            value["recoveryEvidenceSha256"] == evidence_digest and
            value["image"] == writer["image"] == record["release"]["image"] and
            value["identity"] == writer["identity"] and writer["identity"]["sourceSha"] == record["release"]["sourceSha"] and
            value["authMode"] == writer["authMode"] == "better-auth" and
            value["authSettingsSha256"] == record["target"]["settingsSha256"] and
            writer["settingsSha256"] == "sha256:" + record["target"]["settingsSha256"] and
            writer["ownerBindingSha256"] == record["target"]["ownerBindingSha256"])


# The rows backup.sh deletes before a restored database may be published.
REVOCABLE_ROWS_QUERY = """SELECT json_build_object(
    'sessions', (SELECT count(*) FROM codexia_auth.session),
    'consents', (SELECT count(*) FROM codexia_auth."oauthConsent"),
    'authorizationCodes',
    (SELECT count(*) FROM codexia_auth.verification WHERE value LIKE '{"type":"authorization_code",%'),
    'firstOwnerGrants',
    (SELECT count(*) FROM codexia_auth.verification WHERE identifier = 'codexia:first-owner-passkey:v1'),
    'ownerRecoveryGrants',
    (SELECT count(*) FROM codexia_auth.verification WHERE identifier LIKE 'codexia:owner-passkey-recovery:v1:%'),
    'accessTokens', (SELECT count(*) FROM codexia_auth."oauthAccessToken"),
    'refreshTokens', (SELECT count(*) FROM codexia_auth."oauthRefreshToken"),
    'mcpPermissions', (SELECT count(*) FROM codexia_auth.mcp_client_grant));"""


def require_revocation_complete(state_dir, record, observe_live=True):
    """Publication needs the restore evidence of this operation, database and release, and no revoked row left."""
    found = read_protected_record(state_dir / f"restore-{record['operationId']}.json")
    require(found is not None)
    evidence = found[0]
    bound = {
        "format": "codexia-restore-evidence/v1", "operationId": record["operationId"],
        "backupId": record["backup"]["id"], "artifactSha256": record["backup"]["manifestSha256"],
        "databaseFingerprint": record["backup"]["databaseFingerprint"],
        "clusterId": record["target"]["clusterId"], "databaseOid": record["target"]["databaseOid"],
        "releaseImage": record["release"]["image"],
    }
    require(isinstance(evidence, dict) and evidence.keys() == bound.keys() |
            {"quarantinedOid", "writerStoppedEvidenceSha256", "releaseLedger", "revoked", "retainedFingerprint"})
    require(all(evidence[key] == value for key, value in bound.items()))
    require(digest(evidence["releaseLedger"]) == record["target"]["ledgerSha256"])
    retained = evidence["retainedFingerprint"]
    require(isinstance(retained, str) and re.fullmatch(RAW_HASH, retained))
    if observe_live:
        remaining = json_sql("codexia", REVOCABLE_ROWS_QUERY)
        require(remaining.keys() == evidence["revoked"].keys() and all(count == 0 for count in remaining.values()))
    return retained


def require_recovery_worker_stopped():
    _, status = command(["systemctl", "--user", "show", "--property=LoadState",
                         "--property=UnitFileState", "--property=ActiveState",
                         "codexia-backup-executor.service"], (0, 4))
    fields = dict(line.split("=", 1) for line in status.splitlines() if "=" in line)
    require(fields.get("ActiveState") == "inactive" and
            (fields.get("LoadState") == "not-found" or fields.get("UnitFileState") in ("disabled", "masked")))


def verify_recovery_handoff(expected_digest, operation_id, image, source_sha, lock_fd):
    home = Path.home()
    state_dir = home / ".local/state/codexia-deploy"
    verify_host_lock(state_dir, lock_fd)
    evidence = read_recovery_handoff(state_dir)
    require(evidence is not None)
    record, evidence_digest = evidence
    require(evidence_digest == expected_digest and record["operationId"] == operation_id and
            record["release"]["image"] == image and record["release"]["sourceSha"] == source_sha)
    now = datetime.now(timezone.utc)
    require(datetime.fromisoformat(record["window"]["notBefore"]) <= now <=
            datetime.fromisoformat(record["window"]["notAfter"]))
    require_recovery_worker_stopped()
    publication_gate_closed()
    require(not legacy_tunnel_present(Path.home() / ".config/containers/systemd"))
    verify_secret_identities(record["target"]["secretSetSha256"], lock_fd)
    database = json_sql("codexia", """SELECT json_build_object('clusterId', system_identifier::text,
        'databaseOid', (SELECT oid::text FROM pg_database WHERE datname=current_database()))
        FROM pg_control_system();""")
    database["schemaFingerprint"] = read_schema_fingerprint()
    database["authSchemaSha256"] = read_auth_schema_fingerprint(os.environ["CODEXIA_AUTH_SCHEMA_QUERY"])
    database.update(restored_owner_settings(home / ".config/codexia-auth"))
    assert_restored_target(record, database, machine_identity())
    return {"databaseFingerprint": require_revocation_complete(state_dir, record)}


def read_owner_installation_intent(path, cluster):
    info = metadata(path)
    if info is None:
        return None
    require(stat.S_IMODE(info.st_mode) == 0o600)
    repository, repository_id, owner_id, system_id, database_oid, image = private_text(path).removesuffix("\n").split(":", 5)
    require(re.fullmatch(r"[1-9][0-9]*", repository_id) and re.fullmatch(r"[1-9][0-9]*", owner_id)
            and matches_repository({"repository": repository, "repositoryId": int(repository_id), "ownerId": int(owner_id)}))
    require(system_id == cluster["clusterId"] and database_oid == cluster["databaseOid"]
            and re.fullmatch(r"[1-9][0-9]{0,9}", database_oid) and re.fullmatch(full_image_pattern(), image))
    return {"clusterId": system_id, "databaseOid": database_oid, "image": image}


def user_exists(name):
    try:
        pwd.getpwnam(name)
        return True
    except KeyError:
        return False


def matches_repository(record):
    repository = os.environ.get("CODEXIA_TARGET_REPOSITORY", "")
    return (re.fullmatch(r"[A-Za-z0-9-]+/codexia", repository)
            and record.get("repository") == repository
            and type(record.get("repositoryId")) is int and record["repositoryId"] > 0
            and type(record.get("ownerId")) is int and record["ownerId"] > 0
            and str(record["repositoryId"]) == os.environ.get("CODEXIA_TARGET_REPOSITORY_ID")
            and str(record["ownerId"]) == os.environ.get("CODEXIA_TARGET_OWNER_ID"))


def observe_transaction(state_dir):
    require(metadata(state_dir / "backup-transaction") is None)
    # No retired operation can be interpreted or resumed by ordinary deployment.
    require(metadata(state_dir / "cutover-transaction.json") is None)
    path = state_dir / "deploy-transaction.json"
    if metadata(path) is not None:
        data = json.loads(private_text(path))
        if data.get("format") == "codexia-deploy-transaction/v1":
            raise ValueError("Legacy v1 Tunnel transaction requires protected recovery using the exact source revision that created it")
        require(matches_repository(data) and data.get("format") == "codexia-deploy-transaction/v2"
                and data.get("phase") in ("pending", "committed"))
        require(all(type(data.get(k)) is bool for k in
                    ("hadUnit", "gateWasOpen", "apiLinkCreated", "gateHeldForActivation", "releasePresent")))
        require(not (not data["hadUnit"] and data["gateWasOpen"]) and
                not (data["gateWasOpen"] and data["gateHeldForActivation"]))
        if "backupAttach" in data:
            attachment = data["backupAttach"]
            require(data["phase"] == "pending" and data["hadUnit"] and data["releasePresent"]
                    and not data["apiLinkCreated"] and not data["gateHeldForActivation"]
                    and not any(key in data for key in ("backupRunId", "schemaChange",
                                                        "recoveryOperationId", "recoveryEvidenceSha256"))
                    and isinstance(attachment, dict) and type(attachment.get("wasInstalled")) is bool
                    and isinstance(attachment.get("digest"), str) and re.fullmatch(RAW_HASH, attachment["digest"]))
        result = {"format": "codexia-deploy-transaction/v2", "phase": data["phase"], "sha256": digest(data)}
        change = data.get("schemaChange")
        if change is not None:
            # An interrupted approved schema change: its certified prior release is the retained rollback snapshot, and the
            # pre-change backup run is the one recorded before the DDL. Nothing here is a claim; the lifecycle re-proves it.
            require(data["phase"] == "pending" and data["hadUnit"] and isinstance(change, dict)
                    and re.fullmatch(r"sha256:" + RAW_HASH, change.get("from", ""))
                    and re.fullmatch(r"sha256:" + RAW_HASH, change.get("target", ""))
                    and re.fullmatch(full_image_pattern(), change.get("image", ""))
                    and re.fullmatch(r"sha256:" + RAW_HASH, change.get("stepsDigest", ""))
                    and re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", data.get("backupRunId", "")))
            snapshot = private_text(state_dir / "rollback-api.container").splitlines()
            images = [line[len("Image="):] for line in snapshot if line.startswith("Image=")]
            require(len(images) == 1 and re.fullmatch(full_image_pattern(), images[0]))
            result["schemaChange"] = {"from": change["from"], "target": change["target"],
                                      "stepsDigest": change["stepsDigest"],
                                      "image": change["image"], "priorImage": images[0],
                                      "backupRunId": data["backupRunId"]}
        return result
    # An orphan temporary journal is not proof of a clean slot. Rollback copies left by an interruption around the
    # journal are only classified and cleared by the lifecycle under the host lock, and only for an existing release;
    # a clean slot must have none.
    names = ["deploy-transaction.json.tmp", "deployed-release.json.tmp"]
    if metadata(state_dir / "deployed-release.json") is None:
        names += ["rollback-api.container", "rollback-release.json"]
    for name in names:
        require(metadata(state_dir / name) is None)
    return None


def require_no_legacy_history():
    """A retained pre-PostgreSQL history volume is unproven old data: stop read-only, never mount or delete it."""
    require(command(["podman", "volume", "exists", "codexia-history"], (0, 1))[0] == 1)


def authoring_empty():
    """Check only a positively observed unregistered or registered pre-activation checkpoint."""
    empty = sql("codexia", "SELECT NOT EXISTS (SELECT FROM public.project);")
    require(empty in ("t", "f"))
    return empty == "t"


def observe_database(volumes, containers, state_dir, auth_dir, writer, cluster_query, auth_query, volume_layout,
                     resume_clean=False, inspect_restored=False, held_from=None):
    if not volumes["codexia-postgres"]:
        require(not containers["codexia-db"])
        return {"state": "absent", "authState": "absent"}
    if not containers["codexia-db"]:
        return {"state": "pristine", "authState": "absent"} if volume_layout == "empty" else {"state": "unknown", "authState": "unknown"}
    if command(["podman", "inspect", "--format", "{{.State.Running}}", "codexia-db"])[1] != "true":
        return {"state": "unknown", "authState": "unknown"}
    cluster = json_sql("postgres", cluster_query)
    require(re.fullmatch(r"[1-9][0-9]{0,19}", cluster["clusterId"]))
    require(cluster["rolesValid"] and volume_layout == "ready")
    if not cluster["appExists"]:
        return {"state": "missing", "authState": "absent", "clusterId": cluster["clusterId"]}
    db = json_sql("codexia", """SELECT json_build_object(
        'schemaBindingExists', COALESCE(obj_description('public'::regnamespace, 'pg_namespace'), 'standard public schema') <> 'standard public schema'
          AND COALESCE(obj_description('public'::regnamespace, 'pg_namespace'), '') !~ '^codexia-schema-migrating:',
        'authExists', EXISTS (SELECT FROM pg_namespace WHERE nspname='codexia_auth'),
        'managedSchemas', (SELECT count(*) FROM pg_namespace
          WHERE nspname IN ('codexia_job_history','codexia_activity','codexia_speaker_state','codexia_backup')),
        'appRelations', (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast' AND c.relkind IN ('r','p','v','m','f','S'))) ;""")
    # A held schema change committed its steps without a receipt: the journal names the release it started from, and
    # the certification of the same steps is what proves the database, not this observation.
    interrupted = held_from is not None and not db["schemaBindingExists"] and db["appRelations"] > 0
    if not db["schemaBindingExists"] and not interrupted:
        require(not db["authExists"])
        pristine = db["appRelations"] == 0 and db["managedSchemas"] == 0
        if pristine and metadata(state_dir / "owner-setup.intent") is None:
            return {"state": "pristine", "authState": "absent", "clusterId": cluster["clusterId"]}
        # Even before the first DDL commit, a recorded installation binds this DB to its exact image.
        # An unbound database holding application objects otherwise remains interrupted/unexplained.
        require(re.fullmatch(r"[1-9][0-9]{0,9}", cluster["databaseOid"]))
        result = {"state": "pristine" if pristine else "unconverged", "clusterId": cluster["clusterId"], "databaseOid": cluster["databaseOid"],
                  "authState": "absent"}
        if (resume_clean and writer is None and not containers.get("codexia-api")
                and all(metadata(state_dir / name) is None for name in (
                    "owner-setup.installation", "owner-setup.promoted", "owner-setup.grant", "owner-setup.grant.pending"))):
            intent = read_owner_installation_intent(state_dir / "owner-setup.intent", cluster)
            if intent is not None:
                result["bootstrapIntent"] = intent
        if pristine and "bootstrapIntent" not in result:
            return {"state": "unknown", "authState": "unknown"}
        return result
    schema_fingerprint = held_from if interrupted else read_schema_fingerprint()
    require(re.fullmatch(r"[1-9][0-9]{0,9}", cluster["databaseOid"]))
    result = {"state": "initialized", "clusterId": cluster["clusterId"], "databaseOid": cluster["databaseOid"], "schemaFingerprint": schema_fingerprint,
              "authState": "unknown", "authSchemaSha256": None, "ownerBindingSha256": None}
    if not db["authExists"]:
        result["authState"] = "legacy" if writer and writer.get("authMode") == "legacy" else "absent"
        if (resume_clean and writer is None and not containers.get("codexia-api")
                and all(metadata(state_dir / name) is None for name in (
                    "owner-setup.installation", "owner-setup.promoted", "owner-setup.grant", "owner-setup.grant.pending"))):
            intent = read_owner_installation_intent(state_dir / "owner-setup.intent", cluster)
            if intent is not None:
                result["bootstrapIntent"] = intent
                result["authoringEmpty"] = authoring_empty()
        return result
    namespace = json_sql("codexia", """SELECT json_build_object(
        'empty', n.nspowner = (SELECT oid FROM pg_roles WHERE rolname='codexia_auth_runtime')
          AND EXISTS (SELECT FROM pg_roles r WHERE r.oid=n.nspowner AND r.rolcanlogin AND NOT r.rolsuper
            AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND NOT r.rolinherit AND NOT r.rolreplication
            AND NOT r.rolbypassrls)
          AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=n.nspowner OR roleid=n.nspowner)
          AND NOT EXISTS (SELECT FROM pg_default_acl WHERE defaclrole=n.nspowner)
          AND NOT EXISTS (SELECT FROM aclexplode(COALESCE(n.nspacl, acldefault('n',n.nspowner))) acl
            WHERE acl.grantee<>n.nspowner)
          AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.refclassid='pg_namespace'::regclass AND d.refobjid=n.oid)
          AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace=n.oid)
          AND NOT EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace=n.oid)
          AND NOT EXISTS (SELECT FROM pg_type t WHERE t.typnamespace=n.oid)
        ) FROM pg_namespace n WHERE n.nspname='codexia_auth';""")
    # A schema-only catalog checkpoint is valid only while the original install
    # intent and the clean setup slot are both positively observed under lock.
    if (namespace.get("empty") is True and resume_clean and writer is None and
            all(metadata(state_dir / name) is None for name in (
                "owner-setup.installation", "owner-setup.promoted", "owner-setup.grant",
                "owner-setup.grant.pending"))):
        intent = read_owner_installation_intent(state_dir / "owner-setup.intent", cluster)
        if intent is not None:
            result.update({"authState": "absent", "emptyAuthSchema": True,
                           "bootstrapIntent": intent, "authoringEmpty": authoring_empty()})
    # Use the owning auth-schema catalog query supplied by the checked-out source.
    # Hash its ordered text definitions locally; never emit them.
    result["authSchemaSha256"] = read_auth_schema_fingerprint(auth_query)
    if result.get("emptyAuthSchema") is True:
        return result
    if inspect_restored:
        require(writer is None)
        result.update(restored_owner_settings(auth_dir))
        result["authState"] = "ready"
        return result
    if writer and writer.get("authMode") == "better-auth":
        result.update(read_staged_owner_settings(auth_dir, writer["ownerBindingSha256"]))
        # Reuse the existing read-only Better Auth schema/client verifier in the
        # already running API container. Never start a setup or candidate image.
        status, _ = command(["podman", "exec", writer["containerId"], "node",
                             "/app/node_modules/@codexia/api/dist/verify-auth-clients.js"], (0, 1))
        result["authState"] = "ready" if status == 0 else "unknown"
        return result
    intent = read_owner_installation_intent(state_dir / "owner-setup.intent", cluster)
    marker = state_dir / "owner-setup.installation"
    marker_info = metadata(marker)
    has_marker = marker_info is not None
    if intent is None and not has_marker:
        # Never infer a usable owner from a schema alone. On the explicitly
        # requested adoption path, prove the same persisted owner, passkey and
        # runtime-settings binding required by isolated R3 restore.
        if (writer is None and os.environ.get("CODEXIA_OBSERVE_ADOPTION") == "true"
                and sql("codexia", "SELECT to_regclass('codexia_auth.owner_setup') IS NOT NULL;") == "t"):
            result.update(restored_owner_settings(auth_dir))
            result["authState"] = "ready"
        return result
    if has_marker:
        require(stat.S_IMODE(marker_info.st_mode) == 0o600 and private_text(marker).strip() == cluster["clusterId"])
    if intent is None:
        result["authState"] = "recovery"
        return result
    result["setupImage"] = intent["image"]
    if sql("codexia", "SELECT to_regclass('codexia_auth.owner_setup') IS NOT NULL;") != "t":
        return result
    owner = json_sql("codexia", """SELECT json_build_object(
        'grant', COALESCE(grant_id IS NOT NULL AND grant_digest IS NOT NULL
          AND expires_at > now() AND consumed_at IS NULL AND owner_id IS NULL, false),
        'hasGrant', grant_id IS NOT NULL,
        'expired', COALESCE(grant_id IS NOT NULL AND grant_digest ~ '^[a-f0-9]{64}$'
          AND expires_at <= now() AND consumed_at IS NULL AND owner_id IS NULL, false),
        'grantBinding', CASE WHEN grant_id IS NOT NULL
          THEN encode(sha256(convert_to(json_build_array(grant_id, extract(epoch FROM expires_at))::text,'UTF8')),'hex') END,
        'consumed', consumed_at IS NOT NULL,
        'pristine', NOT EXISTS (SELECT FROM codexia_auth."user")
          AND NOT EXISTS (SELECT FROM codexia_auth."account")
          AND NOT EXISTS (SELECT FROM codexia_auth."passkey")
          AND NOT EXISTS (SELECT FROM codexia_auth."session")
          AND NOT EXISTS (SELECT FROM codexia_auth."verification")
          AND NOT EXISTS (SELECT FROM codexia_auth."oauthClient"),
        'ownerCount', (SELECT count(*) FROM codexia_auth."user"),
        'ownerBinding', CASE WHEN EXISTS (SELECT FROM codexia_auth."user" u
          JOIN codexia_auth."passkey" p ON p."userId"=u.id WHERE u.id=owner_id)
          THEN 'sha256:' || encode(sha256(convert_to(owner_id::text,'UTF8')),'hex') END)
        FROM (SELECT 1) seed LEFT JOIN codexia_auth.owner_setup ON id='first-owner';""")
    require(isinstance(owner, dict))
    grant_binding = owner["grantBinding"]
    require((grant_binding is None and not owner["hasGrant"]) or
            (owner["hasGrant"] and isinstance(grant_binding, str) and re.fullmatch(r"[a-f0-9]{64}", grant_binding)))
    promotion_marker = state_dir / "owner-setup.promoted"
    promotion_info = metadata(promotion_marker)
    promoted = promotion_info is not None
    if promoted:
        require(has_marker and stat.S_IMODE(promotion_info.st_mode) == 0o600)
        promotion = private_text(promotion_marker)
        require(promotion == "activation-ready\n")
    require(metadata(state_dir / "owner-setup.grant") is None)
    result["ownerSetupCheckpoint"] = {
        "setupMarkerPresent": has_marker, "grantBindingSha256": grant_binding,
    }
    if not promoted and not owner["hasGrant"] and owner["pristine"]:
        result["authState"] = "pending"
        if resume_clean and has_marker:
            result["authoringEmpty"] = authoring_empty()
    elif owner["grant"] and not owner["consumed"] and owner["ownerCount"] == 0 and not promoted:
        result["authState"] = "pending" if has_marker else "recovery"
    elif owner["consumed"] and owner["ownerCount"] == 1 and owner["ownerBinding"]:
        require(has_marker)
        result["ownerBindingSha256"] = owner["ownerBinding"]
        result["authState"] = "unprepared"
        runtime = private_text(auth_dir / "runtime.env")
        subjects = [line.split("=", 1)[1] for line in runtime.splitlines()
                    if line.startswith("CODEXIA_OAUTH_OWNER_SUBJECT=")]
        if subjects or promoted:
            require(len(subjects) == 1 and "sha256:" + hashlib.sha256(subjects[0].encode()).hexdigest()
                    == owner["ownerBinding"])
            result["settingsSha256"] = hashlib.sha256(runtime.encode()).hexdigest()
        if promoted:
            # The marker is created only after the canonical prepare-activation
            # operation verifies owner and clients. Actual admission rechecks them.
            result["authState"] = "ready"
            if intent is not None:
                result["bootstrapIntent"] = intent
        if intent is not None and resume_clean:
            # The clean API slot and held host observation exclude ordinary writes during this check.
            # Only the authoring project's authoritative absence is needed for edge-only repair admission.
            result["bootstrapIntent"] = intent
            result["authoringEmpty"] = authoring_empty()
    else:
        result["authState"] = "recovery"
        # Only an expired, unused grant of this installation can be reissued; every other state stays unexplained.
        if has_marker and not promoted and owner["expired"] and owner["ownerCount"] == 0:
            result["ownerGrant"] = "expired"
    return result


def observe_setup_backend(setup_unit, container, database):
    # The active setup unit already matches the private template. That alone is not
    # enough: bind its image to the observed DB installation intent before reporting setup.
    images = [line.removeprefix("Image=") for line in setup_unit.splitlines() if line.startswith("Image=")]
    if len(images) != 1 or not re.fullmatch(full_image_pattern(), images[0]) or images[0] != database.get("setupImage"):
        return {"state": "unknown"}
    if container:
        if len(container) != 3 or container[2] != images[0] or container[1] not in ("true", "false"):
            return {"state": "unknown"}
        if container[1] == "true":
            return {"state": "setup", "containerSha256": digest(container)}
    # A valid unit without a running container is an eligible setup-only restart,
    # never evidence that the grant is currently published.
    return {"state": "setup", "unitSha256": digest(setup_unit)}


def initial_reset_binding(home):
    """Positive evidence of a disposable, never-activated installation only."""
    state = home / ".local/state/codexia-deploy"
    auth = home / ".config/codexia-auth"
    units = home / ".config/containers/systemd"
    gate = publication_gate_state()
    require(gate in ("open", "closed"))
    require_recovery_worker_stopped()
    require(not legacy_tunnel_present(units))
    require(observe_transaction(state) is None and not any(metadata(state / name) is not None for name in (
        "deployed-release.json", "deployed-release.json.tmp", "rollback-api.container",
        "rollback-release.json", "deploy-transaction.json.tmp", "recovery-handoff.json")))
    require(not any(state.glob("restore-*.json")) and
            metadata(home / ".config/codexia-backup/executor.json") is None and
            metadata(units / "default.target.wants/codexia-api.service") is None)
    cluster = json_sql("codexia", """SELECT json_build_object('clusterId', system_identifier::text,
        'databaseOid', (SELECT oid::text FROM pg_database WHERE datname=current_database()))
        FROM pg_control_system();""")
    require(re.fullmatch(r"[1-9][0-9]{0,19}", cluster["clusterId"]))
    intent = read_owner_installation_intent(state / "owner-setup.intent", cluster)
    require(intent is not None)
    # No application payload, including independent module and backup records.
    # The schema comment, not a table, records the application migration binding.
    # Do not infer emptiness from absence of projects alone.
    sql("codexia", """DO $empty$
    DECLARE relation record; populated boolean;
    BEGIN
      -- Ordinary OAuth/MCP use is not first-owner enrollment. Check any existing
      -- table by catalog, including interrupted/older partial Auth schemas.
      FOR relation IN SELECT n.nspname, c.relname, c.relkind
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='codexia_auth'
          AND c.relname IN ('oauthAccessToken','oauthRefreshToken','oauthConsent','mcp_client_grant','verification')
          AND c.relkind IN ('r','p','m','f')
      LOOP
        IF relation.relkind = 'f' THEN RAISE EXCEPTION 'Unknown Auth table'; END IF;
        IF relation.relname = 'verification' THEN
          EXECUTE $query$SELECT EXISTS (SELECT FROM codexia_auth.verification
            WHERE value LIKE '{"type":"authorization_code",%' OR identifier LIKE 'codexia:owner-passkey-recovery:v1:%')$query$
            INTO populated;
        ELSE
          EXECUTE format('SELECT EXISTS (SELECT FROM %I.%I)', relation.nspname, relation.relname)
            INTO populated;
        END IF;
        IF populated THEN RAISE EXCEPTION 'Ordinary Auth credentials exist'; END IF;
      END LOOP;
      IF EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_'
                 AND nspname NOT IN ('information_schema','public','codexia_auth',
                   'codexia_job_history','codexia_activity','codexia_speaker_state','codexia_backup')) THEN
        RAISE EXCEPTION 'Unknown application schema';
      END IF;
      FOR relation IN SELECT n.nspname, c.relname, c.relkind
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema','codexia_auth')
          AND c.relkind IN ('r','p','m','f')
      LOOP
        IF relation.relkind = 'f' THEN RAISE EXCEPTION 'Foreign application table'; END IF;
        IF relation.nspname = 'codexia_backup' AND relation.relname = 'state' THEN
          -- The owning initializer inserts this singleton before backup is enabled.
          -- Any retained settings, status, key, revision or heartbeat blocks disposal.
          EXECUTE 'SELECT EXISTS (SELECT FROM codexia_backup.state t WHERE to_jsonb(t) <>
            ''{"singleton":true,"draft_revision":null,"active_revision":null,"applied_at":null,
              "executor_seen_at":null,"executor_key_ids":[],"executor_operator_origin":null,
              "run_executor_enabled":false,"active_usable":false,"active_health":"unknown"}''::jsonb)'
            INTO populated;
        ELSE
          EXECUTE format('SELECT EXISTS (SELECT FROM %I.%I)', relation.nspname, relation.relname)
            INTO populated;
        END IF;
        IF populated THEN RAISE EXCEPTION 'Application data exists'; END IF;
      END LOOP;
    END $empty$;""")
    unit = units / "codexia-api.container"
    _, running = command(["systemctl", "--user", "show", "--property=LoadState,ActiveState,SourcePath",
                          "codexia-api.service"], (0, 4))
    properties = dict(line.split("=", 1) for line in running.splitlines() if "=" in line)
    require("LoadState" in properties and "ActiveState" in properties)
    has_container = command(["podman", "container", "exists", "codexia-api"], (0, 1))[0] == 0
    slot = None
    container_binding = None
    if metadata(unit) is not None:
        setup = private_text(unit)
        require(setup == private_text(auth / "owner-setup.container") and
                "Environment=CODEXIA_AUTH_MODE=setup-only" in setup.splitlines() and
                "ContainerName=codexia-api" in setup.splitlines())
        info = command(["podman", "inspect", "--format", "{{.Id}} {{.State.Running}} {{.ImageName}}",
                        "codexia-api"])[1].split() if has_container else []
        require(observe_setup_backend(setup, info, {"setupImage": intent["image"]})["state"] == "setup")
        if has_container:
            require(command(["podman", "inspect", "--format",
                '{{range .Config.Env}}{{if eq . "CODEXIA_AUTH_MODE=setup-only"}}true{{end}}{{end}}',
                "codexia-api"])[1] == "true")
        require(properties["LoadState"] == "not-found" or properties.get("SourcePath") == str(unit))
        slot = digest(setup)
        container_binding = digest(info) if info else None
    else:
        require(not has_container and properties["LoadState"] == "not-found" and properties["ActiveState"] == "inactive")
    require(gate == "closed" or (slot is not None and has_container and info[1] == "true"))
    # Bind current enrollment/grant/passkey rows without exposing their values.
    auth_rows = sql("codexia", r"""SELECT format(
      'SELECT %L || chr(58) || encode(sha256(convert_to(COALESCE(string_agg(to_jsonb(t)::text, chr(10)
      ORDER BY to_jsonb(t)::text), chr(10)), ''UTF8'')), ''hex'') FROM %I.%I t',
      c.relname, n.nspname, c.relname)
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='codexia_auth' AND c.relkind IN ('r','p','m')
      ORDER BY c.relname
      \gexec""")
    return {"hostId": machine_identity(), **intent, "setupSlot": slot,
            "setupContainer": container_binding, "gateState": gate, "authRowsSha256": digest(auth_rows.splitlines())}


def observe():
    facts = json.loads(os.environ["CODEXIA_INSPECT_FACTS"])
    writer = json.loads(os.environ["CODEXIA_WRITER_OBSERVATION"])
    host_id = machine_identity()
    base = {"format": "codexia-lifecycle-host/v1", "hostId": host_id, "M": "ready"}
    if not facts["accountPresent"]:
        # Account absence alone cannot establish an empty installation.
        require(not user_exists("codexia"))
        require(metadata(Path("/home/codexia")) is None)
        return {**base, "H": "absent", "database": {"state": "absent", "authState": "absent"},
                "backend": {"state": "absent"}, "transaction": None, "topology": {"accountPresent": False}}
    account = pwd.getpwnam("codexia")
    require(account.pw_uid == os.getuid() and account.pw_uid > 0 and account.pw_dir == os.environ["HOME"])
    home = Path(account.pw_dir)
    state_dir = home / ".local/state/codexia-deploy"
    auth_dir = home / ".config/codexia-auth"
    units = home / ".config/containers/systemd"
    system_evidence = system_unit_evidence(facts["systemUnits"])
    lock = state_dir / "host.lock"
    lock_info = metadata(lock)
    lock_handle = None
    try:
        if lock_info is not None:
            require(stat.S_ISREG(lock_info.st_mode) and lock_info.st_uid == os.getuid())
            lock_handle = lock.open("rb")
            if not engine_holds_lock(lock):
                fcntl.flock(lock_handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
        transaction = observe_transaction(state_dir)
        residues = [units / "codexia-api.container", units / "default.target.wants/codexia-api.service",
                    state_dir / "deployed-release.json"]
        # The activation symlink is expected on an installed system; presence is
        # enough to rule out a clean slot, and its target is checked by writer observation.
        residue = any(os.path.lexists(p) for p in residues)
        deployed_release = residues[2]
        if metadata(deployed_release) is not None:
            record = json.loads(private_text(deployed_release), object_pairs_hook=no_duplicate_keys)
            require(isinstance(record, dict) and record.get("format") == "codexia-push-deployment/v1"
                    and re.fullmatch(full_image_pattern(), record.get("image", "")))
            if any(key in record for key in ("repository", "repositoryId", "ownerId")):
                require(matches_repository(record))
        storage = home / ".local/share/containers/storage"
        store = metadata(storage)
        require((store is not None) == facts["storagePresent"])
        if store is None:
            require(not residue and transaction is None and
                    all(metadata(p) is None for p in (state_dir / "owner-setup.installation",
                                                      state_dir / "owner-setup.intent",
                                                      auth_dir / "runtime.env")))
            return {**base, "H": "partial", "database": {"state": "absent", "authState": "absent"},
                    "backend": {"state": "absent"}, "transaction": None,
                    "topology": {"accountPresent": True, "storagePresent": False, "hostReady": facts["hostReady"],
                                 "systemUnits": system_evidence}}
        require(stat.S_ISDIR(store.st_mode))
        require(command(["podman", "info", "--format", "{{.Host.Security.Rootless}}"])[1] == "true")

        def existence(kind, names):
            return {name: command(["podman", kind, "exists", name], (0, 1))[0] == 0 for name in names}

        networks = existence("network", ("codexia", "codexia-data"))
        volumes = existence("volume", ("codexia-postgres", "codexia-data"))
        require_no_legacy_history()
        secrets = existence("secret", BASE_SECRETS)
        containers = existence("container", ("codexia-db", "codexia-api"))
        legacy_tunnel = legacy_tunnel_present(units)
        if not lock_handle:
            require(not containers["codexia-api"] and not residue and transaction is None)
        drift = False
        unit_hashes = {}
        for name, expected in facts["quadlets"].items():
            path = units / name
            if metadata(path) is not None:
                actual = hashlib.sha256(private_text(path).encode()).hexdigest()
                unit_hashes[name] = actual
                drift |= actual != expected
        network_hashes = {}
        volume_hashes = {}
        container_hashes = {}
        for name, exists in networks.items():
            if exists:
                detail = command(["podman", "network", "inspect", "--format",
                                  "{{.Name}}|{{.Driver}}|{{.Internal}}", name])[1]
                drift |= detail != name + "|bridge|" + ("true" if name == "codexia-data" else "false")
                network_hashes[name] = digest(command(["podman", "network", "inspect", "--format", "{{.ID}}", name])[1])
        for name, exists in volumes.items():
            if exists:
                detail = command(["podman", "volume", "inspect", "--format", "{{.Name}}|{{.Mountpoint}}", name])[1]
                volume_hashes[name] = digest(detail)
                drift |= not detail.startswith(name + "|/")
        secret_hashes = secret_identities()
        for name, exists in containers.items():
            if exists:
                container_hashes[name] = digest(command(["podman", "inspect", "--format",
                    "{{.Id}} {{.State.Running}} {{.Image}}", name])[1])
        topology = {"accountPresent": True, "storagePresent": True, "hostReady": facts["hostReady"], "uid": account.pw_uid,
                    "gid": account.pw_gid, "networks": networks, "volumes": volumes,
                    "secrets": secrets, "containers": containers, "baseEvidence": facts["baseEvidence"],
                    "systemUnits": system_evidence, "legacyTunnelPresent": legacy_tunnel,
                    "unitHashes": unit_hashes, "networkHashes": network_hashes, "volumeHashes": volume_hashes,
                    "secretHashes": secret_hashes, "containerHashes": container_hashes}
        # Reuse the already validated full-writer observation rather than
        # inferring authentication or a release identity from a container name.
        full = writer.get("writer") if writer and writer.get("hostId") == host_id else None
        setup_file = auth_dir / "owner-setup.container"
        setup_unit = None
        if metadata(residues[0]) is not None and metadata(setup_file) is not None and not any(
                os.path.lexists(p) for p in residues[1:]):
            unit = private_text(residues[0])
            if "Environment=CODEXIA_AUTH_MODE=setup-only" in unit.splitlines() and unit == private_text(setup_file):
                setup_unit = unit
        backend = {"state": "unknown"}
        setup_container = None
        held_change = transaction and transaction.get("schemaChange")
        if held_change:
            # Held by an interrupted schema change: publication closed, the writer stopped and the prior release retained.
            _, active = command(["systemctl", "--user", "is-active", "codexia-api.service"], (0, 3, 4))
            info = (command(["podman", "inspect", "--format", "{{.Id}} {{.State.Running}} {{.ImageName}}",
                             "codexia-api"])[1].split() if containers["codexia-api"] else [])
            require(system_evidence["gateState"] == "closed" and active.strip() not in ("active", "activating", "reloading")
                    and (not info or (len(info) == 3 and info[1] == "false")))
            backend = {"state": "held", "priorImage": held_change["priorImage"]}
        elif containers["codexia-api"]:
            info = command(["podman", "inspect", "--format",
                            "{{.Id}} {{.State.Running}} {{.ImageName}}", "codexia-api"])[1].split()
            require(len(info) == 3)
            if full and info == [full["containerId"], "true", full["image"]]:
                backend = {"state": "running", "writer": full}
            elif setup_unit:
                setup_container = info
            else:
                backend = {"state": "fault"} if info[1] == "false" else {"state": "unknown"}
        elif setup_unit:
            setup_container = []
        elif residue:
            backend = {"state": "fault"}
        else:
            code, unit_state = command(["systemctl", "--user", "show",
                "--property=LoadState,ActiveState", "codexia-api.service"], (0, 4))
            if set(unit_state.splitlines()) == {"LoadState=not-found", "ActiveState=inactive"}:
                backend = {"state": "absent"}
        recovery = None
        observe_restore = transaction is None and os.environ.get("CODEXIA_OBSERVE_RECOVERY") == "true"
        observe_adoption = transaction is None and os.environ.get("CODEXIA_OBSERVE_ADOPTION") == "true"
        clean_restore = bool(lock_handle is not None and backend["state"] == "absent" and not residue and
                             not containers["codexia-api"] and not legacy_tunnel)
        if observe_restore:
            recovery = read_recovery_handoff(state_dir)
        if observe_adoption:
            require(clean_restore and not observe_restore)
            publication_gate_closed()
        if recovery is not None:
            if clean_restore:
                require_recovery_worker_stopped()
                publication_gate_closed()
            else:
                # Re-observation after a successful publication uses its durable operation binding.
                # The protected handoff remains immutable; a running writer without that exact binding is not admitted.
                assert_published_recovery(state_dir, *recovery, backend, system_evidence)
            require(set(BASE_SECRETS + AUTH_SECRETS).issubset(secret_hashes) and
                    digest(secret_hashes) == recovery[0]["target"]["secretSetSha256"])
        database = observe_database(volumes, containers, state_dir, auth_dir, full,
                                    os.environ["CODEXIA_POSTGRES_CLUSTER_QUERY"],
                                    os.environ["CODEXIA_AUTH_SCHEMA_QUERY"], facts["volumeLayout"],
                                    resume_clean=not observe_restore and lock_handle is not None and transaction is None and
                                    backend.get("state") == "absent" and not residue and
                                    not containers["codexia-api"],
                                    inspect_restored=observe_restore and clean_restore,
                                    held_from=(transaction or {}).get("schemaChange", {}).get("from"))
        if setup_container is not None:
            backend = observe_setup_backend(setup_unit, setup_container, database)
        if database["state"] in ("missing", "absent"):
            # Verify the canonical residual slot independently of old DB health.
            if containers["codexia-api"]:
                require(re.fullmatch(full_image_pattern(), info[2]))
                if metadata(residues[0]) is not None:
                    lines = private_text(residues[0]).splitlines()
                    require("ContainerName=codexia-api" in lines and "Image=" + info[2] in lines)
            if backend["state"] != "absent":
                if not residue and not containers["codexia-api"]:
                    # An interrupted reset may have removed the Quadlet before reload.
                    _, source = command(["systemctl", "--user", "show", "--property=SourcePath", "--value", "codexia-api.service"], (0, 4))
                    require(source == str(residues[0]))
                backend = {"state": "fault", "databaseAbsent": True}
        elif full:
            require(database.get("clusterId") == writer["database"]["clusterId"])
        base_unknown = facts["baseDrift"] or legacy_tunnel
        connector_ready = bool(system_evidence["unitsMatch"] and system_evidence["connectorActive"] and system_evidence["connectorReady"])
        gate_ready = system_evidence["gateState"] == "closed" or (connector_ready and system_evidence["gateState"] == "open")
        # Everything the host stage owns except the management connector, which the `connector` stage installs
        # only after the approved Cloudflare IaC produced its credential.
        core_ready = bool(facts["hostReady"] and gate_ready and all(networks.values()) and all(volumes.values())
                          and all(secrets.values()) and containers["codexia-db"] and facts["baseEvidence"]["database"]
                          and set(unit_hashes) == set(facts["quadlets"]))
        h = "drift" if drift or system_evidence["unitsDrift"] else "unknown" if base_unknown else "ready" if core_ready and connector_ready else "partial"
        topology["hostReadyExceptConnector"] = core_ready and not drift and not system_evidence["unitsDrift"] and not base_unknown
        result = {**base, "H": h, "database": database, "backend": backend,
                  "transaction": transaction, "topology": topology}
        if (os.environ.get("CODEXIA_OBSERVE_INITIAL_RESET") == "true" and lock_handle is not None
                and transaction is None and not recovery and h in ("ready", "partial")
                and backend["state"] in ("absent", "setup") and system_evidence["gateState"] in ("closed", "open")
                and metadata(state_dir / "owner-setup.intent") is not None
                and database["state"] in ("pristine", "initialized", "unconverged")
                and (database["authState"] in ("absent", "pending", "unprepared", "ready") or database.get("ownerGrant") == "expired")):
            try:
                result["initialReset"] = initial_reset_binding(home)
            except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
                # Ordinary observation remains independent; absence of positive proof never authorizes reset.
                pass
        if recovery is not None:
            record, evidence_digest = recovery
            require(h == "ready" and database["state"] == "initialized" and database["authState"] == "ready")
            assert_restored_target(record, database, host_id)
            if clean_restore:
                # Only the unpublished path may authorize a new operation. A committed operation does not
                # revoke legitimate post-publication sessions or require a still-open approval window.
                require(datetime.fromisoformat(record["window"]["notBefore"]) <= datetime.now(timezone.utc) <=
                        datetime.fromisoformat(record["window"]["notAfter"]))
            require_revocation_complete(state_dir, record, observe_live=clean_restore)
            result["recovery"] = {"operationId": record["operationId"], "evidenceSha256": evidence_digest,
                                  "release": record["release"], "window": record["window"]}
        return result
    finally:
        if lock_handle is not None:
            lock_handle.close()


if __name__ == "__main__":
    try:
        if sys.argv[1:2] == ["verify-secret-identities"]:
            require(len(sys.argv) == 3)
            verify_secret_identities(sys.argv[2], 9)
            sys.exit(0)
        if sys.argv[1:2] == ["verify-recovery-handoff"]:
            require(len(sys.argv) == 6)
            print(json.dumps(verify_recovery_handoff(*sys.argv[2:], lock_fd=9), separators=(",", ":")))
            sys.exit(0)
        require(len(sys.argv) == 1)
        result = observe()
        result["observedAt"] = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        print(json.dumps(result, separators=(",", ":")))
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        # Neither raw SQL error, arbitrary file content nor subprocess output
        # may escape this observer.
        print("Lifecycle host observation could not be verified", file=__import__("sys").stderr)
        raise SystemExit(1)
