<script setup>
import { computed, ref, watch, onBeforeUnmount } from 'vue'

const props = defineProps({ diagram: { type: String, required: true } })
const node = (id, title, sub, responsibility, contract, boundary, evidence, accent = false) =>
  ({ id, title, sub, responsibility, contract, boundary, evidence, accent })
const stage = (id, text) => ({ id, text })
const route = (label, steps, outcome) => ({ label, steps, outcome })
const figures = {
  runtime: {
    number: '01', title: 'BotStudio · 运行架构', status: '现有文档 · 逻辑视图',
    intro: 'Bot 身份和业务状态由宿主持有；模型、Harness、原生会话与执行位置各自独立。',
    rows: [
      { label: '调用与观察', nodes: [
        node('desktop','桌面工作台','Chat · Task · Approval','提交任务、观察执行和作出审批。','Electron IPC','界面不绕过宿主直接提升工具权限。','运行架构 / 第一段代码'),
        node('external','外部调用','Channel · Client','外部客户端与消息渠道通过各自接入适配器受理任务。','授权入口 / 目标 Bot / 回执','渠道身份不替代 Bot 身份或执行账号。','运行架构 / 外部客户端')
      ]},
      { label: '受理 · 鉴权 · 任务绑定', nodes: [
        node('host','桌面宿主 / BotService','Business state · Policy','维护身份、授权、绑定、任务结果与停止语义。','部分入口由 Cordis 装配；openbot.bot-service.v1','取消、故障、结果未知必须分别记账。','运行架构 / 宿主持有业务状态',true)
      ]},
      { label: '持久业务实体', nodes: [
        node('bot','Bot Layer','Identity · Memory · Skills · Workspace','按 Bot 持有职责、获准记忆、运行绑定及授权边界。','宿主的 Bot 配置与任务记录','更换模型或执行器不能自动扩大权限。','运行架构 / 记忆由宿主授权',true)
      ]},
      { label: '执行路径 · 按实际绑定选择', nodes: [
        node('api','API Bot','DSH / Cordis · Pi','内嵌工具循环与模型适配，按 Bot 装配运行目录和插件。','DSH 默认，Pi 可选','工具动作受宿主授权及审批约束。','运行架构 / 执行器持有运行会话'),
        node('native','本机智能体','Codex · ACP · CLI','保持各自原生线程、运行与审批语义。','Codex App Server / ACP stdio JSON-RPC / CLI','原生会话和账号仍属于相应执行器；跨格式写入不是既有承诺。','运行架构 / 1.0.33 新建 Codex Bot 默认 App Server'),
        node('agui','外部 AG-UI','HTTP / SSE','通过官方客户端接收远端文字回复。','AG-UI HTTP/SSE','不能把文字回复能力等同于完整远程控制。','采用的协议 / AG-UI'),
        node('remote','自建 Node','Remote runtime','在节点独立执行任务并提供浏览器画面与接管。','Node API / 显式授权','模型配置、浏览器资料、任务和审计在 Node；不自动同步本机秘密。','运行架构 / Node 负责远端执行')
      ]},
      { label: '结果与证据', nodes: [
        node('receipt','任务记录 / 回执','Result · Audit · Unknown','将执行结果关联到 Bot 与任务，保留故障或未知状态。','openbot.execution.v1 / openbot.task-receipt/1（公开文档）','回执不等于独立验收，也不能将未知状态视作成功。','运行架构 / 对外发布的规范和工具')
      ]}
    ],
    routes: [
      route('API Bot',[stage('desktop','桌面提交请求'),stage('host','宿主核对绑定和权限'),stage('bot','载入获准的 Bot 上下文'),stage('api','内嵌 Harness 调用模型与获准工具'),stage('receipt','记录结果、故障或未知状态')],'受理与结果归属保持在宿主。'),
      route('原生 Codex',[stage('desktop','选择绑定本机智能体的 Bot'),stage('host','宿主受理并检查权限'),stage('bot','确认当前 Bot 与工作空间'),stage('native','通过原生接口运行并保存原生会话'),stage('receipt','将实际结果关联至宿主任务')],'原生会话属于执行器；业务身份属于 Bot。'),
      route('外部 AG-UI',[stage('desktop','从工作台提交文字任务'),stage('host','检查远端配置与授权'),stage('bot','绑定目标 Bot'),stage('agui','经 HTTP/SSE 接收远端文本事件'),stage('receipt','记录远端返回状态')],'仅展示原报告描述的远端文本路径。'),
      route('自建 Node',[stage('external','获准的客户端提交任务'),stage('host','解析受理入口和目标绑定'),stage('bot','按 Bot 授权选择节点'),stage('remote','节点执行并返回状态或工作屏幕'),stage('receipt','宿主记录结果与来源')],'跨机器凭据和记忆不随任务自动迁移。')
    ]
  },
  evolution: {
    number: '02', title: 'ClassBot 与 Instance Bot · 双循环', status: '研究报告 · 机制复验范围',
    intro: '内循环验证实例方法；外循环只发布可选的类版本。发布与采用是不同操作。',
    rows: [
      { label: '共享定义', nodes: [
        node('class','ClassBot · v1','Versioned definition','维护可共享的角色/技能定义。','类基线与技能 ID','不包含实例的私有文件或完整记忆。','Meta-Harness 研究报告 / 实例隔离',true)
      ]},
      { label: '各工作空间引用同一基线', nodes: [
        node('a','Instance A','Workspace A · v1','在自己的空间完成任务、试用新方法。','实例任务和证据','不直接修改其他实例。','Meta-Harness / 内循环'),
        node('b','Instance B','Workspace B · v1','独立管理项目设置与任务。','显式版本引用','类版本发布不导致自动升级。','Meta-Harness / 显式采用')
      ]},
      { label: '内循环 · 实例证据', nodes: [
        node('evidence','试用与证据','Task · Run · Output','形成可追溯的方法验证记录。','原交付、验收标准及证据','质量收益需单独验证，不能以采用次数代替效果。','研究报告 / 任务复盘与按需咨询')
      ]},
      { label: '外循环 · 版本治理', nodes: [
        node('approve','独立验收 / 审批','Review · Consent','核对合成快照、评审身份和当前类基线。','独立验收与负责人确认回执','拒绝或缺证据时不发布。','任务复盘与按需咨询'),
        node('release','ClassBot · v2','Optional release','发布可选的新类版本。','保留技能 ID、版本引用','不得静默改变现有实例。','Meta-Harness / 公开版 1.0.36 的 35 项机制测试',true)
      ]},
      { label: '显式采用与回退', nodes: [
        node('adopt','A 采用 v2','Explicit adoption','实例主动选择新的类版本，可回原版。','明确采用与版本回退','A 的采用不改变 B。','研究报告 / 任务复盘与按需咨询'),
        node('keep','B 保持 v1','Unchanged instance','原版本继续有效。','原版本引用','无自动跨空间同步。','研究报告 / 显式采用')
      ]}
    ],
    routes: [
      route('批准发布并采用',[stage('class','两个实例起点为 v1'),stage('a','A 在本地任务中试用方法'),stage('evidence','记录真实任务与独立验收证据'),stage('approve','负责人批准可共享版本'),stage('release','发布可选 v2；此时两个实例仍引用 v1'),stage('adopt','A 显式采用 v2'),stage('keep','B 仍使用 v1')],'A=v2，B=v1；跨空间质量收益不在本演示的验证范围。'),
      route('证据不足',[stage('class','已有 v1 类基线'),stage('a','A 提出方法候选'),stage('evidence','缺少独立验收证据'),stage('approve','不满足审批条件，停止发布')],'不创建 v2；A 和 B 保持 v1。'),
      route('采用后回退',[stage('class','已有类基线 v1'),stage('a','实例试用'),stage('evidence','证据核验'),stage('approve','获得审批'),stage('release','发布可选 v2'),stage('adopt','A 显式采用后选择回退 v1'),stage('keep','B 始终保持 v1')],'A、B 均使用 v1；保留版本记录。')
    ]
  },
  review: {
    number: '03', title: '任务复盘与 RsiBot · 证据链', status: '桌面 1.0.37 · 原报告范围',
    intro: '复盘、咨询、独立验收与类技能发布是不同事务。咨询不产生新的方法遇见或验收结论。',
    rows: [
      { label: '本机宿主确认的终态', nodes: [
        node('task','任务终态','Task · Run · Output','从宿主确认终态提取来源证据。','任务、运行、输出摘要','设备和远端仅限各自已验证终态。','任务复盘与按需咨询 / 1.0.37',true)
      ]},
      { label: '去重与证据版本', nodes: [
        node('dedup','任务级去重','Frequency · Evidence','记录首次、最近、不同任务总数及 30 天频次。','任务级标识与证据版本','重试和重复验收不新增任务次数。','任务复盘与按需咨询 / 第一段')
      ]},
      { label: '显式调用 · 检查身份与作用域', nodes: [
        node('gate','咨询门禁','Enabled · Same scope','确认真实宿主身份、工具已启用、同空间 RsiBot 及证据有效。','rsi_consult / 本机登记文字任务或 Unified Workspace API','未授权、跨空间或证据失效时不能继续。','任务复盘与按需咨询 / 第二段')
      ]},
      { label: '最小授权摘要', nodes: [
        node('rsi','RsiBot','Advice · Minimal experiment','根据疑问、获准摘要和独立任务频率提出建议。','观察 / 普通 RSI / 一轮受控 RRSI','咨询本身不是验收结论，不自动执行递归实验。','任务复盘与按需咨询 / 第三段',true)
      ]},
      { label: '回执与后续决策', nodes: [
        node('result','原任务结算','Independent receipt','原任务照常结算；咨询回执按作用域和证据版本复用。','原请求 / 咨询回执','后续实验与类技能采用各自核验授权。','任务复盘与按需咨询')
      ]}
    ],
    routes: [
      route('按需咨询',[stage('task','宿主确认任务终态'),stage('dedup','去重并收集证据版本'),stage('gate','校验同空间与工具授权'),stage('rsi','返回最小验证建议'),stage('result','保留原任务与咨询各自回执')],'咨询只提供建议，不新增方法遇见。'),
      route('授权不足',[stage('task','形成任务证据'),stage('dedup','定位证据版本'),stage('gate','未启用工具或作用域不匹配，阻断')],'不发送咨询；原任务照常结算。'),
      route('同版本重复咨询',[stage('task','同一原任务'),stage('dedup','匹配相同作用域和证据版本'),stage('gate','再次核对有效性'),stage('result','复用原咨询请求与回执')],'不重复计数；证据变化时可形成新回执。')
    ]
  },
  invocation: {
    number: '04', title: 'Bot as Anything · 调用与授权', status: '官网公开形态 · 逻辑视图',
    intro: '五种对外形态是不同的接入契约，不意味着五种入口共享同一私有会话或同一组权限。',
    rows: [
      { label: '外部形态 · 选择入口', nodes: [
        node('sub','Subagent','委派与回执','外部智能体按目标委派任务并查询结果。','openbot-mcp / 请求 ID','按实际支持的客户端和发布能力授权。','官方博客 / Bot as Anything'),
        node('chat','Chat API','兼容聊天接口','为获准调用者提供聊天请求与流式响应。','published.chat@1 / /v1/chat/completions','按发布配置与独立会话授权；不暴露原生账号。','接入与发布 / 直接接入 BotStudio'),
        node('agent','Agent API','任务与分享','以任务提交、状态查询及回执组织异步调用。','Agent API / 任务标识','具体字段依公开 API；不假定跨账号 A2A 已交付。','官方博客 / Bot as Anything；采用的协议'),
        node('mcp','MCP','工具与客户端','外部客户端通过已发布的 Bot 工具受理任务。','Streamable HTTP / 单独 Bearer；Node stdio','管理令牌不交给调用方。','采用的协议 / MCP'),
        node('tool','Tool','细粒度能力','开放经授权的具体工具能力。','受控工具入口','权限按动作控制，不默认授予整个工作空间。','官方博客 / Bot as Anything')
      ]},
      { label: '独立调用凭据 · 发布与动作授权', nodes: [
        node('auth','发布授权与受理','Caller · Publication · Scope','核对调用者、目标 Bot、授权范围及撤销状态。','宿主发布配置 / 调用方凭据','不因调用者持有会话 ID 而授予其他历史。','接入与发布 / 直接接入 BotStudio',true)
      ]},
      { label: '稳定身份 · 业务上下文', nodes: [
        node('bot','目标 Bot','Identity · Permission · Session','按 Bot 及获准会话受理请求。','每调用方独立权限、会话与回执','跨协议共享逻辑会话需另行授权与兼容性验证。','原报告 / 文末单 Bot 发布说明',true)
      ]},
      { label: '执行与返回', nodes: [
        node('run','宿主 / 执行器','Task · Run','通过目标 Bot 的运行绑定执行获准动作。','openbot.bot-service.v1 / openbot.execution.v1','不替换宿主审批、取消及未知结果处理。','原报告 / 文末内部执行契约'),
        node('receipt','原协议回执','Status · Result','向调用者返回受理、任务状态与结果。','openbot.task-receipt/1（公开文档）','不得把请求受理等同于任务完成。','对外发布的规范和工具')
      ]}
    ],
    routes: [
      route('Subagent',[stage('sub','外部智能体发起委派'),stage('auth','检查调用方与目标授权'),stage('bot','关联目标 Bot'),stage('run','受控执行'),stage('receipt','返回原请求关联的任务回执')],'委派与状态查询使用关联标识。'),
      route('Chat API',[stage('chat','调用已发布兼容聊天接口'),stage('auth','核对发布配置及独立凭据'),stage('bot','解析获准会话'),stage('run','执行 Bot 的文字任务'),stage('receipt','返回兼容聊天响应')],'不默认暴露其他会话。'),
      route('Agent API',[stage('agent','提交任务'),stage('auth','检查受理与动作授权'),stage('bot','绑定目标 Bot'),stage('run','按任务语义运行'),stage('receipt','返回可查询的任务回执')],'受理不等于完成。'),
      route('MCP',[stage('mcp','调用已发布的 MCP 工具'),stage('auth','校验独立凭据和动作授权'),stage('bot','解析目标 Bot'),stage('run','执行获准操作'),stage('receipt','返回结构化结果')],'不向模型公开管理凭据。'),
      route('Tool',[stage('tool','请求一个细粒度工具动作'),stage('auth','检查工具级授权'),stage('bot','绑定执行范围'),stage('run','执行获准动作'),stage('receipt','返回对应结果')],'工具授权不扩大为整个工作空间。'),
      route('拒绝请求',[stage('mcp','外部客户端请求未授权动作'),stage('auth','门禁拒绝，停止在受理边界')],'不触发目标 Bot 执行；拒绝不是成功回执。')
    ]
  },
  bridge: {
    number: '05', title: 'Universal Session Bridge · 接力事务', status: '拟议升级 · 非现有功能声明',
    intro: '参考原生会话转换思想，保留 Bot 与授权边界。只有目标恢复可确认后才能切换执行权；下图为设计状态机，非实测。',
    rows: [
      { label: '稳定业务身份', nodes: [
        node('bot','Bot / 逻辑 Session','Stable identity','在同一个 Bot 及逻辑会话下记录接力请求。','拟议 Global Session / Native Session 映射','不改变 Bot 默认配置、不跨 Vault 自动共享。','拟议 Universal Session Bridge 设计',true)
      ]},
      { label: '冻结源 · 原生有效历史', nodes: [
        node('freeze','检查点 / 执行权','Quiesce · Snapshot','检查源状态、未完成工具、源版本与工作空间。','拟议 lease / snapshot fingerprint','源仍运行、工具未决或快照变化时阻断。','拟议接力事务'),
        node('read','Reader → Canonical IR','Branch · Tool pairs','提取有效消息链，配对调用和结果，保留来源。','拟议规范化消息与迁移损失报告','不重放历史工具，不复制私有认证或加密推理。','拟议转换器')
      ]},
      { label: '目标会话 · 兼容性验证', nodes: [
        node('write','Writer / Importer','New native session','构造新的目标原生会话，验证格式与回读。','优先目标原生导入能力；新 ID','源只读，目标隔离；不把摘要注入冒充原生恢复。','拟议转换器'),
        node('ready','Native Resume / Ready','Readiness · Verification','验证目标可以恢复且具备继续执行的权限。','拟议恢复确认 / target ready','目标结果未知时阻断，不盲目重试。','拟议接力事务')
      ]},
      { label: '原子提交 · 持久化关系', nodes: [
        node('commit','Commit lineage','Lease transfer','记录目标原生 ID 及来源，提交执行权切换。','拟议持久化事务 / lineage','单写者；仅确认成功后切换。','拟议接力事务',true),
        node('hold','Hold / Rollback','Manual reconcile','保留检查点和失败记录，隔离未确认目标。','拟议恢复和人工核验流程','不因未知副作用自动重跑；恢复前核验执行权。','拟议故障恢复')
      ]}
    ],
    routes: [
      route('正常接力',[stage('bot','校验 Bot 与会话权限'),stage('freeze','源已静止，取得一致性快照'),stage('read','提取有效历史并记录转换损失'),stage('write','写入独立目标原生会话并验证'),stage('ready','收到明确恢复就绪确认'),stage('commit','提交 lineage 并切换执行权')],'Bot 与逻辑会话不变；目标获得新的原生会话。'),
      route('源仍忙碌',[stage('bot','受理接力请求'),stage('freeze','发现运行或未完成工具'),stage('hold','阻断；保留源执行权')],'不写目标会话。'),
      route('快照变化',[stage('bot','校验逻辑会话'),stage('freeze','取得源快照'),stage('read','复核发现源版本变化'),stage('hold','丢弃本次转换候选')],'重新取得一致性快照前不继续。'),
      route('目标验证失败',[stage('bot','校验接力请求'),stage('freeze','确认源已静止'),stage('read','规范化有效历史'),stage('write','目标格式或回读验证失败'),stage('hold','隔离候选目标，保留失败证据')],'不提交 lineage 或执行权转移。'),
      route('恢复状态未知',[stage('bot','校验接力请求'),stage('freeze','冻结源'),stage('read','转换有效历史'),stage('write','写入独立目标'),stage('ready','目标恢复结果无法确认'),stage('hold','保留检查点并人工核对执行权')],'不自动启动第二个执行器，不盲目重试。')
    ]
  }
}
const figure = computed(() => figures[props.diagram])
const scenario = ref(0)
const cursor = ref(0)
const selected = ref('')
const tab = ref('responsibility')
const playing = ref(false)
let timer
const currentRoute = computed(() => figure.value.routes[scenario.value])
const steps = computed(() => currentRoute.value.steps)
const nodes = computed(() => figure.value.rows.flatMap(row => row.nodes))
const focus = computed(() => nodes.value.find(n => n.id === selected.value) || nodes.value.find(n => n.id === steps.value[0].id))
const visited = computed(() => new Set(steps.value.slice(0, cursor.value + 1).map(s => s.id)))
const tabs = [{ key:'responsibility', label:'职责' },{ key:'contract', label:'接口' },{ key:'boundary', label:'边界' },{ key:'evidence', label:'依据' }]
const isProposal = computed(() => props.diagram === 'bridge')
function pause() {
  if (timer !== undefined) clearInterval(timer)
  timer = undefined
  playing.value = false
}
function seek(index) {
  cursor.value = Math.max(0, Math.min(steps.value.length - 1, index))
  selected.value = steps.value[cursor.value].id
}
function stepTo(index) { pause(); seek(index) }
function chooseRoute(index) { pause(); scenario.value = index; tab.value = 'responsibility'; seek(0) }
function chooseNode(id) { pause(); selected.value = id }
function play() {
  if (playing.value) { pause(); return }
  if (cursor.value === steps.value.length - 1) seek(0)
  selected.value = steps.value[cursor.value].id
  playing.value = true
  timer = setInterval(() => {
    seek(cursor.value + 1)
    if (cursor.value === steps.value.length - 1) pause()
  }, 1000)
}
watch(() => props.diagram, () => chooseRoute(0), { immediate: true })
onBeforeUnmount(pause)
</script>

<template>
  <section class="ar-explorer" :data-diagram="diagram" :aria-label="figure.title">
    <header class="ar-header">
      <span class="ar-kicker">FIG {{ figure.number }} / ARCHITECTURE EXPLORER</span>
      <span class="ar-status" :class="{ 'ar-proposal': isProposal }">{{ figure.status }}</span>
    </header>
    <div class="ar-intro">
      <div class="ar-title">{{ figure.title }}</div>
      <p>{{ figure.intro }}</p>
    </div>
    <div class="ar-scenarios" role="group" aria-label="选择演练场景">
      <button v-for="(r,i) in figure.routes" :key="r.label" type="button" :aria-pressed="i === scenario" @click="chooseRoute(i)">{{ r.label }}</button>
    </div>
    <div class="ar-body">
      <div class="ar-graph" role="group" aria-label="架构模块；选择节点查看技术说明">
        <template v-for="(row,i) in figure.rows" :key="row.label">
          <div v-if="i" class="ar-connector" aria-hidden="true"><svg viewBox="0 0 16 24"><path d="M8 2v17m-5-5 5 5 5-5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
          <div class="ar-layer">
            <div class="ar-layer-name">{{ row.label }}</div>
            <div class="ar-nodes" :style="{ '--ar-cols': Math.min(row.nodes.length, row.nodes.length === 5 ? 3 : 2) }">
              <button v-for="n in row.nodes" :key="n.id" type="button" class="ar-node" :data-node="n.id"
                :class="{ 'ar-anchor': n.accent, 'ar-selected': focus.id === n.id, 'ar-visited': visited.has(n.id), 'ar-current': steps[cursor].id === n.id }"
                :aria-pressed="focus.id === n.id" @click="chooseNode(n.id)">
                <span class="ar-node-title">{{ n.title }}<span v-if="steps[cursor].id === n.id" class="ar-dot" aria-label="当前步骤"></span></span>
                <span class="ar-node-sub">{{ n.sub }}</span>
              </button>
            </div>
          </div>
        </template>
      </div>
      <aside class="ar-inspector" aria-label="模块检查器">
        <div class="ar-inspect-kicker"><span>LAYER INSPECTOR</span><span class="ar-dot" aria-hidden="true"></span></div>
        <div class="ar-inspect-title" data-inspector-title>{{ focus.title }}</div>
        <div class="ar-inspect-sub">{{ focus.sub }}</div>
        <div class="ar-tabs" role="group" aria-label="检查器视角">
          <button v-for="t in tabs" :key="t.key" type="button" :data-tab="t.key" :aria-pressed="tab === t.key" @click="tab=t.key">{{ t.label }}</button>
        </div>
        <div class="ar-inspect-text" aria-live="polite" data-inspector-content>{{ focus[tab] }}</div>
        <div class="ar-boundary"><span>设计边界</span><p>{{ focus.boundary }}</p></div>
        <div class="ar-basis"><span>内容依据</span><p>{{ focus.evidence }}</p></div>
        <div class="ar-legend"><span><i class="ar-legend-current"></i> 当前步骤</span><span><i class="ar-legend-visited"></i> 已经过</span><span><i class="ar-legend-selected"></i> 检查节点</span></div>
      </aside>
    </div>
    <div class="ar-trace">
      <div class="ar-trace-top">
        <div class="ar-trace-label">FLOW REPLAY <span>{{ String(cursor+1).padStart(2,'0') }} / {{ String(steps.length).padStart(2,'0') }}</span></div>
        <div class="ar-transport" role="group" aria-label="回放控制">
          <button type="button" data-action="reset" @click="stepTo(0)">重置</button>
          <button type="button" data-action="previous" :disabled="cursor===0" @click="stepTo(cursor-1)" aria-label="上一步">←</button>
          <button type="button" data-action="play" :aria-pressed="playing" @click="play">{{ playing ? '暂停' : '播放' }}</button>
          <button type="button" data-action="next" :disabled="cursor===steps.length-1" @click="stepTo(cursor+1)" aria-label="下一步">→</button>
        </div>
      </div>
      <div class="ar-timeline" role="group" aria-label="步骤时间线">
        <button v-for="(s,i) in steps" :key="i" type="button" :class="{ 'ar-passed': i <= cursor }" :aria-current="i===cursor ? 'step' : undefined" :aria-label="'第 '+(i+1)+' 步：'+s.text" :title="s.text" @click="stepTo(i)"><span>{{ i+1 }}</span></button>
      </div>
      <div class="ar-step" aria-live="polite" data-step-text>{{ steps[cursor].text }}</div>
      <div class="ar-outcome" :class="{ 'ar-outcome-final': cursor===steps.length-1 }" data-outcome>
        <strong>{{ cursor===steps.length-1 ? '演练结果' : '场景终点（预告）' }}</strong>
        <span>{{ currentRoute.outcome }}</span>
      </div>
    </div>
    <footer class="ar-footer">点击节点检查职责、接口、边界与依据；回放仅说明逻辑，不执行实际任务、不调用模型、不作为验收证据。</footer>
  </section>
</template>

<style scoped>
.ar-explorer { --ar-accent:#27634c; --ar-ink:var(--vp-c-text-1); --ar-muted:var(--vp-c-text-2); --ar-line:var(--vp-c-divider); --ar-panel:var(--vp-c-bg-soft); --ar-bg:var(--vp-c-bg); --ar-focus:#cde888; margin:26px 0 34px; background:var(--ar-bg); border:1px solid var(--ar-line); border-radius:14px; overflow:hidden; container-type:inline-size; font-size:13px; line-height:1.5; }
:global(.dark) .ar-explorer { --ar-accent:#9cddbc; --ar-focus:#b4e56d; }
.ar-explorer *, .ar-explorer *::before, .ar-explorer *::after { box-sizing:border-box; }
.ar-header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:6px 12px; padding:10px 14px; background:var(--ar-panel); border-bottom:1px solid var(--ar-line); }
.ar-kicker,.ar-inspect-kicker,.ar-trace-label { font:600 10px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace; letter-spacing:.06em; color:var(--ar-accent); }
.ar-status { color:var(--ar-muted); font-size:11px; }
.ar-proposal { color:var(--vp-c-warning-1,#a16207); font-weight:650; }
.ar-intro { padding:16px 14px 8px; }
.ar-title { font-size:19px; font-weight:680; letter-spacing:-.02em; color:var(--ar-ink); overflow-wrap:anywhere; }
.ar-intro p,.ar-inspector p { margin:6px 0 0; line-height:1.65; font-size:12px; color:var(--ar-muted); }
.ar-scenarios { display:flex; flex-wrap:wrap; gap:6px; padding:8px 14px 14px; }
.ar-explorer button { cursor:pointer; font-family:inherit; color:var(--ar-ink); border:1px solid var(--ar-line); background:var(--ar-bg); border-radius:7px; padding:6px 9px; font-size:12px; line-height:1.35; transition:background .18s,border-color .18s,box-shadow .18s,transform .18s; overflow-wrap:anywhere; }
.ar-explorer button:not(:disabled):hover { border-color:var(--ar-accent); transform:translateY(-1px); }
.ar-explorer button:focus-visible { outline:2px solid var(--ar-accent); outline-offset:3px; }
.ar-explorer button:disabled { opacity:.35; cursor:not-allowed; }
.ar-scenarios button[aria-pressed="true"],.ar-tabs button[aria-pressed="true"],.ar-transport button[aria-pressed="true"] { color:var(--ar-accent); border-color:var(--ar-accent); background:var(--ar-panel); font-weight:650; }
.ar-body { display:grid; grid-template-columns:minmax(0,1.65fr) minmax(0,1fr); align-items:stretch; gap:12px; padding:0 14px 14px; }
.ar-graph { min-width:0; display:flex; flex-direction:column; justify-content:center; }
.ar-layer { background:var(--ar-panel); border:1px solid var(--ar-line); border-radius:9px; padding:9px; }
.ar-layer-name { font-size:11px; color:var(--ar-muted); margin:0 0 7px; font-weight:550; }
.ar-nodes { display:grid; grid-template-columns:repeat(var(--ar-cols),minmax(0,1fr)); gap:6px; }
.ar-explorer .ar-node { position:relative; min-width:0; display:flex; flex-direction:column; align-items:flex-start; justify-content:center; padding:10px 9px; min-height:55px; text-align:left; }
.ar-node-title { width:100%; display:flex; gap:5px; align-items:center; justify-content:space-between; font-weight:660; font-size:12px; }
.ar-node-sub { color:var(--ar-muted); font-size:10px; margin-top:4px; }
.ar-explorer .ar-anchor { background:#244431; border-color:#244431; color:#eff9ec; }
.ar-anchor .ar-node-sub { color:#b5cdbd; }
.ar-explorer .ar-visited:not(.ar-anchor) { border-color:var(--ar-accent); }
.ar-explorer .ar-selected { box-shadow:0 0 0 2px var(--ar-accent); }
.ar-explorer .ar-anchor.ar-selected { box-shadow:0 0 0 2px var(--ar-focus); }
.ar-explorer .ar-current { border-color:var(--ar-accent); }
.ar-explorer .ar-anchor.ar-current { border-color:var(--ar-focus); }
.ar-dot { display:inline-block; flex:0 0 auto; width:7px; height:7px; border-radius:50%; background:var(--ar-accent); }
.ar-current .ar-dot { animation:ar-pulse 1.9s ease-out infinite; }
.ar-anchor .ar-dot { background:var(--ar-focus); }
@keyframes ar-pulse { 0%,100%{box-shadow:0 0 0 0 color-mix(in srgb,var(--ar-accent) 25%,transparent)} 65%{box-shadow:0 0 0 5px transparent} }
.ar-connector { display:flex; align-items:center; justify-content:center; height:25px; color:var(--ar-accent); }
.ar-connector svg { height:20px; width:14px; }
.ar-inspector { min-width:0; padding:12px; border:1px solid var(--ar-line); border-radius:9px; background:var(--ar-panel); display:flex; flex-direction:column; }
.ar-inspect-kicker { display:flex; justify-content:space-between; align-items:center; padding-bottom:11px; border-bottom:1px solid var(--ar-line); }
.ar-inspect-title { font-size:17px; font-weight:680; line-height:1.3; margin:14px 0 4px; overflow-wrap:anywhere; }
.ar-inspect-sub { font-size:11px; color:var(--ar-muted); overflow-wrap:anywhere; }
.ar-tabs { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:5px; margin:14px 0 9px; }
.ar-inspect-text { min-height:72px; font-size:12px; line-height:1.7; overflow-wrap:anywhere; }
.ar-boundary,.ar-basis { border-top:1px solid var(--ar-line); margin-top:13px; padding-top:10px; }
.ar-boundary>span,.ar-basis>span { color:var(--ar-accent); font-weight:650; font-size:11px; }
.ar-legend { margin-top:auto; padding-top:18px; display:flex; flex-wrap:wrap; gap:5px 10px; font-size:10px; color:var(--ar-muted); }
.ar-legend span { display:flex; align-items:center; gap:5px; }
.ar-legend i { display:inline-block; width:7px;height:7px;border-radius:2px; }
.ar-legend-current { background:var(--ar-accent);border-radius:50%!important; }
.ar-legend-visited { border:1px solid var(--ar-accent); }
.ar-legend-selected { outline:1px solid var(--ar-accent);outline-offset:2px; }
.ar-trace { margin:0 14px 14px; border:1px solid var(--ar-line); border-radius:9px; padding:12px; }
.ar-trace-top { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; }
.ar-trace-label span { color:var(--ar-muted); margin-left:5px; }
.ar-transport { display:flex; gap:5px; }
.ar-timeline { display:flex; gap:4px; margin:12px 0; }
.ar-explorer .ar-timeline button { min-width:0; flex:1; padding:5px 2px; border-radius:4px; color:var(--ar-muted); background:var(--ar-panel); }
.ar-explorer .ar-timeline .ar-passed { border-color:var(--ar-accent); color:var(--ar-accent); }
.ar-explorer .ar-timeline [aria-current="step"] { background:#244431; border-color:#244431; color:#eff9ec; font-weight:700; }
.ar-step { font-size:13px; font-weight:620; min-height:24px; }
.ar-outcome { display:flex; flex-direction:column; gap:4px; padding:9px 10px; border-left:2px solid var(--ar-line); margin-top:9px; background:var(--ar-panel); color:var(--ar-muted); font-size:11px; }
.ar-outcome-final { border-left-color:var(--ar-accent); }
.ar-outcome strong { color:var(--ar-ink); font-size:11px; }
.ar-footer { padding:10px 14px; border-top:1px solid var(--ar-line); color:var(--ar-muted); background:var(--ar-panel); font-size:11px; }
@container (max-width:560px) { .ar-body { grid-template-columns:1fr; } .ar-inspector { min-height:0; } .ar-tabs { grid-template-columns:repeat(4,minmax(0,1fr)); } .ar-inspect-text { min-height:0; } .ar-legend { padding-top:12px; } }
@container (max-width:350px) { .ar-header,.ar-intro,.ar-scenarios,.ar-body { padding-left:10px; padding-right:10px; } .ar-trace { margin-left:10px; margin-right:10px; } .ar-nodes { grid-template-columns:repeat(2,minmax(0,1fr)); } .ar-node:only-child { grid-column:1 / -1; } }
@media (prefers-reduced-motion:reduce) { .ar-explorer button { transition:none; } .ar-current .ar-dot { animation:none; } .ar-explorer button:not(:disabled):hover { transform:none; } }
@media print { .ar-explorer { break-inside:avoid; } .ar-explorer .ar-current .ar-dot { animation:none; } .ar-transport { display:none; } }
</style>
