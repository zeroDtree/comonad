# 工程记录索引

这里保存设计取舍、验收记录和测试方法，VitePress 构建会排除整个目录。
对外使用说明从[中文首页](../zh/index.md)或[英文首页](../index.md)进入。
判断功能是否可用时，先区分正在运行的构建、当前源码和历史记录中的提交。

## 按任务查找

| 要核对什么 | 从哪里开始 | 适用范围 |
| --- | --- | --- |
| 启动与输入卡顿 | [性能测量](../zh/guide/performance.md) · [逐轮数据](../public/benchmarks/editor-2026-12-31.csv) | 2026-12-31 的本机样本，使用合成会话和模拟模型 |
| 嵌套编辑器测试 | [测试宿主和代理](./test-runtime.md) | 真实操作系统沙箱与独立测试目录 |
| 版本变化 | [当前变更摘要](../../CHANGELOG.md) · [实现记录](./release-notes.md) | 版本标题以下保留历史说明，未发布改动单列 |
| 未来工作 | [路线图](./roadmap.md) | 候选方向，尚无交付承诺 |

## 历史归档

以下六份记录于 2027-01-01（北京时间）归档，保留迁移和界面评审时的基线、验证范围及交接事项。
归档时，代码、文档和历史版本已迁至 [zeroDtree/comonad](https://github.com/zeroDtree/comonad)，旧仓库已归档。
[v1.4.0](https://github.com/zeroDtree/comonad/releases/tag/v1.4.0) 已通过[发布工作流](https://github.com/zeroDtree/comonad/actions/runs/53013246607)发布到 GitHub Releases 和 VS Code Marketplace。

| 要核对什么 | 从哪里开始 | 适用范围 |
| --- | --- | --- |
| 迁移前后的目录与接口 | [迁移计划](./archive/plan.md) → [验收报告](./archive/migration-report.md) | M0–M6 的设计、提交和当时的环境 |
| 界面改动的依据 | [设计评审](./archive/ui-reference-review.md) → [优化计划](./archive/ui-optimization-plan.md) → [实施记录](./archive/ui-implementation.md) | 评审与验收时的界面 |
| 窄屏和审批交互 | [离线布局草图](./archive/ui-layout-preview.html) | 本机打开 HTML 查看早期方案，真实行为以 Webview 和测试为准 |

## 复核记录

- 使用提交号、平台、VS Code 和 Node.js 版本标识复现环境。同一版本号可能对应多个本地构建，比较文件时请核对各自的 SHA-256。
- `dist/`、`.migration/` 和 `ref-pkgs/` 都是本地目录。干净检出不会带上旧日志、原始安装包和第三方参考仓库。
- 复测请另记新结果，保留旧报告的样本、适用范围和已知限制。当前操作步骤见[构建与测试](../zh/development.md)。
- 对外发布样例只保留必要的测量值。请勿附带密钥、真实会话、机器路径、原始日志或第三方源码快照。
