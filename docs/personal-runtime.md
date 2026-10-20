# Personal Bot 轻量运行能力

本轮沿最新原生主线`5712d810`补充四项能力，不新增任务平台、数据库或推送服务。仍是0.10.9开发源码，安装包、实际安装与云端不因源码更新而变化。验收范围见[回执](personal-runtime-verification.json)。

## 对话中途更正

本机Bot回复期间，输入新目标并按Enter发送更正；Shift+Enter仍换行，停止按钮和Esc保留。输入区沿用现有样式，等待执行器退出时保持忙碌。

更正消息先经过既有保存队列真正落盘，再由主进程核对最新用户消息、Bot、原轮ID和请求ID。新队列回执保存成功后才中止旧轮；旧轮、工具依赖及浏览器底层异步操作实际结束后，才启动替代轮。单Bot有自己的桌面执行通道，不阻塞其他Bot。连续更正替换尚未执行的目标，不把被替代目标都执行一遍。

旧轮的迟到增量、成功和失败不能成为新轮回复，也不能回写成新结果。界面终态等待执行收尾和协调记录落盘；点击停止同样等待实际退出，不能把“发出了取消信号”显示成“已经停止”。如果新更正尚未确认接收，旧轮继续保有自己的界面状态，失败的更正文稿保留。

适用范围是本机普通Bot对话的API、CLI/ACP与已授权浏览器工具。配置和权限仍由原执行层检查，更正不会开通权限或重跑旧任务。主脑本轮已有尚未确认结束的委派子任务时，拒绝自动接续并提示先停止、核查；不能用新目标掩盖旧的未知副作用。Node、渠道、组织空间和会议继续原入口，未扩成跨入口抢占或背景事件合并。

元数据位于私有`desktop-steering/desktop-steering.json`，不保存提示正文或凭据；更正用户消息仍在原聊天中，由主进程保护，不被迟到界面快照删改。重启遗留队列标`interrupted`，不会自动启动。清理失败会持久封闭该Bot通道，需核查处理；没有自动解除按钮。预览上限为1000条协调记录、4MiB，到限明确拒绝新请求，不静默删除去重记录。上线前仍需完成容量管理与长期运行验收。

## 显式安全检查点

第一版是**固定只读文件审计CLI**，不是恢复任意模型对话。它清点目录、逐文件计算SHA与确定性结构摘要、生成聚合报告。状态必须放在输入目录外，输入目录和状态路径都由操作者显式指定。

```sh
npm run checkpoint:file-audit -- create --root /absolute/input --state /absolute/private/audit.json
npm run checkpoint:file-audit -- run --root /absolute/input --state /absolute/private/audit.json --max-steps 1
npm run checkpoint:file-audit -- inspect --root /absolute/input --state /absolute/private/audit.json
npm run checkpoint:file-audit -- resume --root /absolute/input --state /absolute/private/audit.json
```

`--max-steps`在确认步骤落盘后的安全边界暂停。显式`resume`先重验完整输入集合、内容指纹、执行版本与已确认结果，仅执行剩余pending摘要步骤。重验SHA可以重新读取输入；已确认的结构摘要不重新计算。已有文件变化、新增、删除、缺失/变化的版本、未知步骤、未知执行结果、运行中崩溃或结果摘要不一致均拒绝接续。

检查点单写者锁核对PID、owner token、revision与状态字节；不能抢占活跃写者。备份与状态以独占临时文件、fsync、原子rename提交，检查后插入的备份符号链接不能覆盖链接指向的文件。遇到锁与状态不一致时保留现场并拒绝，不自动抹去未知阶段。

上限为256文件、2048目录项、16层、单文件8MiB、总32MiB、状态1MiB。拒绝符号链接、特殊文件、多硬链接文件。私有状态保留相对路径和指纹，公开CLI结果只返回路径哈希及摘要元数据，不输出文件正文。这个入口没有模型、写工具、远程执行器或新GUI；普通TaskBoard重启仍为`interrupted`，不因新服务自动重排。

## 缓存与实际成本

既有“工作区 → 审计”继续展示已记录运行，不新增数据面板。输入、输出、缓存命中/未命中/写入与金额取提供方实际响应；缺失显示未知，明确返回0才算0。部分报告标“已报告”，旧运行无详细统计单列，不倒推历史。

缓存字段支持DeepSeek的显式hit/miss、OpenAI的cached_tokens和Anthropic的cache read/write；没有显式miss时不以prompt减hit补造。每个指标保留字段来源和报告/缺失轮数。DSH、Pi及原工具循环共用统计边界，不把Pi私有SDK的默认零成本当账单。

仅明确的金额、币种和实际来源组合进入成本统计：`cost.{amount|total,currency,source}`，或`cost + cost_currency + cost_source`。来源白名单为`provider`、`provider-reported`、`api-response`、`gateway-reported`；缺少来源/币种、估计来源或冲突金额均为未知。USD、CNY等分开汇总，不相加或换汇，不预置价格。

这些是提供方报告的元数据，不是财务账单核验；没有计费返回时仍然未知。ToolHistory最多保留300条运行，普通无工具聊天、独立Node和CLI内部请求并非完整覆盖，不代表账号总费用。累计快照替换，完成落盘不再重复加一遍。

## 安静通知

普通进度不产生系统通知。前台已在查看OpenBot时抑制系统提醒；后台仅当前对话/任务完成、失败、阻塞和待审批提醒。主动取消保持安静，审批、停止和接管仍走原可靠入口，通知不会代替授权。

通知按Bot与稳定任务/轮次/审批身份去重，重复暂停、迟到终态和重启不会补响。抑制也保存回执，避免切到后台后补发。同一通知在调用系统前先持久claim，系统调用不明则记unknown，不自动重试。`submitted`只表示已提交系统接口，不表示用户已看到。

私有`notification-receipts.json`只存事件身份、状态和时间，没有聊天、工具参数或凭据。主文件损坏或缺失但备份尚存时停止通知，任务继续留在应用内。2000条/1MiB上限到达后停止新系统提醒，不静默丢弃旧去重身份。本轮不增加夜间时段、推送账号或跨渠道通知平台；真实系统通知可见性、真机和长期运行仍需单独验收。

## 开发验证与交接

运行`npm run test:personal-runtime`检查新边界，`npm test`运行完整回归。真实源Electron使用专用临时资料、自有回环模型和受控依赖，系统通知sender在测试进程内替换；不调用用户订阅、操作生产服务或发真实消息。

逐轮失败、修复、源码摘要与独立复核保留在仓库外，脱敏索引见[验收回执](personal-runtime-verification.json)和[开发日志](WORKLOG.md)。手机LAN模型、公网云Hub、新扫码交办与物理合盖等继续按[手机验收清单](phone-link-status.md)，不能由本轮代码测试替代。
