<script setup>
import { computed, ref } from 'vue'
import StoryImage from './StoryImage.vue'
import ChoiceTabs from './ChoiceTabs.vue'
import data from './evolution-data.json'

const props = defineProps({ era: { type: Number, required: true } })
const terminal = {
  ed: ['1971 · 行号与正则匹配', '$ ed edit.c\n87\n1,3p\nint main() {\n  return 0;\n}\ng/return/p\n  return 0;'],
  vi: ['1976 · 全屏模态编辑', 'int main() {\n    return 0;\n}\n~\n~\n~\n-- INSERT --  2,9'],
  emacs: ['1976 · 可扩展的缓冲区', '(defun greet ()\n  (interactive)\n  (message "Hello, Emacs"))\n\n-- edit.el  (Lisp) --\nM-x greet'],
}
const ide = {
  turbo: { name: 'Turbo Pascal 1983', side: ['File', 'Edit', 'Compile', 'Run'], code: "program Hello;\nbegin\n  writeln('Hello, world');\nend." },
  idea: { name: 'IntelliJ IDEA 2001', side: ['▾ Hello', '  ▾ src', '    Main.java', '  ▸ Test'], code: 'class Main {\n  public static void main(String[] args) {\n    System.out.println("Hello");\n  }\n}' },
}
const files = {
  'main.js': 'const { app } = require("electron")\napp.whenReady().then(start)',
  'preload.js': 'contextBridge.exposeInMainWorld(\n  "studioBridge", { readState }\n)',
  'lsp-client.ts': '// Language Server Protocol\nclient.sendRequest("textDocument/hover", params)',
}
const tasks = [
  { name: '修复配置路径', status: '进行中', detail: '检查工作目录，读入配置并复现路径问题。' },
  { name: '迁移账户设置', status: '等待审批', detail: '提出隔离迁移方案，等待人类确认。' },
  { name: '修复样式回归', status: '待核验', detail: '生成改动对比，附上回归截图和测试输出。' },
]
const mesh = [
  { id: 'codex', name: 'Codex', detail: 'Codex 原生续接，可见账号额度与会话进度。' },
  { id: 'antigravity', name: 'Antigravity', detail: '通过 botd 桌面桥运行，提供 ACP 实时活动流与本机 MCP 接入。' },
  { id: 'art', name: 'OpCat', detail: '连接品牌视觉库，维护伙伴比例、配色和动态皮肤。' },
  { id: 'jarvis', name: 'Jarvis', detail: '主脑拆解目标，在不同会话中调度专职伙伴。' },
  { id: 'vault', name: 'Vault', detail: '按工作空间隔离数据与浏览器分区，关键步骤可人工接管。' },
  { id: 'mika', name: 'Mika', detail: '接收局域网任务，在手机上串行或并行执行后回传结果。' },
  { id: 'claude', name: 'Claude Code', detail: '在独立的工程目录里工作，关键改动交给人类核准。' },
]
const deskTabs = [
  { id: 'real', label: '真机工作台' }, { id: 'mesh', label: '网状拓扑' },
  { id: 'mcp', label: 'Bot as Anything' },
]
const cli = ref('vi')
const editor = ref('turbo')
const view = ref('explorer')
const file = ref('main.js')
const pasteCount = ref(0)
const activeTask = ref(0)
const paused = ref(false)
const bot = ref(0)
const desk = ref('real')
const node = ref('jarvis')
const selectedNode = computed(() => mesh.find(entry => entry.id === node.value))
</script>

<template>
  <div class="editorial-print era-demo">
    <div v-if="era === 1" class="mini-window terminal">
      <div class="mini-bar"><b>DEC VT100</b><span>{{ terminal[cli][0] }}</span></div>
      <pre>{{ terminal[cli][1] }}</pre>
      <div class="mini-controls" aria-label="终端编辑器">
        <button v-for="(_, name) in terminal" :key="name" type="button" :aria-pressed="cli === name" @click="cli = name">{{ name }}</button>
      </div>
    </div>
    <div v-else-if="era === 2" class="mini-window" :class="{ 'turbo-window': editor === 'turbo' }">
      <div class="mini-bar"><b>{{ ide[editor].name }}</b><span>Project</span></div>
      <div class="mini-split">
        <ul><li v-for="item in ide[editor].side" :key="item">{{ item }}</li></ul>
        <pre>{{ ide[editor].code }}</pre>
      </div>
      <div class="mini-controls" aria-label="集成开发环境">
        <button v-for="(item, id) in ide" :key="id" type="button" :aria-pressed="editor === id" @click="editor = id">{{ item.name }}</button>
      </div>
    </div>
    <div v-else-if="era === 3" class="mini-window vscode-window">
      <div class="mini-bar"><b>VS Code + LSP</b><span>workspace</span></div>
      <div class="mini-controls">
        <button type="button" :aria-pressed="view === 'explorer'" @click="view = 'explorer'">资源管理器</button>
        <button type="button" :aria-pressed="view === 'lsp'" @click="view = 'lsp'">扩展</button>
      </div>
      <div class="mini-split">
        <div v-if="view === 'explorer'" class="mini-sidebar">
          <button v-for="(_, name) in files" :key="name" type="button" :aria-pressed="file === name" @click="file = name">{{ name }}</button>
        </div>
        <ul v-else><li>JavaScript</li><li>TypeScript</li><li>Go</li></ul>
        <pre v-if="view === 'explorer'">{{ files[file] }}</pre>
        <pre v-else>LSP 3.17<br>initialize → hover<br>语义信息由语言服务器提供</pre>
      </div>
    </div>
    <div v-else-if="era === 4" class="mini-window">
      <div class="mini-bar"><b>Copilot · Early Cursor</b><span>已粘贴 {{ pasteCount }} 次</span></div>
      <div class="mini-split">
        <div class="mini-sidebar mini-ghost">
          <b>源文件</b><code>function greet(name) {<br>&nbsp; {{ pasteCount ? 'return "Hello " + name' : '…' }}<br>}</code>
        </div>
        <div class="mini-detail">
          <b>AI 问答</b><p>生成问候函数的补全建议。</p><code>return "Hello " + name</code>
          <button type="button" @click="pasteCount++">粘贴到编辑器</button>
        </div>
      </div>
    </div>
    <div v-else-if="era === 5" class="mini-window">
      <div class="mini-bar"><b>Agent 任务队列</b><button type="button" :aria-pressed="paused" @click="paused = !paused">{{ paused ? '重新打开窗口' : '模拟关闭窗口' }}</button></div>
      <div v-if="!paused" class="mini-split">
        <div class="mini-sidebar">
          <button v-for="(task, index) in tasks" :key="task.name" type="button" :aria-pressed="activeTask === index" @click="activeTask = index">{{ task.name }}</button>
        </div>
        <div class="mini-detail"><b>{{ tasks[activeTask].status }}</b><p>{{ tasks[activeTask].detail }}</p></div>
      </div>
      <div v-else class="mini-detail mini-closed"><b>临时会话已关闭</b><p>重新打开示例，查看原任务队列。</p></div>
    </div>
    <div v-else-if="era === 6" class="mini-window bot-window">
      <div class="mini-bar"><b>Bot 名册</b><span>跨会话 · 常驻</span></div>
      <div class="mini-split">
        <div class="mini-sidebar">
          <button v-for="(entry, index) in data.bots" :key="entry.id" type="button" :aria-pressed="bot === index" @click="bot = index">{{ entry.emoji }} {{ entry.name.split(' · ')[0] }}</button>
        </div>
        <div class="mini-detail"><b>{{ data.bots[bot].name }}</b><p>{{ data.bots[bot].workspace }}</p><p>{{ data.bots[bot].contextSummary }}</p><p>{{ data.bots[bot].schedule }}</p></div>
      </div>
    </div>
    <div v-else class="desk-window">
      <ChoiceTabs v-model="desk" :tabs="deskTabs" scope="desktop-demo" label="BotStudio 1.0.36 演示">
        <template #default="{ selected }">
          <StoryImage v-if="selected === 'real'" name="real-jarvis-workspace" alt="Jarvis 主脑与右栏工作视图的真机画面" />
          <div v-else-if="selected === 'mesh'" class="mesh-panel">
            <div class="mesh-nodes" aria-label="BotStudio 协作节点">
              <button v-for="entry in mesh" :key="entry.id" type="button" :data-mesh-node="entry.id" :aria-pressed="node === entry.id" @click="node = entry.id">{{ entry.name }}</button>
            </div>
            <p aria-live="polite">{{ selectedNode.detail }}</p>
          </div>
          <StoryImage v-else name="real-bot-as-anything-mcp" alt="应用连接内的 Bot as Anything 五类入口与 MCP 设置" />
        </template>
      </ChoiceTabs>
    </div>
  </div>
</template>

<style scoped>
.mini-window, .desk-window { overflow: hidden; border-radius: 9px; }
.mini-window {
  min-height: 174px;
  color: #2b2a2e;
  background: #f6f4ef;
  font-size: .8rem;
  line-height: 1.45;
}
.mini-window pre, .mini-window code { font-family: var(--vp-font-family-mono); }
.mini-window pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: 1rem; }
.terminal { color: #ffe3a2; background: #232723; }
.turbo-window { color: #f7f9f7; background: #273d7d; }
.vscode-window { color: #e9f2e9; background: #292e34; }
.bot-window { background: #f5eff7; }
.mini-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: .35rem 1rem;
  padding: .65rem .8rem;
  background: color-mix(in srgb, currentColor 8%, transparent);
}
.mini-controls, .mini-sidebar { display: flex; gap: .25rem; padding: .45rem .55rem; }
.mini-controls { flex-wrap: wrap; }
.mini-sidebar { flex-direction: column; align-items: flex-start; }
.mini-window button, .mesh-nodes button {
  min-height: 36px;
  max-width: 100%;
  padding: .25rem .45rem;
  border: 1px solid color-mix(in srgb, currentColor 35%, transparent);
  border-radius: 5px;
  text-align: start;
  overflow-wrap: anywhere;
}
.mini-window button:focus-visible { outline-color: currentColor; }
.mini-window button[aria-pressed="true"] {
  border-color: currentColor;
  background: color-mix(in srgb, currentColor 13%, transparent);
}
.mini-split { display: grid; grid-template-columns: minmax(0, .8fr) minmax(0, 1.4fr); min-height: 145px; }
.mini-split > :first-child { border-inline-end: 1px solid color-mix(in srgb, currentColor 20%, transparent); }
.mini-split ul { margin: 0; padding: .85rem .7rem; list-style: none; }
.mini-detail { padding: .85rem; overflow-wrap: anywhere; }
.mini-detail p { margin-block: .35rem; }
.mini-detail button { margin-block-start: .5rem; display: block; }
.mini-ghost { font-size: .76rem; overflow-wrap: anywhere; }
.mini-closed { min-height: 145px; }
.desk-window { padding: .15rem .45rem .45rem; }
.mesh-panel { padding: 1rem; background: #f4edf5; border-radius: 8px; }
.mesh-panel p { margin-block: 1rem .15rem; font-size: .875rem; }
.mesh-nodes {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: .65rem;
  position: relative;
  padding-block: .15rem;
}
.mesh-nodes::before, .mesh-nodes::after {
  content: '';
  position: absolute;
  inset: 18% 16% 18%;
  pointer-events: none;
}
.mesh-nodes::before {
  border: 1px solid #a98bb7;
  border-radius: 12px;
}
.mesh-nodes::after {
  background: linear-gradient(90deg, transparent calc(50% - .5px), #a98bb7 50%, transparent calc(50% + .5px));
}
.mesh-nodes button {
  position: relative;
  z-index: 1;
  min-height: 44px;
  border-color: #ad95b9; background: #fff; text-align: center; font-size: .8rem; }
.mesh-nodes button[data-mesh-node="jarvis"] { grid-column: 1 / -1; width: 50%; justify-self: center; font-weight: 700; }
.mesh-nodes button[aria-pressed="true"] { background: #5b3a6c; color: #fff; border-color: #5b3a6c; }
</style>
