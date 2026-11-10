'use strict';

const object = (properties, required) => ({
  type: 'object',
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false
});
const text = (maxLength = 160, minLength = 0) => ({
  type: 'string',
  ...(minLength ? { minLength } : {}),
  maxLength
});

const SWITCH_NAMES = [
  'habblaudIndex',
  'taskMinSelect',
  'taskDependencyGraph',
  'historyTimeBisect',
  'contextKnapsack',
  'taskTopKPrune',
  'memoryTrieTopK',
  'slidingWindowRate',
  'intervalScheduleSweep',
  'unionFindCommunities',
  'ahoCorasickMatch',
  'lruResourceCache'
];

const switchesSchema = object(
  Object.fromEntries(SWITCH_NAMES.map(k => [k, { type: 'boolean' }])),
  SWITCH_NAMES
);

const moduleEntrySchema = object({
  id: text(64, 1),
  leetcodeRef: text(160, 1),
  title: text(160, 1),
  targetModule: text(160, 1),
  scenario: text(400, 1),
  optimizedFeature: text(600, 1),
  summary: text(600, 1),
  enabled: { type: 'boolean' }
}, ['id', 'leetcodeRef', 'title', 'targetModule', 'scenario', 'optimizedFeature', 'summary', 'enabled']);

const benchmarkItemSchema = object({
  id: text(64, 1),
  scale: { type: 'integer', minimum: 1, maximum: 65536 },
  iterations: { type: 'integer', minimum: 1, maximum: 65536 },
  parityOk: { type: 'boolean' },
  baselineMs: { type: 'number', minimum: 0, maximum: 600000 },
  optimizedMs: { type: 'number', minimum: 0, maximum: 600000 },
  speedupRatio: { type: 'number', minimum: 0, maximum: 1000000 },
  savedPercent: { type: 'number', minimum: -100000, maximum: 100 }
}, ['id', 'scale', 'iterations', 'parityOk', 'baselineMs', 'optimizedMs', 'speedupRatio', 'savedPercent']);

const benchmarkReportSchema = object({
  allParityPassed: { type: 'boolean' },
  results: {
    type: 'array',
    maxItems: 32,
    items: benchmarkItemSchema
  }
}, ['allParityPassed', 'results']);

const statusOutputSchema = object({
  version: { type: 'integer', minimum: 1, maximum: 100 },
  revision: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
  switches: switchesSchema,
  modules: {
    type: 'array',
    maxItems: 32,
    items: moduleEntrySchema
  },
  hasBenchmark: { type: 'boolean' },
  allParityPassed: { type: 'boolean' }
}, ['version', 'revision', 'switches', 'modules', 'hasBenchmark', 'allParityPassed']);

const dagOutputSchema = object({
  valid: { type: 'boolean' },
  preSorted: { type: 'boolean' },
  hasCycle: { type: 'boolean' },
  duplicateIds: { type: 'array', maxItems: 200, items: text(120, 1) },
  unknownDependencyCount: { type: 'integer', minimum: 0, maximum: 10000 },
  topologicalOrder: { type: 'array', maxItems: 200, items: text(120, 1) },
  parallelLayers: {
    type: 'array',
    maxItems: 200,
    items: { type: 'array', maxItems: 200, items: text(120, 1) }
  },
  cycleTaskIds: { type: 'array', maxItems: 200, items: text(120, 1) },
  cyclePath: { type: 'array', maxItems: 205, items: text(120, 1) },
  readyTaskIds: { type: 'array', maxItems: 200, items: text(120, 1) },
  blockedTaskIds: { type: 'array', maxItems: 200, items: text(120, 1) }
}, [
  'valid', 'preSorted', 'hasCycle', 'duplicateIds', 'unknownDependencyCount',
  'topologicalOrder', 'parallelLayers', 'cycleTaskIds', 'cyclePath',
  'readyTaskIds', 'blockedTaskIds'
]);

const historyOutputSchema = object({
  strategy: { type: 'string', enum: ['linear-scan', 'binary-search'] },
  monotonic: { type: 'boolean' },
  startIndex: { type: 'integer', minimum: -1, maximum: 65536 },
  count: { type: 'integer', minimum: 0, maximum: 65536 },
  firstId: text(120, 0),
  lastId: text(120, 0)
}, ['strategy', 'monotonic', 'startIndex', 'count', 'firstId', 'lastId']);

const contextSelectionSummarySchema = object({
  selectedIds: { type: 'array', maxItems: 200, items: text(120, 1) },
  totalChars: { type: 'integer', minimum: 0, maximum: 1_000_000 },
  totalScore: { type: 'number', minimum: 0, maximum: 1_000_000 }
}, ['selectedIds', 'totalChars', 'totalScore']);

const contextOutputSchema = object({
  fitsMandatory: { type: 'boolean' },
  budgetChars: { type: 'integer', minimum: 0, maximum: 1_000_000 },
  mandatoryChars: { type: 'integer', minimum: 0, maximum: 1_000_000 },
  baseline: contextSelectionSummarySchema,
  knapsack: contextSelectionSummarySchema
}, ['fitsMandatory', 'budgetChars', 'mandatoryChars', 'baseline', 'knapsack']);

const provincesOutputSchema = object({
  provinceCount: { type: 'integer', minimum: 0, maximum: 500 },
  provinces: {
    type: 'array',
    maxItems: 500,
    items: { type: 'array', maxItems: 500, items: text(120, 1) }
  },
  redundantEdges: {
    type: 'array',
    maxItems: 2000,
    items: object({
      from: text(120, 1),
      to: text(120, 1)
    }, ['from', 'to'])
  },
  lcaTaskId: text(120, 0)
}, ['provinceCount', 'provinces', 'redundantEdges', 'lcaTaskId']);

const inputs = {
  status: object({}),
  configure: object({
    ...Object.fromEntries(SWITCH_NAMES.map(k => [k, { type: 'boolean' }])),
    expectedRevision: { type: 'integer', minimum: 0, maximum: 1_000_000_000 }
  }),
  toggle: object({
    key: {
      type: 'string',
      enum: ['all', ...SWITCH_NAMES]
    },
    enabled: { type: 'boolean' }
  }, ['key']),
  benchmark: object({
    suite: {
      type: 'string',
      enum: ['all', ...SWITCH_NAMES]
    },
    scale: { type: 'integer', minimum: 10, maximum: 2000 },
    iterations: { type: 'integer', minimum: 1, maximum: 200 }
  }),
  'analyze-dag': object({
    steps: {
      type: 'array',
      maxItems: 200,
      items: object({
        taskId: text(120, 1),
        dependsOn: { type: 'array', maxItems: 200, items: text(120, 1) }
      }, ['taskId'])
    },
    tasks: {
      type: 'array',
      maxItems: 200,
      items: object({
        id: text(120, 1),
        status: text(40, 1),
        acceptanceSatisfied: { type: 'boolean' },
        dependenciesSatisfied: { type: 'boolean' }
      }, ['id', 'status'])
    }
  }, ['steps']),
  'locate-history': object({
    records: {
      type: 'array',
      maxItems: 2048,
      items: object({
        id: text(120, 1),
        timestamp: { type: 'number', minimum: 0, maximum: 9_000_000_000_000 }
      }, ['id', 'timestamp'])
    },
    targetMs: { type: 'number', minimum: 0, maximum: 9_000_000_000_000 },
    endMs: { type: 'number', minimum: 0, maximum: 9_000_000_000_000 },
    useBisect: { type: 'boolean' }
  }, ['records', 'targetMs']),
  'evaluate-context': object({
    budgetChars: { type: 'integer', minimum: 0, maximum: 1_000_000 },
    candidates: {
      type: 'array',
      maxItems: 200,
      items: object({
        id: text(120, 1),
        chars: { type: 'integer', minimum: 0, maximum: 1_000_000 },
        score: { type: 'number', minimum: 0, maximum: 10000 },
        mandatory: { type: 'boolean' }
      }, ['id', 'chars'])
    }
  }, ['budgetChars', 'candidates']),
  'analyze-provinces': object({
    bots: { type: 'array', maxItems: 500, items: text(120, 1) },
    edges: {
      type: 'array',
      maxItems: 2000,
      items: object({
        from: text(120, 1),
        to: text(120, 1)
      }, ['from', 'to'])
    },
    taskTree: {
      type: 'array',
      maxItems: 500,
      items: object({
        id: text(120, 1),
        parentTaskId: text(120, 0)
      }, ['id'])
    },
    lcaQuery: object({
      taskA: text(120, 1),
      taskB: text(120, 1)
    }, ['taskA', 'taskB'])
  }, ['bots', 'edges'])
};

const outputs = {
  status: statusOutputSchema,
  configure: statusOutputSchema,
  toggle: statusOutputSchema,
  benchmark: benchmarkReportSchema,
  'analyze-dag': dagOutputSchema,
  'locate-history': historyOutputSchema,
  'evaluate-context': contextOutputSchema,
  'analyze-provinces': provincesOutputSchema
};

const capabilities = {
  status: 'algorithm.read',
  configure: 'algorithm.configure',
  toggle: 'algorithm.configure',
  benchmark: 'algorithm.benchmark',
  'analyze-dag': 'algorithm.analyze',
  'locate-history': 'algorithm.analyze',
  'evaluate-context': 'algorithm.analyze',
  'analyze-provinces': 'algorithm.analyze'
};

function manifest(version = '0.1.0') {
  const contribution = (method, title, description) => ({
    id: 'algorithm.' + method,
    title,
    ...(description ? { description } : {}),
    method,
    input: inputs[method],
    capabilities: [capabilities[method]]
  });
  return {
    schema: 'openbot.desktop-plugin/1',
    id: 'algorithm-lab',
    name: 'Algorithm Lab 算法优化套件',
    version,
    hostApi: '^1.1.0',
    platforms: ['darwin', 'linux', 'win32'],
    architectures: ['arm64', 'x64'],
    minimumOS: {},
    runtime: { kind: 'node-process', node: '>=22 <23', nativeAddons: false },
    entry: 'worker.cjs',
    dataVersion: 1,
    capabilities: ['algorithm.read', 'algorithm.configure', 'algorithm.benchmark', 'algorithm.analyze'],
    contributions: {
      tools: [
        contribution(
          'analyze-dag',
          '分析任务依赖图（拓扑排序与环检测）',
          '对多 Bot 协作步骤执行确定性 Kahn 拓扑排序、环路检测、并行波次分层与失败影响传播分析。'
        ),
        contribution(
          'locate-history',
          '按时间二分定位历史记录',
          '在校验时间戳单调性的前提下用 O(log N) 二分下界查找起始记录，乱序自动安全回退线性扫描。'
        ),
        contribution(
          'evaluate-context',
          '评估有限上下文预算选择（动态规划对照）',
          '在固定保留必需上下文项的前提下，对比 0/1 背包动态规划与近因贪心基线的字符预算及信息得分。'
        ),
        contribution(
          'analyze-provinces',
          '并查集分析 Bot 协作群落与任务最近公共祖先',
          '使用路径压缩并查集（Union-Find）划分多 Bot 协作连通域、检测冗余环边，并计算任务树最近公共祖先（LCA）。'
        )
      ],
      actions: [
        contribution(
          'toggle',
          '一键切换算法优化开关按钮',
          '按模块 ID 独立开启/关闭单项算法开关，或传入 key="all" 一键开启/关闭全部 12 项算法优化。'
        ),
        contribution(
          'benchmark',
          '运行 12 项算法开启/关闭一致性与耗时基准',
          '对比全套 12 项 LeetCode 算法在开启与关闭状态下的结果一致性（parityOk）、加速比与节省百分比。'
        )
      ],
      settings: [
        contribution(
          'configure',
          '配置 12 项算法优化开关',
          '按模块独立开启或关闭 12 项 LeetCode 算法优化开关。'
        )
      ],
      panels: [
        contribution(
          'status',
          '算法开关与基准状态',
          '查看当前已注册的 12 项算法优化模块、开启/关闭状态及最近一次双路径一致性校验摘要。'
        )
      ]
    },
    nativeHelpers: []
  };
}

module.exports = { SWITCH_NAMES, inputs, outputs, capabilities, manifest };
