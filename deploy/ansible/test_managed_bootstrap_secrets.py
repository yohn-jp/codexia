import fcntl
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

SPEC = importlib.util.spec_from_file_location("managed", Path(__file__).with_name("managed-bootstrap-secrets.py"))
managed = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(managed)


class ManagedSecretsTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.state = self.home / ".local/state/codexia-deploy"
        self.state.mkdir(parents=True, mode=0o700)
        self.store = {}
        self.resources = set()
        self.fail = None
        self.host = hashlib.sha256(Path("/etc/machine-id").read_text().strip().encode()).hexdigest()
        mock = patch.object(managed, "podman", side_effect=self.podman)
        mock.start()
        self.addCleanup(mock.stop)

    def podman(self, kind, operation, *args, data=None, allowed=(0,)):
        if kind == "info":
            return SimpleNamespace(stdout="true\n")
        if operation == "exists":
            name, = args
            present = name in self.store if kind == "secret" else (kind, name) in self.resources
            return SimpleNamespace(returncode=0 if present else 1)
        if (kind, operation) == ("secret", "inspect"):
            flag, name = args
            assert flag == "--showsecret"
            ident, contents = self.store[name]
            return SimpleNamespace(stdout=json.dumps([{"ID": ident, "Spec": {"Name": name}, "SecretData": contents}]))
        if (kind, operation) == ("secret", "create"):
            name, source = args
            assert source == "-" and name not in self.store
            if self.fail == name:
                raise ValueError("synthetic interruption")
            self.store[name] = ("synthetic-id-" + name, data)
            return SimpleNamespace(stdout="created")
        self.failTest((kind, operation))

    def admit(self):
        return {"host": self.host, "hashes": {name: managed.inspect(name)[0] for name in self.store}}

    def run_bootstrap(self, *, installing=True, admitted=None):
        return managed.converge(self.home, admitted if admitted is not None else self.admit(), installing)

    def test_fresh_idempotence_and_existing_adoption(self):
        self.assertTrue(self.run_bootstrap())
        saved = self.store.copy()
        self.assertEqual(set(saved), set(managed.NAMES))
        self.assertEqual(len({saved[k][1] for k in saved}), len(saved))
        self.assertRegex(managed.auth_password(saved[managed.AUTH_URL][1]), "^[a-f0-9]{64}$")
        self.assertNotIn(saved[managed.APP][1], (self.state / "bootstrap-secret-ids.json").read_text())
        self.resources.add(("volume", "codexia-postgres"))
        self.assertFalse(self.run_bootstrap(installing=False))
        self.assertEqual(self.store, saved)
        (self.state / "bootstrap-secret-ids.json").unlink()
        self.assertTrue(self.run_bootstrap(installing=False))
        self.assertEqual(self.store, saved)

    def test_interrupted_creation_reuses_exact_values(self):
        self.fail = managed.AUTH_URL
        old = self.admit()
        with self.assertRaises(ValueError):
            self.run_bootstrap(admitted=old)
        partial = self.store.copy()
        self.assertEqual(set(partial), {managed.ADMIN, managed.APP})
        self.fail = None
        with self.assertRaises(ValueError):
            self.run_bootstrap(admitted=old)
        self.run_bootstrap()
        self.assertEqual({k: self.store[k] for k in partial}, partial)

    def test_explicit_base_import_preserves_exact_bytes_and_is_idempotent(self):
        values = {managed.ADMIN: "1" * 64, managed.APP: "2" * 64 + "\n"}
        payload = {"approved": True, "values": values}
        self.assertTrue(managed.import_explicit(self.home, payload, managed.BASE_NAMES))
        self.assertEqual({name: self.store[name][1] for name in managed.BASE_NAMES}, values)
        self.assertFalse(managed.import_explicit(self.home, payload, managed.BASE_NAMES))
        self.assertEqual({name: self.store[name][1] for name in managed.BASE_NAMES}, values)

    def test_explicit_import_requires_approval_before_podman_work(self):
        values = {managed.ADMIN: "1" * 64, managed.APP: "2" * 64}
        with self.assertRaises(ValueError):
            managed.import_explicit(self.home, {"approved": False, "values": values}, managed.BASE_NAMES)
        self.assertFalse(self.store)

    def test_explicit_import_checks_every_existing_value_before_creating_missing_secrets(self):
        self.store[managed.ADMIN] = ("admin-id", "9" * 64)
        before = self.store.copy()
        values = {managed.ADMIN: "1" * 64, managed.APP: "2" * 64}
        with self.assertRaises(ValueError):
            managed.import_explicit(self.home, {"approved": True, "values": values}, managed.BASE_NAMES)
        self.assertEqual(self.store, before)

    def test_explicit_base_import_refuses_missing_secret_beside_existing_runtime(self):
        self.store[managed.ADMIN] = ("admin-id", "1" * 64)
        self.resources.add(("volume", "codexia-postgres"))
        values = {managed.ADMIN: "1" * 64, managed.APP: "2" * 64}
        with self.assertRaises(ValueError):
            managed.import_explicit(self.home, {"approved": True, "values": values}, managed.BASE_NAMES)
        self.assertNotIn(managed.APP, self.store)

    def test_explicit_auth_import_validates_dedicated_identity_and_preserves_values(self):
        values = {
            managed.AUTH_URL: "postgresql://codexia_auth_runtime:Auth%40fixture%3Asecret-3981@codexia-db:5432/codexia",
            managed.AUTH: "a" * 32,
            managed.INTROSPECTION: "b" * 16,
        }
        self.assertTrue(managed.import_explicit(self.home, {"approved": True, "values": values}, managed.AUTH_NAMES))
        self.assertEqual({name: self.store[name][1] for name in managed.AUTH_NAMES}, values)
        invalid = {**values, managed.AUTH_URL: "postgresql://codexia@codexia-db:5432/codexia"}
        with self.assertRaises(ValueError):
            managed.import_explicit(self.home, {"approved": True, "values": invalid}, managed.AUTH_NAMES)

    def test_explicit_auth_import_keeps_database_role_passwords_independent(self):
        self.store[managed.ADMIN] = ("admin-id", "a" * 64)
        values = {
            managed.AUTH_URL: f"postgresql://codexia_auth_runtime:{'a' * 64}@codexia-db:5432/codexia",
            managed.AUTH: "b" * 32,
            managed.INTROSPECTION: "c" * 16,
        }
        with self.assertRaisesRegex(ValueError, "independent from the base database credentials"):
            managed.import_explicit(self.home, {"approved": True, "values": values}, managed.AUTH_NAMES)
        self.assertNotIn(managed.AUTH, self.store)

    def test_missing_live_credentials_or_durable_checkpoint_require_recovery(self):
        self.resources.add(("volume", "codexia-data"))
        with self.assertRaises(ValueError):
            self.run_bootstrap()
        self.assertFalse(self.store)
        self.resources.clear()
        self.run_bootstrap()
        del self.store[managed.AUTH]
        with self.assertRaises(ValueError):
            self.run_bootstrap()
        self.assertNotIn(managed.AUTH, self.store)

    def test_legacy_tunnel_container_or_credential_requires_owner_cleanup(self):
        self.resources.add(("container", managed.LEGACY_TUNNEL_CONTAINER))
        with self.assertRaises(ValueError):
            self.run_bootstrap()
        self.assertFalse(self.store)
        self.resources.clear()
        self.run_bootstrap()
        self.assertFalse(self.run_bootstrap(installing=False))
        self.store[managed.LEGACY_TUNNEL_SECRET] = ("legacy-id", "unread legacy credential")
        before = self.store.copy()
        with self.assertRaises(ValueError):
            self.run_bootstrap(installing=False)
        self.assertEqual(self.store, before)

    def test_refuses_mismatch_before_writing_any_secret(self):
        self.store[managed.APP] = ("application", "invalid-password")
        invalid = self.store.copy()
        with self.assertRaises(ValueError):
            self.run_bootstrap()
        self.assertEqual(self.store, invalid)

    def test_requires_current_host_and_exclusive_lock_and_no_recovery_journal(self):
        with self.assertRaises(ValueError):
            self.run_bootstrap(admitted={"host": "0" * 64, "hashes": {}})
        with (self.state / "host.lock").open("r+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                self.run_bootstrap()
        (self.state / "deploy-transaction.json").touch()
        with self.assertRaises(ValueError):
            self.run_bootstrap()
        self.assertFalse(self.store)


if __name__ == "__main__":
    unittest.main()
