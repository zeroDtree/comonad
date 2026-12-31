---
layout: home
markdownStyles: false
title: Comonad
titleTemplate: VS Code 与终端编程助手
description: 在 VS Code、终端或 ACP 编辑器中连接模型、理解项目、审查代码改动。
---

<script setup>
import StartExample from '../.vitepress/theme/StartExample.vue'
</script>

<main class="co-home" id="vsix">
<div class="intro" id="快速开始">
<div class="intro-copy" id="comonad-适合谁">

# Comonad

<span id="面向-vs-code-的-coding-agent。模型由你选-它能做什么由你定。"><span id="在-vs-code-和终端里使用-comonad-自选模型并控制工具权限。">在 VS Code 和终端里编程</span></span>

自选模型，跨文件定位问题、运行测试，再逐处审查代码，决定保留哪些改动。

[在 VS Code 中开始](/zh/guide/quickstart) [使用终端](/zh/guide/cli)

</div>
<StartExample id="_1-·-安装" />
</div>

## 你想做什么？ {#它做什么}

<div class="paths" id="_3-·-打开聊天">

- [读懂一个项目](/zh/guide/chat)
  用 `@` 引用文件，在对话分支中尝试另一种方案，或搜索以前的讨论。
- <span id="安全">[控制工具权限](/zh/guide/safety)</span>
  选择工作模式，查看审批范围，查清某次调用被拒绝的原因。
- <span id="检查点与审查">[审查代码改动](/zh/guide/checkpoints)</span>
  对照文件差异，逐块保留或撤销文件工具做出的修改。
- <span id="本地与远程宿主">[在远程机器上开发](/zh/guide/remote)</span>
  让模型请求从自己的电脑发出，工具仍在项目所在的机器上运行。
- [拆分并委派任务](/zh/guide/orchestration)
  把复杂任务分成几步，交给子代理检查并核对执行结果。
- <span id="插件、skills、编排">[扩展助手能力](/zh/guide/extend)</span>
  连接 MCP 服务、安装 PDF 解析插件，或添加自己的工具。

</div>

## 按主题查找 {#文档}

<div class="directory" id="_2-·-添加-provider">

- **配置** <span id="模型">[模型](/zh/guide/models)</span> [上下文](/zh/guide/context) [技能](/zh/guide/skills) [设置](/zh/reference/settings)
- **查询** [命令](/zh/reference/commands) [工具](/zh/reference/tools) <span id="决策轨迹">[决策记录](/zh/guide/audit)</span> [对话执行流程](/zh/guide/graphs)
- **排障** [常见故障](/zh/guide/troubleshooting) [性能与测量](/zh/guide/performance) [迁移与恢复](/zh/architecture/migration)
- **开发** <span id="从源码运行"><span id="从源码构建">[构建与测试](/zh/development)</span></span> <span id="它如何组合">[架构总览](/zh/architecture/overview)</span> [ACP](/zh/architecture/acp) [信任边界](/zh/architecture/security)

</div>

<div class="co-note" id="许可证">

本指南对应当前源码，[商店版](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-extension-pack)的功能可能有所不同。
Comonad 会将提示词和相关项目上下文发送给你选定的模型服务商。
Comonad 采用 AGPL-3.0-only 许可证。

</div>
</main>
