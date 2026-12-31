import { defineConfig } from 'vitepress'

const github = 'https://github.com/zeroDtree/comonad'
// The published site's mount point is independent of the source repository name.
const base = '/comonad-vscode-extension/'

type Label = [string, string]
type Section = { label: Label, pages: [string, ...Label][] }
const sections: Section[] = [
  {
    label: ['Start here', '开始使用'],
    pages: [
      ['guide/quickstart', 'Your first chat', '第一次对话'],
      ['guide/cli', 'Terminal and scripts', '终端与脚本'],
      ['guide/models', 'Connect a model', '连接模型'],
      ['guide/remote', 'Remote workspaces', '远程工作区'],
    ],
  },
  {
    label: ['Daily work', '日常使用'],
    pages: [
      ['guide/chat', 'Chat and history', '聊天与历史'],
      ['guide/context', 'Context and compaction', '上下文与压缩'],
      ['guide/safety', 'Permissions and sandbox', '权限与沙箱'],
      ['guide/checkpoints', 'Review and undo edits', '审查与撤销改动'],
      ['guide/audit', 'Trace a tool decision', '查询工具决策'],
    ],
  },
  {
    label: ['Customize', '自定义与编排'],
    pages: [
      ['guide/skills', 'Skills', '技能'],
      ['guide/extend', 'Plugins, hooks and MCP', '插件、钩子与 MCP'],
      ['guide/orchestration', 'Tasks and subagents', '任务与子代理'],
      ['guide/graphs', 'How a turn runs', '一轮对话如何执行'],
    ],
  },
  {
    label: ['Look up a detail', '参考与排障'],
    pages: [
      ['reference/commands', 'Commands', '命令'],
      ['reference/tools', 'Tools', '工具'],
      ['reference/settings', 'Settings', '设置'],
      ['guide/troubleshooting', 'Troubleshooting', '故障排查'],
      ['guide/performance', 'Performance', '性能与测量'],
    ],
  },
  {
    label: ['Develop and integrate', '开发与集成'],
    pages: [
      ['development', 'Build and test', '构建与测试'],
      ['architecture/overview', 'Architecture', '架构总览'],
      ['architecture/harness', 'Harness lifecycle', '内核运行流程'],
      ['architecture/hosts-and-transport', 'Hosts and transport', '宿主与传输'],
      ['architecture/security', 'Security and trust', '安全与信任'],
      ['architecture/acp', 'Agent Client Protocol', 'ACP 客户端协议'],
      ['architecture/migration', 'Migration and recovery', '迁移与恢复'],
    ],
  },
]

function navigation(zh: boolean) {
  const root = zh ? '/zh/' : '/'
  return {
    nav: [
      { text: zh ? '入门' : 'Get started', link: root + 'guide/quickstart' },
      { text: zh ? '参考' : 'Reference', link: root + 'reference/commands', activeMatch: '^' + root + 'reference/' },
      { text: zh ? '排障' : 'Troubleshooting', link: root + 'guide/troubleshooting' },
      { text: zh ? '开发' : 'Develop', link: root + 'development', activeMatch: '^' + root + '(development|architecture/)' },
      { text: 'GitHub', link: github },
    ],
    sidebar: sections.map(({ label, pages }) => ({
      text: label[zh ? 1 : 0],
      items: pages.map(([path, en, cn]) => ({ text: zh ? cn : en, link: root + path })),
    })),
  }
}

export default defineConfig({
  title: 'Comonad',
  description: 'Use your own model in VS Code, the terminal or an ACP client. Control tool access and review file changes.',
  base,
  lastUpdated: true,
  srcExclude: ['internal/**'],
  head: [
    ['meta', { name: 'theme-color', content: '#202530' }],
    ['link', { rel: 'icon', type: 'image/png', href: base + 'icon.png' }],
  ],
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
    logo: { src: '/icon.png', alt: '' },
    search: {
      provider: 'local',
      options: {
        locales: {
          zh: {
            translations: {
              button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
              modal: {
                displayDetails: '显示详细列表',
                noResultsText: '找不到相关结果',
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
      themeConfig: { ...navigation(false), outline: { label: 'On this page' } },
    },
    zh: {
      label: '简体中文',
      lang: 'zh-CN',
      description: '在 VS Code、终端或 ACP 客户端使用自己的模型，控制工具权限，逐处审查代码改动。',
      themeConfig: {
        ...navigation(true),
        outline: { label: '本页目录' },
        docFooter: { prev: '上一页', next: '下一页' },
        lastUpdated: { text: '最后更新' },
        returnToTopLabel: '返回顶部',
        sidebarMenuLabel: '菜单',
        darkModeSwitchLabel: '外观',
        lightModeSwitchTitle: '切换到浅色模式',
        darkModeSwitchTitle: '切换到深色模式',
        langMenuLabel: '切换语言',
        skipToContentLabel: '跳到正文',
      },
    },
  },
})
