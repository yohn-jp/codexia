"""Exercise the owner setup host checkpoints without production credentials."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest


IMAGE = "ghcr.io/yohn-jp/codexia-backend@sha256:" + "a" * 64
OWNER = "048058ad-f594-4fe4-bf67-f5793f99f0ce"
SCRIPT = Path(__file__).with_name("owner-setup.sh")
AUTH_BOOTSTRAP = Path(__file__).with_name("provision-auth-database.sh")
LEDGER = "sha256:" + "b" * 64
BINDING = "a" * 64


class OwnerSetupTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.home = Path(self.scratch.name)
        self.state = self.home / ".local/state/codexia-deploy"
        self.config = self.home / ".config/codexia-auth"
        self.units = self.home / ".config/containers/systemd"
        self.bin = self.home / ".local/bin"
        for directory in (self.state, self.config, self.units, self.bin):
            directory.mkdir(parents=True)
        self.state.chmod(0o700)
        self.runtime = self.config / "runtime.env"
        self.private_file(self.runtime, "CODEXIA_PUBLIC_ORIGIN=https://setup.example.test\n")
        self.private_file(self.config / "owner-setup.container", f"Image={IMAGE}\n")
        self.private_file(self.state / "owner-setup.installation", "123\n")
        self.private_file(self.state / "owner-setup.intent", f"yohn-jp/codexia:401:502:123:456:{IMAGE}\n")
        self.unit = self.units / "codexia-api.container"
        self.trace = self.home / "trace"
        self.gate_state = self.home / "gate-state"
        self.gate_state.write_text("closed\n")
        self.environment = {
            **os.environ, "CODEXIA_IMAGE_REPOSITORY": "ghcr.io/yohn-jp/codexia-backend",
            "CODEXIA_TARGET_REPOSITORY": "yohn-jp/codexia", "CODEXIA_TARGET_REPOSITORY_ID": "401",
            "CODEXIA_TARGET_OWNER_ID": "502", "HOME": str(self.home),
            "PATH": f"{self.bin}:/usr/bin:/bin:{os.environ.get('PATH', '')}",
            "TRACE": str(self.trace), "OWNER": OWNER, "DESCRIPTION": json.dumps({"state": "BLOCKED"}),
            "CODEXIA_OWNER_SETUP_DIGEST": "d" * 64, "GRANT_BINDING": BINDING, "GATE_STATE_FILE": str(self.gate_state),
        }
        self.executable("podman", r'''#!/usr/bin/env bash
set -eu
case "$1" in
    secret)
        if [[ "$2" == exists ]]; then exit 1; fi
        if [[ "$2" == inspect && "$3" == --showsecret ]]; then
            printf '%064d\n' 1
            exit 0
        fi
        [[ "$2" == inspect ]] && shift 2
        python3 -c 'import json, sys; print(json.dumps([{"ID": name + "-id", "Spec": {"Name": name}} for name in sys.argv[1:]]))' "$@"
        ;;
    exec)
        if [[ "$2" == codexia-api ]]; then
            echo probe >>"$TRACE"
            exit "${PROBE_STATUS:-0}"
        fi
        case "${*: -1}" in
            *pg_database*) printf '%s\n' '123:456' ;;
            *json_build_array*)
                if [[ "${*: -1}" != *"expires_at > now()"* || "${GRANT_LIVE:-t}" == t ]]; then
                    printf '%s\n' "${GRANT_BINDING:-}"
                fi
                ;;
            *) printf '%s\n' "${GRANT_LIVE:-t}" ;;
        esac
        ;;
    run)
        if [[ "${*: -2:1}" == --replace-explicitly-approved ]]; then
            [[ "$(cat)" == "$CODEXIA_OWNER_SETUP_DIGEST" ]] || exit 35
            echo replaced >>"$TRACE"
            printf '%s\n' replacement-grant
            exit 0
        fi
        case "${*: -1}" in
            --describe) printf '%s\n' "$DESCRIPTION" ;;
            --issue-new-approved) [[ "$(cat)" == "$CODEXIA_OWNER_SETUP_DIGEST" ]] || exit 35; echo issued >>"$TRACE"; printf '%s\n' fixture-grant ;;
            --prepare-activation) echo prepared >>"$TRACE"; printf '%s\n' "$OWNER" ;;
            */verify-auth-clients.js) echo verified >>"$TRACE" ;;
            --apply) echo migrated >>"$TRACE" ;;
            *) exit 70 ;;
        esac ;;
    *) exit 70 ;;
esac
''')
        self.executable("psql", r'''#!/usr/bin/env bash
set -eu
[[ "${PGPASSWORD:-}" =~ ^[a-fA-F0-9]{64}$ ]] || exit 94
[[ "$*" == *codexia-backup-postgres/socket* ]] || exit 95
case "${*: -1}" in
    *pg_database*) printf '%s\n' '123:456' ;;
    *json_build_array*)
        if [[ "${*: -1}" != *"expires_at > now()"* || "${GRANT_LIVE:-t}" == t ]]; then
            printf '%s\n' "${GRANT_BINDING:-}"
        fi
        ;;
    *) printf '%s\n' "${GRANT_LIVE:-t}" ;;
esac
''')
        self.executable("python3", f'#!/usr/bin/env bash\nexec {sys.executable!r} "$@"\n')
        self.executable("systemctl", '#!/usr/bin/env bash\necho "$*" >>"$TRACE"\n'
                        'if [[ "$*" == "is-active codexia-cloudflared.service" ]]; then echo active; fi\n')
        self.executable("curl", '#!/usr/bin/env bash\necho "curl $*" >>"$TRACE"\nprintf 200\n')
        self.executable("sudo", '#!/usr/bin/env bash\necho "sudo $*" >>"$TRACE"\n'
                        '[[ "$1" == -n && "$2" == /usr/local/sbin/codexia-api-gate ]] || exit 90\n'
                        'case "$3" in\n'
                        ' status) cat "$GATE_STATE_FILE";;\n'
                        ' close) printf "closed\\n" >"$GATE_STATE_FILE";;\n'
                        ' open) printf "open\\n" >"$GATE_STATE_FILE";;\n'
                        ' *) exit 91;;\n'
                        'esac\n')
        self.executable("codexia-require-clean-api-target", '#!/usr/bin/env bash\necho clean >>"$TRACE"\n')

    def test_private_auth_staging_keeps_local_guards_without_starting_connector(self):
        guard = Path(__file__).with_name("require-clean-api-target.mjs")
        self.executable("systemctl", '#!/usr/bin/env bash\necho "$*" >>"$TRACE"\n'
                        'if [[ "$1" == is-active ]]; then printf "inactive\\n"; exit 3; fi\n'
                        'printf "LoadState=not-found\\nActiveState=inactive\\n"; exit 4\n')
        self.executable("podman", '#!/usr/bin/env bash\n[[ "$1 $2" == "container exists" ]] && exit 1\nexit 90\n')

        def check(*args):
            return subprocess.run(["node", str(guard), *args], env=self.environment,
                                  text=True, capture_output=True, check=False)

        strict = check()
        self.assertNotEqual(strict.returncode, 0)
        self.assertIn("requires the independent host Cloudflare connector", strict.stderr)
        self.trace.write_text("")
        private = check("--private-auth-before-connector")
        self.assertEqual(private.returncode, 0, private.stderr)
        self.assertNotIn("is-active", self.trace.read_text())
        self.assertNotEqual(check("--unexpected").returncode, 0)
        self.gate_state.write_text("open\n")
        self.assertIn("publication gate to be closed", check("--private-auth-before-connector").stderr)
        self.gate_state.write_text("closed\n")
        self.unit.symlink_to(self.home / "missing-unit")
        self.assertIn("initial", check("--private-auth-before-connector").stderr.lower())

    def executable(self, name, content):
        path = self.bin / name
        path.write_text(content)
        path.chmod(0o700)

    @staticmethod
    def private_file(path, content):
        path.write_text(content)
        path.chmod(0o600)

    def mock_host_postgres_socket(self):
        """Expose a disposable AF_UNIX endpoint for the real socket-existence guard."""
        directory = self.home / ".local/share/codexia-backup-postgres/socket"
        directory.mkdir(parents=True, exist_ok=True)
        endpoint = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        endpoint.bind(str(directory / ".s.PGSQL.5432"))
        self.addCleanup(endpoint.close)

    def run_setup(self, operation, *args):
        return subprocess.run(["bash", str(SCRIPT), operation, IMAGE, *args], env=self.environment,
                              text=True, capture_output=True, check=False)

    def test_locked_application_resume_rejects_changed_binding_or_ledger(self):
        self.mock_host_postgres_socket()
        self.executable("psql", r'''#!/usr/bin/env bash
set -eu
[[ "$*" == *'-h '* ]] || exit 71
query=$(cat)
[[ "$query" == *pg_control_system* && "$query" == *codexia_auth* &&
   "$query" == *"NOT EXISTS"* ]] || exit 72
printf '%s\n' "${LIVE_DATABASE:-123:456}"
''')
        self.executable("podman", r'''#!/usr/bin/env bash
set -eu
case "$1" in
    secret)
        [[ "$2" == inspect && "$3" == --showsecret && "$4" == --format ]] || exit 71
        printf '%064d\n' 1
        ;;
    run)
        [[ "${*: -2:1}" == require-resumable && "${*: -1}" == "$LEDGER" ]] || exit 73
        echo ledger >>"$TRACE"
        exit "${LEDGER_STATUS:-0}"
        ;;
    *) exit 74 ;;
esac
''')
        (self.state / "owner-setup.installation").unlink()
        intent = self.state / "owner-setup.intent"
        self.private_file(intent, f"yohn-jp/codexia:401:502:123:456:{IMAGE}\n")
        self.environment["LEDGER"] = LEDGER
        lock = self.state / "host.lock"

        def verify():
            return subprocess.run(
                ["bash", str(AUTH_BOOTSTRAP), "verify-bootstrap-resume", str(lock), IMAGE, "123:456", LEDGER],
                env=self.environment, text=True, capture_output=True, check=False,
            )

        with lock.open("w") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertNotEqual(verify().returncode, 0)
            self.assertFalse(self.trace.exists())
        self.environment["LIVE_DATABASE"] = "123:654"
        result = verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("current database", result.stderr)
        self.assertEqual(self.trace.read_text().splitlines(), ["clean"])
        self.environment["LIVE_DATABASE"] = "123:456"
        self.environment["LEDGER_STATUS"] = "1"
        self.assertNotEqual(verify().returncode, 0)
        self.assertIn("ledger", self.trace.read_text())
        self.environment["LEDGER_STATUS"] = "0"
        result = verify()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_prepared_candidate_rebind_preserves_db_and_atomically_changes_only_intent(self):
        self.mock_host_postgres_socket()
        new_image = IMAGE.replace("a" * 64, "f" * 64)
        intent = self.state / "owner-setup.intent"
        old = intent.read_bytes()
        marker = self.state / "owner-setup.installation"
        lock = self.state / "host.lock"
        self.private_file(lock, "")
        self.environment.update({
            "CODEXIA_HOST_LOCK_HOLDER_PID": str(os.getpid()),
            "CODEXIA_HOST_LOCK_VERIFIER": str(SCRIPT.with_name("host-lock-held.py")),
            "CODEXIA_PRIVATE_AUTH_BEFORE_CONNECTOR": "1", "LEDGER": LEDGER,
        })
        self.executable("psql", r'''#!/usr/bin/env bash
set -eu
query=$(cat)
if [[ "$query" == *pg_control_system* ]]; then
    [[ "$query" == *public.project* ]] || exit 70
    if [[ "${PREPARED_CHECKPOINT:-pending}" == pending ]]; then
        [[ "$query" == *codexia_auth.owner_setup* && "$query" == *grant_digest* ]] || exit 70
    fi
    printf '%s\n' "${LIVE_DATABASE:-123:456}"
elif [[ "$query" != *"DO "* ]]; then exit 71
fi
''')
        self.executable("podman", r'''#!/usr/bin/env bash
set -eu
case "$1" in
    secret) printf '%064d\n' 1 ;;
    run) if [[ "${*: -1}" == *authCatalog* ]]; then printf '%s\n' '{"files":{},"authCatalog":true}'; exit 0; fi
        if [[ "${*: -2:1}" == maintain ]]; then
            [[ "${*: -1}" == "$CODEXIA_PREPARED_MIGRATION_DIGEST" ]] || exit 70
            cat >/dev/null; echo maintained >>"$TRACE"; exit "${MAINTENANCE_STATUS:-0}"
        fi
        [[ "${*: -3:1}" == verify-prepared && "${*: -2:1}" == "$LEDGER" && "${*: -1}" == "${PREPARED_CHECKPOINT:-pending}" ]] || exit 70
        echo verified-schema >>"$TRACE"
        exit "${SCHEMA_STATUS:-0}" ;;
    *) exit 71 ;;
esac
''')

        self.executable("codexia-preflight-observe", r'''#!/usr/bin/env bash
case "$1" in
  verify-secret-identities) [[ "$2" == "${EXPECTED_SECRET_SET:-"$2"}" ]] ;;
  verify-prepared-owner) [[ "$2" == "${LIVE_OWNER_PROOF:-}" && "$3" == "$PREPARED_CHECKPOINT" ]] ;;
  *) exit 70 ;;
esac
''')

        def rebind():
            return subprocess.run(
                ["bash", str(AUTH_BOOTSTRAP), "rebind-prepared", str(lock), new_image, IMAGE, "123:456", LEDGER, self.environment.get("PREPARED_CHECKPOINT", "pending"), "a" * 64],
                env=self.environment, text=True, capture_output=True, check=False,
            )

        self.assertNotEqual(rebind().returncode, 0, "the actual lock is required")
        with lock.open("r+") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.environment["LIVE_DATABASE"] = "123:999"
            self.assertNotEqual(rebind().returncode, 0)
            self.assertEqual(intent.read_bytes(), old)
            self.environment["LIVE_DATABASE"] = "123:456"
            self.environment.update({"CODEXIA_PREPARED_MIGRATION_DIGEST": LEDGER, "CODEXIA_PREPARED_MIGRATION_PRIOR": IMAGE, "MAINTENANCE_STATUS": "1"})
            self.assertNotEqual(rebind().returncode, 0)
            self.assertEqual(intent.read_bytes(), old, "failed migration keeps the original intent")
            self.environment["MAINTENANCE_STATUS"] = "0"
            self.environment["SCHEMA_STATUS"] = "1"
            self.assertNotEqual(rebind().returncode, 0)
            self.assertEqual(intent.read_bytes(), old, "failed verification leaves the old candidate resumable")
            self.environment["SCHEMA_STATUS"] = "0"
            self.environment["CODEXIA_PREPARED_MARKER_PRESENT"] = "false"
            self.assertNotEqual(rebind().returncode, 0, "approval cannot ignore an existing marker")
            self.environment["CODEXIA_PREPARED_MARKER_PRESENT"] = "true"
            result = rebind()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(marker.read_text(), "123\n")
            # In the distinct interrupted fixture the earlier marker write never happened.
            intent.write_bytes(old)
            marker.unlink()
            self.environment["CODEXIA_PREPARED_MARKER_PRESENT"] = "false"
            result = rebind()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(intent.read_text(), f"yohn-jp/codexia:401:502:123:456:{new_image}\n")
            self.assertFalse(marker.exists(), "rebind leaves marker creation to the approved R5 operation")
            self.assertIn("maintained", self.trace.read_text())
            self.assertNotEqual(rebind().returncode, 0, "the old intent cannot be changed twice")
            self.assertEqual(intent.stat().st_mode & 0o777, 0o600)
            # Restore the independently observed marker and remove the migration request before the same-schema cases.
            self.private_file(marker, "123\n")
            before = marker.read_bytes()
            for key in ("CODEXIA_PREPARED_MIGRATION_DIGEST", "CODEXIA_PREPARED_MIGRATION_PRIOR"):
                self.environment.pop(key)
            self.environment["CODEXIA_PREPARED_MARKER_PRESENT"] = "true"
            # The same native operation must not touch issued/consumed Auth state and must check its exact proof twice.
            for checkpoint in ("pending-issued", "unprepared", "ready"):
                with self.subTest(checkpoint=checkpoint):
                    intent.write_bytes(old)
                    self.environment.update({"PREPARED_CHECKPOINT": checkpoint,
                                             "CODEXIA_PREPARED_OWNER_SHA256": "b" * 64,
                                             "LIVE_OWNER_PROOF": "c" * 64})
                    self.assertNotEqual(rebind().returncode, 0)
                    self.assertEqual(intent.read_bytes(), old)
                    self.environment["LIVE_OWNER_PROOF"] = "b" * 64
                    self.environment["CODEXIA_PREPARED_MARKER_PRESENT"] = "false"
                    self.assertNotEqual(rebind().returncode, 0)
                    self.environment["CODEXIA_PREPARED_MARKER_PRESENT"] = "true"
                    self.environment.update({"CODEXIA_PREPARED_MIGRATION_DIGEST": LEDGER, "CODEXIA_PREPARED_MIGRATION_PRIOR": IMAGE})
                    self.assertNotEqual(rebind().returncode, 0)
                    self.assertEqual(intent.read_bytes(), old)
                    self.environment.pop("CODEXIA_PREPARED_MIGRATION_DIGEST")
                    self.environment.pop("CODEXIA_PREPARED_MIGRATION_PRIOR")
                    self.assertEqual(rebind().returncode, 0)
                    self.assertEqual(marker.read_bytes(), before)
                    self.assertEqual(intent.read_text(), f"yohn-jp/codexia:401:502:123:456:{new_image}\n")

    def test_empty_auth_resume_rechecks_catalog_under_the_lock_before_migrating(self):
        self.executable("codexia-auth-runtime-bootstrap", AUTH_BOOTSTRAP.read_text())
        self.executable("codexia-require-clean-api-target", '''#!/usr/bin/env bash
if flock --exclusive --nonblock "$HOME/.local/state/codexia-deploy/host.lock" true; then exit 75; fi
echo clean >>"$TRACE"
''')
        self.mock_host_postgres_socket()
        self.executable("psql", r'''#!/usr/bin/env bash
set -eu
query=$(cat)
# The owner observer invokes psql -c; the Auth bootstrap passes SQL on stdin.
if [[ -z "$query" && "$*" == *" -c "* ]]; then query="${*: -1}"; fi
if [[ "$query" == *pg_control_system* ]]; then
    if [[ "$query" == *pg_namespace* ]]; then
        [[ "$query" == *pg_depend* && "$query" == *pg_default_acl* ]] || exit 76
        printf '%s' "${EMPTY_AUTH_DATABASE:-}"
    else
        printf '%s\n' '123:456'
    fi
else
    [[ "$query" == *codexia_auth_check* ]]
fi
''')
        self.executable("podman", r'''#!/usr/bin/env bash
set -eu
case "$1" in
    secret)
        [[ "$2" == inspect && "$3" == --showsecret && "$4" == --format ]] || exit 71
        printf '%064d\n' 1
        ;;
    exec)
        # owner-setup.sh still reads the committed cluster fingerprint in-container;
        # only provision-auth-database.sh changed to the host socket.
        [[ "${*: -1}" == *pg_control_system* ]] || exit 76
        printf '%s\n' '123:456'
        ;;
    run)
        case "${*: -1}" in
            sha256:*) [[ "${*: -2:1}" == require-schema && "${*: -1}" == "$LEDGER" ]]; echo ledger >>"$TRACE" ;;
            --apply) echo migrated >>"$TRACE" ;;
            --describe) printf '%s\n' "$DESCRIPTION" ;;
            *) exit 77 ;;
        esac
        ;;
    *) exit 78 ;;
esac
''')
        marker = self.state / "owner-setup.installation"
        marker.unlink()
        self.private_file(self.state / "owner-setup.intent", f"yohn-jp/codexia:401:502:123:456:{IMAGE}\n")
        self.private_file(self.state / "host.lock", "")
        self.environment["LEDGER"] = LEDGER
        rejected = self.run_setup("--initialize", "--resume-bootstrap", "123:456", LEDGER)
        self.assertNotEqual(rejected.returncode, 0)
        self.assertFalse(marker.exists())
        self.assertEqual(self.trace.read_text().splitlines(), ["clean"])
        self.environment["EMPTY_AUTH_DATABASE"] = "123:456"
        resumed = self.run_setup("--initialize", "--resume-bootstrap", "123:456", LEDGER)
        self.assertEqual(resumed.returncode, 0, resumed.stderr)
        self.assertEqual(self.trace.read_text().splitlines(), ["clean", "clean", "ledger", "migrated"])
        self.assertEqual(marker.read_text(), "123\n")

    def test_protected_owner_operation_revalidates_observed_credentials_under_host_lock(self):
        self.private_file(self.state / "owner-setup.intent", f"yohn-jp/codexia:401:502:123:456:{IMAGE}\n")
        self.environment["CODEXIA_OWNER_SETUP_EXPECTED_SECRET_SET_SHA256"] = "a" * 64
        observer = self.home / ".local/bin/codexia-preflight-observe"
        observer.write_text('#!/usr/bin/env bash\n'
                            '[[ "$1" == verify-secret-identities && "$2" == "$FIXTURE_SECRET_SET" ]] && '
                            '[[ /proc/$$/fd/9 -ef "$HOME/.local/state/codexia-deploy/host.lock" ]]\n')
        observer.chmod(0o700)
        self.environment["FIXTURE_SECRET_SET"] = "b" * 64
        denied = self.run_setup("--converge", "NEW_APPROVED")
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn("Podman credential identities changed after approval", denied.stderr)
        self.assertFalse((self.state / "owner-setup.grant").exists())
        self.environment["FIXTURE_SECRET_SET"] = "a" * 64
        allowed = self.run_setup("--converge", "NEW_APPROVED")
        self.assertEqual(allowed.returncode, 0, allowed.stderr)

    def test_initialized_schema_with_matching_intent_can_issue_only_first_grant(self):
        self.private_file(self.state / "owner-setup.intent", f"yohn-jp/codexia:401:502:123:456:{IMAGE}\n")
        result = self.run_setup("--converge", "NEW_APPROVED")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.state / "owner-setup.grant").exists())
        self.assertNotIn("fixture-grant", result.stdout + result.stderr)
        self.assertNotIn("migrated", self.trace.read_text())
        self.environment["DESCRIPTION"] = json.dumps({"state": "SETUP_PENDING", "grantId": OWNER})
        self.assertNotEqual(self.run_setup("--converge", "NEW_APPROVED").returncode, 0)
        self.assertEqual(self.trace.read_text().splitlines().count("issued"), 1)
        self.assertNotEqual(self.run_setup("--export-handoff", BINDING).returncode, 0)

    def test_replacement_requires_interactive_confirmation(self):
        import pty
        self.environment["DESCRIPTION"] = json.dumps({"state": "SETUP_PENDING", "grantId": OWNER})
        self.assertNotEqual(self.run_setup("--replace-explicitly-approved", OWNER).returncode, 0)
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        os.write(master, (OWNER + "\n").encode())
        result = subprocess.run(["bash", str(SCRIPT), "--replace-explicitly-approved", IMAGE, OWNER],
                                stdin=slave, stdout=slave, stderr=subprocess.PIPE, env=self.environment, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        output = os.read(master, 4096).decode()
        self.assertEqual(output.count("登録キー（一度だけ表示）"), 1)
        self.assertFalse((self.state / "owner-setup.grant").exists())

    def test_r5_creates_missing_marker_only_under_the_approved_new_grant(self):
        marker = self.state / "owner-setup.installation"
        marker.unlink()
        self.environment["DESCRIPTION"] = json.dumps({"state": "BLOCKED", "grantId": None})
        self.environment["GRANT_BINDING"] = ""
        self.environment["CODEXIA_OWNER_SETUP_EXPECTED_CHECKPOINT"] = json.dumps({"setupMarkerPresent": False, "grantBindingSha256": None, "settingsSha256": None})
        self.assertNotEqual(self.run_setup("--converge", "OBSERVE_ONLY").returncode, 0)
        self.assertFalse(marker.exists())
        # The process fixture returns the issued identity after the actual new-grant invocation.
        self.environment["FIXTURE_ISSUED_BINDING"] = BINDING
        self.executable("psql", r'''#!/usr/bin/env bash
set -eu
case "${*: -1}" in
    *pg_database*) printf '%s\n' '123:456' ;;
    *json_build_array*) if grep -q issued "$TRACE" 2>/dev/null; then printf '%s\n' "$FIXTURE_ISSUED_BINDING"; fi ;;
    *) printf '%s\n' 't' ;;
esac
''')
        result = self.run_setup("--converge", "NEW_APPROVED")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(marker.read_text(), "123\n")
        self.assertIn("issued", self.trace.read_text())

    def test_replaced_grant_requires_a_fresh_r5_approval_before_gate_open(self):
        self.environment["DESCRIPTION"] = json.dumps({"state": "SETUP_PENDING", "grantId": OWNER})
        self.environment["GRANT_BINDING"] = "b" * 64
        expected = {
            "setupMarkerPresent": True, "grantBindingSha256": "a" * 64,
            "settingsSha256": None,
        }
        self.environment["CODEXIA_OWNER_SETUP_EXPECTED_CHECKPOINT"] = json.dumps(expected)
        result = self.run_setup("--converge", "NEW_APPROVED")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("checkpoint changed", result.stderr)
        self.assertFalse(self.unit.exists())
        self.assertFalse(self.trace.exists())

        expected["grantBindingSha256"] = "b" * 64
        self.environment["CODEXIA_OWNER_SETUP_EXPECTED_CHECKPOINT"] = json.dumps(expected)
        result = self.run_setup("--converge", "OBSERVE_ONLY")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("sudo -n /usr/local/sbin/codexia-api-gate open", self.trace.read_text())

    def test_prepare_requires_reapproval_if_subject_settings_committed_after_preflight(self):
        self.environment["GRANT_BINDING"] = "a" * 64
        self.private_file(self.runtime, f"CODEXIA_OAUTH_OWNER_SUBJECT={OWNER}\n")
        expected = {
            "setupMarkerPresent": True, "grantBindingSha256": "a" * 64,
            "settingsSha256": None,
        }
        self.environment["CODEXIA_OWNER_SETUP_EXPECTED_CHECKPOINT"] = json.dumps(expected)
        result = self.run_setup("--prepare-activation")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("checkpoint changed", result.stderr)
        self.assertFalse(self.trace.exists())

        expected["settingsSha256"] = hashlib.sha256(self.runtime.read_bytes()).hexdigest()
        self.environment["CODEXIA_OWNER_SETUP_EXPECTED_CHECKPOINT"] = json.dumps(expected)
        result = self.run_setup("--prepare-activation")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("verified", self.trace.read_text())

    def test_setup_readiness_verification_precedes_gate_open(self):
        self.environment["DESCRIPTION"] = json.dumps({"state": "SETUP_PENDING", "grantId": OWNER})
        self.environment["PROBE_STATUS"] = "1"
        result = self.run_setup("--converge", "OBSERVE_ONLY")
        self.assertNotEqual(result.returncode, 0)
        commands = self.trace.read_text().splitlines()
        self.assertLess(commands.index("--user start codexia-api.service"), commands.index("probe"))
        self.assertLess(commands.index("probe"), commands.index("sudo -n /usr/local/sbin/codexia-api-gate close"))
        self.assertLess(commands.index("sudo -n /usr/local/sbin/codexia-api-gate close"),
                        commands.index("--user stop codexia-api.service"))
        self.assertNotIn("sudo -n /usr/local/sbin/codexia-api-gate open", commands)

    def test_staged_public_config_must_match_certified_ios_client(self):
        self.environment.update({
            "CODEXIA_OWNER_SETUP_EXPECTED_ORIGIN": "https://setup.example.test",
            "CODEXIA_OWNER_SETUP_EXPECTED_IOS_CLIENT_ID": "fixture-ios",
            "DESCRIPTION": json.dumps({"state": "SETUP_PENDING", "grantId": OWNER}),
        })
        self.private_file(self.runtime, self.runtime.read_text() + "CODEXIA_OAUTH_OWNER_CLIENT_IDS=fixture-web,fixture-ios\n")
        result = self.run_setup("--converge", "OBSERVE_ONLY")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("iOS client differs from the certified deployment", result.stderr)
        self.assertFalse(self.trace.exists())
        self.private_file(self.runtime, self.runtime.read_text().replace(
            "CODEXIA_OAUTH_OWNER_CLIENT_IDS=fixture-web,fixture-ios\n",
            "CODEXIA_OAUTH_OWNER_CLIENT_IDS=fixture-ios\n"))
        result = self.run_setup("--converge", "OBSERVE_ONLY")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_expired_grant_cannot_open_gate(self):
        self.environment["DESCRIPTION"] = json.dumps({"state": "SETUP_PENDING", "grantId": OWNER})
        self.environment["GRANT_LIVE"] = "f"
        self.assertNotEqual(self.run_setup("--converge", "OBSERVE_ONLY").returncode, 0)
        self.assertNotIn("start", self.trace.read_text())

    def test_marker_loss_resumes_only_against_the_bound_fresh_database(self):
        (self.state / "owner-setup.installation").unlink()
        intent = self.state / "owner-setup.intent"
        self.private_file(intent, f"yohn-jp/codexia:401:502:123:999:{IMAGE}\n")
        self.assertNotEqual(self.run_setup("--converge", "NEW_APPROVED").returncode, 0)
        self.assertNotIn("issued", self.trace.read_text())
        self.private_file(intent, f"yohn-jp/codexia:401:502:123:456:{IMAGE}\n")
        result = self.run_setup("--converge", "NEW_APPROVED")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.state / "owner-setup.installation").read_text(), "123\n")
        self.assertIn("issued", self.trace.read_text())

    def test_runtime_commit_without_promotion_marker_reuses_normal_verifier(self):
        self.private_file(self.runtime, f"CODEXIA_OAUTH_OWNER_SUBJECT={OWNER}\n")
        result = self.run_setup("--prepare-activation")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.state / "owner-setup.promoted").exists())
        self.assertIn("verified", self.trace.read_text())
        self.assertNotIn("prepared", self.trace.read_text())

    def test_prepare_does_not_mark_ready_while_publication_gate_is_open(self):
        self.gate_state.write_text("open\n")
        result = self.run_setup("--prepare-activation")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.state / "owner-setup.promoted").exists())

    def test_existing_setup_unit_is_regenerated_and_stopped_before_marking_ready(self):
        self.private_file(self.unit, f"Image={IMAGE}\n")
        result = self.run_setup("--prepare-activation")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.unit.exists())
        commands = self.trace.read_text().splitlines()
        self.assertLess(commands.index("sudo -n /usr/local/sbin/codexia-api-gate close"), commands.index("--user stop codexia-api.service"))
        self.assertLess(commands.index("--user stop codexia-api.service"), commands.index("clean"))
        self.assertIn(f"CODEXIA_OAUTH_OWNER_SUBJECT={OWNER}", self.runtime.read_text())


if __name__ == "__main__":
    unittest.main()
