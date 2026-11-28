#!/usr/bin/python
"""Read the requested base Quadlets by name without enumerating the unit directory."""

import hashlib
import os
import stat

from ansible.module_utils.basic import AnsibleModule


def regular_file_sha256(path):
    # O_NONBLOCK allows fstat to reject a FIFO without waiting for a writer.
    # File type and contents must be observed on the same descriptor.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Not a regular file")
        digest = hashlib.sha256()
        while chunk := os.read(fd, 64 * 1024):
            digest.update(chunk)
        return digest.hexdigest()
    finally:
        os.close(fd)


def main():
    module = AnsibleModule(
        argument_spec={
            "directory": {"type": "path", "required": True},
            "names": {"type": "list", "elements": "str", "required": True},
        },
        supports_check_mode=True,
    )
    checksums = {}
    for name in module.params["names"]:
        if name in ("", ".", "..") or name != os.path.basename(name) or name in checksums:
            module.fail_json(msg="Expected distinct Quadlet basenames")
        try:
            checksums[name] = regular_file_sha256(os.path.join(module.params["directory"], name))
        except (OSError, ValueError):
            module.fail_json(msg=f"Base Quadlet could not be read as a regular file: {name}")
    module.exit_json(changed=False, checksums=checksums)


if __name__ == "__main__":
    main()
