"""Read-only lifecycle observer contract tests (no VM or Podman required)."""
import hashlib
import importlib.util
import json
import os
import stat
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch



def setUpModule():
    target = patch.dict(os.environ, {"CODEXIA_IMAGE_REPOSITORY": "ghcr.io/yohn-jp/codexia-backend",
        "CODEXIA_TARGET_REPOSITORY": "yohn-jp/codexia", "CODEXIA_TARGET_REPOSITORY_ID": "401",
        "CODEXIA_TARGET_OWNER_ID": "502"})
    target.start()
    unittest.addModuleCleanup(target.stop)


spec = importlib.util.spec_from_file_location("preflight_observe", Path(__file__).with_name("preflight-observe.py"))
observer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(observer)


class AbsentHostIdentityTests(unittest.TestCase):
    def test_unrelated_administrator_does_not_count_as_existing_writer(self):
        facts = json.dumps({"accountPresent": False})
        with patch.dict(os.environ, {"CODEXIA_INSPECT_FACTS": facts, "CODEXIA_WRITER_OBSERVATION": "{}"}), \
                patch.object(observer, "machine_identity", return_value="a" * 64), \
                patch.object(observer, "user_exists", side_effect=lambda name: name == "operator"), \
                patch.object(observer, "metadata", return_value=None):
            observed = observer.observe()
        self.assertEqual(observed["H"], "absent")
        self.assertEqual(observed["database"]["state"], "absent")



class LegacyOperatorOidcTests(unittest.TestCase):
    def test_reports_only_the_staged_or_running_operator_provider(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            unit = directory / "codexia-api.container"
            digest = "a" * 64
            unit.write_text(f"Environment=CODEXIA_AUTH_SETTINGS_SHA256={digest}\n")
            (directory / "runtime.env").write_text("CODEXIA_AUTH_MODE=better-auth\n")
            (directory / ("runtime-" + "b" * 64 + ".env")).write_text("CODEXIA_OIDC_ISSUER=https://old.invalid\n")
            self.assertFalse(observer.legacy_operator_oidc(directory, unit))
            (directory / f"runtime-{digest}.env").write_text("CODEXIA_OIDC_ISSUER=https://idp.invalid\n")
            self.assertTrue(observer.legacy_operator_oidc(directory, unit))


class ReleaseRecordTests(unittest.TestCase):
    def test_host_observation_does_not_require_a_previous_publication_certificate(self):
        image = "ghcr.io/yohn-jp/codexia-backend@sha256:" + "a" * 64
        certificate = {"image": image, "identity": {"profile": "full"}}

        def command(argv, *args):
            if argv[:2] == ["podman", "info"]:
                return 0, "true"
            if argv[:2] == ["systemctl", "--user"]:
                return 0, "LoadState=not-found\nActiveState=inactive"
            return 1, ""

        for stored in ({"certificate": certificate}, {}):
            with self.subTest(stored=bool(stored)), tempfile.TemporaryDirectory() as tmp:
                home = Path(tmp)
                state = home / ".local/state/codexia-deploy"
                state.mkdir(parents=True)
                (home / ".local/share/containers/storage").mkdir(parents=True)
                (state / "host.lock").touch()
                release = state / "deployed-release.json"
                release.write_text(json.dumps({"format": "codexia-push-deployment/v1", "image": image, **stored}))
                release.chmod(0o600)
                facts = {"accountPresent": True, "storagePresent": True, "hostReady": True, "quadlets": {},
                         "systemUnits": {}, "baseEvidence": {"database": False}, "baseDrift": False,
                         "volumeLayout": "empty"}
                units = {"gateState": "closed", "unitsMatch": True, "unitsDrift": False,
                         "connectorActive": False, "connectorReady": False}
                env = {"CODEXIA_INSPECT_FACTS": json.dumps(facts), "CODEXIA_WRITER_OBSERVATION": "{}", "HOME": tmp,
                       "CODEXIA_POSTGRES_CLUSTER_QUERY": "", "CODEXIA_AUTH_SCHEMA_QUERY": ""}
                uid = os.getuid() or 1
                if os.getuid() != uid:
                    os.chown(state / "host.lock", uid, -1)
                account = SimpleNamespace(pw_uid=uid, pw_gid=1, pw_dir=tmp)
                with patch.dict(os.environ, env), patch.object(observer, "machine_identity", return_value="a" * 64), \
                        patch.object(observer, "user_exists", return_value=True), \
                        patch.object(observer.pwd, "getpwnam", return_value=account), \
                        patch.object(observer.os, "getuid", return_value=uid), \
                        patch.object(observer, "system_unit_evidence", return_value=units), \
                        patch.object(observer, "observe_transaction", return_value=None), \
                        patch.object(observer, "private_text", side_effect=lambda path: path.read_text()), \
                        patch.object(observer, "secret_identities", return_value={}), \
                        patch.object(observer, "require_no_legacy_history"), \
                        patch.object(observer, "legacy_tunnel_present", return_value=False), \
                        patch.object(observer, "observe_database", return_value={"state": "absent"}), \
                        patch.object(observer, "command", side_effect=command):
                    observed = observer.observe()
                self.assertTrue(observed["topology"]["releaseRecord"])
                self.assertNotIn("releaseCertificate", observed)


class SetupWriterIdentityTests(unittest.TestCase):
    def test_setup_slot_requires_the_certified_installation_image_and_running_container(self):
        image = "ghcr.io/yohn-jp/codexia-backend@sha256:" + "a" * 64
        other = "ghcr.io/yohn-jp/codexia-backend@sha256:" + "b" * 64
        database = {"setupImage": image}
        unit = "Image=" + image + "\nEnvironment=CODEXIA_AUTH_MODE=setup-only\n"
        wrong_unit = unit.replace(image, other)
        for candidate, info, observed_db, expected in (
            (unit, ["id", "true", image], database, {"state": "setup", "containerSha256": observer.digest(["id", "true", image])}),
            (unit, ["id", "false", image], database, {"state": "setup", "unitSha256": observer.digest(unit)}),
            (unit, [], database, {"state": "setup", "unitSha256": observer.digest(unit)}),
            (wrong_unit, ["id", "true", other], database, {"state": "unknown"}),
            (wrong_unit, [], database, {"state": "unknown"}),
            (unit, ["id", "true", other], database, {"state": "unknown"}),
            (unit, ["id", "unknown", image], database, {"state": "unknown"}),
            (unit, ["id", "true", image], {}, {"state": "unknown"}),
            (unit + "Image=" + other + "\n", ["id", "true", image], database, {"state": "unknown"}),
        ):
            with self.subTest(container=info, setup_image=observed_db):
                self.assertEqual(observer.observe_setup_backend(candidate, info, observed_db), expected)


class DeferredConnectorTests(unittest.TestCase):
    def test_observe_canonical_gate_before_connector_is_installed(self):
        with tempfile.TemporaryDirectory() as folder:
            units = {name: Path(folder) / name for name in observer.SYSTEM_UNITS}
            expected = {name: hashlib.sha256(name.encode()).hexdigest() for name in units}
            for name, path in units.items():
                if name != "codexia-cloudflared.service":
                    path.write_text(name)
            installed = SimpleNamespace(st_uid=0, st_gid=0, st_mode=stat.S_IFREG | 0o644)
            with patch.object(observer, "SYSTEM_UNITS", units), \
                    patch.object(observer, "metadata", side_effect=lambda path: installed if path.exists() else None), \
                    patch.object(observer.subprocess, "run", return_value=SimpleNamespace(returncode=1, stdout="")), \
                    patch.object(observer, "publication_gate_state", return_value="closed") as gate:
                evidence = observer.system_unit_evidence(expected)
                self.assertEqual(evidence["gateState"], "closed")
                self.assertFalse(evidence["unitsMatch"])
                self.assertFalse(evidence["connectorReady"])
                gate.assert_called_once_with()

                units["codexia-api.socket"].write_text("drifted")
                gate.reset_mock()
                drift = observer.system_unit_evidence(expected)
                self.assertTrue(drift["unitsDrift"])
                self.assertEqual(drift["gateState"], "unknown")
                gate.assert_not_called()


def recovery_record():
    sha = "a" * 64
    return {
        "format": "codexia-recovery-handoff/v2",
        "repository": "yohn-jp/codexia", "repositoryId": 401, "ownerId": 502,
        "operationId": "restore-20261124-01",
        "environment": "codexia-production",
        "backup": {
            "runId": "00000000-0000-4000-8000-000000000001", "takenAt": "2026-11-23T22:00:00.000Z",
            "sourceHostId": "b" * 64, "repositoryId": sha, "snapshotId": sha, "dumpSha256": sha,
            "restoreReceiptSha256": sha,
            "databaseFingerprint": sha,
        },
        "target": {
            "hostId": "c" * 64, "clusterId": "123", "databaseOid": "456",
            "authSchemaSha256": f"sha256:{sha}",
            "ownerBindingSha256": f"sha256:{sha}", "settingsSha256": sha, "secretSetSha256": sha,
        },
        "release": {
            "image": f"ghcr.io/yohn-jp/codexia-backend@sha256:{sha}", "sourceSha": "a" * 40,
            "frontendArtifactSha256": sha,
        },
        "window": {"id": "recovery", "notBefore": "2026-11-23T23:00:00.000Z", "notAfter": "2026-11-24T01:00:00.000Z"},
        "writerFence": {"kind": "write-access-revoked", "recordSha256": sha},
        "executorFenceSha256": sha,
        "credentialsRecordSha256": sha,
        "postBackupWritesRecordSha256": sha,
    }


class ProtectedRecoveryTests(unittest.TestCase):
    def test_recovery_source_and_disposition_match_the_operation(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            path = directory / "recovery-handoff.json"
            record = recovery_record()
            record["backup"].update({"sourceHostId": record["target"]["hostId"],
                                     "sourceClusterId": "123", "sourceDatabaseOid": "456"})
            path.write_text(json.dumps(record))
            path.chmod(0o600)
            with self.assertRaises(ValueError):
                observer.read_recovery_handoff(directory)
            record["backup"]["sourceClusterId"] = "222"
            path.write_text(json.dumps(record))
            self.assertEqual(observer.read_recovery_handoff(directory)[0], record)
            del record["postBackupWritesRecordSha256"]
            path.write_text(json.dumps(record))
            with self.assertRaises(ValueError):
                observer.read_recovery_handoff(directory)

    def test_publication_needs_completed_revocation_of_the_same_restore(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            record = recovery_record()
            none = dict.fromkeys(
                (
                    "sessions", "consents", "authorizationCodes", "firstOwnerGrants",
                    "ownerRecoveryGrants", "accessTokens", "refreshTokens", "mcpPermissions",
                    "activeMembers", "memberDelegations", "pendingInvitations",
                ),
                0,
            )
            evidence = {
                "format": "codexia-restore-evidence/v2", "operationId": record["operationId"],
                **{key: record["backup"][key] for key in ("runId", "repositoryId", "snapshotId", "dumpSha256", "takenAt")},
                "databaseFingerprint": record["backup"]["databaseFingerprint"],
                "clusterId": record["target"]["clusterId"], "databaseOid": record["target"]["databaseOid"],
                "releaseImage": record["release"]["image"], "quarantinedOid": "",
                "writerStoppedEvidenceSha256": "e" * 64, "revoked": dict(none, sessions=2),
                "retainedFingerprint": "f" * 64,
            }
            path = directory / f"restore-{record['operationId']}.json"

            def check(value, remaining=none):
                path.write_text(json.dumps(value))
                path.chmod(0o600)
                with patch.object(observer, "sql", return_value="t"), patch.object(observer, "json_sql", return_value=remaining):
                    return observer.require_revocation_complete(directory, record)

            with self.assertRaises(ValueError):
                observer.require_revocation_complete(directory, record)
            self.assertEqual(check(evidence), "f" * 64)
            # The committed publication still requires its bound, protected receipt but does not
            # query for zero sessions: the owner may already have signed in again.
            with patch.object(observer, "json_sql", side_effect=AssertionError("published recovery must not require no sessions")):
                self.assertEqual(observer.require_revocation_complete(directory, record, observe_live=False), "f" * 64)
            for changed in ({"operationId": "restore-other"}, {"databaseOid": "999"},
                            {"releaseImage": "ghcr.io/yohn-jp/codexia-backend@sha256:" + "b" * 64},
                            {"snapshotId": "e" * 64}, {"takenAt": "2026-11-22T22:00:00.000Z"}):
                with self.assertRaises(ValueError):
                    check(dict(evidence, **changed))
            with self.assertRaises(ValueError):
                check({key: value for key, value in evidence.items() if key != "retainedFingerprint"})
            with self.assertRaises(ValueError):
                check(evidence, dict(none, mcpPermissions=1))
            for grant in ("firstOwnerGrants", "ownerRecoveryGrants"):
                with self.assertRaises(ValueError):
                    check(evidence, dict(none, **{grant: 1}))

    def test_published_recovery_requires_the_matching_committed_operation_and_live_writer(self):
        record = recovery_record()
        digest = "f" * 64
        writer = {
            "image": record["release"]["image"], "identity": {"sourceSha": record["release"]["sourceSha"]},
            "authMode": "better-auth", "settingsSha256": "sha256:" + record["target"]["settingsSha256"],
            "ownerBindingSha256": record["target"]["ownerBindingSha256"],
        }
        release = {
            "format": "codexia-push-deployment/v1", **{key: record[key] for key in ("repository", "repositoryId", "ownerId")},
            "image": writer["image"], "identity": writer["identity"], "authMode": writer["authMode"],
            "authSettingsSha256": record["target"]["settingsSha256"],
            "recoveryOperationId": record["operationId"], "recoveryEvidenceSha256": digest,
        }
        backend = {"state": "running", "writer": writer}
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            directory.chmod(0o700)
            path = directory / "deployed-release.json"
            def check(value, gate="open", observed=backend):
                if value is not None:
                    path.write_text(json.dumps(value))
                    path.chmod(0o600)
                observer.assert_published_recovery(directory, record, digest, observed, {"gateState": gate})
            with self.assertRaises(ValueError):
                check(None)
            check(release)
            for altered in (
                {"recoveryOperationId": "other"}, {"recoveryEvidenceSha256": "e" * 64},
                {"repositoryId": 999}, {"image": "other"}, {"identity": {"sourceSha": "b" * 40}},
                {"authSettingsSha256": "0" * 64},
            ):
                with self.assertRaises(ValueError):
                    check(dict(release, **altered))
            with self.assertRaises(ValueError):
                check(release, "closed")
            with self.assertRaises(ValueError):
                check(release, observed={"state": "unknown"})
            with self.assertRaises(ValueError):
                check(release, observed={"state": "running", "writer": dict(writer, ownerBindingSha256="wrong")})

    def test_restored_journal_requires_committed_recovery_and_live_target(self):
        record = recovery_record()
        sha = "a" * 64
        evidence = {
            "format": "codexia-restore-evidence/v2", "operationId": record["operationId"],
            **{key: record["backup"][key] for key in ("runId", "repositoryId", "snapshotId", "dumpSha256", "takenAt", "databaseFingerprint")},
            "clusterId": record["target"]["clusterId"], "databaseOid": record["target"]["databaseOid"],
            "releaseImage": record["release"]["image"], "quarantinedOid": "",
            "writerStoppedEvidenceSha256": sha, "revoked": {}, "retainedFingerprint": sha,
        }
        target = {key: record["target"][key] for key in ("clusterId", "databaseOid")}
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            directory = home / ".local/state/codexia-deploy"
            directory.mkdir(parents=True, mode=0o700)

            def save(name, value):
                path = directory / name
                path.write_text(json.dumps(value))
                path.chmod(0o600)
                return hashlib.sha256(path.read_bytes()).hexdigest()

            handoff_digest = save("recovery-handoff.json", record)
            evidence_digest = save(f"restore-{record['operationId']}.json", evidence)
            release = {
                "format": "codexia-push-deployment/v1", **{key: record[key] for key in ("repository", "repositoryId", "ownerId")},
                "image": record["release"]["image"], "identity": {"sourceSha": record["release"]["sourceSha"]},
                "authMode": "better-auth", "authSettingsSha256": record["target"]["settingsSha256"],
                "recoveryOperationId": record["operationId"], "recoveryEvidenceSha256": handoff_digest,
            }
            save("deployed-release.json", release)
            with patch.object(observer.Path, "home", return_value=home), \
                    patch.object(observer, "verify_host_lock") as lock, \
                    patch.object(observer, "machine_identity", return_value=record["target"]["hostId"]), \
                    patch.object(observer, "restored_database_identity", return_value=target) as live:
                observer.verify_restored_journal(evidence_digest, sha, 9)
                lock.assert_called_with(directory, 9)
                for changed in ({"clusterId": "999"}, {"databaseOid": "999"}):
                    live.return_value = {**target, **changed}
                    with self.assertRaises(ValueError):
                        observer.verify_restored_journal(evidence_digest, sha, 9)
                live.return_value = target
                for digests in (("0" * 64, sha), (evidence_digest, "0" * 64)):
                    with self.assertRaises(ValueError):
                        observer.verify_restored_journal(*digests, 9)
                for changed in ({"recoveryOperationId": "other"}, {"recoveryEvidenceSha256": "0" * 64}):
                    save("deployed-release.json", {**release, **changed})
                    with self.assertRaises(ValueError):
                        observer.verify_restored_journal(evidence_digest, sha, 9)

    def test_worker_requires_inactive_state_and_no_enabled_restart(self):
        with patch.object(observer, "command") as command:
            for state in (
                "LoadState=loaded\nUnitFileState=disabled\nActiveState=inactive",
                "LoadState=not-found\nActiveState=inactive",
            ):
                command.return_value = (0, state)
                observer.require_recovery_worker_stopped()
            for state in (
                "LoadState=loaded\nUnitFileState=disabled\nActiveState=active",
                "LoadState=loaded\nUnitFileState=enabled\nActiveState=inactive",
                "LoadState=error",
            ):
                command.return_value = (0, state)
                with self.assertRaises(ValueError):
                    observer.require_recovery_worker_stopped()

    def test_protected_record_rejects_unsafe_file_and_unknown_fields(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            path = directory / "recovery-handoff.json"
            record = recovery_record()
            self.assertIsNone(observer.read_recovery_handoff(directory))
            raw = json.dumps(record).encode()
            path.write_bytes(raw)
            path.chmod(0o600)
            self.assertEqual(observer.read_recovery_handoff(directory),
                             (record, hashlib.sha256(raw).hexdigest()))
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                observer.read_recovery_handoff(directory)
            path.chmod(0o600)
            path.write_text(json.dumps({**record, "dsn": "must-not-leave-vm"}))
            with self.assertRaises(ValueError):
                observer.read_recovery_handoff(directory)
            path.write_text('{"format": "unused", ' + raw.decode()[1:])
            with self.assertRaises(ValueError):
                observer.read_recovery_handoff(directory)
            path.unlink()
            (directory / "other").write_bytes(raw)
            path.symlink_to(directory / "other")
            with self.assertRaises(OSError):
                observer.read_recovery_handoff(directory)


class ObserveDatabaseTests(unittest.TestCase):
    def observe(self, *, volume=True, container=True, layout="ready", writer=None,
                directory=Path("/unused"), resume_clean=False, inspect_restored=False):
        return observer.observe_database(
            {"codexia-postgres": volume}, {"codexia-db": container},
            directory, directory, writer, "cluster query", "auth query", layout, resume_clean=resume_clean, inspect_restored=inspect_restored,
        )

    def test_retained_history_volume_stops_before_any_change(self):
        with patch.object(observer, "command", return_value=(1, "")) as absent:
            observer.require_no_legacy_history()
        absent.assert_called_once_with(["podman", "volume", "exists", "codexia-history"], (0, 1))
        with patch.object(observer, "command", return_value=(0, "")) as present:
            with self.assertRaises(ValueError):
                observer.require_no_legacy_history()
        # The check is an existence probe only: it never removes or mounts the volume.
        self.assertEqual([call.args[0][:3] for call in present.call_args_list], [["podman", "volume", "exists"]])

    def test_restore_observation_reads_owner_without_fresh_installation_markers(self):
        owner = "sha256:" + "a" * 64
        settings = "b" * 64
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(observer, "command", return_value=(0, "true")), \
                    patch.object(observer, "sql", return_value="auth catalog"), \
                    patch.object(observer, "restored_owner_settings", return_value={
                        "ownerBindingSha256": owner, "settingsSha256": settings}), \
                    patch.object(observer, "json_sql", side_effect=[
                        {"clusterId": "123", "databaseOid": "456", "appExists": True, "rolesValid": True},
                        {"authExists": True, "appRelations": 5, "managedSchemas": 3},
                        {"empty": False},
                    ]):
                result = self.observe(directory=Path(folder), inspect_restored=True)
            self.assertEqual(result["authState"], "ready")
            self.assertEqual(result["ownerBindingSha256"], owner)
            self.assertEqual(result["settingsSha256"], settings)
            self.assertNotIn("bootstrapIntent", result)

    def test_local_running_auth_observation_defers_candidate_verification(self):
        owner = "sha256:" + "a" * 64
        writer = {"authMode": "better-auth", "ownerBindingSha256": owner, "containerId": "writer"}
        with tempfile.TemporaryDirectory() as folder, \
                patch.dict(os.environ, {"CODEXIA_DEFER_RUNNING_AUTH_VERIFICATION": "true"}), \
                patch.object(observer, "command", return_value=(0, "true")) as command, \
                patch.object(observer, "sql", return_value="auth catalog"), \
                patch.object(observer, "read_staged_owner_settings", return_value={
                    "ownerBindingSha256": owner, "settingsSha256": "b" * 64}), \
                patch.object(observer, "json_sql", side_effect=[
                    {"clusterId": "123", "databaseOid": "456", "appExists": True, "rolesValid": True},
                    {"authExists": True, "appRelations": 5, "managedSchemas": 3},
                    {"empty": False},
                ]):
            result = self.observe(directory=Path(folder), writer=writer)
        self.assertEqual(result["authState"], "unknown")
        self.assertEqual(result["ownerBindingSha256"], owner)
        self.assertEqual(result["authSchemaSha256"], "sha256:" + hashlib.sha256(b'["auth catalog"]').hexdigest())
        self.assertFalse(any(call.args[0][:2] == ["podman", "exec"] for call in command.call_args_list))

    def test_positive_absence_and_empty_volume_need_no_sql_or_container_start(self):
        with patch.object(observer, "command") as command:
            self.assertEqual(self.observe(volume=False, container=False)["state"], "absent")
            self.assertEqual(self.observe(container=False, layout="empty")["state"], "pristine")
            self.assertEqual(self.observe(container=False, layout="ready")["state"], "unknown")
            with self.assertRaises(ValueError):
                self.observe(volume=False, container=True)
            command.assert_not_called()

    def test_stopped_database_is_unknown(self):
        with patch.object(observer, "command", return_value=(0, "false")):
            self.assertEqual(self.observe()["state"], "unknown")

    def test_missing_database_and_legacy_writer(self):
        cluster = {"clusterId": "123", "databaseOid": "456", "appExists": True, "rolesValid": True}
        with patch.object(observer, "command", return_value=(0, "true")):
            with patch.object(observer, "json_sql", return_value={**cluster, "appExists": False}):
                self.assertEqual(self.observe(), {"state": "missing", "authState": "absent", "clusterId": "123"})
            with patch.object(observer, "json_sql", return_value={**cluster, "appExists": False, "rolesValid": False}):
                with self.assertRaises(ValueError):
                    self.observe()
            with patch.object(observer, "json_sql", side_effect=[
                cluster, {"authExists": False, "appRelations": 5, "managedSchemas": 3}
            ]):
                result = self.observe(writer={"authMode": "legacy"})
                self.assertEqual(result["authState"], "legacy")
                self.assertEqual(result["databaseOid"], "456")
                self.assertNotIn("schemaFingerprint", result)

    def test_untouched_database_reports_the_recorded_installation_image(self):
        cluster = {"clusterId": "123", "databaseOid": "456", "appExists": True, "rolesValid": True}
        row = {"authExists": False, "appRelations": 0, "managedSchemas": 0}
        image = "ghcr.io/yohn-jp/codexia-backend@sha256:" + "a" * 64
        with tempfile.TemporaryDirectory() as tmp:
            intent = Path(tmp) / "owner-setup.intent"
            intent.write_text(f"yohn-jp/codexia:401:502:123:456:{image}\n")
            intent.chmod(0o600)
            with patch.object(observer, "command", return_value=(0, "true")), \
                    patch.object(observer, "json_sql", side_effect=[cluster, row]):
                result = self.observe(directory=Path(tmp))
        self.assertEqual((result["state"], result["intentImage"]), ("pristine", image))

    def test_live_application_objects_are_initialized_and_resume_needs_installation_intent(self):
        cluster = {"clusterId": "123", "databaseOid": "456", "appExists": True, "rolesValid": True}
        image = "ghcr.io/yohn-jp/codexia-backend@sha256:" + "a" * 64
        for db in ({"appRelations": 1, "managedSchemas": 0}, {"appRelations": 0, "managedSchemas": 2}):
            with self.subTest(db=db), tempfile.TemporaryDirectory() as tmp:
                directory = Path(tmp)
                row = {"authExists": False, **db}

                def observe_unbound(**kwargs):
                    with patch.object(observer, "command", return_value=(0, "true")), \
                            patch.object(observer, "json_sql", side_effect=[cluster, row]), \
                            patch.object(observer, "sql", return_value="f"):
                        return self.observe(directory=directory, **kwargs)

                result = observe_unbound(resume_clean=True)
                self.assertEqual(result["state"], "initialized")
                self.assertNotIn("bootstrapIntent", result)
                (directory / "owner-setup.intent").write_text(f"yohn-jp/codexia:401:502:123:456:{image}\n")
                (directory / "owner-setup.intent").chmod(0o600)
                resumed = observe_unbound(resume_clean=True)
                self.assertEqual(resumed["bootstrapIntent"], {"clusterId": "123", "databaseOid": "456", "image": image})
                self.assertFalse(resumed["authoringEmpty"])
                self.assertNotIn("bootstrapIntent", observe_unbound(resume_clean=True, writer={"authMode": "legacy"}))
        with patch.object(observer, "command", return_value=(0, "true")), patch.object(observer, "json_sql", side_effect=[
                cluster, {"authExists": True, "appRelations": 1, "managedSchemas": 1}, {"empty": False}]), \
                patch.object(observer, "sql", return_value="auth catalog"):
            observed = self.observe()
        self.assertEqual((observed["state"], observed["authState"]), ("initialized", "unknown"))
        self.assertNotIn("schemaFingerprint", observed)

    def test_observation_uses_current_relations_without_a_stored_schema_marker(self):
        cluster = {"clusterId": "123", "databaseOid": "456", "appExists": True, "rolesValid": True}
        db = {"authExists": False, "appRelations": 9, "managedSchemas": 2}
        with patch.object(observer, "command", return_value=(0, "true")), \
                patch.object(observer, "json_sql", side_effect=[cluster, db]):
            observed = self.observe(writer={"authMode": "legacy"})
        self.assertEqual((observed["state"], observed["authState"]), ("initialized", "legacy"))
        self.assertNotIn("schemaFingerprint", observed)

    def test_bootstrap_resume_evidence_requires_bound_installation_and_no_auth(self):
        cluster = {"clusterId": "123", "databaseOid": "456", "appExists": True, "rolesValid": True}
        image = "ghcr.io/yohn-jp/codexia-backend@sha256:" + "a" * 64
        db = {"authExists": False, "appRelations": 5, "managedSchemas": 3}
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            intent = directory / "owner-setup.intent"

            def observe_initialized(**kwargs):
                with patch.object(observer, "command", return_value=(0, "true")), \
                        patch.object(observer, "json_sql", side_effect=[cluster, db]), \
                        patch.object(observer, "sql", return_value="t"):
                    return self.observe(directory=directory, **kwargs)

            self.assertNotIn("bootstrapIntent", observe_initialized(resume_clean=True))
            intent.write_text(f"yohn-jp/codexia:401:502:123:456:{image}\n")
            intent.chmod(0o600)
            result = observe_initialized(resume_clean=True)
            self.assertEqual(result["authState"], "absent")
            self.assertEqual(result["databaseOid"], "456")
            self.assertEqual(result["bootstrapIntent"], {"clusterId": "123", "databaseOid": "456", "image": image})
            self.assertNotIn("schemaFingerprint", result)
            self.assertTrue(result["authoringEmpty"])
            self.assertNotIn("bootstrapIntent", observe_initialized(resume_clean=True, writer={"authMode": "legacy"}))
            handoff = directory / "owner-setup.grant"
            handoff.write_text("fixture-ciphertext")
            self.assertNotIn("bootstrapIntent", observe_initialized(resume_clean=True))
            handoff.unlink()
            for cluster_id, database_oid in [("321", "456"), ("123", "654")]:
                intent.write_text(f"yohn-jp/codexia:401:502:{cluster_id}:{database_oid}:{image}\n")
                with self.subTest(cluster=cluster_id, database=database_oid), self.assertRaises(ValueError):
                    observe_initialized(resume_clean=True)

    def test_empty_auth_schema_checkpoint_requires_locked_clean_intent(self):
        cluster = {"clusterId": "123", "databaseOid": "456", "appExists": True, "rolesValid": True}
        image = "ghcr.io/yohn-jp/codexia-backend@sha256:" + "a" * 64
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            intent = directory / "owner-setup.intent"
            intent.write_text(f"yohn-jp/codexia:401:502:123:456:{image}\n")
            intent.chmod(0o600)
            with patch.object(observer, "command", return_value=(0, "true")), \
                    patch.object(observer, "json_sql", side_effect=[cluster,
                        {"authExists": True, "appRelations": 5, "managedSchemas": 3},
                        {"empty": True}]), patch.object(observer, "sql", side_effect=lambda _db, query: "t" if "public.project" in query else ""):
                result = self.observe(directory=directory, resume_clean=True)
                self.assertEqual(result["authState"], "absent")
                self.assertTrue(result["emptyAuthSchema"])
                self.assertTrue(result["authoringEmpty"])
                self.assertEqual(result["bootstrapIntent"],
                    {"clusterId": "123", "databaseOid": "456", "image": image})
            with patch.object(observer, "command", return_value=(0, "true")), \
                    patch.object(observer, "json_sql", side_effect=[cluster,
                        {"authExists": True, "appRelations": 5, "managedSchemas": 3},
                        {"empty": True}]), patch.object(observer, "sql", return_value=""):
                result = self.observe(directory=directory, resume_clean=False)
                self.assertNotIn("emptyAuthSchema", result)

    def test_sql_forces_read_only_and_never_exports_password(self):
        password = "1" * 64
        with patch.object(observer, "postgres_admin_password", return_value=password), \
                patch.object(observer, "command", return_value=(0, "ok")) as command:
            self.assertEqual(observer.sql("codexia", "SELECT 1;"), "ok")
            args = command.call_args.args[0]
            self.assertEqual(args[0], "psql")
            self.assertIn("-h", args)
            self.assertTrue(any(str(arg).endswith("/.local/share/codexia-backup-postgres/socket") for arg in args))
            self.assertNotIn(password, args)
            self.assertEqual(command.call_args.kwargs["stdin"], "SELECT 1;\n")
            env = command.call_args.kwargs["env"]
            self.assertEqual(env["PGPASSWORD"], password)
            self.assertIn("default_transaction_read_only=on", env["PGOPTIONS"])
            self.assertIn("statement_timeout=10000", env["PGOPTIONS"])

    def test_initialized_setup_without_grant_needs_matching_fresh_intent(self):
        cluster = {"clusterId": "123", "databaseOid": "456", "appExists": True, "rolesValid": True}
        image = "ghcr.io/yohn-jp/codexia-backend@sha256:" + "a" * 64
        no_grant = {"grant": False, "hasGrant": False, "expired": False, "grantBinding": None, "consumed": False,
                    "ownerCount": 0, "ownerBinding": None, "pristine": True}
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            intent = directory / "owner-setup.intent"
            marker = directory / "owner-setup.installation"
            marker.write_text("123\n")
            marker.chmod(0o600)
            (directory / "owner-setup.container").write_text(f"Image={image}\n")
            for intent_database, expected in [(None, "recovery"), ("456", "pending")]:
                if intent_database:
                    intent.write_text(f"yohn-jp/codexia:401:502:123:{intent_database}:{image}\n")
                    intent.chmod(0o600)
                with self.subTest(intent_database=intent_database):
                    with patch.object(observer, "command", return_value=(0, "true")), \
                            patch.object(observer, "sql", return_value="t"), \
                            patch.object(observer, "json_sql", side_effect=[
                                cluster, {"authExists": True, "appRelations": 10, "managedSchemas": 3},
                                {"empty": False}, no_grant
                            ]):
                        result = self.observe(directory=directory)
                        self.assertEqual(result["authState"], expected)
            intent.write_text(f"yohn-jp/codexia:401:502:123:999:{image}\n")
            with patch.object(observer, "command", return_value=(0, "true")), \
                    patch.object(observer, "sql", return_value="t"), \
                    patch.object(observer, "json_sql", side_effect=[
                        cluster, {"authExists": True, "appRelations": 10, "managedSchemas": 3},
                        {"empty": False}, no_grant
                    ]):
                with self.assertRaises(ValueError):
                    self.observe(directory=directory)

    def test_owner_setup_checkpoints_bind_marker_and_grant(self):
        cluster = {"clusterId": "123", "databaseOid": "456", "appExists": True, "rolesValid": True}
        db = {"authExists": True, "appRelations": 5, "managedSchemas": 3}
        image = "ghcr.io/yohn-jp/codexia-backend@sha256:" + "a" * 64
        no_grant = {"grant": False, "hasGrant": False, "expired": False, "grantBinding": None, "consumed": False,
                    "ownerCount": 0, "ownerBinding": None, "pristine": True}
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            intent = directory / "owner-setup.intent"
            intent.write_text(f"yohn-jp/codexia:401:502:123:456:{image}\n")
            intent.chmod(0o600)

            def observe_owner(owner, *, resume_clean=False, authoring_empty=True):
                with patch.object(observer, "command", return_value=(0, "true")), \
                        patch.object(observer, "sql", side_effect=lambda _database, query:
                                     ("t" if authoring_empty else "f") if "public.project" in query else "t"), \
                        patch.object(observer, "json_sql", side_effect=[cluster, db, {"empty": False}, owner]):
                    return self.observe(directory=directory, resume_clean=resume_clean)

            before_marker = observe_owner(no_grant)
            self.assertEqual(before_marker["authState"], "pending")
            self.assertEqual(before_marker["ownerSetupCheckpoint"], {
                "setupMarkerPresent": False, "grantBindingSha256": None,
            })
            marker = directory / "owner-setup.installation"
            marker.write_text("123\n")
            marker.chmod(0o600)
            before_grant = observe_owner(no_grant)
            self.assertEqual(before_grant["authState"], "pending")
            self.assertTrue(before_grant["ownerSetupCheckpoint"]["setupMarkerPresent"])
            issued = {**no_grant, "grant": True, "hasGrant": True, "grantBinding": "b" * 64}
            after_grant = observe_owner(issued)
            self.assertEqual(after_grant["authState"], "pending")
            self.assertNotIn("ownerGrant", after_grant)
            expired = observe_owner({**issued, "grant": False, "expired": True})
            self.assertEqual((expired["authState"], expired["ownerGrant"]), ("recovery", "expired"))
            # A row that is merely not live (no digest, owner fixed, ...) is damaged, not expired.
            for unexplained in ({**issued, "grant": False},
                                {**issued, "grant": False, "expired": True, "ownerCount": 1}):
                self.assertNotIn("ownerGrant", observe_owner(unexplained))
            self.assertEqual(after_grant["ownerSetupCheckpoint"], {
                "setupMarkerPresent": True, "grantBindingSha256": "b" * 64,
            })
            legacy = directory / "owner-setup.grant"
            legacy.write_text("unexpected stored key")
            with self.assertRaises(ValueError):
                observe_owner(issued)
            legacy.unlink()

            promoted = directory / "owner-setup.promoted"
            promoted.write_text("invalid\n")
            promoted.chmod(0o600)
            with self.assertRaises(ValueError):
                observe_owner(issued)

            promoted.unlink()
            subject = "fixture-owner"
            enrolled = {**issued, "grant": False, "consumed": True, "ownerCount": 1,
                        "ownerBinding": "sha256:" + hashlib.sha256(subject.encode()).hexdigest()}
            runtime = directory / "runtime.env"
            settings = "CODEXIA_PUBLIC_ORIGIN=https://setup.example.test\n"
            runtime.write_text(settings)
            self.assertNotIn("settingsSha256", observe_owner(enrolled))
            runtime.write_text(settings + f"CODEXIA_OAUTH_OWNER_SUBJECT={subject}\n")
            preparing = observe_owner(enrolled)
            self.assertEqual(preparing["authState"], "unprepared")
            self.assertEqual(preparing["settingsSha256"], hashlib.sha256(runtime.read_bytes()).hexdigest())
            self.assertNotIn("authoringEmpty", preparing)
            self.assertTrue(observe_owner(enrolled, resume_clean=True, authoring_empty=True)["authoringEmpty"])
            self.assertFalse(observe_owner(enrolled, resume_clean=True, authoring_empty=False)["authoringEmpty"])
            promoted.write_text("activation-ready\n")
            promoted.chmod(0o600)
            self.assertEqual(observe_owner(enrolled)["authState"], "ready")
            self.assertNotIn("authoringEmpty", observe_owner(enrolled))
            self.assertTrue(observe_owner(enrolled, resume_clean=True, authoring_empty=True)["authoringEmpty"])
            self.assertFalse(observe_owner(enrolled, resume_clean=True, authoring_empty=False)["authoringEmpty"])
            promoted.chmod(0o644)
            with self.assertRaises(ValueError):
                observe_owner(enrolled)


class TransactionTests(unittest.TestCase):
    def test_journal_binding_and_orphan_stop(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            self.assertIsNone(observer.observe_transaction(directory))
            path = directory / "deploy-transaction.json"
            data = {"format": "codexia-deploy-transaction/v2", "phase": "pending",
                    "repository": "yohn-jp/codexia", "repositoryId": 401, "ownerId": 502,
                    **{k: False for k in ("hadUnit", "gateWasOpen", "apiLinkCreated", "gateHeldForActivation", "releasePresent")}}
            path.write_text(json.dumps(data))
            self.assertEqual(observer.observe_transaction(directory)["sha256"], observer.digest(data))
            data.update(hadUnit=True, releasePresent=True, gateWasOpen=True, backupAttach={"digest": "a" * 64, "wasInstalled": True})
            path.write_text(json.dumps(data))
            self.assertEqual(observer.observe_transaction(directory)["phase"], "pending")
            data.update(phase="committed")
            path.write_text(json.dumps(data))
            with self.assertRaises(ValueError):
                observer.observe_transaction(directory)
            path.write_text("{}")
            with self.assertRaises(ValueError):
                observer.observe_transaction(directory)
            path.unlink()
            (directory / "rollback-api.container").touch()
            with self.assertRaises(ValueError):
                observer.observe_transaction(directory)


    def test_held_schema_change_reports_prior_release_and_backup_run(self):
        repository = "ghcr.io/yohn-jp/codexia-backend"
        prior = repository + "@sha256:" + "a" * 64
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"CODEXIA_IMAGE_REPOSITORY": repository}):
            directory = Path(tmp)
            data = {"format": "codexia-deploy-transaction/v2", "phase": "pending",
                    "repository": "yohn-jp/codexia", "repositoryId": 401, "ownerId": 502,
                    **{k: False for k in ("gateWasOpen", "apiLinkCreated", "gateHeldForActivation")},
                    "hadUnit": True, "releasePresent": True,
                    "backupRunId": "00000000-0000-4000-8000-000000000001",
                    "schemaChange": {"planDigest": "sha256:" + "b" * 64, "from": "sha256:" + "c" * 64,
                                     "target": "sha256:" + "d" * 64, "stepsDigest": "sha256:" + "f" * 64,
                                     "image": repository + "@sha256:" + "e" * 64}}
            (directory / "deploy-transaction.json").write_text(json.dumps(data))
            (directory / "rollback-api.container").write_text("[Container]\nImage=" + prior + "\n")
            observed = observer.observe_transaction(directory)
            self.assertEqual(observed["schemaChange"], {
                "from": "sha256:" + "c" * 64, "target": "sha256:" + "d" * 64,
                "stepsDigest": "sha256:" + "f" * 64,
                "image": data["schemaChange"]["image"], "priorImage": prior,
                "backupRunId": "00000000-0000-4000-8000-000000000001"})
            # The successful deployment retains its schema change until the committed journal is cleared.
            committed = {**data, "phase": "committed", "candidateImage": data["schemaChange"]["image"],
                         "authSettingsSha256": "9" * 64}
            (directory / "deploy-transaction.json").write_text(json.dumps(committed))
            self.assertEqual(observer.observe_transaction(directory), {
                "format": data["format"], "phase": "committed", "sha256": observer.digest(committed)})
            self.assertEqual((directory / "deploy-transaction.json").read_text(), json.dumps(committed))
            omitted = {k: v for k, v in data.items() if k != "backupRunId"}
            omitted["backupOmitted"] = True
            (directory / "deploy-transaction.json").write_text(json.dumps(omitted))
            self.assertIs(observer.observe_transaction(directory)["schemaChange"]["backupOmitted"], True)
            omitted["backupRunId"] = data["backupRunId"]
            (directory / "deploy-transaction.json").write_text(json.dumps(omitted))
            with self.assertRaises(ValueError):
                observer.observe_transaction(directory)
            # A held journal that does not record its steps is refused and left exactly as it is; nothing is inferred.
            unrecorded = {**data, "schemaChange": {k: v for k, v in data["schemaChange"].items() if k != "stepsDigest"}}
            (directory / "deploy-transaction.json").write_text(json.dumps(unrecorded))
            with self.assertRaises(ValueError):
                observer.observe_transaction(directory)
            self.assertEqual((directory / "deploy-transaction.json").read_text(), json.dumps(unrecorded))
            data["schemaChange"]["from"] = "unproven"
            (directory / "deploy-transaction.json").write_text(json.dumps(data))
            with self.assertRaises(ValueError):
                observer.observe_transaction(directory)

    def test_held_api_epoch_step_reports_the_retained_release_without_schema_bounds(self):
        repository = "ghcr.io/yohn-jp/codexia-backend"
        prior = repository + "@sha256:" + "a" * 64
        epoch = {"from": 15, "to": 17, "image": repository + "@sha256:" + "e" * 64}
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"CODEXIA_IMAGE_REPOSITORY": repository}):
            directory = Path(tmp)
            data = {"format": "codexia-deploy-transaction/v2", "phase": "pending",
                    "repository": "yohn-jp/codexia", "repositoryId": 401, "ownerId": 502,
                    **{k: False for k in ("gateWasOpen", "apiLinkCreated", "gateHeldForActivation")},
                    "hadUnit": True, "releasePresent": True,
                    "backupRunId": "00000000-0000-4000-8000-000000000001",
                    "apiEpochUpgrade": {**epoch, "frontendPending": True}}
            (directory / "deploy-transaction.json").write_text(json.dumps(data))
            (directory / "rollback-api.container").write_text("[Container]\nImage=" + prior + "\n")
            observed = observer.observe_transaction(directory)
            self.assertNotIn("schemaChange", observed)
            self.assertEqual(observed["apiEpochUpgrade"], {
                **epoch, "frontendPending": True, "priorImage": prior,
                "backupRunId": "00000000-0000-4000-8000-000000000001"})
            committed = {**data, "phase": "committed", "schemaChange": {"image": epoch["image"]}}
            (directory / "deploy-transaction.json").write_text(json.dumps(committed))
            observed = observer.observe_transaction(directory)
            self.assertEqual((observed["phase"], observed["apiEpochUpgrade"]), ("committed", epoch))
            self.assertNotIn("schemaChange", observed)
            for invalid in ({"to": 14}, {"to": 15}, {"to": 17.5}, {"from": 7}, {"from": 0}, {"to": 2**53}):
                data["apiEpochUpgrade"] = {**epoch, **invalid}
                (directory / "deploy-transaction.json").write_text(json.dumps(data))
                with self.assertRaises(ValueError):
                    observer.observe_transaction(directory)


class AbsentDatabaseResetTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location(
            "reset_absent_db", Path(__file__).resolve().parents[1] / "postgres" / "reset-absent-app-database.py")
        cls.reset = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.reset)

    def test_recheck_blocks_existing_database_before_slot_mutation(self):
        reset = self.reset
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            state = home / ".local/state/codexia-deploy"
            state.mkdir(parents=True)
            release = state / "deployed-release.json"
            release.write_text("retained")
            release.chmod(0o600)
            with patch.object(reset, "exists", return_value=True), \
                    patch.object(reset, "admin_sql", return_value="123|false|true"), \
                    patch.object(reset, "stop_slot") as stop:
                with self.assertRaises(ValueError):
                    reset.converge("123", home)
                stop.assert_not_called()
            self.assertTrue(release.exists())

    def test_verified_missing_database_cleans_only_obsolete_state_then_creates(self):
        reset = self.reset
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            state = home / ".local/state/codexia-deploy"
            auth = home / ".config/codexia-auth"
            for directory in (state, auth):
                directory.mkdir(parents=True)
            old = [state / "deployed-release.json", state / "owner-setup.promoted", auth / "runtime.env"]
            backup = state / "backup.age"
            for path in old + [backup]:
                path.write_text("fixture")
                path.chmod(0o600)
            old[0].write_text(json.dumps({"format": "codexia-push-deployment/v1", "repository": "yohn-jp/codexia",
                                          "repositoryId": 401, "ownerId": 502}))
            events = []

            def sql(query, read_only=True):
                if query.startswith("CREATE"):
                    self.assertTrue(all(not path.exists() for path in old))
                    self.assertFalse(read_only)
                    events.append("create")
                    return ""
                if query.startswith("SELECT pg_get_userbyid"):
                    return "codexia_owner"
                return "123|true|true"

            with patch.object(reset, "exists", return_value=True), \
                    patch.object(reset, "admin_sql", side_effect=sql), \
                    patch.object(reset, "verify_api_container"), \
                    patch.object(reset, "service_state", return_value=False), \
                    patch.object(reset, "command"), \
                    patch.object(reset, "close_publication_gate", side_effect=lambda: events.append("gate-closed")), \
                    patch.object(reset, "stop_slot", side_effect=lambda name, _: events.append(name)):
                reset.converge("123", home)
            self.assertEqual(events, ["gate-closed", "codexia-api", "create"])
            self.assertTrue(backup.exists())

    def test_unknown_or_unreachable_db_never_stops_services(self):
        reset = self.reset
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / ".local/state/codexia-deploy").mkdir(parents=True)
            with patch.object(reset, "exists", return_value=True), \
                    patch.object(reset, "admin_sql", side_effect=ValueError("unreachable")), \
                    patch.object(reset, "stop_slot") as stop:
                with self.assertRaises(ValueError):
                    reset.converge("123", home)
                stop.assert_not_called()

    def test_absent_cluster_is_left_to_canonical_base_creation(self):
        reset = self.reset
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / ".local/state/codexia-deploy").mkdir(parents=True)
            with patch.object(reset, "exists", return_value=False), \
                    patch.object(reset, "admin_sql") as sql, \
                    patch.object(reset, "service_state", return_value=False), \
                    patch.object(reset, "command"), \
                    patch.object(reset, "close_publication_gate") as gate, \
                    patch.object(reset, "stop_slot") as stop:
                reset.converge("absent", home)
                sql.assert_not_called()
                gate.assert_called_once_with()
                stop.assert_called_once()


    def test_foreign_release_residue_prevents_reset(self):
        reset = self.reset
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            state = home / ".local/state/codexia-deploy"
            state.mkdir(parents=True)
            release = state / "deployed-release.json"
            release.write_text(json.dumps({"format": "codexia-push-deployment/v1", "repository": "yohn-jp/codexia",
                                          "repositoryId": 818, "ownerId": 502}))
            release.chmod(0o600)
            with patch.object(reset, "verify_absent"), patch.object(reset, "stop_slot") as stop, \
                    patch.object(reset, "verify_api_container", side_effect=AssertionError) as inspect_api:
                with self.assertRaises(ValueError):
                    reset.converge("absent", home)
                inspect_api.assert_not_called()
                stop.assert_not_called()
            self.assertTrue(release.exists())

    def test_pending_transaction_prevents_reset(self):
        reset = self.reset
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            state = home / ".local/state/codexia-deploy"
            state.mkdir(parents=True)
            (state / "deploy-transaction.json").write_text("fixture")
            with patch.object(reset, "verify_absent"), patch.object(reset, "stop_slot") as stop:
                with self.assertRaises(ValueError):
                    reset.converge("absent", home)
                stop.assert_not_called()


class LockedCredentialTests(unittest.TestCase):
    def test_mutation_and_missing_or_new_credential_invalidate_preserved_set_under_host_lock(self):
        names = observer.BASE_SECRETS + observer.AUTH_SECRETS
        ids = {name: "initial-" + name for name in names}

        def podman(argv, *args):
            self.assertEqual(argv, ["podman", "secret", "ls", "--format", "{{.Name}} {{.ID}}"])
            return 0, "\n".join(f"{name} {identity}" for name, identity in ids.items())

        with tempfile.TemporaryDirectory() as directory, patch.object(Path, "home", return_value=Path(directory)):
            path = Path(directory) / ".local/state/codexia-deploy/host.lock"
            path.parent.mkdir(parents=True)
            with path.open("w") as lock, patch.object(observer, "command", side_effect=podman):
                expected = observer.digest(observer.secret_identities())
                observer.verify_secret_identities(expected, lock.fileno())
                with (path.parent / "other").open("w") as other:
                    with self.assertRaises(ValueError):
                        observer.verify_secret_identities(expected, other.fileno())
                ids[observer.AUTH_SECRETS[1]] = "rotated"
                with self.assertRaises(ValueError):
                    observer.verify_secret_identities(expected, lock.fileno())
                ids[observer.AUTH_SECRETS[1]] = "initial-" + observer.AUTH_SECRETS[1]
                for name in observer.AUTH_SECRETS:
                    del ids[name]
                with self.assertRaises(ValueError):
                    observer.verify_secret_identities(observer.digest(observer.secret_identities()), lock.fileno())
                del ids[names[0]]
                with self.assertRaises(ValueError):
                    observer.verify_secret_identities(observer.digest(observer.secret_identities()), lock.fileno())

    def test_batched_secret_observation_rejects_duplicate_or_malformed_known_identities(self):
        command_args = ["podman", "secret", "ls", "--format", "{{.Name}} {{.ID}}"]
        base = observer.BASE_SECRETS[0]
        with patch.object(observer, "command", return_value=(0, f"{base} id-1\ncustom-extra id-2")) as command:
            self.assertEqual(observer.secret_identities(), {base: observer.digest("id-1")})
            command.assert_called_once_with(command_args)
        for payload in (f"{base} id-1\n{base} id-2", f"{base} ", "malformed"):
            with self.subTest(payload=payload), patch.object(observer, "command", return_value=(0, payload)):
                with self.assertRaises(ValueError):
                    observer.secret_identities()


if __name__ == "__main__":
    unittest.main()
