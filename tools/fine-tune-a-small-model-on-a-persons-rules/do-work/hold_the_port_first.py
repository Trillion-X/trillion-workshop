"""Hold a server's port before loading anything, and answer on that same socket.

tools/fine-tune-a-small-model-on-a-persons-rules/do-work/hold_the_port_first.py

Why the port comes first
    Loading a model takes from five seconds to two and a half minutes on this
    Mac, and its port used to be bound only after that. Whoever asked "is it
    running?" during the load found nothing listening and started another copy.
    Every extra copy loaded the whole model onto the same GPU, slowing the copy
    that was answering, and only then found the port taken and died: the local
    decider's log held 47 loads and 39 of those deaths on 2026-10-02. Holding
    the port first makes a second copy fail in milliseconds, before it reads any
    weights, and makes "the port is held" a true answer to "is a copy running or
    starting?".

Invariants
    - A copy that cannot hold the port exits with PORT_TAKEN before any model is
      read, and says which port.
    - The socket held here is the one the server answers on; nothing rebinds.
    - Connections that arrive during the load wait in the socket's backlog and
      are answered once the model is ready, or time out at their caller.
"""

import socket
import sys

PORT_TAKEN = 3


def hold_port(port, host="127.0.0.1"):
    """Bind and listen on host:port now, or exit with PORT_TAKEN."""
    held = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    # Lets a restarted copy bind past connections still closing from the last
    # one. On this platform it never lets two copies listen on the same port.
    held.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        held.bind((host, port))
    except OSError as error:
        held.close()
        print(f"[server] {host}:{port} is already held by another copy ({error.strerror}); not loading", flush=True)
        sys.exit(PORT_TAKEN)
    held.listen(2048)
    return held


def serve(app, held):
    """Answer on the socket hold_port returned."""
    import uvicorn

    host, port = held.getsockname()[:2]
    uvicorn.Server(uvicorn.Config(app, host=host, port=port, log_level="warning")).run(sockets=[held])
