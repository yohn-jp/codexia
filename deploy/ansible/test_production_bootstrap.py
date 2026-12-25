"""Production controller tests using independent disposable SSH identities."""
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml

spec = importlib.util.spec_from_file_location("bootstrap", Path(__file__).with_name("prepare-production-bootstrap.py"))
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)


class ControllerTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.tmp = Path(directory.name)
        for name in ("admin", "host"):
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(self.tmp / name)], check=True)
        self.host = "vm.example.invalid"
        cloudflared = self.tmp / "cloudflared"
        cloudflared.write_text("#!/bin/sh\nexit 0\n")
        cloudflared.chmod(0o700)
        self.env = {
            "GITHUB_ACTIONS": "true", "GITHUB_REPOSITORY": "yohn-jp/codexia", "GITHUB_REF": "refs/heads/main",
            "GITHUB_REPOSITORY_ID": "401", "GITHUB_REPOSITORY_OWNER_ID": "502",
            "GITHUB_EVENT_NAME": "workflow_dispatch", "RUNNER_TEMP": directory.name, "CODEXIA_BOOTSTRAP_HOST": self.host,
            "CODEXIA_BOOTSTRAP_SSH_USER": "admin",
            "CODEXIA_MANAGEMENT_HOSTNAME": self.host,
            "CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET": json.dumps({
                "repository": "yohn-jp/codexia", "repositoryId": 401, "ownerId": 502,
                "sshHostname": self.host, "sshPolicyId": "10000000-0000-4000-8000-000000000001",
            }),
            "CODEXIA_BOOTSTRAP_SSH_PRIVATE_KEY": (self.tmp / "admin").read_text(),
            "CODEXIA_BOOTSTRAP_SSH_KNOWN_HOSTS": self.host + " " + (self.tmp / "host.pub").read_text(),
        }
    def prepare(self):
        target = Path(bootstrap.prepare(self.env)["control"])
        group = yaml.safe_load((target / "inventory.yml").read_text())["all"]["children"]["codexia"]
        self.assertEqual(list(group["hosts"]), ["codexia-target"])
        connection = group["hosts"]["codexia-target"]
        self.assertEqual(connection["ansible_user"], "admin")
        self.assertEqual(connection["ansible_host"], "codexia-bootstrap-target")
        runtime = json.loads((target / "runtime-vars.json").read_text())
        self.assertNotIn("ansible_host", runtime)
        return target, group["vars"], runtime

    def test_bootstrap_config_routes_pinned_ssh_via_protected_cloudflare(self):
        target, _, _ = self.prepare()
        config = target.parent / "ssh/config"
        effective = subprocess.run(["ssh", "-G", "-F", str(config), "codexia-bootstrap-target"],
                                   check=True, capture_output=True, text=True).stdout.lower()
        self.assertIn(f"hostname {self.host}", effective)
        self.assertIn("stricthostkeychecking true", effective)
        self.assertIn("proxycommand ", effective)
        self.assertIn("cloudflared-proxy.sh", effective)
        self.assertNotIn("proxycommand none", effective)
        self.assertIn("userknownhostsfile ", effective)

    def test_bootstrap_refuses_unbound_cloudflare_management(self):
        self.env["CODEXIA_MANAGEMENT_HOSTNAME"] = "other.example.invalid"
        with self.assertRaisesRegex(bootstrap.InvalidBootstrapInput, "management hostname"):
            self.prepare()

    def test_bootstrap_refuses_foreign_cloudflare_target(self):
        target = json.loads(self.env["CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET"])
        target["repositoryId"] = 999
        self.env["CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET"] = json.dumps(target)
        with self.assertRaisesRegex(bootstrap.InvalidBootstrapInput, "protected repository"):
            self.prepare()

    def test_bootstrap_refuses_missing_cloudflared(self):
        (self.tmp / "cloudflared").unlink()
        with self.assertRaisesRegex(bootstrap.InvalidBootstrapInput, "transport is unavailable"):
            self.prepare()

    def test_access_only_needs_connection(self):
        target, values, runtime = self.prepare()
        self.assertEqual(runtime["codexia_stage"], "inspect")
        self.assertEqual(sorted(f.name for f in target.iterdir()), ["inventory.yml", "runtime-vars.json"])
        self.assertNotIn("codexia_secrets_approved", values)

    def test_refuses_unpinned_host(self):
        self.env["CODEXIA_BOOTSTRAP_HOST"] = "other.example.invalid"
        self.env["CODEXIA_MANAGEMENT_HOSTNAME"] = "other.example.invalid"
        target = json.loads(self.env["CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET"])
        target["sshHostname"] = "other.example.invalid"
        self.env["CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET"] = json.dumps(target)
        # Bind the management target first so the independent pin is exercised.
        with self.assertRaisesRegex(bootstrap.InvalidBootstrapInput, "pinned"):
            self.prepare()

    def test_refuses_non_admin_user(self):
        self.env["CODEXIA_BOOTSTRAP_SSH_USER"] = "codexia"
        with self.assertRaisesRegex(bootstrap.InvalidBootstrapInput, "independent"):
            self.prepare()
