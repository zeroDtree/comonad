# SPDX-License-Identifier: AGPL-3.0-only
# /// script
# requires-python = ">=3.11"
# dependencies = ["asyncssh==2.26.0"]
# ///
"""Exercise the installed CLI over real OpenSSH -R with an isolated test server and a private model."""

import argparse
import asyncio
import json
import os
from pathlib import Path
import secrets
import shlex
import tempfile

import asyncssh

LOOPBACK = "127.0.0.1"
PROMPT = "Check 'quoted arguments', $HOME and ; as literal text"
ARGS = ["--model", "local/fixture:example", "--json", PROMPT]


async def check(cli: Path, root: Path):
    local, remote, project = (root / name for name in ("local", "remote", "project with spaces"))
    for folder in (local, remote, project):
        folder.mkdir()
    credential = secrets.token_urlsafe(32)
    token = ""
    calls = 0
    forwarded = False
    action, options = ["run"], ARGS
    interrupted = None
    issued = set()

    async def model(reader, writer):
        nonlocal calls
        try:
            lines = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            headers = {k.lower(): v.strip() for k, v in (x.split(":", 1) for x in lines if ":" in x)}
            body = await reader.readexactly(int(headers.get("content-length", 0)))
            if lines[0].startswith("GET "):
                content = b'{"data":[{"id":"example"}]}'
                mime = "application/json"
            else:
                assert headers.get("authorization") == "Bearer " + credential
                assert PROMPT in body.decode()
                calls += 1
                if interrupted:
                    # Lose the transport after the provider accepted this request. Its result
                    # is now unknown. The client must persist a pause, never silently replay.
                    interrupted.close()
                    return
                # Include an accidental provider echo split across SSE frames. Neither the
                # remote session nor the caller's reconstructed deltas may receive it.
                def delta(text):
                    return b'data: ' + json.dumps({"choices": [{"index": 0, "delta": {"content": text}}]}).encode() + b'\n\n'
                content = (delta("loopback-ok " + credential[:11]) + delta(credential[11:]) +
                           b'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
                           b'data: [DONE]\n\n')
                mime = "text/event-stream"
            writer.write((f"HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {len(content)}\r\n"
                          "Connection: close\r\n\r\n").encode() + content)
            await writer.drain()
        finally:
            writer.close()

    client_key = asyncssh.generate_private_key("ssh-ed25519")
    host_key = asyncssh.generate_private_key("ssh-ed25519")

    class Server(asyncssh.SSHServer):
        def public_key_auth_supported(self):
            return True

        def validate_public_key(self, username, key):
            return username == "fixture" and key == client_key.convert_to_public()

        def server_requested(self, listen_host, listen_port):
            nonlocal forwarded
            if listen_host == LOOPBACK and listen_port == 0 and not forwarded:
                forwarded = True
                return True
            return False

    async def command(process):
        nonlocal token
        # Allow just the test invocation. Never evaluate a command from a network peer.
        args = shlex.split(process.command or "")
        prefix = ["cd", str(project), "&&", "exec", str(cli), *action, "--bridge-stdin", "--bridge-port"]
        if (not forwarded or args[:len(prefix)] != prefix or args[len(prefix) + 1:] != options or
                not args[len(prefix)].isdigit() or credential in str(process.env)):
            process.exit(2)
            return
        record = await process.stdin.readline()
        assert len(record) <= 256 and credential.encode() not in record
        token = json.loads(record)["token"]
        assert token and token not in issued and token not in process.command and token not in str(process.env)
        issued.add(token)

        # Only the failure case needs a proxy. Both directions still use the real SSH forward.
        async def proxy(client, downstream):
            nonlocal interrupted
            upstream, server = await asyncio.open_connection(LOOPBACK, forwarded_port)
            interrupted = downstream

            async def copy(reader, writer):
                try:
                    while data := await reader.read(65536):
                        writer.write(data)
                        await writer.drain()
                except ConnectionError:
                    pass
                finally:
                    writer.close()

            await asyncio.gather(copy(client, server), copy(upstream, downstream))

        listener = None
        if calls == 1 and action == ["run"]:
            forwarded_port = int(args[len(prefix)])
            listener = await asyncio.start_server(proxy, LOOPBACK, 0)
            args[len(prefix)] = str(listener.sockets[0].getsockname()[1])

        child = await asyncio.create_subprocess_exec(
            *args[4:], cwd=project, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env={"PATH": os.environ["PATH"], "HOME": str(remote), "COMONAD_HOME": str(remote)},
        )
        try:
            out, err = await child.communicate(record)
        finally:
            if listener:
                listener.close()
                await listener.wait_closed()
            if child.returncode is None:
                child.kill()
                await child.wait()
        process.stdout.write(out)
        process.stderr.write(err)
        process.exit(child.returncode)

    async with (await asyncio.start_server(model, LOOPBACK, 0) as http,
                asyncssh.listen(LOOPBACK, 0, server_factory=Server, server_host_keys=[host_key],
                                process_factory=command, config=None, encoding=None) as ssh):
        settings = local / ".comonad"
        settings.mkdir(mode=0o700)
        endpoint = f"http://{LOOPBACK}:{http.sockets[0].getsockname()[1]}/v1"
        (settings / "settings.json").write_text(json.dumps({"model": "fixture:example", "providers": {
            "fixture": {"provider": "custom", "base": endpoint, "wire": "chat-completions",
                        "model": "example", "keyEnv": "COMONAD_LOOPBACK_KEY"},
        }}))
        key = root / "fixture_identity"
        key.write_bytes(client_key.export_private_key())
        key.chmod(0o600)
        known = root / "fixture_known_hosts"
        known.write_bytes(f"[{LOOPBACK}]:{ssh.get_port()} ".encode() + host_key.export_public_key())
        config = root / "fixture_ssh_config"
        config.write_text(f'Host test\n HostName {LOOPBACK}\n User fixture\n Port {ssh.get_port()}\n'
                          f' IdentityFile "{key}"\n IdentitiesOnly yes\n UserKnownHostsFile "{known}"\n'
                          ' GlobalKnownHostsFile /dev/null\n')
        async def invoke(expected, resume=None):
            nonlocal action, options, forwarded, interrupted, token
            action = ["session", "resume", resume] if resume else ["run"]
            options = ["--json"] if resume else ARGS
            forwarded, interrupted, token = False, None, ""
            extra = ["--resume", resume] if resume else []
            wrapper = await asyncio.create_subprocess_exec(
                "node", str(cli.with_name("ssh-bridge.mjs")), "--ssh-config", str(config), "--local", str(cli),
                "--remote", str(cli), "--cwd", str(project), *extra, "test", "--", *options, cwd=local,
                env={"PATH": os.environ["PATH"], "HOME": str(local), "COMONAD_HOME": str(local),
                     "COMONAD_LOOPBACK_KEY": credential},
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            try:
                out, err = await asyncio.wait_for(wrapper.communicate(), 40)
            finally:
                if wrapper.returncode is None:
                    wrapper.terminate()
                    await wrapper.wait()
            for secret in [credential, *issued]:
                assert secret.encode() not in out + err
                for file in root.rglob("*"):
                    if file.is_file() and not file.is_symlink():
                        assert secret.encode() not in file.read_bytes()
            if wrapper.returncode != expected:
                raise SystemExit(f"SSH check exited {wrapper.returncode}, expected {expected}. {err.decode()[:500]}")
            events = [json.loads(line) for line in out.splitlines()]
            assert token and events[-1]["type"] == "end" and sum(row["type"] == "end" for row in events) == 1
            if expected == 0:
                assert "".join(row["text"] for row in events if row["type"] == "delta") == "loopback-ok [redacted]"
                assert events[-1]["text"] == "loopback-ok [redacted]"
            return events[-1]

        await invoke(0)
        assert calls == 1
        pause = await invoke(4)
        assert calls == 2 and pause["status"] == "paused" and pause["outcome"] == "unknown"
        completed = await invoke(0, pause["sessionId"])
        assert calls == 3 and completed["sessionId"] == pause["sessionId"] and len(issued) == 3
    print("OpenSSH loopback passed. A dropped response paused once, explicit resume succeeded, no credential leaked.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", type=Path, help="Absolute or relative path to the built comonad executable")
    with tempfile.TemporaryDirectory(prefix="comonad-loopback-") as directory:
        asyncio.run(check(parser.parse_args().cli.resolve(strict=True), Path(directory)))
