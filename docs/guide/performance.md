# Performance

If **New Session** and **Open Settings** both stall, start with the extension host.
If chat acknowledges a send immediately but text takes time to arrive, check the model connection and the work being done in that turn.

## Separate the delays

| Measure | From | To | What to try |
| --- | --- | --- | --- |
| Local navigation | Run a command | The new chat or settings controls are usable | Compare the first and second opening in the same window. |
| Send acknowledgement | Click **Send** | The chat accepts the prompt | Try a new chat with no attachments. |
| Time to first text | Click **Send** | The first reply appears | Try a short **Chat** request with the same explicit model. |
| Whole turn | Click **Send** | The turn finishes | Check tool cards, approvals and [context usage](./context). |

Keep the workspace, host and model fixed when changing one variable.
In a remote window, record both where tools run and where model requests originate.
For VS Code stalls, inspect **Developer: Show Running Extensions** and the extension host log.
Check for slow mounted directories in the host's executable search path.
Save drafts before [reloading or troubleshooting](./troubleshooting).

## What the editor caches

- **History.** The workspace extension builds a private `.session-history-v1` index in its global storage. It holds titles, workspace paths and summary fields. Treat it as private data. The original session files remain authoritative.
- **Search.** Opening the list can reuse unchanged summaries. Searching message text reads eligible documents on demand. A new query can cancel an older scan.
- **Models.** The chat and settings panels can share in-flight requests. Where routing already has enough information, a slow model menu can load while a turn starts. Some providers still need discovery to select the correct API.
- **Streaming.** The first text fragment is scheduled for the next event-loop turn. Later fragments are grouped to limit redraws. A stream no longer opens a session file for each fragment.

An initial history scan can take longer after an upgrade or if the index is unavailable.
Avoid deleting session files to speed up opening the list.

## A measured example

On 2026-12-31, two local builds labeled 1.3.1 were compared on one Mac using VS Code 1.151.1.
This test reproduced a specific slowdown with four slow automount paths.
It used an isolated profile, 310 synthetic session files (131 roots and 179 children, about 192 MiB of text) and a loopback streaming server.

| Operation | Earlier build, range | Optimized build, range | Optimized median |
| --- | ---: | ---: | ---: |
| New chat | 1,584–10,369 ms | 5–20 ms | 10 ms |
| First settings opening | 1,442–1,643 ms | 239–299 ms | 269 ms |
| Reopen settings | 1,164–1,807 ms | 59–95 ms | 71 ms |
| Send acknowledgement | 1,710–2,634 ms | 1–3 ms | 2 ms |
| First simulated reply frame | 4,269–4,865 ms | 19–90 ms | 26 ms |

The table combines four earlier and twelve optimized rounds.
The slow paths were present from launch (`startup`) or added after chat opened (`after_chat`).
Round 1 in each group is the first settings opening.
Navigation and first text use the next animation frame with layout after the corresponding message.
Acknowledgement records receipt of the acceptance event.
A short turn can finish before its next frame.

With a minimal search path (`clean`, eight rounds per build), median new chat time went from 46.5 to 10 ms.
The median for settings was 62.5 ms on both builds.
The loopback result excludes internet latency and real inference.
These small samples describe the test machine only.

[Download the 32 measured rounds (CSV)](/benchmarks/editor-2026-12-31.csv)
