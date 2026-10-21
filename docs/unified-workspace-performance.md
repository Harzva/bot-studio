# 统一工作空间性能报告

**当前结论：frozen05 标准集已接受；frozen05 压力终验尚未运行。** 标准结论来自同一次实际候选 App 测量及单独的判定器纠正回执，不是重跑。原报告的 `finalAcceptance:false` 和 harness 退出码 1 保持；root 已审核接受其标准集证据，未据此关闭压力或完整交付。见 [root 标准裁定](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/source/root-standard-adjudication-05.json)。

## 当前产物与测量口径

2026-10-21 实测 OpenBot 0.11.0，产品提交 `a879552522fbc0a8ed5e7b49742b945da69a98a0`。两次运行均来自同一 frozen05 候选，运行时指纹与测量前后源码一致。完整身份见 [冻结产物清单](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/frozen05/frozen-release-input.json)。

| 对象 | SHA-256 |
| --- | --- |
| 源码 | `fd5b389cde36073c0d157b1fd7ea25601e37fd1a79defe626afea8bc69cd94d7` |
| ASAR | `34b2e6906b2ca720235ebb0529260d365e94a625008e63247b9aa384b6e08d67` |
| DMG | `eaa964b8f3a99191fff11b57cbc8505d450448f3cf0461386372d57c339b76b2` |

参考机为 Apple M1 Max、10 CPU 核、32 GiB、macOS arm64；测试驱动 Node 22.22.3，实际 App 内 Node 24.22.0、Electron 44.9.0。标准语料固定为 10,000 个 UTF-8 文本、500,000,000 bytes；压力语料固定为 100,000 个文本、5,000,000,000 bytes。每文件 50,000 bytes，含中英文、嵌套路径、同名文件及已知命中/无命中关键词，不缩减语料。

查询经过实际 Files 控件、preload、主进程 IPC 和真实 SQLite worker。计时从 renderer 输入事件到对应结果渲染并经过两次 requestAnimationFrame；无命中须确认完整搜索完成。cold-distinct 是首次查询不同关键词，不表示清空 macOS 页缓存；warm-repeat 重复同组关键词。输入、滚动的响应时间直接在 renderer 事件与渲染帧之间测量，另存 driver 观察延迟。

## frozen05 标准集实测

以下数值来自 [原始性能报告](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/performance/candidate-frozen05-standard-01/ui-performance.json) 及同目录逐次样本；展示值经四舍五入，判定使用未舍入值。

| 查询类别 | 每阶段次数 | 冷查询 P50 / P95 / 最大值（ms） | 重复查询 P50 / P95 / 最大值（ms） | P95 门槛 |
| --- | ---: | ---: | ---: | ---: |
| 名称/路径 | 200 | 79.9 / 87.0 / 143.8 | 78.9 / 97.0 / 157.5 | ≤ 150 ms |
| 正文命中 | 100 | 94.4 / 102.3 / 148.8 | 94.4 / 115.3 / 158.8 | ≤ 500 ms |
| 完整无命中 | 100 | 79.0 / 93.7 / 265.1 | 77.3 / 89.9 / 226.3 | ≤ 500 ms |

800 次稳态查询全部正确；计入更新验证及重启首查询，共 **841/841 正确**，完整无命中 **200/200**。首次索引覆盖全部 10,000 个文件的名称与正文；忽略、二进制、过大、不可读、不支持编码、不稳定与符号链接计数均为 0。P95 通过不表示每次响应都低于该门槛。

| 项目 | 实测 | 冻结门槛或用途 |
| --- | ---: | --- |
| 目录绑定确认 | 62.97 ms | 标准集记录值；压力要求 ≤ 1 s |
| 标准首次索引 | 20.488 s | ≤ 60 s |
| 已有索引重启就绪 | 2.965 s | ≤ 5 s |
| 重启首次正文查询 | 189.8 ms | ≤ 2 s |
| 新增可检索，10 次 P50 / P95 | 268.2 / 354.1 ms | P95 ≤ 2 s |
| 修改可检索，10 次 P50 / P95 | 350.3 / 379.0 ms | P95 ≤ 2 s |
| 删除可检索，10 次 P50 / P95 | 348.8 / 399.0 ms | P95 ≤ 2 s |
| 取消在界面生效 | 93.0 ms | ≤ 100 ms |
| worker 停止 | 49.986 ms | ≤ 2 s |
| 聊天输入，30 次 P50 / P95 / 最大值 | 21.4 / 23.8 / 27.9 ms | P95 ≤ 50 ms |
| Files 树滚动，30 次 P50 / P95 / 最大值 | 16.3 / 16.5 / 16.6 ms | P95 ≤ 50 ms |

上述输入与滚动在标准索引完成后测量，未发送聊天，不能代替压力首次索引期间的交互证据。两次 App 正常退出（0 / null），两份归档完成，固定语料恢复，自有 profile 删除、恢复归档保留；renderer 异常、控制台错误、HTTP 请求和被拦截网络尝试均为 0，无模型调用。

### 周期扫描连续性的单独纠正

原 runner 固定检查第一场周期扫描，该场没有搜索输入，故唯一失败门槛为 `periodicRescanContinuity`。原始完整 trace 中，第二场扫描（09:57:25.753–09:57:26.955 UTC）独立包含 202 个进度事件、同场 `changed:false` 完成回执、基线 revision 203，以及 13 条同 root/query/input/scope 的真实完整无命中结果保留记录；第三场另有 40 条有效记录。证据证明**已完成结果在扫描进度期间保持**，不声称查询请求本身与扫描同时执行。

修正后的判定器逐场检查，禁止跨场拼接进度、完成和 renderer 记录；11 组正反测试覆盖空输入、未知查询、错误 root/revision/scope、未完成或非周期扫描等。独立复核及 root 裁定后，整组离线重算仅这一门槛从 false 变为 true，其他数值、841 次查询结果及全部原件保持。见 [纠正判定回执](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/source/periodic-continuity-supplemental-09.json) 与 [独立复核](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/source/periodic-continuity-independent-review-09.json)；这不是一次新的成功运行。

## CPU、RSS 与索引体积

CPU/RSS 使用异步 `ps`，名义间隔 500 ms、单次超时 3 s、同一时刻只执行一次。首次运行 346 个成功样本，重启 5 个成功样本；采样窗分别为 172.811 s、1.730 s，零采样/写证据错误、零漏采间隔。最大成功采样间隔分别为 828.8 ms、551.6 ms，资源证据健康检查通过。原始逐次数据位于实测目录的 `ui-process-samples-1-initial.jsonl` 和 `ui-process-samples-2-restart.jsonl`。

| 运行 | main CPU 采样峰值 | 全进程树 CPU 采样峰值 | main 累积 CPU 时间在采样窗内的增量 |
| --- | ---: | ---: | ---: |
| 首次 | 103.2% | 176.4% | 44.010 s |
| 重启 | 99.9% | 132.9% | 1.300 s |

`ps %cpu` 是操作系统报告值，不是按相邻 500 ms 样本计算的利用率；多核与多进程数值可超过 100%。全树 CPU 时间快照会因子进程退出而变化，不当作完整累计总量。本方案未为 CPU 另设数值上限。

| 运行 | main 基线 / 峰值 / 最后观测（MiB） | main 最大基线增量（MiB） | 全树基线 / 峰值 / 最后观测（MiB） | 全树最大基线增量（MiB） |
| --- | ---: | ---: | ---: | ---: |
| 首次 | 301.72 / 505.27 / 370.42 | 203.55 | 611.62 / 886.56 / 726.02 | 274.94 |
| 重启 | 312.81 / 348.02 / 348.02 | 35.20 | 614.33 / 697.30 / 697.30 | 82.97 |

main 绝对采样峰值为 **529,809,408 bytes**，全树峰值为 **929,628,160 bytes**。采样始于运行身份与聊天就绪核验后、首次绑定前，止于正常关闭前最后一次采样；更早启动、关闭阶段及样本之间的瞬时峰值不在保证范围内。全树 RSS 相加可能重复计算共享页。标准集这些记录不等于压力内存验收。

索引体积仅统计自有 `unified-workspace/file-index` 中两份 SQLite 数据库及各自 WAL/SHM，不含语料和其他 profile 数据。各阶段均无统计错误：

| 阶段 | 合计 bytes | 合计 MiB |
| --- | ---: | ---: |
| 首次索引 ready | 33,633,312 | 32.08 |
| 首次正常关闭前 | 34,239,520 | 32.65 |
| 首次退出后 / 归档内 | 24,870,912 / 24,870,912 | 23.72 / 23.72 |
| 重启正常关闭前 | 29,130,640 | 27.78 |
| 重启退出后 / 归档内 | 24,870,912 / 24,870,912 | 23.72 / 23.72 |

归档内 `file-identities.sqlite` 为 14,016,512 bytes，`file-content-index.sqlite` 为 10,854,400 bytes，WAL/SHM 均已不存在。运行中大小是逐文件 stat 观测，文件可能在两次 stat 之间变化，不能把它当作原子磁盘快照。

## 压力终验范围与尚待工作

**frozen05 压力终验尚未运行，当前无可填入的压力最终成绩。** 后续必须使用同一 100,000 文件 / 5 GB 语料，记录首建、索引体积、CPU/RSS、冷热查询、更新、取消、重启和交互，并补首次索引实际进行中 30 次输入与 30 次滚动的重叠证据；当前标准结果不能替代。

早期 [冻结服务层记录](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/files/frozen-validation.json) 和 [门槛范围独立复核](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/source/performance-gate-scope-review-04.md) 明确：压力首建 60 s、重启 5 s、首内容 2 s 不套标准门槛，但实际观测不可缺失；名称 P95 150 ms、正文/完整无命中 P95 500 ms、更新 P95 2 s、取消界面 100 ms / worker 2 s、输入与滚动 P95 50 ms 均保持，压力绑定 ≤ 1 s。服务层结果不作为当前 App 端到端成绩。

压力资源限值保留 **536,870,912 bytes（512 MiB）**。worker 使用 main 内的 `worker_threads`；在同一次采样中，其驻留页集合不超过整个 main，因此“完整健康采样且 main 绝对采样峰值 ≤ 512 MiB”是保守的充分判据。它不是独立 worker 测量，也不保证未采到的瞬时峰值；main 超过限值只能说明该充分判据未满足，不能据此将超额归因于 worker。main 或全树的“峰值减基线”均不具备这个严格上界关系，旧 `UpperBound` 字段仅作为历史增量别名保留。

资源证据需含两次运行的基线、最后采样、CPU 和完整索引大小记录；真实采样错误或缺失证据不能通过。4 s 的最大采集间隔是证据质量界限（3 s ps 超时加两个 500 ms 周期），普通调度漏拍本身不构成产品失败，也不是新增产品响应门槛。

## 保留的历史失败与修正边界

- frozen03 标准集曾因根级单文件通知触发整树递归，新增/修改 P95 超过 2 s；frozen04 修正明确叶子通知后标准集通过，但其成绩不列入当前主表。
- frozen04 压力名称冷/热 P95 为 207.1 / 224.3 ms，未达 150 ms，且旧同步 ps 出现 ETIMEDOUT，资源证据不完整。原 [压力失败报告](/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/performance/candidate-frozen04-stress-01/ui-performance.json) 保持。frozen05 仅优化名称索引投影；SQL 对照改善不等于尚未运行的压力 App 成绩。
- 旧输入计时包含 driver 观察后的排帧延迟；60 次配对诊断后改为 renderer 内计时并保留 driver 数据，50 ms 门槛未变。诊断没有复现旧 72.8 ms，不宣称解释了该旧值的全部原因。第 182 次输入丢失原件保留；后续已完成查询中未复现，不据此删除早期失败。

检索覆盖边界见 [文件合同](unified-file-contract.md)。无命中始终同时核查 complete 与 coverage，本机关键词检索不依赖模型网络。
