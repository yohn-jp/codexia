import socket
import subprocess
import sys
import threading

service_user = sys.argv[1]
gate_address = ("127.0.0.1", 18080)

def gate(verb):
    return subprocess.check_output(
        ["sudo", "-u", service_user, "sudo", "-n", "/usr/local/sbin/codexia-api-gate", verb],
        text=True,
    ).strip()

def reject_connection():
    try:
        connection = socket.create_connection(gate_address, timeout=3)
    except ConnectionRefusedError:
        return
    connection.close()
    raise AssertionError("Closed publication gate accepted a new TCP connection")

def echo_from_backend(listener):
    connection, _ = listener.accept()
    with connection:
        data = connection.recv(256)
        connection.sendall(data)
        assert connection.recv(256) == b""

assert gate("status") == "closed"
reject_connection()
message = b"codexia-publication-gate"
with socket.create_server(("127.0.0.1", 18081)) as listener:
    echo = threading.Thread(target=echo_from_backend, args=(listener,), daemon=True)
    echo.start()
    gate("open")
    try:
        assert gate("status") == "open"
        with socket.create_connection(gate_address, timeout=5) as connection, connection.makefile("rb") as reader:
            connection.sendall(message)
            assert reader.read(len(message)) == message
            gate("close")
            assert reader.read(1) == b"", "Existing connection survived closure"
        echo.join(timeout=5)
        assert not echo.is_alive(), "The existing backend connection survived closure"
    finally:
        gate("close")
    assert gate("status") == "closed"
    reject_connection()
