import importlib.util
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location("host_contract", Path(__file__).with_name("host-contract.py"))
contract = importlib.util.module_from_spec(spec)
spec.loader.exec_module(contract)


class HostContractTest(unittest.TestCase):
    def test_matching_disjoint_ranges(self):
        contract.validate_ranges("alice:100000:65536\ncodexia:165536:65536\n", "codexia", 1001)

    def test_numeric_owner(self):
        contract.validate_ranges("1001:100000:65536\n", "codexia", 1001)

    def test_subgid_numeric_owner_is_uid_not_gid(self):
        contract.validate_ranges("1001:100000:65536", "codexia", 1001, 1002)
        with self.assertRaises(ValueError):
            contract.validate_ranges("1002:100000:65536", "codexia", 1001, 1002)

    def test_reject_missing_short_or_unsafe_ranges(self):
        for text in ("alice:100000:65536", "codexia:100000:65535",
                     "codexia:0:65536", "codexia:100000:65536\nalice:165535:65536",
                     "codexia:100000:65536\n1001:100001:65536", "codexia:bad:65536",
                     "codexia:4294967290:65536"):
            with self.subTest(text=text), self.assertRaises(ValueError):
                contract.validate_ranges(text, "codexia", 1001)

    def test_linger_guard_uses_actual_home_and_refuses_inactive_existing_units(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            calls = []
            def run(argv, **_):
                calls.append(argv)
                return SimpleNamespace(returncode=status)
            for status in (3, 4):
                contract.guard_linger(1001, home, run=run)
            for path in (".config/containers/systemd", ".config/systemd/user"):
                units = home / path
                units.mkdir(parents=True)
                status = 0
                contract.guard_linger(1001, home, run=run)
                for status in (3, 4):
                    with self.assertRaisesRegex(ValueError, "explicit maintenance"):
                        contract.guard_linger(1001, home, run=run)
                units.rmdir()
            status = 1
            with self.assertRaisesRegex(ValueError, "Could not observe"):
                contract.guard_linger(1001, home, run=run)
            self.assertTrue(all(argv[1:] == ["is-active", "user@1001.service"] for argv in calls))
