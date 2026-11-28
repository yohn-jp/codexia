#!/usr/bin/python
"""Read one certified image's embedded identity without running the image."""

import base64
import os
import re
import stat
import tempfile

from ansible.module_utils.basic import AnsibleModule


def read_identity(module, image):
    # Admission precedes the deployment lock. Overlapping invocations must never
    # share either a metadata container or a pathname for the copied identity.
    with tempfile.TemporaryDirectory(dir=module.tmpdir) as directory:
        path = os.path.join(directory, "identity.json")
        rc, stdout, _ = module.run_command(
            ["podman", "create", "--image-volume=ignore", "--entrypoint", "/bin/false", image]
        )
        container_id = stdout.strip()
        if rc or not re.fullmatch(r"[0-9a-f]{64}", container_id):
            raise RuntimeError("Could not create the stopped candidate metadata container")
        try:
            rc, _, _ = module.run_command(
                ["podman", "cp", f"{container_id}:/app/update-identity.json", path]
            )
            if rc:
                raise RuntimeError("Could not copy the embedded candidate identity")
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as identity:
                if not stat.S_ISREG(os.fstat(identity.fileno()).st_mode):
                    raise RuntimeError("The embedded candidate identity must be a regular file")
                return base64.b64encode(identity.read()).decode("ascii")
        finally:
            rc, _, _ = module.run_command(["podman", "rm", "--force", container_id])
            if rc:
                raise RuntimeError("Could not remove the stopped candidate metadata container")


def main():
    module = AnsibleModule(argument_spec={"image": {"type": "str", "required": True}})
    try:
        content = read_identity(module, module.params["image"])
    except OSError:
        module.fail_json(msg="Could not read or clean up the private candidate metadata file")
    except RuntimeError as error:
        module.fail_json(msg=str(error))
    else:
        module.exit_json(changed=False, content=content)


if __name__ == "__main__":
    main()
