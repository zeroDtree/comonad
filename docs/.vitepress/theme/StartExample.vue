<script setup lang="ts">
import { computed, ref } from 'vue'
import { useData, withBase } from 'vitepress'

const { lang } = useData()
const zh = computed(() => lang.value === 'zh-CN')
const examples = computed(() => [
  {
    name: 'VS Code',
    command: 'code --install-extension zeroDtree.comonad-extension-pack',
    note: zh.value ? '打开命令面板，选择 Comonad: Configure Model Provider。' :
      'Open the Command Palette and run Comonad: Configure Model Provider.',
    action: zh.value ? '连接第一个模型' : 'Connect your first model',
    path: 'guide/quickstart',
  },
  {
    name: 'CLI',
    command: zh.value ? 'comonad run --json "哪些文件定义了测试命令？"' :
      'comonad run --json "Which files define the test commands?"',
    note: zh.value ? '安装 CLI 并选定模型后，从项目目录发起一次只读请求。' :
      'After installing the CLI and configuring a model, run a read-only query from your project.',
    action: zh.value ? '安装与配置 CLI' : 'Install and configure the CLI',
    path: 'guide/cli',
  },
  {
    name: 'ACP',
    command: 'comonad acp',
    note: zh.value ? '把这条命令交给支持 ACP 的编辑器启动。客户端通过标准输入输出通信。' :
      'Set this as the launch command in an ACP editor. The client communicates over standard input and output.',
    action: zh.value ? '接入编辑器' : 'Connect an editor',
    path: 'architecture/acp',
  },
])
const selected = ref(0)
const example = computed(() => examples.value[selected.value])
const copied = ref('')
async function copy() {
  const command = example.value.command
  try {
    await navigator.clipboard.writeText(command)
    copied.value = zh.value ? '已复制' : 'Copied'
  } catch {
    copied.value = zh.value ? '请手动复制' : 'Select text to copy'
  }
}
</script>

<template>
  <section class="example" :aria-label="zh ? '命令示例' : 'Command examples'">
    <div class="choices">
      <button v-for="(item, i) in examples" :key="item.name" type="button"
        :aria-pressed="i === selected" @click="selected = i; copied = ''">
        {{ item.name }}
      </button>
      <button type="button" class="copy" @click="copy" aria-live="polite">{{ copied || (zh ? '复制' : 'Copy') }}</button>
    </div>
    <div class="sample" aria-live="polite">
      <div class="command"><span aria-hidden="true">$</span><code>{{ example.command }}</code></div>
      <p>{{ example.note }}</p>
      <a :href="withBase((zh ? '/zh/' : '/') + example.path + '.html')">{{ example.action }} <span aria-hidden="true">→</span></a>
    </div>
  </section>
</template>

<style scoped>
.example {
  background: #202530;
  border-radius: 14px;
  box-shadow: 0 14px 32px -15px #131d324d, inset 0 0 0 1px #ffffff16;
  color: #fafcff;
  font-size: 15px;
  line-height: 1.55;
  text-align: left;
  min-width: 0;
}
.choices { display: flex; gap: 18px; padding: 0 26px; border-bottom: 1px solid #ffffff20; }
button {
  color: #b7c1d3;
  font: 600 14px/48px var(--vp-font-family-base);
  border-bottom: 2px solid transparent;
}
button[aria-pressed=true] { color: #fff; border-color: #65e4cd; }
button:hover, a { color: #82efdb; }
button:focus-visible, a:focus-visible { outline: 2px solid #82efdb; outline-offset: 2px; }
.copy { margin-left: auto; font-size: 13px; }
.sample { padding: 26px; }
.command {
  display: flex;
  gap: .7em;
  min-height: 3.1em;
  line-height: 1.55;
  font: 500 15px/1.55 var(--vp-font-family-mono);
}
.command span { color: #78ead0; }
.command code { overflow-wrap: anywhere; text-wrap: balance; user-select: all; }
p { color: #c5cede; margin: 22px 0 14px; min-height: 3.1em; }
a { display: inline-flex; gap: 7px; font-weight: 600; }
a:hover { text-decoration: underline; }
@media (max-width: 520px) {
  .choices { gap: 14px; padding: 0 16px; }
  .sample { padding: 20px 16px; }
  .command { font-size: 14px; }
  .copy { line-height: 1.3; }
}
</style>
