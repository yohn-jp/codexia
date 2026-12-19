"""Exercise the real systemd gate on the disposable rootless lifecycle host."""
import os
import socket
import subprocess
import sys

service_user = sys.argv[1]
gate_address = "/run/codexia-ingress.sock"
origin = "/var/lib/codexia-origin/api.sock"


def gate(verb):
    return subprocess.check_output(
        ["sudo", "-u", service_user, "sudo", "-n", "/usr/local/sbin/codexia-api-gate", verb],
        text=True,
    ).strip()


def reject_connection(path, group):
    subprocess.run(["sudo", "-u", "nobody", "-g", group, "python3", "-c", """
import socket, sys
with socket.socket(socket.AF_UNIX) as client:
    client.settimeout(3)
    try:
        client.connect(sys.argv[1])
    except PermissionError:
        sys.exit(0)
    raise AssertionError("Unauthorized socket connection")
""", path], check=True)


assert gate("status") == "closed"
assert not os.path.lexists(gate_address)
# The API container runs with this umask (PodmanArgs=--umask=0007) so the origin directory's default ACL stays effective.
os.umask(0o007)
with socket.socket(socket.AF_UNIX) as listener:
    listener.bind(origin)
    try:
        listener.listen()
        listener.settimeout(5)
        reject_connection(origin, "codexia-ingress")
        gate("open")
        try:
            assert gate("status") == "open"
            reject_connection(gate_address, "nogroup")
            with subprocess.Popen(["sudo", "-u", "nobody", "-g", "codexia-ingress", "python3", "-c", """
import socket, sys
with socket.socket(socket.AF_UNIX) as client:
    client.settimeout(10)
    client.connect(sys.argv[1])
    client.sendall(b"request")
    assert client.recv(5, socket.MSG_WAITALL) == b"reply"
    client.sendall(b"ok")
    assert client.recv(1) == b""
""", gate_address]) as client:
                connection, _ = listener.accept()
                with connection:
                    connection.settimeout(10)
                    assert connection.recv(7, socket.MSG_WAITALL) == b"request"
                    connection.sendall(b"reply")
                    assert connection.recv(2, socket.MSG_WAITALL) == b"ok"
                    gate("close")
                    assert connection.recv(1) == b""
                    assert client.wait(timeout=5) == 0
        finally:
            gate("close")
        assert gate("status") == "closed"
        assert not os.path.lexists(gate_address)
    finally:
        os.unlink(origin)
