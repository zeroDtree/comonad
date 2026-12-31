# Context

When the chat is getting long, run `/context` before deciding what to remove.
It shows how much space the next request needs and which part of the chat a summary covers.
You can reduce the model's input while keeping the full conversation available for review.

| Goal | Action |
| --- | --- |
| Inspect the most recent request | Select the ring beside the send controls |
| Summarize now | Send `/summarize`, optionally followed by notes on what to keep |
| Replace an inaccurate summary | Choose **Rebuild** or send `/summarize --rebuild` |
| Change when this chat summarizes | **Context usage → Adjust compaction…** |
| Review token usage and costs | Send `/cost` |

## The window

The model's context window must fit system instructions, tool definitions, messages, attachments and space for a reply.
A 128K window therefore holds less than 128K of conversation.

In the model menu, **Context window → Auto** uses the model's reported or configured window.
If none is known, Comonad uses 131,072 tokens (128K) and indicates that fallback in `/context`.
A fixed size overrides the budget for this chat.
Raising it cannot increase the endpoint's actual limit.

`/context` compares the full transcript with the model input, including the summary and recent turns.
It reports the system and tool overhead, reply reserve, summary coverage and version, compaction thresholds, current estimate and last measured prompt size.

## The context card

Click the ring to open **Context usage**.
Press `Esc` to return to it.

| Indicator | Meaning |
| --- | --- |
| Empty ring | No request yet |
| Dim ring and `~` | Local estimate while provider usage is unavailable |
| Measured total | The provider reported the last request's input. Individual rows are estimates scaled to that total. |
| More than 100% | The measured request exceeded the configured budget. Check the model's actual window and your override. |

The rows break down prompt blocks, runtime state, tool definitions, MCP tools and conversation.
The footer shows cumulative token use, available cost information and the turn number.
`cache` reports cached input and its share of all main-chat input.
`last` reports the same share for the most recent main-chat request.
Providers that omit cache statistics leave that field blank.
`/cost` lists summary requests separately.

## Compaction

Comonad saves the user's prompt before beginning turn-start compaction.
It can summarize earlier turns for the model while preserving the current turn verbatim.
The summary card in chat offers **Show original messages**.
Use **Load older messages** for earlier pages.
Summarizing leaves original messages, attachments and [restore points](/guide/checkpoints#restoring-a-turn) in place.

### Adjust this chat

Select **Adjust compaction…** in the context card to open **Settings → Session → Agent**.

| Setting | Default | Effect |
| --- | --- | --- |
| **Summarize headroom** (`compactionHeadroom`) | 20,000 tokens | Start summarizing when remaining space falls below this threshold. Increase it to start earlier. |
| **Keep after summarizing** (`compactionRetainPercent`) | 10% | Target share of the window to keep as recent verbatim history, adjustable from 5% to 80%. |

Setting headroom to `0` disables proactive summarization.
Comonad may still trim or summarize if the request would exceed the budget.
For manual summaries, `/compact` and `/compress` are aliases for `/summarize`.
By default, a new summary extends the existing one.
Use `--rebuild` to regenerate from the full transcript.
Summaries use a model request and may incur charges.
Check [model routing](/guide/models#route-background-requests) before assigning summaries to a different provider.

### When a request is still too large

Comonad estimates the request before each model call, including follow-up calls after tools run.
It uses the last measured input when applicable to calibrate estimates, including reasoning content that a provider requires on replay.

1. With proactive compaction enabled, summarize eligible turns when space runs low.
2. If the request still cannot fit with space reserved for the reply, shorten older tool output.
   Subagent requests use this trimming step because they cannot fold the parent chat's transcript.
3. If the endpoint rejects the request as too long, shrink it further and retry once.

A turn allows up to four automatic compaction attempts.
If the summary model returns only reasoning when asked for a short answer, Comonad can retry at the shallowest reasoning level with a larger budget.
It remembers that choice for later summaries.
A failed summary is reported once and the turn continues when possible.

## What the model sees

**Settings → Agent → Context** controls how recent history is sent.
An existing summary is included in all three forms.

| Form | Recent history |
| --- | --- |
| Rendered | Text, thoughts and tool results, with long tool output shortened |
| Token | User and assistant text |
| Raw | Full recent record, subject to request limits |

**Settings → UI → Display** changes how the transcript looks.
To inspect the input, use **Settings → Prompts → Preview this chat**.
It shows messages in send order using saved settings and displays attachment metadata.
Saving a template refreshes the preview.
Use **Refresh** after the chat changes.
Compaction and output trimming may still shorten the final request.

Comonad keeps system instructions and tool declarations stable across work-mode changes so providers can reuse a cached prefix.
A runtime message before the user prompt carries current policy, tasks and picked context.
Tool permissions are enforced at execution, even for modes that share the same declarations.
Changes to tool switches, the MCP catalog or the workspace can alter the prefix.

## References and attachments

Picked `@` references resolve into attachments on the user message.
Text references are limited to 20,000 characters each and 60,000 in total, subject to read restrictions.
Later replays use the stored snapshot.
For a fresh view, make a new selection or ask the agent to read the file again.
See [References](/guide/chat#references) and [Images and PDFs](/guide/chat#images-and-pdfs) for the media limits.

## Next

- [Checkpoints and review](/guide/checkpoints) covers restoring files independently of summaries.
- [Settings](/reference/settings) lists context, compaction and display options.
