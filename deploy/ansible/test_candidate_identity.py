import base64
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier

from library.codexia_candidate_identity import read_identity


class StoppedContainer:
    """Model the three Podman operations on one candidate, including copy interleaving."""

    def __init__(self, root, digit, *, copied=None, failure=None):
        self.tmpdir = root
        self.container_id = digit * 64
        self.image = "example.invalid/backend@sha256:" + self.container_id
        self.payload = ('{"sourceSha":"' + digit * 40 + '"}\n').encode()
        self.copied = copied
        self.failure = failure
        self.operations = []
        self.destination = None

    def run_command(self, args):
        program, operation, *arguments = args
        assert Path(program).name == "podman"
        self.operations.append(operation)
        if operation == self.failure:
            return 1, "", f"{operation} failed"
        if operation == "create":
            assert arguments == ["--image-volume=ignore", "--entrypoint", "/bin/false", self.image]
            return 0, self.container_id + "\n", ""
        if operation == "cp":
            source, destination = arguments
            assert source == self.container_id + ":/app/update-identity.json"
            self.destination = Path(destination)
            if self.failure == "symlink":
                other_file = Path(self.tmpdir) / "outside-identity.json"
                other_file.write_bytes(self.payload)
                self.destination.symlink_to(other_file)
            else:
                self.destination.write_bytes(self.payload)
            if self.copied:
                self.copied.wait(timeout=5)
            return 0, "", ""
        if operation == "rm":
            assert arguments == ["--force", self.container_id]
            return 0, self.container_id + "\n", ""
        raise AssertionError(f"Unexpected Podman operation {operation!r}")


class CandidateIdentityTests(unittest.TestCase):
    def test_two_concurrent_candidates_return_only_their_own_embedded_identity(self):
        with tempfile.TemporaryDirectory() as root:
            barrier = Barrier(2)
            candidates = [StoppedContainer(root, digit, copied=barrier) for digit in "ab"]
            with ThreadPoolExecutor(max_workers=2) as pool:
                reads = [pool.submit(read_identity, candidate, candidate.image) for candidate in candidates]
                for candidate, read in zip(candidates, reads):
                    self.assertEqual(base64.b64decode(read.result(), validate=True), candidate.payload)
            self.assertNotEqual(candidates[0].destination, candidates[1].destination)
            for candidate in candidates:
                self.assertEqual(candidate.operations, ["create", "cp", "rm"])
                self.assertFalse(candidate.destination.exists())

    def test_copy_failure_still_releases_stopped_container(self):
        with tempfile.TemporaryDirectory() as root:
            candidate = StoppedContainer(root, "a", failure="cp")
            with self.assertRaises(RuntimeError):
                read_identity(candidate, candidate.image)
            self.assertEqual(candidate.operations, ["create", "cp", "rm"])

    def test_remove_failure_prevents_admission_even_after_a_successful_read(self):
        with tempfile.TemporaryDirectory() as root:
            candidate = StoppedContainer(root, "b", failure="rm")
            with self.assertRaises(RuntimeError):
                read_identity(candidate, candidate.image)
            self.assertEqual(candidate.operations, ["create", "cp", "rm"])
            self.assertFalse(candidate.destination.exists())

    def test_copied_symlink_cannot_supply_host_metadata(self):
        with tempfile.TemporaryDirectory() as root:
            candidate = StoppedContainer(root, "a", failure="symlink")
            with self.assertRaises(OSError):
                read_identity(candidate, candidate.image)
            self.assertEqual(candidate.operations, ["create", "cp", "rm"])
            self.assertFalse(candidate.destination.is_symlink())


if __name__ == "__main__":
    unittest.main()
