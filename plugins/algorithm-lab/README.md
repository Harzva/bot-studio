# Algorithm Lab (`@openbot/algorithm-lab`)

Bot Studio 算法优化套件桌面插件（Host API `^1.1.0`）。将全系统 12 项 LeetCode 经典算法优化封装为**严格插件化、可独立按钮开关、可双路径开启/关闭一致性校验、可多规模基准测速**的模块化插件：

1. **`habblaudIndex`（哈希表索引，LeetCode #1 两数之和）**：为办公室视图预建首项优先（first-win）的 `Bot ID → 路由` 与 `Harness ID → 描述符` 索引，保持重复 ID 首项匹配、版本核验和字段脱敏语义一致。
2. **`taskMinSelect`（一次遍历找最早可执行任务）**：在 `TaskBoard.pump()` 中以通道占用集合 + 单次线性最小值扫描替代全量排序，保持相同 `createdAt` 首项稳定优先、Bot/通道互斥和取消中进程占用边界。
3. **`taskDependencyGraph`（拓扑排序与环检测，LeetCode #207 课程表）**：提供确定性 Kahn 拓扑排序、最小有向环定位、可并行波次分层与上游失败阻塞传播分析。
4. **`historyTimeBisect`（二分查找与会话树分支回溯，LeetCode #34）**：在验证时间戳单调非递减的前提下以 `O(log N)` 二分下界定位起始记录，乱序数据自动回退线性扫描。
5. **`contextKnapsack`（有限上下文预算 0/1 背包动态规划）**：在强制保留系统规则、当前目标与工具调用组完整性的前提下，对比离散化 0/1 背包与近因贪心基线的预算利用率和信息得分。
6. **`taskTopKPrune`（容量为 K 的小顶堆，LeetCode #215 数组中的第 K 个最大元素）**：在 `pruneTasks` 中增加 `O(1)` 未超限快速早退，并用 `O(N log K)` 有界小顶堆保留最新 K 条已完成任务。
7. **`memoryTrieTopK`（路径前缀字典树 + Top-K 小顶堆，LeetCode #208 & #347）**：提供 `PathSegmentTrie` 最长前缀匹配，并在 `queryMemories`（ACL 鉴权后）执行单次小写化、长词优先短路与 Top-K 堆筛选。
8. **`slidingWindowRate`（滑动时间窗口二分计数与日历分桶二分，LeetCode #933 & #34）**：在 `ProjectWatchService._limit` 和 `buildBotActivity` 中用二分查找替代全量数组线性过滤，并用 `Set` 去重加速 `_mergeActions`。
9. **`intervalScheduleSweep`（免打扰结束时间粗细两级二分 & 区间合并，LeetCode #34 & #56）**：在 `quietUntil` 中用 15 分钟跨度跳跃 + 二分查找将最多 2,940 次 `Intl.DateTimeFormat` 降至约 8~20 次，并在 `BotActivityLedger._trim` 批量裁剪终态记录。
10. **`unionFindCommunities`（并查集协作连通分量与最近公共祖先 LCA，LeetCode #547 / #684 / #236）**：用路径压缩 + 按秩合并 DSU 分析多 Bot 协作圈与冗余环边，并用 `O(1)` `Set` 消除 `delegation-graph.js` 嵌套 `includes` 扫描。
11. **`ahoCorasickMatch`（Aho-Corasick 多模式自动机与滑窗哈希去重，LeetCode #1032 & #187）**：将 `ContextEngine.matchFiles` 多文件模式扫描合并为单次自动机遍历，并在 `memory-output-guard.js` 滑窗切片上对重复子串去重后再做 HMAC。
12. **`lruResourceCache`（双向链表 + 哈希表 `O(1)` LRU 缓存与单次最久空闲扫描，LeetCode #146）**：提供严格 `O(1)` `LRUCache`，并在 `screen-resources.js` 中用单次线性扫描替代候选列表克隆排序。

## 插件开关规范

- **默认全部关闭（`false`）**：未启用开关或禁用插件时，Bot Studio 各核心模块 100% 走原始基线代码路径。
- **独立开关按钮**：支持在桌面端「设置 -> 应用连接 -> Algorithm Lab 算法优化套件（插件）」面板中逐项点击按钮开启/关闭，也支持通过 `algorithm.toggle`、`algorithm.configure` 贡献接口热切换。
