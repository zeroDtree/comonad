---
layout: home
markdownStyles: false
title: Comonad
titleTemplate: Coding in VS Code and the terminal
description: Connect a model, inspect a project and review edits in VS Code, the CLI or an ACP editor.
---

<script setup>
import StartExample from './.vitepress/theme/StartExample.vue'
</script>

<main class="co-home" id="vsix">
<div class="intro" id="quick-start">
<div class="intro-copy" id="is-comonad-for-you">

# Comonad

<span id="a-coding-agent-for-vs-code-you-choose-the-model-you-decide-what-it-can-do"><span id="a-coding-agent-for-vs-code-and-the-terminal-choose-the-model-and-control-its-tools">A coding agent for VS&nbsp;Code and the terminal.</span></span>

Bring your own model. Trace a bug across files, run a focused test and review each edit before you keep it.

[Start in VS Code](/guide/quickstart) [Use the terminal](/guide/cli)

</div>
<StartExample id="_1-·-install" />
</div>

## What are you working on? {#what-it-does}

<div class="paths" id="_3-·-open-chat">

- [Understand a project](/guide/chat)
  Reference a file with `@`, compare approaches in a fork and search earlier conversations.
- <span id="safety">[Control what can run](/guide/safety)</span>
  Set a work mode, inspect an approval and trace a denied tool call.
- <span id="checkpoints-and-review">[Review a patch](/guide/checkpoints)</span>
  Inspect pending edits, keep selected blocks or undo changes made by file tools.
- <span id="local-and-remote-hosts">[Work on a remote machine](/guide/remote)</span>
  Call a model from your laptop while tools run beside the project.
- [Delegate a task](/guide/orchestration)
  Break work into steps, delegate checks and inspect the results.
- <span id="plugins-skills-orchestration">[Extend the agent](/guide/extend)</span>
  Connect MCP servers, install a PDF reader or add your own tools.

</div>

## Find an answer {#documentation}

<div class="directory" id="_2-·-add-a-provider">

- **Configure** <span id="models">[Models](/guide/models)</span> [Context](/guide/context) [Skills](/guide/skills) [Settings](/reference/settings)
- **Inspect** [Commands](/reference/commands) [Tools](/reference/tools) <span id="decision-trace">[Decision trace](/guide/audit)</span> [Turn diagram](/guide/graphs)
- **Diagnose** [Troubleshooting](/guide/troubleshooting) [Performance](/guide/performance) [Recovery](/architecture/migration)
- **Develop** <span id="from-source"><span id="build-from-source">[Build and test](/development)</span></span> <span id="how-it-fits-together">[Architecture](/architecture/overview)</span> [ACP](/architecture/acp) [Trust boundaries](/architecture/security)

</div>

<div class="co-note" id="license">

These guides follow the source checkout.
The [Marketplace release](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-extension-pack) may differ.
Comonad sends prompts and relevant project context to the provider you choose.
Comonad is licensed under AGPL-3.0-only.

</div>
</main>
