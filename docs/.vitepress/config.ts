import { defineConfig } from 'vitepress'

const GITHUB = 'https://github.com/zeroDtree/comonad-vscode-extension'

export default defineConfig({
  title: 'Comonad',
  description: 'A coding agent for VS Code and the terminal with a shared, auditable runtime',
  base: '/comonad-vscode-extension/',
  lastUpdated: true,
  srcExclude: ['internal/**'],
  head: [['meta', { name: 'theme-color', content: '#0f1116' }]],
  markdown: {
    config(md) {
      const fence = md.renderer.rules.fence!
      md.renderer.rules.fence = (tokens, index, options, env, self) => {
        const token = tokens[index]
        if (token.info.trim() === 'mermaid') {
          return `<MermaidDiagram source="${encodeURIComponent(token.content)}" />`
        }
        return fence(tokens, index, options, env, self)
      }
    },
  },
  vite: {
    optimizeDeps: {
      include: ['mermaid', 'elkjs/lib/elk.bundled.js'],
      needsInterop: ['elkjs/lib/elk.bundled.js'],
    },
  },
  themeConfig: {
    editLink: {
      pattern: 'https://github.com/zeroDtree/comonad-vscode-extension/edit/main/docs/:path',
      text: 'Edit this page',
    },
    search: {
      provider: 'local',
      options: {
        locales: {
          zh: {
            translations: {
              button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
              modal: {
                displayDetails: '显示详细列表',
                noResultsText: '无法找到相关结果',
                resetButtonTitle: '清除查询条件',
                footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' },
              },
            },
          },
        },
      },
    },
  },
  locales: {
    root: {
      label: 'English',
      lang: 'en-US',
      description: 'A coding agent for VS Code and the terminal with a shared, auditable runtime',
      themeConfig: {
        nav: [
          { text: 'Guide', link: '/guide/chat' },
          { text: 'Reference', link: '/reference/commands' },
          { text: 'GitHub', link: GITHUB },
        ],
        outline: { label: 'On this page' },
        sidebar: [
          {
            text: 'Guide',
            items: [
              { text: 'Overview', link: '/' },
              { text: 'Chat', link: '/guide/chat' },
              { text: 'Terminal and CLI', link: '/guide/cli' },
              { text: 'Models', link: '/guide/models' },
              { text: 'Safety', link: '/guide/safety' },
              { text: 'Decision trace', link: '/guide/audit' },
              { text: 'Context', link: '/guide/context' },
              { text: 'Graphs', link: '/guide/graphs' },
              { text: 'Orchestration', link: '/guide/orchestration' },
              { text: 'Checkpoints and review', link: '/guide/checkpoints' },
              { text: 'Skills', link: '/guide/skills' },
              { text: 'Extending', link: '/guide/extend' },
              { text: 'Remote and containers', link: '/guide/remote' },
            ],
          },
          {
            text: 'Reference',
            items: [
              { text: 'Commands', link: '/reference/commands' },
              { text: 'Tools', link: '/reference/tools' },
              { text: 'Settings', link: '/reference/settings' },
            ],
          },
          {
            text: 'Development',
            items: [
              { text: 'Build and test', link: '/development' },
              { text: 'Architecture', link: '/architecture/overview' },
              { text: 'Harness lifecycle', link: '/architecture/harness' },
              { text: 'Hosts and transport', link: '/architecture/hosts-and-transport' },
              { text: 'Security and trust', link: '/architecture/security' },
              { text: 'Agent Client Protocol', link: '/architecture/acp' },
              { text: 'Migration and recovery', link: '/architecture/migration' },
            ],
          },
        ],
      },
    },
    zh: {
      label: '中文',
      lang: 'zh-CN',
      description: '在 VS Code 和终端中使用同一套可审计的 Agent 内核',
      themeConfig: {
        nav: [
          { text: '指南', link: '/zh/guide/chat' },
          { text: '参考', link: '/zh/reference/commands' },
          { text: 'GitHub', link: GITHUB },
        ],
        outline: { label: '本页目录' },
        docFooter: { prev: '上一页', next: '下一页' },
        returnToTopLabel: '返回顶部',
        sidebarMenuLabel: '菜单',
        darkModeSwitchLabel: '外观',
        lightModeSwitchTitle: '切换到浅色模式',
        darkModeSwitchTitle: '切换到深色模式',
        langMenuLabel: '切换语言',
        sidebar: [
          {
            text: '指南',
            items: [
              { text: '概览', link: '/zh/' },
              { text: '聊天', link: '/zh/guide/chat' },
              { text: '终端与 CLI', link: '/zh/guide/cli' },
              { text: '模型', link: '/zh/guide/models' },
              { text: '安全', link: '/zh/guide/safety' },
              { text: '决策轨迹', link: '/zh/guide/audit' },
              { text: '上下文', link: '/zh/guide/context' },
              { text: '图', link: '/zh/guide/graphs' },
              { text: '编排', link: '/zh/guide/orchestration' },
              { text: '检查点与审查', link: '/zh/guide/checkpoints' },
              { text: 'Skills', link: '/zh/guide/skills' },
              { text: '扩展', link: '/zh/guide/extend' },
              { text: '远程与容器', link: '/zh/guide/remote' },
            ],
          },
          {
            text: '参考',
            items: [
              { text: '命令', link: '/zh/reference/commands' },
              { text: '工具', link: '/zh/reference/tools' },
              { text: '设置', link: '/zh/reference/settings' },
            ],
          },
          {
            text: '开发',
            items: [
              { text: '构建与测试', link: '/zh/development' },
              { text: '架构总览', link: '/zh/architecture/overview' },
              { text: 'Harness 生命周期', link: '/zh/architecture/harness' },
              { text: '宿主与传输', link: '/zh/architecture/hosts-and-transport' },
              { text: '安全与信任', link: '/zh/architecture/security' },
              { text: 'Agent Client Protocol', link: '/zh/architecture/acp' },
              { text: '迁移与恢复', link: '/zh/architecture/migration' },
            ],
          },
        ],
      },
    },
  },
})
