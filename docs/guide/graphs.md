# Graphs

The **turn graph** controls the steps between one prompt and the agent's final reply.
Most users can leave it unchanged.
To assign work to several agents, use the [task graph](/guide/orchestration) instead.
To change what the agent may do, use [Policies](/guide/safety).

## Read the shipped loop

The built-in `agent` graph starts at `llm`.
Follow a request such as “Read the project instructions and tell me how to run the tests.”

```mermaid
%% default: agent

%% graph: agent
flowchart LR
  %% start: llm
  llm["llm.complete"] -->|route: agent.after-llm| calls["agent.calls"]
  llm -->|route: agent.after-llm| End
  calls --> gate["agent.gate"]
  gate -->|route: agent.gate| tools["agent.tools"]
  gate -->|route: agent.gate| approval["agent.approval"]
  gate -->|route: agent.gate| reject["agent.reject"]
  approval --> gate
  tools --> llm
  reject --> llm
```

1. `llm.complete` asks the model for a reply. A reply with no tool calls can finish at `End`.
2. If the model requests `read_file`, `agent.calls` collects the batch and `agent.gate` checks the calls.
3. Allowed calls run through `agent.tools`. A request for confirmation goes to `agent.approval` and returns to the gate. A refusal goes to `agent.reject`.
4. The model receives tool results or rejection details and can answer or request another batch.

The task tools, including `task_graph` and `delegate`, follow the same path.
Each child uses the default turn graph in its own hidden session with a narrower policy.
The task graph records dependencies and acceptance, and a [plan file](/guide/orchestration#plan-mode) holds the Markdown handoff.

## Graph, policy and executor

| Component | Responsibility |
| --- | --- |
| Graph | Choose the next step after a node runs |
| Policy | Evaluate the batch as `allow`, `confirm` or `reject` and produce a decision trace for each call |
| Executor | Check a single-use `ToolAuthorization` before running a tool body |

After an approval the gate checks the batch again.
An approval can resolve a confirmation, but a policy rejection or user denial still wins.
An edge directly to `agent.tools` cannot supply the missing grant.
Use `/audit <call_id>` to inspect the [decision trace](/guide/audit).

## Configuring

Edit the `graph` key directly in `~/.comonad/settings.json` or a trusted workspace's `.comonad/settings.json`.
It takes a Mermaid **string** with escaped line breaks in JSON.
There is no graph editor in the settings panel.
To restore the shipped loop, merge this field into the chosen settings object.

```json
{ "graph": "" }
```

Removing the key from Workspace restores the User value, which might itself be custom.
Check **Comonad: Show Log** after a change.
If parsing or compilation fails for a normal turn, Comonad logs `graph error` and uses the shipped graph.
An explicit plugin lookup by name reports the error to its caller.

### Mermaid syntax

Comonad parses a subset of Mermaid.
The diagram above contains the complete default source, including the comment directives.

| Syntax | Meaning |
| --- | --- |
| `%% graph: agent` | Name the next `flowchart`. Name every additional graph in the same string |
| `%% default: agent` | Select the turn graph. With several graphs, specify this when none is called `agent` |
| `%% start: llm` | Set the start node after the `flowchart` line. Required if there is no unique node without incoming edges |
| `llm["llm.complete"]` | Map the node ID `llm` to a registered implementation |
| `calls --> gate` | Follow one unconditional edge |
| `gate -->\|route: agent.gate\| tools` | Let a registered route choose from its declared targets |
| `%% soft pick: Choose a path` | Ask the model to choose between outgoing edges labelled `soft: description` on `pick` |

Use one edge per line and one exit style per source node.
All route edges from one node must share a route name.
Keep the target IDs returned by registered routes, including `calls`, `tools`, `approval` and `reject` for the built-ins.
Write the terminal as `End` with a capital E.

The four [turn budgets](/reference/settings#policy-and-workspace) count model requests, tool calls, tokens and elapsed milliseconds.
The engine also defaults to a ceiling of 10,000 node executions to bound a custom loop.

## Nodes

| Node | Role in the shipped graph |
| --- | --- |
| `llm.complete` | Request a model response |
| `agent.calls` | Start one tool batch |
| `agent.gate` | Map the policy outcome to a route |
| `agent.approval` | Suspend for a decision, then return to the gate |
| `agent.tools` | Execute authorized calls |
| `agent.reject` | Record rejection and return to the model |
| `End` | Finish via `agent.after-llm` |

## Plugins

The `graph` plugin supplies the engine that the agent depends on.
**Settings → Plugins** shows that dependency.
A plugin can inject `graphs` and register implementations and routes with `ctx.graphs.registerNode` and `ctx.graphs.registerRoute`.
Both return cleanup functions.
Register them through `ctx.effect` so unloading the plugin releases them.
Only the default graph drives a turn.
Use `ctx.graphs.get(id)` to look up another named graph.

## Next

- [Orchestration](/guide/orchestration) explains task dependencies and verification.
- [Settings](/reference/settings#graph) describes the configuration key and scopes.
