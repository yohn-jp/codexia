import importlib.util
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "postgres" / "state-backend-files.py"
SPEC = importlib.util.spec_from_file_location("state_files", SCRIPT)
state_files = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(state_files)


def run(*args):
    return subprocess.run([sys.executable, "-I", str(SCRIPT), *args], capture_output=True, text=True)


class StateBackendFilesTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name) / "opentofu"

    def test_creates_owner_only_files_once_and_never_rotates(self):
        first = run("ensure", str(self.directory))
        self.assertEqual((first.returncode, first.stdout.strip()), (0, "CREATED state.passphrase state.pgpass"))
        self.assertEqual(stat.S_IMODE(self.directory.stat().st_mode), 0o700)
        for name in ("state.passphrase", "state.pgpass"):
            self.assertEqual(stat.S_IMODE((self.directory / name).stat().st_mode), 0o600)
        before = {name: (self.directory / name).read_bytes() for name in ("state.passphrase", "state.pgpass")}
        second = run("ensure", str(self.directory))
        self.assertEqual((second.returncode, second.stdout.strip()), (0, "UNCHANGED"))
        self.assertEqual(before, {name: (self.directory / name).read_bytes() for name in before})

    def test_password_matches_pgpass_and_nothing_secret_reaches_other_streams(self):
        run("ensure", str(self.directory))
        password = run("password", str(self.directory))
        pgpass = (self.directory / "state.pgpass").read_text().rstrip("\n")
        self.assertEqual(pgpass, f"*:*:tofu_state:codexia_state:{password.stdout}")
        self.assertRegex(password.stdout, r"^[0-9a-f]{64}$")
        self.assertEqual(password.stderr, "")
        passphrase = (self.directory / "state.passphrase").read_text()
        self.assertGreaterEqual(len(passphrase), 48)
        for stream in (run("verify", str(self.directory)),):
            self.assertEqual((stream.returncode, stream.stdout, stream.stderr), (0, "", ""))

    def test_rejects_loose_mode_symlink_and_malformed_content(self):
        run("ensure", str(self.directory))
        pgpass = self.directory / "state.pgpass"
        pgpass.chmod(0o640)
        failed = run("verify", str(self.directory))
        self.assertEqual(failed.returncode, 1)
        self.assertNotIn(pgpass.read_text().split(":")[-1].strip(), failed.stderr)
        pgpass.chmod(0o600)
        pgpass.write_text("*:*:tofu_state:codexia_state:short\n")
        self.assertEqual(run("verify", str(self.directory)).returncode, 1)
        pgpass.unlink()
        target = self.directory.parent / "elsewhere"
        target.write_text("*:*:tofu_state:codexia_state:" + "a" * 64 + "\n")
        target.chmod(0o600)
        pgpass.symlink_to(target)
        self.assertEqual(run("verify", str(self.directory)).returncode, 1)

    def test_completes_an_interrupted_creation_without_replacing_the_passphrase(self):
        run("ensure", str(self.directory))
        passphrase = (self.directory / "state.passphrase").read_bytes()
        (self.directory / "state.pgpass").unlink()
        (self.directory / ".state.pgpass.new").write_text("partial")
        resumed = run("ensure", str(self.directory))
        self.assertEqual((resumed.returncode, resumed.stdout.strip()), (0, "CREATED state.pgpass"))
        self.assertEqual((self.directory / "state.passphrase").read_bytes(), passphrase)
        self.assertEqual(sorted(entry.name for entry in self.directory.iterdir()), ["state.passphrase", "state.pgpass"])

    def test_never_replaces_a_lost_passphrase(self):
        run("ensure", str(self.directory))
        (self.directory / "state.passphrase").unlink()
        self.assertEqual(run("ensure", str(self.directory)).returncode, 1)
        self.assertFalse((self.directory / "state.passphrase").exists())

    def test_rejects_unsafe_directory(self):
        self.directory.mkdir(mode=0o755)
        self.directory.chmod(0o755)
        self.assertEqual(run("ensure", str(self.directory)).returncode, 1)
        self.assertEqual(run("ensure", "relative/path").returncode, 1)


if __name__ == "__main__":
    unittest.main()
