# Web client and app server

`comonad web` serves a browser client from the same Node process that runs the harness.
The browser is a viewer: Node owns state, policy, tools, files and keys.

## Pieces

| Piece | Role |
| --- | --- |
| `@comonad/app-server` | Loopback HTTP + WebSocket server: browser fence, launch token and cookie, peers, RPC routes, resumable events, static hosting |
| `@comonad/host-node` | Node host shared with the CLI: workspace paths, private files, trust records, capability ceiling |
| `@comonad/ui-chat` | Browser chat client shared with the editor webviews: guests, protocols and styles |
| `@comonad/harness` | Agent core; sessions, policy, tools, approvals and the change journal |

## Listener and login

`comonad web` binds one loopback address literal (`127.0.0.1` by default) on an OS-assigned port.
`--host` refuses wildcard, unspecified and named hosts; pass `--trusted-host HOST[:PORT]` to admit a reverse-proxy authority instead.
`--tls-cert` and `--tls-key` (both or neither) serve the same routes over HTTPS and make cookies `Secure`.

The terminal prints one login URL on stdout with a per-launch token: `http://127.0.0.1:PORT/?token=…`.
Only `GET /` accepts the token; it answers `303` with a signed cookie and `Location: ./`.
The cookie name carries an authority tag (`comonad-web-<hash>`), because browsers send one host's cookies to every port;
a new login expires the sibling `comonad-web-*` cookies the browser still presents.
The cookie is `HttpOnly; SameSite=Strict; Path=/` and its signed audience names the scheme, host and port.

## Browser fence

Every request and WebSocket upgrade passes one fence before any credential is read:

- `Host` must be a loopback literal, the listener's own bind literal, or a `--trusted-host` entry;
- an `Origin` header must name the same authority as `Host` (the Host is read under the Origin's scheme);
- `Sec-Fetch-Site: cross-site` is refused.

Refusals are `403`, protected routes without a valid cookie are `401`; both carry `Cache-Control: no-store` and no CORS header is ever written.

## Peers and authority

One successful login mints one peer: `principal: owner`, `interactions: none`.
The page can read sessions, send prompts, resume or stop a turn and cancel work.
It cannot answer approvals or questions, change trust, or reach provider keys.
Decision routes exist but require `interactions: answer`; a page cookie gets `403` and an audit entry.
`approval.decide` is reserved in this version: approvals are answered in the terminal that runs `comonad web`.
Without a terminal there is no answerer, so an approval is denied (`unavailable`) rather than left open.

## RPC and events

- RPC is `POST /api/<namespace>/<method>` with a JSON body `{ "args": … }` and a `{ result }` or `{ error: { code, message } }` reply.
  Routes require the cookie, `application/json` and explicit argument validation; request bodies are bounded.
- Events use the `/api/events` WebSocket. The first message is `{ type: "ready", protocol: 1, seq, client, host }`; every later message carries a monotonically increasing `seq`.
  `?since=N` replays retained events, and an out-of-window cursor receives `resync` instead.
  `{ "type": "ping" }` is answered with `pong`; other uplink messages are ignored because state changes go through RPC.
- Each peer may open a bounded number of sockets; a slow client is closed instead of buffering without limit.

## Static assets and the chat client

When the server is given a built client directory, `/` serves it behind the cookie.
A built chat client replaces the static index with the shared chat document, rendered per load with a fresh script nonce; the other files in the directory are anonymous assets that still pass the fence.
A map file is never served, a traversal attempt is `403`, and extension-less GET paths fall back to the document so client routes survive a reload.
Otherwise the server serves its built-in bootstrap page with a nonce CSP.

The chat page is the same client the editor webviews use (`@comonad/ui-chat`).
Its messages go to the host over `POST /api/chat/guest`; the host answers with the `state`, `turns`, `models` and streaming messages the guest renders.
The page can send, stop and switch chats, and it shows approval and question cards, but the buttons on those cards cannot decide them: the answer comes from the terminal that runs `comonad web`.

## Related

- [Security and trust](/architecture/security)
- [Hosts and transport](/architecture/hosts-and-transport)
- CLI flags: `comonad web [--no-open] [--port N] [--host ADDR] [--trusted-host H] [--tls-cert F --tls-key F]`
