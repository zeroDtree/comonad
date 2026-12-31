<script setup lang="ts">
import { onMounted, ref, useId, watch } from 'vue'
import { useData } from 'vitepress'

const props = defineProps<{ source: string }>()
const { isDark } = useData()
const id = useId()
const svg = ref('')
const failure = ref(false)
let revision = 0

async function render() {
  const current = ++revision
  try {
    const { default: mermaid } = await import('mermaid')
    if (current !== revision) return
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      layout: 'elk',
      look: 'neo',
      theme: isDark.value ? 'dark' : 'redux-color',
      themeVariables: {
        fontSize: '15px',
        fontFamily: 'Inter, "PingFang SC", "Noto Sans SC", ui-sans-serif, system-ui, sans-serif',
      },
      flowchart: {
        useMaxWidth: false, htmlLabels: true, wrappingWidth: 260,
        nodeSpacing: 32, rankSpacing: 52, padding: 10, curve: 'linear',
      },
      elk: { lineHops: 'arc' },
    })
    const result = await mermaid.render(`diagram-${id}-${current}`, decodeURIComponent(props.source))
    if (current === revision) {
      svg.value = result.svg
      failure.value = false
    }
  } catch (error) {
    if (current === revision) failure.value = true
    console.error('Diagram rendering failed', error)
  }
}

onMounted(render)
watch([isDark, () => props.source], render)
</script>

<template>
  <pre v-if="failure">{{ decodeURIComponent(source) }}</pre>
  <div v-else class="mermaid" v-html="svg"></div>
</template>
