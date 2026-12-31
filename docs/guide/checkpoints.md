# Checkpoints and review

After Comonad edits a file, choose **Review** above the composer or press `Cmd+Alt+D` on macOS or `Ctrl+Alt+D` elsewhere.
Review the changes in context before deciding which to keep.

- **Keep** accepts the selected change as the new baseline for future review.
- **Undo** restores the earlier content for that change.
- **Review** opens the pending files and their diffs without accepting anything.

Tracked file tools write to disk as they run.
The journal stores the before and after versions outside the project, one entry per write.
It leaves your Git index and commits alone.
Use Git separately to check shell edits and to stage or commit your work.

```mermaid
flowchart LR
  Write["write_file · edit_text<br/>edit_ranges"] --> Journal["Change journal<br/>before + after"]
  Journal --> Pending["Pending list<br/>above the composer"]
  Pending --> Keep["Keep<br/>stage in shadow"]
  Pending --> Undo["Undo<br/>restore content"]
  Pending --> Review["Review tab<br/>listing + diff"]
  Prompt["Edit prompt · Regenerate"] --> Restore["Restore tracked files"]
  Restore --> Journal
```

## Pending changes

| Where to review | What you can do |
| --- | --- |
| List above the composer | Expand it to see paths and `+N −M` counts. Select a file for **File Review**, or apply **Keep** or **Undo** to the entire visible list. |
| **Review Changes** tab | Compare a file with three lines of context around each change. Act on a block, the selected file or all files. Click a line number to open the real file. |
| **File Review** tab | Edit the actual document alongside green additions and red deletions. Use the controls under each block. |

All three views read the same journal.
A block kept in one disappears from the others.
Closing a tab leaves pending decisions intact.
When the last pending change is resolved, the composer shows a **reviewed** list, newest decision first.
The next tracked write switches it back to pending changes.

### Review one file

Select a pending path or run **Comonad: Review Changed File**.
The tab uses the real VS Code document, including save, undo, redo and the close prompt.
**Open in Editor** opens another view of that same document in the group.
**Next Change** (`F8`) advances manually.
Turn off **Auto Jump** if you want to stay on the same change after **Keep** or **Undo**.

### Protect other edits

| Warning | Before you proceed |
| --- | --- |
| **Unsaved** | Save the editor buffer first. Block and file actions are disabled, and **Keep All** refuses if any pending file is unsaved. |
| **External edit** or **Changed outside** | Inspect the diff carefully. A saved edit you made yourself can appear next to an agent edit in the same block. |
| Multiple files changed outside the agent | Select **Choose per file** to pick what to overwrite, or cancel. **Restore all** discards those additional changes. |

**Keep File** accepts the current saved file, including external edits.
**Undo File** asks before restoring an externally changed file.
You can still review individual blocks, but Comonad refuses a block undo if the editor's buffer is behind the disk.

### Find hidden or delegated writes

Files under the workspace's `.comonad` directory, including plans, are hidden by default from the pending list, the Review tab and bulk actions.
They stay in the journal.
Turn off **Settings → UI → Review → Hide .comonad files from review**, or open a file with **Comonad: Review Changed File**.
A custom `planDirectory` outside `.comonad` stays visible.

A child agent's tracked edits appear in the **parent chat** with the same restore points.
Comonad serializes tracked writes to the same path.
Different paths can be written in parallel, and each child's test shell gets a separate scratch directory.

## Restoring a turn

| Action | What happens to files |
| --- | --- |
| Edit a prompt and resend | If there is a restore point, choose **Restore tracked files too (excludes shell changes)** to revert tracked writes from that prompt onward. |
| Regenerate the latest reply | **Regenerate** keeps the workspace as it is. **Regenerate and restore files** restores tracked content first. |
| Delete messages | Files stay on disk. Pending writes remain available for review. |
| Fork a chat | The new chat has its own checkpoint identity. Both chats use the same working files. |
| Summarize | The original messages and restore points remain in place. |

Restore checks unsaved documents and outside edits just as undo does.
Deleting a turn removes its own restore point.
A surviving earlier restore point still covers tracked writes made afterward.

## Limits

- Changes made by shell commands such as `run_shell` do not enter this journal.
  Check Git status and diffs for those changes.
  `run_shell_test` confines writes to scratch.
- `checkpoints` is on by default.
  Turning it off stops new entries.
  Disabling the checkpoints plugin also removes the service, review commands and keybinding.
- When upgrading from the older snapshot design, mounting the journal removes obsolete shadow stores.
  Those chats retain their transcripts but lose access to historical file states.
  Read [Migration and recovery](/architecture/migration) before upgrading.

## Commands

| Command | Purpose |
| --- | --- |
| **Comonad: Review Changes** (`Cmd+Alt+D` / `Ctrl+Alt+D`) | Open the list and diff |
| **Comonad: Review Changed File** | Open one file in the editable review tab |
| **Comonad: Keep All Changes** or **Comonad: Undo All Changes** | Decide all visible pending files |
| `/review [focus]` | Ask the agent to inspect pending changes in read-only mode |

## Next

- [Context](/guide/context) — compaction and restore points
- [Safety](/guide/safety) — what the agent may write
- [Settings](/reference/settings#checkpoints) — the `checkpoints` key
