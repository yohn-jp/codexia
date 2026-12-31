#!/usr/bin/env python3
import importlib.util
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "check_postgres_volume", Path(__file__).resolve().parents[1] / "postgres" / "check-volume.py"
)
check_volume = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_volume)
inspect_volume = check_volume.inspect_volume


class PostgresVolumeLayoutTests(unittest.TestCase):
    def test_empty_volume_is_safe_for_fresh_initialization(self):
        with tempfile.TemporaryDirectory() as temporary:
            self.assertEqual(inspect_volume(Path(temporary)), {"state": "empty"})

    def test_lost_found_does_not_make_a_new_filesystem_look_adopted(self):
        with tempfile.TemporaryDirectory() as temporary:
            (Path(temporary) / "lost+found").mkdir()
            self.assertEqual(inspect_volume(Path(temporary)), {"state": "empty"})

    def test_postgres_18_cluster_is_adoptable(self):
        with tempfile.TemporaryDirectory() as temporary:
            pgdata = Path(temporary) / "18" / "docker"
            pgdata.mkdir(parents=True)
            (pgdata / "PG_VERSION").write_text("18\n", encoding="ascii")
            (pgdata / "global").mkdir()
            (pgdata / "global" / "pg_control").write_bytes(b"control")
            (pgdata / "base").mkdir()
            (pgdata / "pg_wal").mkdir()
            self.assertEqual(
                inspect_volume(Path(temporary)),
                {"state": "ready", "version": "18"},
            )

    def test_postgres_18_version_without_core_cluster_files_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            pgdata = Path(temporary) / "18" / "docker"
            pgdata.mkdir(parents=True)
            (pgdata / "PG_VERSION").write_text("18\n", encoding="ascii")
            (pgdata / "global").mkdir()
            self.assertEqual(
                inspect_volume(Path(temporary)),
                {"state": "mismatch", "reason": "missing-core-directory-base"},
            )

    def test_other_postgres_major_is_rejected_without_rewriting_the_volume(self):
        with tempfile.TemporaryDirectory() as temporary:
            pgdata = Path(temporary) / "18" / "docker"
            pgdata.mkdir(parents=True)
            (pgdata / "PG_VERSION").write_text("17\n", encoding="ascii")
            before = (pgdata / "PG_VERSION").read_bytes()
            self.assertEqual(
                inspect_volume(Path(temporary)),
                {"state": "mismatch", "reason": "postgres-major-version", "version": "17"},
            )
            self.assertEqual((pgdata / "PG_VERSION").read_bytes(), before)

    def test_nonempty_cluster_without_pg_version_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            pgdata = Path(temporary) / "18" / "docker"
            pgdata.mkdir(parents=True)
            (pgdata / "global").mkdir()
            self.assertEqual(
                inspect_volume(Path(temporary)),
                {"state": "mismatch", "reason": "missing-pg-version"},
            )

    def test_data_outside_the_canonical_pgdata_directory_is_rejected(self):
        for relative in ("PG_VERSION", "pgdata/PG_VERSION"):
            with self.subTest(relative=relative), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                version = root / relative
                version.parent.mkdir(exist_ok=True)
                version.write_bytes(b"17\n")
                self.assertEqual(
                    inspect_volume(root),
                    {"state": "mismatch", "reason": "unexpected-volume-layout"},
                )
                self.assertEqual(version.read_bytes(), b"17\n")
                self.assertFalse((root / "18").exists())

    def test_symlinked_major_directory_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "volume"
            root.mkdir()
            outside = Path(temporary) / "outside"
            outside.mkdir()
            (root / "18").symlink_to(outside, target_is_directory=True)
            self.assertEqual(
                inspect_volume(root),
                {"state": "mismatch", "reason": "symlinked-postgres-major-directory"},
            )

    def test_symlinked_pgdata_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "volume"
            root.mkdir()
            pgdata = root / "18" / "docker"
            pgdata.parent.mkdir()
            outside = Path(temporary) / "outside"
            outside.mkdir()
            (outside / "PG_VERSION").write_text("18\n", encoding="ascii")
            pgdata.symlink_to(outside, target_is_directory=True)
            self.assertEqual(
                inspect_volume(root),
                {"state": "mismatch", "reason": "symlinked-pgdata"},
            )


if __name__ == "__main__":
    unittest.main()
