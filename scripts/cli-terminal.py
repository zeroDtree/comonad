#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Give a CLI integration test a real controlling terminal, including on macOS."""

import errno
import os
import pty
import selectors
import signal
import sys
import time


def run(command):
    pid, master = pty.fork()
    if pid == 0:
        os.execv(command[0], command)
    deadline = time.monotonic() + 10
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(master, selectors.EVENT_READ)
            selector.register(sys.stdin, selectors.EVENT_READ)
            while True:
                ready = selector.select(max(0, deadline - time.monotonic()))
                if not ready:
                    raise TimeoutError("terminal test timed out")
                for key, _ in ready:
                    if key.fd == master:
                        try:
                            data = os.read(master, 8192)
                        except OSError as error:
                            if error.errno != errno.EIO:
                                raise
                            data = b""
                        if not data:
                            _, status = os.waitpid(pid, 0)
                            pid = None
                            return os.waitstatus_to_exitcode(status)
                        sys.stdout.buffer.write(data)
                        sys.stdout.flush()
                    else:
                        data = os.read(key.fd, 8192)
                        if data:
                            os.write(master, data)
                        else:
                            selector.unregister(sys.stdin)
    finally:
        os.close(master)
        if pid:
            try:
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
