# 统一工作空间性能报告

最终 frozen11 标准集与压力集均通过。本文仅引用两份已完成实际候选 App 报告；旧 frozen05 不再作为主成绩表。生成时间：2026-10-21T19:54:03.838Z。

源码：`b2600c36924e5efb1055c4f8bbfb26c54a6542af0902b0801b8c1749e8a462e2`；ASAR：`1fe0bfb85049f3231c3dc8deccdfd90fba5d1fe7415ae9dfb29ec8cc2ac7a1f6`；DMG：`09234da7cc3e1fb7058fce802ced8dc2efbce17b627de3cf16113a752eac31aa`。产物身份以[冻结清单](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/frozen11/frozen-release-input.json)为准。

查询计时覆盖真实 Files 控件、preload、IPC、SQLite worker及对应结果渲染。cold-distinct 表示不同关键词首次查询，未清空 macOS 页缓存；warm-repeat 重复相同关键词。P95是分位数，不是最大值。输入与滚动为 renderer 事件至渲染帧，不把 driver 观察延迟冒充产品延迟。

参考机：Apple M1 Max，10 CPU核，34359738368 bytes内存，darwin/arm64；测试驱动Node v22.22.3。

## 标准集

[实际性能报告](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/performance-standard-final-11/ui-performance.json)，SHA-256 `ec5f79d7fac22d16e87e85a540735c766a574d8eac79a6380e75536cefab3588`。固定语料 10000 文件、500000000 bytes。查询总正确 841/841，完整无命中 200/200。

| 阶段 | 查询 | n / P50 / P95 / max（ms） |
| --- | --- | --- |
| cold-distinct | name | 200 / 78.90 / 87.90 / 338.90 |
| cold-distinct | content-hit | 100 / 94.00 / 96.80 / 105.70 |
| cold-distinct | content-nohit | 100 / 77.50 / 80.90 / 393.80 |
| warm-repeat | name | 200 / 77.60 / 89.10 / 338.20 |
| warm-repeat | content-hit | 100 / 93.40 / 96.50 / 101.10 |
| warm-repeat | content-nohit | 100 / 75.50 / 79.40 / 335.80 |

| 索引与操作 | 实测（ms） |
| --- | ---: |
| 绑定确认 | 69.99 |
| 首次索引完成 | 17505.87 |
| 已有索引重启就绪 | 1520.51 |
| 重启首正文查询 | 106.70 |
| 取消界面 / worker停止 | 27.60 / 0.49 |

| 更新类别 | n / P50 / P95 / max（ms） |
| --- | --- |
| add | 10 / 252.39 / 369.73 / 369.73 |
| change | 10 / 353.09 / 373.22 / 373.22 |
| delete | 10 / 330.41 / 349.24 / 349.24 |

| 交互阶段 | 输入 n / P50 / P95 / max（ms） | 滚动 n / P50 / P95 / max（ms） |
| --- | --- | --- |
| 稳态 | 30 / 23.50 / 25.30 / 25.30 | 30 / 16.30 / 17.60 / 17.60 |

标准集没有单独的首次索引交互测量；该行不代替压力集的真实重叠证据。

### CPU 与 RSS

| launch | main RSS 基线 / 峰值 / 末样本（bytes） | tree RSS 基线 / 峰值 / 末样本（bytes） | main / tree 最大观测增量（bytes） |
| --- | --- | --- | --- |
| initial PID 1026 | 252788736 / 431423488 / 312623104 | 580009984 / 807878656 / 701218816 | 178634752 / 227868672 |
| restart PID 2732 | 317227008 / 317227008 / 275693568 | 637419520 / 637419520 / 620101632 | 0 / 0 |

| launch | main / tree CPU 峰值（%） | main CPU时间 基线→末值（ms） | tree CPU时间 基线→末值（ms） | 样本/尝试 | 最大gap / collection（ms） | 漏拍 / 错误 |
| --- | --- | --- | --- | --- | --- | --- |
| initial | 90.90 / 146.20 | 970.00 → 37450.00 | 1630.00 → 86640.00 | 320/320 | 760.76 / 254.56 | 0 / 0 |
| restart | 71.30 / 147.40 | 850.00 → 1340.00 | 1430.00 → 2100.00 | 3/3 | 568.90 / 66.47 | 0 / 0 |

initial 采样窗：After verified runtime/chat readiness through the final sample before normal close; startup before baseline and shutdown after final sample are excluded. 时长 159856.26 ms；[原始资源样本](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/performance-standard-final-11/ui-process-samples-1-initial.jsonl)。

restart 采样窗：After verified runtime/chat readiness through the final sample before normal close; startup before baseline and shutdown after final sample are excluded. 时长 673.37 ms；[原始资源样本](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/performance-standard-final-11/ui-process-samples-2-restart.jsonl)。

资源健康：true。采样名义间隔 500 ms，ps超时 3000 ms，最大采集gap质量界限 4000 ms。CPU为OS ps报告；tree CPU累计时间为存活进程快照和，退出子进程会消失。tree RSS可能重复计共享页；增量是观测值，不是worker绝对RSS或严格上界。

### 七阶段索引体积

| launch / 阶段 | identity DB / WAL / SHM（bytes） | content DB / WAL / SHM（bytes） | 合计（bytes） |
| --- | --- | --- | ---: |
| initial / initial-index-ready | 13795328 / 4606192 / 32768 | 10842112 / 4387832 / 32768 | 33697000 |
| initial / normal-shutdown-before-close | 14016512 / 4606192 / 32768 | 10842112 / 4387832 / 32768 | 33918184 |
| initial / normal-shutdown-after-exit | 14036992 / 0 / 0 | 10842112 / 0 / 0 | 24879104 |
| initial / archived-state | 14036992 / 0 / 0 | 10842112 / 0 / 0 | 24879104 |
| restart / normal-shutdown-before-close | 14036992 / 4136512 / 32768 | 10842112 / 0 / 32768 | 29081152 |
| restart / normal-shutdown-after-exit | 14036992 / 0 / 0 | 10842112 / 0 / 0 | 24879104 |
| restart / archived-state | 14036992 / 0 / 0 | 10842112 / 0 / 0 | 24879104 |

索引大小为逐文件stat，运行中可能变化；缺失sidecar按报告记0，不是原子磁盘快照。初始/重启两次正常退出和归档均以原报告逐PID回执为依据。

参考机：Apple M1 Max，10 CPU核，34359738368 bytes内存，darwin/arm64；测试驱动Node v22.22.3。

## 压力集

[实际性能报告](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/performance-stress-final-11-02/ui-performance.json)，SHA-256 `ab2859d6afdec0561b8a4abbd4844dbeb8938e563a4461b411538285e259407d`。固定语料 100000 文件、5000000000 bytes。查询总正确 841/841，完整无命中 200/200。

| 阶段 | 查询 | n / P50 / P95 / max（ms） |
| --- | --- | --- |
| cold-distinct | name | 200 / 104.90 / 109.00 / 3503.50 |
| cold-distinct | content-hit | 100 / 103.30 / 107.80 / 111.70 |
| cold-distinct | content-nohit | 100 / 89.50 / 91.70 / 3151.90 |
| warm-repeat | name | 200 / 102.10 / 108.00 / 2723.10 |
| warm-repeat | content-hit | 100 / 105.10 / 107.60 / 3307.50 |
| warm-repeat | content-nohit | 100 / 87.50 / 90.70 / 91.30 |

| 索引与操作 | 实测（ms） |
| --- | ---: |
| 绑定确认 | 80.37 |
| 首次索引完成 | 180848.08 |
| 已有索引重启就绪 | 3919.29 |
| 重启首正文查询 | 110.30 |
| 取消界面 / worker停止 | 28.50 / 0.38 |

| 更新类别 | n / P50 / P95 / max（ms） |
| --- | --- |
| add | 10 / 335.51 / 600.55 / 600.55 |
| change | 10 / 352.82 / 606.63 / 606.63 |
| delete | 10 / 365.57 / 466.32 / 466.32 |

| 交互阶段 | 输入 n / P50 / P95 / max（ms） | 滚动 n / P50 / P95 / max（ms） |
| --- | --- | --- |
| 稳态 | 30 / 23.50 / 25.20 / 26.00 | 30 / 16.10 / 17.20 / 17.30 |
| 首次索引进行中 | 30 / 20.50 / 29.80 / 31.70 | 30 / 16.30 / 16.60 / 17.70 |

初始交互 overlap=true；内容覆盖 639 → 2717 / 100000，两端均仍为 indexing/indexing。采样顺序时间（performance ms）：3629.26 ≤ 3630.17 < 7388.46 ≤ 7468.47；索引版本 15 → 57。

### CPU 与 RSS

| launch | main RSS 基线 / 峰值 / 末样本（bytes） | tree RSS 基线 / 峰值 / 末样本（bytes） | main / tree 最大观测增量（bytes） |
| --- | --- | --- | --- |
| initial PID 10038 | 308051968 / 530841600 / 422330368 | 633995264 / 1045495808 / 971112448 | 222789632 / 411500544 |
| restart PID 13029 | 340393984 / 423411712 / 423411712 | 660504576 / 780877824 / 780877824 | 83017728 / 120373248 |

| launch | main / tree CPU 峰值（%） | main CPU时间 基线→末值（ms） | tree CPU时间 基线→末值（ms） | 样本/尝试 | 最大gap / collection（ms） | 漏拍 / 错误 |
| --- | --- | --- | --- | --- | --- | --- |
| initial | 118.10 / 132.50 | 940.00 → 192050.00 | 1620.00 → 288810.00 | 709/709 | 2369.61 / 1999.76 | 7 / 0 |
| restart | 125.40 / 132.90 | 930.00 → 4280.00 | 1480.00 → 5210.00 | 7/7 | 543.83 / 43.48 | 0 / 0 |

initial 采样窗：After verified runtime/chat readiness through the final sample before normal close; startup before baseline and shutdown after final sample are excluded. 时长 357605.41 ms；[原始资源样本](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/performance-stress-final-11-02/ui-process-samples-1-initial.jsonl)。

restart 采样窗：After verified runtime/chat readiness through the final sample before normal close; startup before baseline and shutdown after final sample are excluded. 时长 3074.61 ms；[原始资源样本](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/performance-stress-final-11-02/ui-process-samples-2-restart.jsonl)。

资源健康：true。采样名义间隔 500 ms，ps超时 3000 ms，最大采集gap质量界限 4000 ms。CPU为OS ps报告；tree CPU累计时间为存活进程快照和，退出子进程会消失。tree RSS可能重复计共享页；增量是观测值，不是worker绝对RSS或严格上界。

### 七阶段索引体积

| launch / 阶段 | identity DB / WAL / SHM（bytes） | content DB / WAL / SHM（bytes） | 合计（bytes） |
| --- | --- | --- | ---: |
| initial / initial-index-ready | 129880064 / 4873992 / 32768 | 121671680 / 5768032 / 32768 | 262259304 |
| initial / normal-shutdown-before-close | 130146304 / 4873992 / 32768 | 121671680 / 5768032 / 32768 | 262525544 |
| initial / normal-shutdown-after-exit | 130162688 / 0 / 32768 | 121856000 / 0 / 32768 | 252084224 |
| initial / archived-state | 130162688 / 0 / 0 | 121856000 / 0 / 0 | 252018688 |
| restart / normal-shutdown-before-close | 130162688 / 4140632 / 32768 | 121856000 / 0 / 32768 | 256224856 |
| restart / normal-shutdown-after-exit | 130162688 / 0 / 32768 | 121856000 / 0 / 32768 | 252084224 |
| restart / archived-state | 130162688 / 0 / 0 | 121856000 / 0 / 0 | 252018688 |

索引大小为逐文件stat，运行中可能变化；缺失sidecar按报告记0，不是原子磁盘快照。初始/重启两次正常退出和归档均以原报告逐PID回执为依据。

## 判定与测量边界

标准名称cold-distinct P95为87.90 ms，最大值为338.90 ms；P95通过不隐去这个尾部峰值，warm和其他类别max也逐项列出。

标准首建≤60秒、重启≤5秒、首内容≤2秒；压力这三项按既定范围只记录实际值，不套标准限制。两类名称P95≤150ms，正文命中/完整无命中P95≤500ms，更新P95≤2秒、取消界面≤100ms/后台≤2秒、输入/滚动P95≤50ms保持；压力绑定≤1秒。

512MiB（536870912 bytes）只用于压力：健康采样中main绝对采样峰值≤限值，为同进程worker_threads驻留页的保守充分观测证据。它不是main或tree减基线，不是隔离worker测量，也不保证未采样瞬时峰值；main超限不能将超额直接归因worker。标准集不套压力资源限。startup验证就绪前及最后采样后shutdown未覆盖，采样间瞬时峰值未测。

## 历史失败及独立证据

旧frozen03更新超过2秒、frozen04压力名称P95超150ms与旧同步ps超时，以及frozen05标准周期扫描判定修正，均留在历史提交 ca5e37a 的 docs/unified-workspace-performance.md（git show ca5e37a:docs/unified-workspace-performance.md）和[标准裁定05](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/source/root-standard-adjudication-05.json)；这些历史成绩不混入本表。

stress09首次目录展开15秒setup失败保留在[失败报告](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/performance-stress-final-09/ui-performance.json)；其[正常退出证明](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/performance-stress-final-09/quit-proof-88584.json)、[退出观察](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/performance-stress-final-09/child-exit-88584.json)和[归档记录](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/performance-stress-final-09/owned-profile.unified-recovery/shutdown-pending.json)独立保留。[test-only首次索引交互修正说明](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/source/performance-tree-initial-index-09.md)与[失败归档索引诊断](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/source/performance-stress-tree-diagnostic-09.json)不改变产品指纹或既有响应门槛；新成功报告不把旧失败改绿。

候选09第二轮在无coverage进度风暴中搜索类型选择失败；保留失败报告 package/performance-stress-final-09-02/ui-performance.json 与 source/performance-select-detach-diagnostic-09.json。候选10修复只跳过不改变可见状态的progress重绘，并通过状态与真实DOM回归；候选10随后完整压力仍因名称P95和主RSS失败，原件保留；本表仅引用候选11实际完整压力成绩。

候选10完整压力失败原件：package/performance-stress-final-10/ui-performance.json。后端修复后的 source-stress-repair-11 名称P95仍为152.5/151ms；32MiB缓存微测及 source-stress-cache-11 的源码压力通过是开发阶段证据，均不充当本表最终包成绩。历史source和App回执不改判。

候选11压力首轮在第350条查询后写证据遇ENOSPC；数字driver回执也未能落盘，child/App实际退出码未知，未完成归档的原profile与失败日志保持。finally写失败可能遮蔽更早异常，不能从部分正确样本判通过。source/performance-stress-failure-11.json记录诊断；source/historical-installer-relocation-11.json记录仅自有旧安装包的逐字转存。最终采用fresh-02完整运行，旧失败不改判。
