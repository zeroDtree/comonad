# Chat

Open **Comonad: Open Chat** with `Cmd+Alt+C` on macOS or `Ctrl+Alt+C` elsewhere.
You can also run **Comonad: Open Chat in a New Window** or use `@comonad` in VS Code's built-in chat.
The instructions below describe Comonad's own chat view.

## Ask about selected code

1. [Connect a model](/guide/models#add-a-provider), then open a source file and select a function.
2. With Comonad open, press `Cmd+L` or `Ctrl+L` in the editor.
   The selection appears as an inline reference in the composer.
3. Choose **Chat** mode to discuss that selection without tools, or **Read** if you want the agent to inspect related files.
4. Ask “What inputs does this function reject? Give one example.” and press `Enter`.
   Use `Shift+Enter` for a new line.

If the model cannot run, use the suggested action.
**Configure model** starts setup.
**Set key** or **Set local key** opens the relevant provider.
**Reconnect** keeps the current local model selected, while **Switch model** lets you choose another.
You can use `/help` before setup.
After a repair, check your draft and press **Send** yourself.

## Sessions

| Task | How |
| --- | --- |
| Start fresh | Select **New Session** or run **Comonad: New Session**. With Comonad focused, press `Cmd+N` on macOS or `Ctrl+Alt+N` elsewhere. |
| Find a chat | Open **Recent Chats** from the title bar or run **Comonad: Recent Chats**. Search titles and message text. |
| Search another project | Change **This workspace** to **All workspaces** to include other folders on the same host. |
| Rename, fork or delete | Use the actions on a recent row or right-click a session in the **Comonad** Activity Bar view. |
| Branch before an experiment | Choose **Fork** for a numbered copy with its own checkpoints. The working files are shared. |

A chat enters history after its first sent message.
The recent list shows up to 60 chats.
Search checks message text on demand and returns up to 40 matching chats, with an excerpt from the newest matching message when available.
The [history index](/guide/performance) does not store full conversations.

### Recover a draft

**Recent Chats** marks other chats with unsent messages as **Draft**.
Switch back in the same view to restore your text, selection, references and attachments.
The side bar and separate window keep their own drafts.
If sending was refused after you started a new draft, use **Restore unsent draft** to switch between versions.

::: warning Before reloading
Drafts live only in the open view.
Save important unsent text elsewhere before closing the view or reloading VS Code.
:::

## Composer

Type `/` at the beginning of the prompt to browse commands.
Type `@` to choose a [reference](#references) or `$` to mention a [skill](/guide/skills).
Use `↑` and `↓` to highlight a result, `Enter` to select it and `Esc` to return to your prompt.
While a reference search is pending, `Enter` has no effect.

Paste or drop [images and PDFs](#images-and-pdfs) directly into the input.
Pasting at least 20,000 characters creates a **Pasted text** attachment.
Each message can hold six such blocks of up to 200,000 characters each.
Remove a block before sending to exclude it.
After sending, select it to read the saved text.
Shorter pastes stay inline.

### Choose a model and settings scope

| Control | Effect on this chat |
| --- | --- |
| **Model** | Choose the model for the next turn. Search by model name, ID, provider or host. |
| **Reasoning** | Use the provider default with **Auto**, or choose **Off** or an effort level when supported. |
| **Context window** | Choose the model's window with **Auto**, or override the local [compaction budget](/guide/context). |
| **Mode** | Limit the tools the agent may use. |
| **Tool approval** | Decide how to handle calls with no matching rule. |
| **Sandbox** | Limit file and command access. See [Safety](/guide/safety). |

The menu groups models by **Local** or **Remote** and provider.
Select **Configure a provider…** to add another connection.
**Manage defaults…** opens **Settings → Models**.

A label such as `Max → High` shows the saved effort and what the selected model can use.
Switching models preserves your preference.
The menu distinguishes unknown support from a model with no selectable effort levels.
A signed thinking block can travel with later requests in a tool loop.
The window selector offers the model's declared size and fixed sizes below it.
An existing higher override stays visible with a warning and cannot change the endpoint's actual limit.

### Check what the next turn will use

Composer choices and **Build plan** save overrides in **Session**.
A new chat inherits User and Workspace defaults.
A fork copies the original overrides.

- **Settings → Session → Compare values** shows the effective values.
- **Inherit** clears one override.
- **Clear this chat’s settings overrides…** clears all of them while keeping messages and files.
- Under **Session**, change **Agent → Context** or **Policies → Network** for one chat.
  **UI → Display** is shared.
  **Comonad: Toggle Network** in the Command Palette changes the file defaults shown by the picker.

### Read tool output

In **Settings → UI**, set **Tool cards** (`toolCard`) to `collapsed` for just the title (default), `preview` for the first five lines, or `open` for the full command and output.
The **Process** row above a completed answer shows tool count and duration when available.
Expand it to inspect thoughts and successful calls.
Failed and denied calls and plan cards stay visible.
The gear opens **Auto-collapse thinking & tool calls**, which sets the default in Rendered view.

## Transcript

A **turn** includes your prompt and the thoughts, text and tool calls that follow it.
Scroll up to stop following a stream.
Scroll to the bottom, press `End` or click **Latest** to resume.
When you return to a chat, the view tries to restore the first visible turn.
Use **Load older messages to resume reading** if that turn is on an earlier page.

### Handle a pending decision

When a question or approval is offscreen, a count replaces **Latest**.
Select the count to focus the card.
Switching chats in this view preserves unfinished answers and checked options until the question is resolved.
Reopening the chat never submits an answer.

Review each numbered call and its arguments.
**Allow once** or **Deny** applies to the whole card.
If **Remember a rule for this chat…** appears, expand it before saving.
**Allow and remember in this chat** approves all listed calls now, including those outside the proposed future rule.
See [approval scope and removal](/guide/safety#_5-approval-response-policy).

| If a turn pauses | What to do |
| --- | --- |
| Tool approval was interrupted | Choose **Review calls** and review the calls again. |
| Model request was not sent | Check the model and connection, then select **Retry request**. |
| Outcome unknown | Read **Reason** before choosing **Retry request…**. Retrying can send the same request twice and may incur another charge. |

### Inspect a turn

- **Thinking** is folded into a *Thought* line. It reads *Thinking…* while the model is still
  reasoning and settles on a duration.
- **Tool cards** show the model's one-line description as the title, the utilities the command used
  (`ls, echo, find, sort`), the duration and the result. Use **…** to copy arguments or output.
- **Step timers** climb live and settle on the duration the extension measured.
- **Turn footer** shows *Worked for 12s · 3 tools*, *Working…* or *Stopped*, plus copy, fork and
  regenerate actions.
- **The Task Graph** is a pill beside the model picker whenever the chat has a graph.
  Clicking it opens the task map: one card per task, chips for worker and verifier children, and
  **Stop** / **Stop all** / **Resume**.
  Stopping a task preserves its transcript and files.
  See [Orchestration](/guide/orchestration).
- A `write_plan` call renders a **Plan ready** card; an `edit_plan` call renders a **Plan updated**
  card. Both carry **Preview** and **Build plan**.
  Build plan switches the chat to Edit or Execute and starts a new implementation turn.
  See [Orchestration](/guide/orchestration#plan-mode).
- A `delegate`/`resume` card carries **Open** and **Verify** links into the child session.
  **← Back** returns to the parent chat.
  See [Orchestration](/guide/orchestration).
- **Display** (Settings → UI) switches the whole transcript: **Rendered** folds thoughts and draws tool cards,
  **Token** shows assistant text plus a call count, **Raw** shows the full record as plain text.

### Editing and regenerating

Use **Show more** to expand a long prompt.
**Settings → UI → Long prompt height** defaults to ten lines.
Select the pencil to edit the prompt.
Resending replaces that prompt and every turn after it.
Fork first if you want to preserve the original branch.

Keeping an inline reference reuses its stored snapshot.
Removing it drops that attachment from the new message.
Use the composer's `@` picker in a new prompt to add new references.
Older prompts may show locked reference chips instead of inline picks.
Their stored attachments stay with the message.

When a restore point exists, **Restore tracked files too (excludes shell changes)** reverts tracked writes since that turn.
For the newest reply, **Regenerate** also offers a choice to [restore files](/guide/checkpoints#restoring-a-turn).

### Deleting messages

Use **Select Messages** in the title bar, run **Comonad: Select Messages to Delete**, or click the trash icon on a prompt. Click the first turn you want gone: it and every later turn
are highlighted, and the bar above the composer counts them. **Delete…** asks for confirmation in a
modal with the exact number of turns and messages; **Cancel**, `Esc` or dismissing the dialog leaves
the chat unchanged.

The selected turn is removed together with every later message: replies, tool calls and their
results, fold markers and quiet cards.
The cut always falls on a user prompt, so a tool call is never left without its result.
A summary that covered a removed message is dropped; a summary of a kept prefix stays.

Files the agent wrote are **not** restored: they remain in the Changes panel for Keep/Undo. Child
sessions, the Task Graph, usage totals and the audit trail are kept as well. Deletion is one-way;
fork the chat first if you want a copy. It is refused while a turn is running or paused, or while any
task is queued, running or verifying. Compaction keeps the original messages.

### Generation types

Choose **Send** for a normal reply or open **More** for other options.

| Type | Effect |
| --- | --- |
| Normal | Respond to the current prompt |
| Continue | Carry the last message on as one message |
| Impersonate | Write your next message into the composer |
| Swipe | Add another version of the last reply |
| Regenerate | Run the last prompt again |
| Quiet | Generate a separate card with the reply, reasoning, read-only calls and tool images. The card survives reloads, stays out of history search and can be copied or dismissed. |

Replies with several versions show `‹ n/m ›` in the turn footer.

## References

Type `@` and choose a file, folder, symbol or **Current selection**.
Only a choice made in the picker becomes a reference.
Typing `@src/auth.ts` by hand or pasting a package name, log or email address leaves plain text.

| Example shown in the prompt | What the model receives |
| --- | --- |
| `@src/auth.ts` | File path and size or line count only |
| `@src/auth.ts:9-13` | Numbered lines 9–13 |
| `@src/lib/` | Folder overview |
| `@symbol:src/auth.ts:AuthService` | Source for the selected symbol |

To supply actual text, select a line range, symbol or editor selection.
To read the latest version later, ask the agent to use `read_file` when its mode permits.
Swipe, regenerate, continue and prompt editing reuse the stored snapshot.

A message can consist entirely of references and can contain up to 20 distinct picks.
Choosing an item twice shows two inline references but uses one slot.
Backspace or Delete removes an entire reference.
Undo restores it, and copying yields the visible notation.

### Search for a path

**Settings → UI → Context search** controls automatic discovery in the picker and folder previews.
By default, **Skip `.gitignore` files in `@` search** and **Skip `.comonad` in `@` search** are on.
The picker also skips common build and version-control folders such as `node_modules`, `dist` and `.git`.
Explicit path picks, open editors and **Current selection** can supply items skipped by discovery.
File tools have separate [read permissions](/guide/safety).

Matching ignores case and full-width differences.
Chinese names can also match full pinyin (`guangyi`) or initials (`gy`) after literal results.
Full-width `＠`, `／` and common Chinese punctuation work in picker queries.

With text selected in the editor, `Cmd+L` or `Ctrl+L` targets the Comonad side bar or an open Comonad chat panel.
The shortcut follows the active agent when the side bar switches.
A collapsed side bar can retain it after Comonad has been used.

### Check what was sent

The model receives the prompt with references in place, followed by resolved attachments.
Comonad checks sandbox read scope, denied paths and the context budget as it resolves each pick.

- A dimmed reference is still loading.
- A red reference was missing or denied. The prompt includes a short reason and the turn can continue.
- A struck-through reference exceeded the budget. Its contents are omitted.

Select a file or symbol to open it at its range.
A skill opens its `SKILL.md`.
Folder references do not open files.
Image picks include a thumbnail, while PDFs show the reference itself.
Older messages may list references below the prompt.

## Summary and full history

After [compaction](/guide/context), choose **Show original messages** beneath the summary card.
**Load older messages** retrieves earlier pages.
**Rebuild** or `/summarize --rebuild` regenerates the summary from the complete chat.
The original turns and their file restore points remain available.

## Images and PDFs

Use the `@` picker, drag files or paste to add media.
The composer accepts up to six dropped or pasted media attachments in a message.

| Type | Limits | Behavior |
| --- | --- | --- |
| PNG, JPEG, WebP, GIF | 4 MiB each, 12 MiB total | The transcript shows thumbnails. `read_file` can also supply images. |
| PDF | 20 MiB per file. Reference extraction supports up to four PDFs, 20 pages per file and 40 pages total. | Install **Settings → Plugins → Install… → PDF documents** for page-marked text. Scans require OCR outside this plugin. |

Comonad stores image bytes separately and keeps a reference in the session.
If a model rejects images, Comonad remembers that for the chat and retries with text.
Without the PDF plugin, choosing a PDF shows an installation hint.

## Next

- [Models](/guide/models) — providers, wires, local and remote refs
- [Safety](/guide/safety) — modes, approvals, rules and the sandbox
- [Checkpoints and review](/guide/checkpoints) — what happens to files a turn writes
- [Commands](/reference/commands) — every slash command
