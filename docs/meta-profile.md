# Meta Profile：迁移 Bot 配置

在桌面端打开 **设置 → 数据与同步 → 配置迁移 → 导出 Meta Profile**，得到一个 JSON 文件。把文件带到另一台安装了 OpenBot 的机器，在同一位置选择“导入配置”，核对摘要后确认。

包含所有 Bot 的身份、人设、头像、模型及 API 连接定义、Harness、CLI/ACP 智能体绑定、技能、屏幕/容器权限、明确的主 Bot 身份、共享技能与显示偏好。跟随默认模型或 Harness 的 Bot 会在导出时写成明确绑定。

不包含聊天、文件及其元数据、学习记忆、摘要、草稿、任务、API Key、渠道令牌、节点访问凭据、浏览器登录态、机器上的安装程序、命令路径或运行会话。人设和技能属于用户自由文本，会保留内容；分享文件前应检查其中手动写入的信息。

导入会新增 Bot，并为重名或冲突 ID 分配新名称/ID，保留本机现有 Bot 和资料。模型连接始终单独创建并清空密钥，不复用本机同名连接的凭据，也不改变已有 Bot 跟随的全局默认模型。导入摘要可选择使用文件中的主 Bot；主 Bot 拥有组织管理、屏幕及容器能力。取消此选择需要本机已有明确主 Bot。

导入后在模型设置中填写密钥，安装/检测所需的智能体，再连接渠道或节点。来源机器仅作为提示，导入不会主动连接它、启动容器、打开屏幕或重跑任务。权限配置保留，具体高风险操作仍经过原有审批链路。

迁移前先停止任务、对话及检测。配置和模型文件一起提交；写入失败会恢复原字节，进程意外中断则在下次启动 Bot/渠道之前恢复。无法安全恢复时停止启动或写入，保留数据目录交给维护者检查。不要在运行中的数据目录使用其他程序并发改写配置。

## 自托管 Node

停止该数据目录对应的 Node 服务后：

```sh
node node/index.js export-profile --home /path/to/openbot-home --out /path/to/OpenBot-Meta-Profile.json

# 默认只显示预览，不写入 Bot 或模型配置。
node node/index.js import-profile --home /path/to/new-home --in /path/to/OpenBot-Meta-Profile.json

# 核对权限、主 Bot 与文件来源后确认。
node node/index.js import-profile --home /path/to/new-home --in /path/to/OpenBot-Meta-Profile.json --yes
```

`--keep-primary` 保留本机已有主 Bot。输出必须是数据目录以外的新文件，不覆盖已有文件。命令使用现有 Node 单实例锁，不启动节点身份、浏览器或渠道；原 Node 执行记录中仍有排队、运行或待核查任务时拒绝导入。

## 格式与兼容

格式标记为 `openbot.meta-profile/1`，严格白名单校验，单个导入文件不超过 16 MB，最多 500 个 Bot、50 个 API 连接；超限或不支持的版本整体拒绝，不截断或部分导入。它是配置文件，不是磁盘/容器快照。

桌面“导入配置”仍识别旧 `openbot.fleet/*` 配置包，确认后沿用原合并行为。旧 Fleet API、Node `export/import` 与云端推送/拉取保持兼容；它们的范围与 Meta Profile 不相同，旧包可能包含记忆内容。
